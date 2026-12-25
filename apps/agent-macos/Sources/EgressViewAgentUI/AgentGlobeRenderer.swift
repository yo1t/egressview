import AppKit
import EgressViewAgentCore
import Metal
import QuartzCore
import simd

// The globe, turned by the graphics chip.
//
// Drawing it with Core Graphics meant projecting ten thousand coastline points
// and every arc again for each frame. Measured 2026-12-26 on one Mac at 15
// frames a second with thirty days shown (390 places): 18-22% of a core, and
// more GPU time than this takes. Here the outlines are drawn once, onto a map
// that is then wrapped round the sphere, and a frame hands over little more
// than an angle: under 2%.

/// How the parts of the globe look, whichever way it is drawn.
enum AgentGlobeStyle {
    static let landWidth: CGFloat = 0.6
    static let arcWidth: CGFloat = 0.9
    static let hiddenArcWidth: CGFloat = 0.7
    static let hiddenArcOpacity: CGFloat = 0.10
    static let markOpacity: CGFloat = 0.85
    /// The longest step along the rim, in radii. An arc that passes almost
    /// straight behind the middle jumps to the other side of the rim, and
    /// joining the two would draw a line across the globe.
    static let longestHiddenStep: CGFloat = 0.3
    static let hiddenMarkOpacity: CGFloat = 0.18

    /// Places reached in the last hour stand out from the rest of a longer
    /// period. When every place is as recent as the next, none is emphasised.
    static func arcOpacity(isRecent: Bool, in model: GlobeModel) -> CGFloat {
        guard model.marksRecent else { return 0.55 }
        return isRecent ? 0.95 : 0.28
    }

    /// Older ones first, so that the recent ones lie on top.
    static func arcOrder(_ model: GlobeModel) -> [GlobePoint] {
        guard model.marksRecent else { return model.points }
        return model.points.filter { !$0.isRecent } + model.points.filter(\.isRecent)
    }

    static func markRadius(weight: Double, side: CGFloat) -> CGFloat {
        max(2.0, sqrt(weight) * side * 0.14)
    }
}

/// Colours, resolved for light or dark before they leave the main thread.
struct AgentGlobePalette: Equatable, Sendable {
    let sea: SIMD4<Float>
    let rim: SIMD4<Float>
    let land: SIMD4<Float>
    let visited: SIMD4<Float>
    let arc: SIMD4<Float>
    let home: SIMD4<Float>

    @MainActor
    init(appearance: NSAppearance) {
        var colors: [SIMD4<Float>] = []
        appearance.performAsCurrentDrawingAppearance {
            colors = [
                (NSColor.systemBlue, 0.10), (.cyan, 0.35), (.cyan, 0.55),
                (.systemTeal, 0.26), (.systemOrange, 1), (.systemYellow, 1),
            ].map { color, opacity in
                let rgb = color.usingColorSpace(.sRGB) ?? .gray
                return SIMD4(
                    Float(rgb.redComponent), Float(rgb.greenComponent),
                    Float(rgb.blueComponent), Float(opacity)
                )
            }
        }
        (sea, rim, land, visited, arc, home) =
            (colors[0], colors[1], colors[2], colors[3], colors[4], colors[5])
    }

    /// Premultiplied, which is what the blending expects.
    static func premultiplied(_ color: SIMD4<Float>, opacity: Float? = nil) -> SIMD4<Float> {
        let alpha = opacity ?? color.w
        return SIMD4(color.x * alpha, color.y * alpha, color.z * alpha, alpha)
    }

    static func cgColor(_ color: SIMD4<Float>) -> CGColor {
        CGColor(
            srgbRed: CGFloat(color.x), green: CGFloat(color.y),
            blue: CGFloat(color.z), alpha: CGFloat(color.w)
        )
    }
}

/// The device and the compiled drawing steps. Made once, away from the main
/// thread; nil where Metal cannot do this, and then Core Graphics draws.
final class AgentGlobePipelines: @unchecked Sendable {
    static let shared = AgentGlobePipelines()

