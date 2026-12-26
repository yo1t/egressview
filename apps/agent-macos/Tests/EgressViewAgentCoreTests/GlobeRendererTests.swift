import AppKit
import Metal
import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

/// The two ways of drawing the globe have to show the same globe: a Mac
/// without Metal gets the other one, and nobody would notice a mirrored map in
/// a test that only counted draw calls.
@MainActor
final class GlobeRendererTests: XCTestCase {
    private let size = 400
    private let home = HomeLocation.Resolved(
        countryCode: "JP", latitude: 36, longitude: 138, followsSystem: true
    )

    private func model(recent: [PlacedDestination]? = nil) -> GlobeModel {
        let places = [(37.4, -122.1), (51.5, -0.1), (1.3, 103.8), (-33.9, 151.2)].map {
            PlacedDestination(
                latitude: $0.0, longitude: $0.1, countryCode: "US", city: nil, sessionCount: 10, bytes: 0
            )
        }
        let now = Date()
        return GlobeAggregator().aggregate(
            placed: places, unplacedSessions: 0, unplacedBytes: 0,
            metric: .sessions, hasLocationData: true,
            countryHistory: ["AU", "US", "CN"].map {
                CountryVisitSummary(
                    countryCode: $0, firstObservedAt: now, lastObservedAt: now,
                    lastSiteName: "", lastProcessName: "", connectionCount: 1
                )
            },
            placedInLastHour: recent
        )
    }