    let device: MTLDevice
    let queue: MTLCommandQueue
    let sphere: MTLRenderPipelineState
    let lines: MTLRenderPipelineState
    let marks: MTLRenderPipelineState

    private init?() {
        guard let device = MTLCreateSystemDefaultDevice(),
              let queue = device.makeCommandQueue(),
              let library = try? device.makeLibrary(source: agentGlobeShaders, options: nil)
        else { return nil }
        func pipeline(_ vertex: String, _ fragment: String) -> MTLRenderPipelineState? {
            let descriptor = MTLRenderPipelineDescriptor()
            descriptor.vertexFunction = library.makeFunction(name: vertex)
            descriptor.fragmentFunction = library.makeFunction(name: fragment)
            guard let target = descriptor.colorAttachments[0] else { return nil }
            target.pixelFormat = .bgra8Unorm
            target.isBlendingEnabled = true
            target.sourceRGBBlendFactor = .one
            target.sourceAlphaBlendFactor = .one
            target.destinationRGBBlendFactor = .oneMinusSourceAlpha
            target.destinationAlphaBlendFactor = .oneMinusSourceAlpha
            return try? device.makeRenderPipelineState(descriptor: descriptor)
        }
        guard let sphere = pipeline("globeSphereVertex", "globeSphereFragment"),
              let lines = pipeline("globeLineVertex", "globeLineFragment"),
              let marks = pipeline("globeMarkVertex", "globeMarkFragment")
        else { return nil }
        self.device = device
        self.queue = queue
        self.sphere = sphere
        self.lines = lines
        self.marks = marks
    }
}

/// The outlines and the visited countries, drawn once on the six faces of a
/// cube round the globe.
///
/// A cube rather than one flat map: a flat map squeezes the far north into a
/// line, and there the outlines would smear.
struct AgentGlobeMap: @unchecked Sendable {
    /// Everything the picture depends on. A new one is drawn when it changes,
    /// which is when a country is reached for the first time, the window
    /// changes size, or light turns to dark -- not when traffic arrives.
    struct Key: Equatable, Sendable {
        let visited: Set<String>
        let palette: AgentGlobePalette
        let radius: Int
        let scale: Double

        init(visited: Set<String>, palette: AgentGlobePalette, radius: Double, scale: Double) {
            self.visited = visited
            self.palette = palette
            // In steps, so that dragging a window edge does not redraw it for
            // every point. Line widths are off by a few percent in between.
            self.radius = max(1, Int((radius / 48).rounded())) * 48
            self.scale = scale
        }

        /// Pixels along one face: about one for one in the middle of the disc.
        var faceSize: Int {
            switch radius * 2 {
            case ...560: return 512
            case ...1_200: return 1_024
            default: return 1_536
            }
        }
    }

    let key: Key
    let texture: MTLTexture

    /// Across, down and outwards for each face, in the order Metal numbers them.
    private static let faces: [(across: SIMD3<Double>, down: SIMD3<Double>, out: SIMD3<Double>)] = [
        ([0, 0, -1], [0, -1, 0], [1, 0, 0]),
        ([0, 0, 1], [0, -1, 0], [-1, 0, 0]),
        ([1, 0, 0], [0, 0, 1], [0, 1, 0]),
        ([1, 0, 0], [0, 0, -1], [0, -1, 0]),
        ([1, 0, 0], [0, -1, 0], [0, 0, 1]),
        ([-1, 0, 0], [0, -1, 0], [0, 0, -1]),
    ]

    /// How far from a face's middle its drawing reaches. The corner of a face
    /// is at 0.577, so this runs past every edge.
    private static let nearest = 0.35
    private static let widthSteps = 4