    private func context() throws -> CGContext {
        let context = try XCTUnwrap(CGContext(
            data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
            space: XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB)),
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        ))
        return context
    }

    private func bytes(_ context: CGContext) throws -> [UInt8] {
        let data = try XCTUnwrap(context.data)
        return Array(UnsafeRawBufferPointer(start: data, count: size * size * 4))
    }

    private func coreGraphics(_ model: GlobeModel, atlas: WorldAtlas, spin: Double) throws -> [UInt8] {
        let context = try context()
        context.translateBy(x: 0, y: CGFloat(size))
        context.scaleBy(x: 1, y: -1)
        try XCTUnwrap(NSAppearance(named: .darkAqua)).performAsCurrentDrawingAppearance {
            AgentGlobeCoreGraphics.draw(
                model: model, atlas: atlas, home: home, tilt: 12,
                in: context, size: CGSize(width: size, height: size), spin: spin
            )
        }
        return try bytes(context)
    }

    private func metal(_ model: GlobeModel, atlas: WorldAtlas, spin: Double) throws -> [UInt8] {
        guard let pipelines = AgentGlobePipelines.shared else {
            // A build machine without a graphics device. A device whose shaders
            // do not compile is a failure, not a reason to skip.
            XCTAssertNil(MTLCreateSystemDefaultDevice(), "the drawing steps did not compile")
            throw XCTSkip("no Metal device")
        }
        let palette = AgentGlobePalette(appearance: try XCTUnwrap(NSAppearance(named: .darkAqua)))
        let radius = Double(size) / 2 - 1
        let key = AgentGlobeMap.Key(
            visited: model.visitedCountryCodes, palette: palette, radius: radius, scale: 1
        )
        let map = try XCTUnwrap(AgentGlobeMap(key: key, atlas: atlas, pipelines: pipelines))
        let scene = AgentGlobeScene(
            model: model, home: home, palette: palette, side: Double(size), scale: 1, device: pipelines.device
        )
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm, width: size, height: size, mipmapped: false
        )
        descriptor.usage = .renderTarget
        descriptor.storageMode = .shared
        let target = try XCTUnwrap(pipelines.device.makeTexture(descriptor: descriptor))
        let commands = try XCTUnwrap(pipelines.queue.makeCommandBuffer())
        XCTAssertTrue(AgentGlobeFrame(
            map: map, scene: scene, palette: palette, centerLatitude: 12,
            centerLongitude: home.longitude - spin, radius: radius, scale: 1
        ).encode(into: commands, target: target, pipelines: pipelines))
        commands.commit()
        commands.waitUntilCompleted()
        XCTAssertEqual(commands.status, .completed)
        var result = [UInt8](repeating: 0, count: size * size * 4)
        target.getBytes(
            &result, bytesPerRow: size * 4, from: MTLRegionMake2D(0, 0, size, size), mipmapLevel: 0
        )
        return result
    }

    /// Mean difference per channel, on blocks: the two place an edge a fraction
    /// of a pixel apart, and that is not what this looks for.
    private func difference(_ a: [UInt8], _ b: [UInt8]) -> Double {
        let block = 8
        var total = 0.0
        var count = 0
        for y in stride(from: 0, to: size, by: block) {
            for x in stride(from: 0, to: size, by: block) {
                for channel in 0..<4 {
                    var sums = (0, 0)
                    for row in y..<(y + block) {
                        for column in x..<(x + block) {
                            let index = (row * size + column) * 4 + channel
                            sums.0 += Int(a[index])
                            sums.1 += Int(b[index])
                        }
                    }
                    total += abs(Double(sums.0 - sums.1)) / Double(block * block)
                    count += 1
                }
            }
        }
        return total / Double(count)
    }

    func testBothWaysOfDrawingShowTheSameGlobe() throws {
        let atlas = try WorldAtlas.bundled()
        for spin in [0.0, 120, 250] {
            let old = try coreGraphics(model(), atlas: atlas, spin: spin)
            let new = try metal(model(), atlas: atlas, spin: spin)
            let turned = try metal(model(), atlas: atlas, spin: spin + 20)
            let same = difference(old, new)
            let other = difference(old, turned)
            print("globe difference at \(spin): \(same), turned by 20 degrees: \(other)")
            XCTAssertLessThan(same, 3.0, "at \(spin) degrees")
            XCTAssertGreaterThan(other, same * 2, "the measure notices a globe facing elsewhere")
        }
    }

    func testAnArcBehindTheGlobeStaysOnItsRim() throws {
        // From Japan to Adelaide, seen from the other side: it passes almost
        // straight behind the middle, where its place on the rim jumps from
        // the top to the bottom. That used to draw a line across the globe.
        let adelaide = PlacedDestination(
            latitude: -34.9, longitude: 138.6, countryCode: "AU", city: nil, sessionCount: 1, bytes: 0
        )
        let model = GlobeAggregator().aggregate(
            placed: [adelaide], unplacedSessions: 0, unplacedBytes: 0, metric: .sessions, hasLocationData: true
        )
        let empty = WorldAtlas(rings: [])
        let pictures = [
            ("Core Graphics", try coreGraphics(model, atlas: empty, spin: 180)),
            ("Metal", try metal(model, atlas: empty, spin: 180)),
        ]
        for (name, picture) in pictures {
            let middle = (size / 2 * size + size / 2) * 4
            let sea = Array(picture[middle..<(middle + 4)])
            var marked = 0
            for y in 0..<size {
                for x in 0..<size {
                    let dx = Double(x - size / 2), dy = Double(y - size / 2)
                    // Clear of the rim and of the mark that sits on it.
                    guard (dx * dx + dy * dy).squareRoot() < Double(size) * 0.33 else { continue }
                    let index = (y * size + x) * 4
                    if (0..<4).contains(where: { abs(Int(picture[index + $0]) - Int(sea[$0])) > 3 }) { marked += 1 }
                }
            }
            XCTAssertEqual(marked, 0, "\(name): nothing crosses the middle")
        }
    }

    func testTheLastHourIsBrighterOnlyWhenThereIsSomethingOlder() {
        let everything = model()
        XCTAssertEqual(AgentGlobeStyle.arcOpacity(isRecent: true, in: everything), 0.55)
        XCTAssertEqual(AgentGlobeStyle.arcOpacity(isRecent: false, in: everything), 0.55)
        XCTAssertEqual(AgentGlobeStyle.arcOrder(everything), everything.points)

        let london = PlacedDestination(
            latitude: 51.5, longitude: -0.1, countryCode: "US", city: nil, sessionCount: 1, bytes: 0
        )
        let split = model(recent: [london])
        XCTAssertGreaterThan(
            AgentGlobeStyle.arcOpacity(isRecent: true, in: split),
            AgentGlobeStyle.arcOpacity(isRecent: false, in: split)
        )
        let order = AgentGlobeStyle.arcOrder(split)
        XCTAssertEqual(order.count, split.points.count, "every arc is still drawn")
        XCTAssertEqual(order.map(\.isRecent), [false, false, false, true], "recent ones on top")
    }

    func testTheMapIsDrawnAgainOnlyWhenItWouldLookDifferent() throws {
        let palette = AgentGlobePalette(appearance: try XCTUnwrap(NSAppearance(named: .darkAqua)))
        let light = AgentGlobePalette(appearance: try XCTUnwrap(NSAppearance(named: .aqua)))
        func key(
            _ palette: AgentGlobePalette, _ radius: Double = 350, visited: Set<String> = ["JP"]
        ) -> AgentGlobeMap.Key {
            AgentGlobeMap.Key(visited: visited, palette: palette, radius: radius, scale: 2)
        }
        XCTAssertEqual(key(palette), key(palette, 352), "a window dragged by a point")
        XCTAssertNotEqual(key(palette), key(palette, 500))
        XCTAssertNotEqual(key(palette), key(palette, visited: ["JP", "US"]))
        XCTAssertNotEqual(key(palette), key(light))
        XCTAssertLessThanOrEqual(key(palette, 5_000).faceSize, 1_536, "memory stays bounded")
    }

    func testThirtyFramesASecondOnlyOnTheGraphicsChip() {
        XCTAssertEqual(AgentGlobeFrameRate.defaultValue.rawValue, 30)
        // What someone chose before is still a choice.
        for raw in [3, 5, 15] { XCTAssertNotNil(AgentGlobeFrameRate(rawValue: raw)) }
        func interval(_ rate: Int, _ onGPU: Bool) -> Double {
            AgentGlobeFrameRate.interval(framesPerSecond: rate, onGPU: onGPU)
        }
        XCTAssertEqual(interval(30, true), 1.0 / 30, accuracy: 1e-9)
        XCTAssertEqual(interval(30, false), 1.0 / 5, accuracy: 1e-9)
        XCTAssertEqual(interval(15, false), 1.0 / 5, accuracy: 1e-9)
        XCTAssertEqual(interval(3, false), 1.0 / 3, accuracy: 1e-9)
    }
}