    init?(key: Key, atlas: WorldAtlas?, pipelines: AgentGlobePipelines) {
        let size = key.faceSize
        let descriptor = MTLTextureDescriptor.textureCubeDescriptor(
            pixelFormat: .rgba8Unorm, size: size, mipmapped: true
        )
        descriptor.usage = .shaderRead
        descriptor.storageMode = .shared
        guard let texture = pipelines.device.makeTexture(descriptor: descriptor),
              let space = CGColorSpace(name: CGColorSpace.sRGB)
        else { return nil }

        let countries = (atlas?.countries ?? []).map { country in
            (
                isVisited: country.code.map(key.visited.contains) ?? false,
                rings: country.rings.map { ring in
                    ring.map { AgentGlobeGeometry.direction(latitude: $0.latitude, longitude: $0.longitude) }
                }
            )
        }
        for (index, face) in Self.faces.enumerated() {
            guard let context = CGContext(
                data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
                space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return nil }
            context.translateBy(x: 0, y: CGFloat(size))
            context.scaleBy(x: 1, y: -1)
            Self.draw(countries, on: face, size: size, key: key, in: context)
            guard let pixels = context.data else { return nil }
            texture.replace(
                region: MTLRegionMake2D(0, 0, size, size), mipmapLevel: 0, slice: index,
                withBytes: pixels, bytesPerRow: size * 4, bytesPerImage: size * size * 4
            )
        }
        // Smaller copies, for the rim, where the map is seen at a slant.
        guard let commands = pipelines.queue.makeCommandBuffer(),
              let blit = commands.makeBlitCommandEncoder() else { return nil }
        blit.generateMipmaps(for: texture)
        blit.endEncoding()
        commands.commit()
        commands.waitUntilCompleted()
        guard commands.status == .completed else { return nil }
        self.key = key
        self.texture = texture
    }

    private static func draw(
        _ countries: [(isVisited: Bool, rings: [[SIMD3<Double>]])],
        on face: (across: SIMD3<Double>, down: SIMD3<Double>, out: SIMD3<Double>),
        size: Int, key: Key, in context: CGContext
    ) {
        let half = Double(size) / 2
        func place(_ direction: SIMD3<Double>) -> CGPoint {
            let depth = simd_dot(face.out, direction)
            return CGPoint(
                x: (simd_dot(face.across, direction) / depth + 1) * half,
                y: (simd_dot(face.down, direction) / depth + 1) * half
            )
        }

        let fill = CGMutablePath()
        for country in countries where country.isVisited {
            for ring in country.rings {
                let visible = clipped(ring, to: face.out)
                guard visible.count > 2 else { continue }
                fill.addLines(between: visible.map(place))
                fill.closeSubpath()
            }
        }
        context.addPath(fill)
        context.setFillColor(AgentGlobePalette.cgColor(key.palette.visited))
        context.fillPath(using: .evenOdd)

        // A face stretches towards its corners. Lines are drawn wider there so
        // that they come out even on the sphere.
        let outlines = (0..<widthSteps).map { _ in CGMutablePath() }
        let step = (1 - 0.54) / Double(widthSteps)
        for country in countries {
            for ring in country.rings where ring.count > 1 {
                for (from, to) in zip(ring, ring.dropFirst()) {
                    let depths = (simd_dot(face.out, from), simd_dot(face.out, to))
                    guard depths.0 > nearest, depths.1 > nearest else { continue }
                    let slant = 1 - min(1, (depths.0 + depths.1) / 2)
                    let path = outlines[min(widthSteps - 1, Int(slant / step))]
                    path.move(to: place(from))
                    path.addLine(to: place(to))
                }
            }
        }
        context.setLineCap(.round)
        context.setStrokeColor(AgentGlobePalette.cgColor(key.palette.land))
        let width = Double(AgentGlobeStyle.landWidth) * key.scale * half / Double(key.radius)
        for (index, path) in outlines.enumerated() {
            let depth = 1 - (Double(index) + 0.5) * step
            context.setLineWidth(CGFloat(width / pow(depth, 1.5)))
            context.addPath(path)
            context.strokePath()
        }
    }

    /// The part of a ring in front of a face, closed along the cut.
    private static func clipped(_ ring: [SIMD3<Double>], to out: SIMD3<Double>) -> [SIMD3<Double>] {
        var result: [SIMD3<Double>] = []
        for (index, from) in ring.enumerated() {
            let to = ring[(index + 1) % ring.count]
            let a = simd_dot(out, from) - nearest
            let b = simd_dot(out, to) - nearest
            if a >= 0 { result.append(from) }
            if (a >= 0) != (b >= 0) { result.append(from + (to - from) * (a / (a - b))) }
        }
        return result
    }
}

enum AgentGlobeGeometry {
    static func direction(latitude: Double, longitude: Double) -> SIMD3<Double> {
        let phi = latitude * .pi / 180
        let lambda = longitude * .pi / 180
        return [cos(phi) * cos(lambda), cos(phi) * sin(lambda), sin(phi)]
    }
}

/// The arcs and the marks, placed once and turned with the globe.
struct AgentGlobeScene {
    // Both match the structures of the same name in the shaders.
    private struct Line {
        var from: (Float, Float, Float)
        var to: (Float, Float, Float)
        var width: Float
        var hiddenWidth: Float
        var front: SIMD4<Float>
        var back: SIMD4<Float>
    }

    private struct Mark {
        var place: (Float, Float, Float)
        var radius: Float
        /// Zero for a filled disc, otherwise the width of a ring.
        var stroke: Float
        var padding: (Float, Float, Float) = (0, 0, 0)
        var front: SIMD4<Float>
        var back: SIMD4<Float>
    }

    fileprivate let lines: MTLBuffer?
    fileprivate let lineCount: Int
    fileprivate let marks: MTLBuffer?
    fileprivate let markCount: Int

    init(
        model: GlobeModel, home: HomeLocation.Resolved?, palette: AgentGlobePalette,
        side: Double, scale: Double, device: MTLDevice
    ) {
        func packed(_ latitude: Double, _ longitude: Double) -> (Float, Float, Float) {
            let place = AgentGlobeGeometry.direction(latitude: latitude, longitude: longitude)
            return (Float(place.x), Float(place.y), Float(place.z))
        }
        func color(_ base: SIMD4<Float>, _ opacity: CGFloat) -> SIMD4<Float> {
            AgentGlobePalette.premultiplied(base, opacity: Float(opacity))
        }

        var lines: [Line] = []
        if let home {
            let back = color(palette.arc, AgentGlobeStyle.hiddenArcOpacity)
            for point in AgentGlobeStyle.arcOrder(model) {
                let front = color(palette.arc, AgentGlobeStyle.arcOpacity(isRecent: point.isRecent, in: model))
                let steps = GreatCircle.path(
                    from: home.coordinate, to: (latitude: point.latitude, longitude: point.longitude)
                ).map { packed($0.latitude, $0.longitude) }
                for (from, to) in zip(steps, steps.dropFirst()) {
                    lines.append(Line(
                        from: from, to: to,
                        width: Float(AgentGlobeStyle.arcWidth * scale),
                        hiddenWidth: Float(AgentGlobeStyle.hiddenArcWidth * scale),
                        front: front, back: back
                    ))
                }
            }
        }
        var marks = model.points.map { point in
            Mark(
                place: packed(point.latitude, point.longitude),
                radius: Float(AgentGlobeStyle.markRadius(weight: point.weight, side: side) * scale),
                stroke: 0,
                front: color(palette.arc, AgentGlobeStyle.markOpacity),
                back: color(palette.arc, AgentGlobeStyle.hiddenMarkOpacity)
            )
        }
        if let home {
            let place = packed(home.latitude, home.longitude)
            marks.append(Mark(
                place: place, radius: Float(4 * scale), stroke: 0,
                front: color(palette.home, 1), back: .zero
            ))
            marks.append(Mark(
                place: place, radius: Float(7 * scale), stroke: Float(scale),
                front: color(palette.home, 0.5), back: .zero
            ))
        }
        self.lines = Self.buffer(lines, device)
        self.marks = Self.buffer(marks, device)
        lineCount = self.lines == nil ? 0 : lines.count
        markCount = self.marks == nil ? 0 : marks.count
    }

    private static func buffer<Element>(_ elements: [Element], _ device: MTLDevice) -> MTLBuffer? {
        guard !elements.isEmpty else { return nil }
        return device.makeBuffer(
            bytes: elements, length: MemoryLayout<Element>.stride * elements.count
        )
    }
}

/// One frame.
struct AgentGlobeFrame {
    let map: AgentGlobeMap
    let scene: AgentGlobeScene
    let palette: AgentGlobePalette
    let centerLatitude: Double
    let centerLongitude: Double
    let radius: Double
    let scale: Double

    private struct Uniforms {
        var right: SIMD4<Float>
        var up: SIMD4<Float>
        var toward: SIMD4<Float>
        var size: SIMD2<Float>
        var radius: Float
        var rimWidth: Float
        var sea: SIMD4<Float>
        var rim: SIMD4<Float>
    }

    func encode(
        into commands: MTLCommandBuffer, target: MTLTexture, pipelines: AgentGlobePipelines
    ) -> Bool {
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = target
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0)
        pass.colorAttachments[0].storeAction = .store
        guard let encoder = commands.makeRenderCommandEncoder(descriptor: pass) else { return false }

        // The same projection as `OrthographicProjection`, as three axes.
        let phi = centerLatitude * .pi / 180
        let lambda = centerLongitude * .pi / 180
        func axis(_ x: Double, _ y: Double, _ z: Double) -> SIMD4<Float> {
            [Float(x), Float(y), Float(z), 0]
        }
        var uniforms = Uniforms(
            right: axis(-sin(lambda), cos(lambda), 0),
            up: axis(-sin(phi) * cos(lambda), -sin(phi) * sin(lambda), cos(phi)),
            toward: axis(cos(phi) * cos(lambda), cos(phi) * sin(lambda), sin(phi)),
            size: [Float(target.width), Float(target.height)],
            radius: Float(radius), rimWidth: Float(scale),
            sea: AgentGlobePalette.premultiplied(palette.sea),
            rim: AgentGlobePalette.premultiplied(palette.rim)
        )
        let length = MemoryLayout<Uniforms>.stride
        encoder.setVertexBytes(&uniforms, length: length, index: 0)
        encoder.setFragmentBytes(&uniforms, length: length, index: 0)

        encoder.setRenderPipelineState(pipelines.sphere)
        encoder.setFragmentTexture(map.texture, index: 0)
        encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
        for (state, buffer, count) in [
            (pipelines.lines, scene.lines, scene.lineCount),
            (pipelines.marks, scene.marks, scene.markCount),
        ] where count > 0 {
            encoder.setRenderPipelineState(state)
            encoder.setVertexBuffer(buffer, offset: 0, index: 1)
            encoder.drawPrimitives(
                type: .triangleStrip, vertexStart: 0, vertexCount: 4, instanceCount: count
            )
        }
        encoder.endEncoding()
        return true
    }
}

/// Compiled from source at run time, because a Swift package built outside
/// Xcode does not compile Metal files.
private let agentGlobeShaders = """
#include <metal_stdlib>
using namespace metal;

struct Uniforms {
    float4 right, up, toward;
    float2 size;
    float radius, rimWidth;
    float4 sea, rim;
};

static float4 onScreen(float2 p, constant Uniforms& u) {
    return float4(p.x / u.size.x * 2, p.y / u.size.y * 2, 0, 1);
}

static float2 corner(uint i) { return float2(i & 1 ? 1 : -1, i & 2 ? 1 : -1); }

static float3 turned(float3 v, constant Uniforms& u) {
    return float3(dot(u.right.xyz, v), dot(u.up.xyz, v), dot(u.toward.xyz, v));
}

// What is behind the globe is drawn on its rim, faintly, instead of vanishing.
static float2 flat(float3 v, bool hidden, constant Uniforms& u) {
    return (hidden && v.z < 0 ? v.xy / max(length(v.xy), 1e-6) : v.xy) * u.radius;
}

struct SpherePoint { float4 position [[position]]; float2 p; };

vertex SpherePoint globeSphereVertex(uint i [[vertex_id]], constant Uniforms& u [[buffer(0)]]) {
    float2 p = corner(i) * (u.radius + 2);
    return { onScreen(p, u), p };
}

fragment float4 globeSphereFragment(
    SpherePoint in [[stage_in]], constant Uniforms& u [[buffer(0)]],
    texturecube<float> map [[texture(0)]]
) {
    constexpr sampler s(filter::linear, mip_filter::linear, max_anisotropy(4));
    float distance = length(in.p);
    float2 q = in.p / u.radius;
    float3 v = q.x * u.right.xyz + q.y * u.up.xyz
        + sqrt(1 - min(dot(q, q), 0.99999)) * u.toward.xyz;
    float4 land = map.sample(s, v);
    float4 color = (land + u.sea * (1 - land.a)) * saturate(u.radius - distance + 0.5);
    float4 rim = u.rim * saturate(u.rimWidth * 0.5 + 0.5 - abs(distance - u.radius));
    return rim + color * (1 - rim.a);
}

struct Line { packed_float3 from, to; float width, hiddenWidth; float4 front, back; };
struct LinePoint {
    float4 position [[position]];
    float offset;
    float reach [[flat]];
    float4 color [[flat]];
};

vertex LinePoint globeLineVertex(
    uint i [[vertex_id]], uint n [[instance_id]],
    constant Uniforms& u [[buffer(0)]], const device Line* lines [[buffer(1)]]
) {
    Line line = lines[n];
    float3 a = turned(line.from, u), b = turned(line.to, u);
    bool hidden = a.z < 0 || b.z < 0;
    float2 from = flat(a, hidden, u), to = flat(b, hidden, u);
    float2 along = to - from;
    float span = length(along);
    // `AgentGlobeStyle.longestHiddenStep`: nothing is drawn for this one.
    if (hidden && span > u.radius * \(AgentGlobeStyle.longestHiddenStep)) { to = from; }
    along = span > 1e-4 ? along / span : float2(1, 0);
    float reach = (hidden ? line.hiddenWidth : line.width) * 0.5;
    float offset = (i & 1 ? 1 : -1) * (reach + 1);
    float2 p = (i & 2 ? to : from) + float2(-along.y, along.x) * offset;
    return { onScreen(p, u), offset, reach, hidden ? line.back : line.front };
}

fragment float4 globeLineFragment(LinePoint in [[stage_in]]) {
    return in.color * saturate(in.reach + 0.5 - abs(in.offset));
}

struct Mark { packed_float3 place; float radius, stroke; packed_float3 padding; float4 front, back; };
struct MarkPoint {
    float4 position [[position]];
    float2 q;
    float radius [[flat]];
    float stroke [[flat]];
    float4 color [[flat]];
};

vertex MarkPoint globeMarkVertex(
    uint i [[vertex_id]], uint n [[instance_id]],
    constant Uniforms& u [[buffer(0)]], const device Mark* marks [[buffer(1)]]
) {
    Mark mark = marks[n];
    float3 v = turned(mark.place, u);
    float2 q = corner(i) * (mark.radius + 2);
    return { onScreen(flat(v, true, u) + q, u), q, mark.radius, mark.stroke,
             v.z < 0 ? mark.back : mark.front };
}

fragment float4 globeMarkFragment(MarkPoint in [[stage_in]]) {
    float distance = length(in.q);
    return in.color * (in.stroke > 0
        ? saturate(in.stroke * 0.5 + 0.5 - abs(distance - in.radius))
        : saturate(in.radius + 0.5 - distance));
}
"""
