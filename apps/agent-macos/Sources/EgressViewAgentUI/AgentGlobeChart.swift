import AppKit
import EgressViewAgentCore
import SwiftUI

// Where the traffic went, drawn on a turning globe.
//
// The drawing is an NSView rather than a SwiftUI Canvas: a Canvas produces
// nothing for VoiceOver to land on, and the rotation cannot live in @State
// because SwiftUI may discard a state change made during rendering -- and did.

public struct AgentGlobeChart: View {
    public let model: GlobeModel
    public let atlas: WorldAtlas?

    /// What to do when the reader asks for the map full size.
    ///
    /// Supplied by the app rather than decided here: this is a chart in a
    /// package, and it has no window to grow (P3-109). Absent, the button is
    /// not offered -- an expand control that does nothing is worse than none.
    var onExpandCountries: (() -> Void)?

    public init(
        model: GlobeModel,
        atlas: WorldAtlas?,
        isOnScreen: Bool,
        onExpandCountries: (() -> Void)? = nil
    ) {
        self.model = model
        self.atlas = atlas
        self.isOnScreen = isOnScreen
        self.onExpandCountries = onExpandCountries
    }

    /// How fast the globe turns, if it turns at all.
    ///
    /// A still globe hides half the destinations behind it with no sign that
    /// they are there, so it turns by default. But rotation also makes a place
    /// hard to read while it moves, so it can be stopped and slowed.
    enum SpinSpeed: String, CaseIterable, Identifiable {
        case slow, normal, fast
        var id: String { rawValue }

        /// Degrees of longitude per second.
        var degreesPerSecond: Double {
            switch self {
            case .slow: return 2
            case .normal: return 6
            case .fast: return 16
            }
        }

        public var title: String {
            switch self {
            case .slow: return L("Slow")
            case .normal: return L("Normal")
            case .fast: return L("Fast")
            }
        }
    }

    @State private var speed: SpinSpeed = .normal
    @State private var isRunning = true
    @State private var countryView: AgentCountryView = .globe
    @AppStorage(AgentGlobeFrameRate.defaultsKey)
    private var frameRateRaw = AgentGlobeFrameRate.defaultValue.rawValue
    @AppStorage(HomeLocation.defaultsKey)
    private var homeCountry = ""

    private var home: HomeLocation.Resolved? {
        HomeLocation.resolve(chosen: homeCountry, atlas: atlas)
    }

    /// Whether the globe should be turning at all.
    ///
    /// A globe nobody can see does not need to turn. Spinning behind another
    /// window or in a hidden tab cost the same CPU as spinning in front of the
    /// user, which is a bad trade at any frame rate.
    ///
    /// `controlActiveState` alone did not carry that intent. It reports whether
    /// the **application** is active, not whether this window is on screen, so
    /// closing the window left the globe turning at fifteen frames a second
    /// behind nothing at all. The view is never torn down -- the hosting
    /// controller is held for the life of the app -- so nothing else stopped
    /// it either, and each frame re-lays out this whole subtree.
    @Environment(\.controlActiveState) private var controlActiveState

    /// Whether the window is on screen and this globe's tab is the one showing.
    public let isOnScreen: Bool

    private var isAnimating: Bool {
        isOnScreen && isRunning && controlActiveState != .inactive
    }

    private var frameRate: AgentGlobeFrameRate {
        AgentGlobeFrameRate(rawValue: frameRateRaw) ?? .defaultValue
    }

    private var spinButton: some View {
        Button {
            isRunning.toggle()
        } label: {
            Label(
                isRunning ? L("Stop") : L("Rotate"),
                systemImage: isRunning ? "pause.fill" : "play.fill"
            )
        }
        .help(isRunning
              ? L("Stop the globe where it is")
              : L("Turn the globe so the far side comes round"))
    }

    private var speedPicker: some View {
        Picker(L("Speed"), selection: Binding(
            get: { speed },
            set: { speed = $0 }
        )) {
            ForEach(SpinSpeed.allCases) { value in
                Text(value.title).tag(value)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .disabled(!isRunning)
    }

    /// Stop/rotate, and the speed, in whatever fits.
    ///
    /// These used to be one fixed-width row overlaid on the globe. The card is
    /// sized from the window, so on a narrow window the row was wider than the
    /// card and ran off its leading edge -- the Stop button sat outside the
    /// card, cut by the window (seen 2026-09-13, P3-109). A control that
    /// leaves its card is worse than a control that is not offered: the first
    /// looks like a broken window, the second looks like a small one.
    ///
    /// So the speed loses width first, then goes, and the button that stops a
    /// moving globe is the last thing standing.
    private var spinControls: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                spinButton
                speedPicker.frame(width: 170)
            }
            HStack(spacing: 8) {
                spinButton
                speedPicker.frame(width: 116)
            }
            spinButton
        }
        .font(.caption)
        .controlSize(.small)
    }

    /// What the marks and the lines mean: on one line where it fits.
    private var legend: some View {
        let size = Text(model.metric == .bytes
                        ? L("Mark size is data volume")
                        : L("Mark size is the number of connections"))
        let lines = Text(L("Brighter lines: the last hour"))
        return Group {
            if countryView == .globe, model.marksRecent, home != nil {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) { size; lines }
                    VStack(alignment: .leading, spacing: 1) { size; lines }
                }
            } else {
                size.minimumScaleFactor(0.90).allowsTightening(true)
            }
        }
        .lineLimit(1)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                AgentGlobeHeader(countryView: $countryView)
                legend
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if countryView == .globe {
                if let unavailable = model.unavailable {
                    AgentEmptyChartNote(text: message(for: unavailable))
                } else {
                    AgentGlobeNativeView(
                        model: model,
                        atlas: atlas,
                        home: home,
                        degreesPerSecond: speed.degreesPerSecond,
                        framesPerSecond: frameRate.rawValue,
                        isRotating: isRunning,
                        isAnimating: isAnimating
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .overlay(alignment: .top) {
                        if home == nil {
                            Text(L("macOS does not say which country this Mac is in, so no lines are drawn. Choose one in Settings > General."))
                                .font(.callout)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .padding(8)
                                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
                                .padding(8)
                        }
                    }
                    .overlay(alignment: .bottomTrailing) {
                        // Overlaid rather than stacked below: the globe is drawn
                        // from the smaller side of its box, so every point of
                        // height the controls took came straight off the sphere.
                        //
                        // The native view redraws independently, but fixed sizing
                        // also keeps these controls stable while the card resizes.
                        spinControls
                            .padding(8)
                            .background(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .fill(Color(nsColor: .controlBackgroundColor).opacity(0.45))
                            )
                            .overlay {
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .strokeBorder(Color.primary.opacity(0.10), lineWidth: 1)
                            }
                            .padding(6)
                    }
                    .accessibilityElement()
                    // Measured 2026-09-03: without this the globe is AXUnknown,
                    // while the sankey and the timeline are AXImage. The three
                    // are the same kind of thing and were read as two.
                    .accessibilityAddTraits(.isImage)
                    .accessibilityLabel(summary)
                }
                if !model.visitedCountryCodes.isEmpty {
                    Button {
                        countryView = .destinations
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "paintbrush.pointed")
                            Text(L("%lld countries are shaded from all-time local history.",
                                   model.visitedCountryCount))
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .font(.caption)
                    .foregroundStyle(.teal)
                    .help(L("Show destination countries"))
                }
            } else {
                if let onExpandCountries {
                    Button(action: onExpandCountries) {
                        Label(L("Expand"), systemImage: "arrow.up.left.and.arrow.down.right")
                    }
                    .controlSize(.small)
                    .help(L("Show the world map and every country at full size"))
                }
                AgentCountryHistoryList(rows: model.countryHistory)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .agentSection()
    }

    private func message(for reason: GlobeUnavailableReason) -> String {
        switch reason {
        case .noLocationData:
            return L("No location data yet. Connect to a Hub, or enable direct lookups in settings.")
        case .noTrafficInPeriod:
            return L("No connections in this period.")
        }
    }

    private var summary: String {
        guard let busiest = model.points.last else {
            return L("No connections in this period. %lld countries are retained in local history.",
                     model.visitedCountryCount)
        }
        let place = busiest.city ?? busiest.countryCode ?? L("an unnamed place")
        let whole = L("%1$lld places, %2$lld%% of traffic placed. The busiest is %3$@. %4$lld countries are retained in local history.",
                      model.points.count, Int((model.placedShare * 100).rounded()), place,
                      model.visitedCountryCount)
        guard model.marksRecent else { return whole }
        return whole + " " + L("%lld places were reached in the last hour.", model.recentCount)
    }

}

enum AgentCountryView: String, CaseIterable, Identifiable {
    case globe
    case destinations

    var id: String { rawValue }

    var title: String {
        switch self {
        case .globe: return L("Globe")
        case .destinations: return L("Countries")
        }
    }
}

/// The card's title, and the switch between the globe and the list.
///
/// "Destination countries" was wider than the switch and ran out over the
/// card's edge. The title already says what the countries are, so one word is
/// enough beside it. Where the title would have to be cut to keep both on one
/// line, the switch goes under it.
struct AgentGlobeHeader: View {
    @Binding var countryView: AgentCountryView

    private var title: some View {
        Text(L("Where the traffic went"))
            .font(.title3.weight(.semibold))
            .lineLimit(1)
            .allowsTightening(true)
    }

    private var viewPicker: some View {
        Picker(L("Country view"), selection: $countryView) {
            ForEach(AgentCountryView.allCases) { view in
                Text(view.title).tag(view)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        // What the Japanese words need, the longer of the two languages, on
        // macOS before 26 too, which draws them a little wider.
        .frame(width: 180)
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: 12) {
                title
                Spacer(minLength: 8)
                viewPicker
            }
            VStack(alignment: .leading, spacing: 6) {
                title.minimumScaleFactor(0.75)
                viewPicker
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct AgentGlobeNativeView: NSViewRepresentable {
    let model: GlobeModel
    let atlas: WorldAtlas?
    let home: HomeLocation.Resolved?
    let degreesPerSecond: Double
    let framesPerSecond: Int
    let isRotating: Bool
    let isAnimating: Bool

    public func makeNSView(context: Context) -> AgentGlobeDrawingView {
        AgentGlobeDrawingView()
    }

    public func updateNSView(_ view: AgentGlobeDrawingView, context: Context) {
        view.configure(
            model: model,
            atlas: atlas,
            home: home,
            degreesPerSecond: degreesPerSecond,
            framesPerSecond: framesPerSecond,
            isRotating: isRotating,
            isAnimating: isAnimating
        )
    }
}

private final class AgentGlobeDrawingView: NSView {
    private var model: GlobeModel?
    private var atlas: WorldAtlas?
    /// Nil when neither the person nor macOS has said which country this is.
    /// Then no arcs are drawn: an arc from a guessed country is a claim about
    /// where this Mac is that nobody made.
    private var home: HomeLocation.Resolved?
    private var tilt = HomeLocation.preferredTilt(latitude: 0)
    private var baseSpin = 0.0
    private var anchor = Date()
    private var resumeAt = Date.distantPast
    private var degreesPerSecond = 6.0
    private var framesPerSecond = AgentGlobeFrameRate.defaultValue.rawValue
    private var isRotating = true
    private var isAnimating = false
    private var isDragging = false
    private var timer: Timer?

    /// Nil until the first map is ready, and for good where Metal is not
    /// available. `draw(_:)` below draws the globe in the meantime.
    private var pipelines: AgentGlobePipelines?
    private var map: AgentGlobeMap?
    private var scene: AgentGlobeScene?
    private var palette: AgentGlobePalette?
    private var isDrawingMap = false
    private var metalFailed = false
    private var occlusionObserver: NSObjectProtocol?
    private let metalLayer = CAMetalLayer()

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
        // Core Animation may prepare this layer away from the main display
        // pass. The animation clock still runs on the main run loop.
        layer?.drawsAsynchronously = true
        metalLayer.pixelFormat = .bgra8Unorm
        metalLayer.colorspace = CGColorSpace(name: CGColorSpace.sRGB)
        metalLayer.isOpaque = false
        metalLayer.maximumDrawableCount = 2
        metalLayer.isHidden = true
        layer?.addSublayer(metalLayer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        timer?.invalidate()
        if let occlusionObserver { NotificationCenter.default.removeObserver(occlusionObserver) }
    }

    func configure(
        model: GlobeModel,
        atlas: WorldAtlas?,
        home: HomeLocation.Resolved?,
        degreesPerSecond: Double,
        framesPerSecond: Int,
        isRotating: Bool,
        isAnimating: Bool
    ) {
        let homeChanged = self.home != home
        if homeChanged {
            self.home = home
            tilt = HomeLocation.preferredTilt(latitude: home?.latitude ?? 0)
        }
        let contentChanged = self.model != model || homeChanged
        let speedChanged = self.degreesPerSecond != degreesPerSecond
        let rotationChanged = self.isRotating != isRotating
        if speedChanged || rotationChanged { freeze() }
        self.model = model
        self.atlas = atlas
        self.degreesPerSecond = degreesPerSecond
        self.framesPerSecond = framesPerSecond
        self.isRotating = isRotating
        self.isAnimating = isAnimating
        if rotationChanged { anchor = Date() }
        reconcileTimer()
        if contentChanged {
            scene = nil
            prepareMap()
        }
        if contentChanged || speedChanged || rotationChanged || !isAnimating {
            redraw()
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let occlusionObserver { NotificationCenter.default.removeObserver(occlusionObserver) }
        occlusionObserver = window.map { window in
            NotificationCenter.default.addObserver(
                forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.redraw() }
            }
        }
        fitMetalLayer()
        reconcileTimer()
    }

    override func layout() {
        super.layout()
        fitMetalLayer()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        fitMetalLayer()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        palette = nil
        scene = nil
        prepareMap()
        redraw()
    }

    private var scale: CGFloat { window?.backingScaleFactor ?? 2 }

    private func fitMetalLayer() {
        let size = CGSize(width: (bounds.width * scale).rounded(), height: (bounds.height * scale).rounded())
        guard metalLayer.frame != bounds || metalLayer.drawableSize != size
                || metalLayer.contentsScale != scale else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        metalLayer.frame = bounds
        metalLayer.contentsScale = scale
        if size.width > 0, size.height > 0 { metalLayer.drawableSize = size }
        CATransaction.commit()
        scene = nil
        prepareMap()
        redraw()
    }

    /// Draws the map again where it no longer fits, away from the main thread.
    ///
    /// One at a time. What changed meanwhile is looked at when it is done, and
    /// until then the previous map stays on screen.
    private func prepareMap() {
        guard !metalFailed, !isDrawingMap, let model, window != nil else { return }
        let side = min(bounds.width, bounds.height) * scale
        guard side >= 1 else { return }
        let palette = self.palette ?? AgentGlobePalette(appearance: effectiveAppearance)
        self.palette = palette
        let key = AgentGlobeMap.Key(
            visited: model.visitedCountryCodes, palette: palette, radius: side / 2, scale: scale
        )
        guard map?.key != key else { return }
        isDrawingMap = true
        let atlas = atlas
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let pipelines = AgentGlobePipelines.shared
            let drawn = pipelines.flatMap { AgentGlobeMap(key: key, atlas: atlas, pipelines: $0) }
            DispatchQueue.main.async {
                guard let self else { return }
                self.isDrawingMap = false
                guard let pipelines, let drawn else { return self.fallBack() }
                self.pipelines = pipelines
                self.map = drawn
                self.metalLayer.device = pipelines.device
                self.prepareMap()
                self.redraw()
            }
        }
    }

    /// Core Graphics from here on. Slower, but never an empty card.
    private func fallBack() {
        metalFailed = true
        map = nil
        scene = nil
        metalLayer.isHidden = true
        needsDisplay = true
        reconcileTimer()
    }

    private func redraw() {
        guard let pipelines, let map, let model, !metalFailed else {
            needsDisplay = true
            return
        }
        // Asking for a surface to draw on can wait up to a second while the
        // window is covered. It is drawn when the window can be seen again.
        guard let window, window.occlusionState.contains(.visible), bounds.width >= 1, bounds.height >= 1
        else { return }
        let palette = self.palette ?? map.key.palette
        let side = min(bounds.width, bounds.height)
        let scene = self.scene ?? AgentGlobeScene(
            model: model, home: home, palette: palette,
            side: side, scale: scale, device: pipelines.device
        )
        self.scene = scene
        let frame = AgentGlobeFrame(
            map: map, scene: scene, palette: palette,
            centerLatitude: tilt, centerLongitude: (home?.longitude ?? 0) - spin(),
            radius: side * scale / 2 - 1, scale: scale
        )
        autoreleasepool {
            guard let drawable = metalLayer.nextDrawable(),
                  let commands = pipelines.queue.makeCommandBuffer(),
                  frame.encode(into: commands, target: drawable.texture, pipelines: pipelines)
            else { return }
            commands.addCompletedHandler { [weak self] finished in
                guard finished.status == .error else { return }
                DispatchQueue.main.async { self?.fallBack() }
            }
            commands.present(drawable)
            commands.commit()
        }
        if metalLayer.isHidden {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            metalLayer.isHidden = false
            CATransaction.commit()
            // Clears the picture Core Graphics left underneath.
            needsDisplay = true
            reconcileTimer()
        }
    }

    private func reconcileTimer() {
        let shouldRun = isAnimating && window != nil
        if !shouldRun {
            timer?.invalidate()
            timer = nil
            return
        }
        let interval = AgentGlobeFrameRate.interval(framesPerSecond: framesPerSecond, onGPU: !metalLayer.isHidden)
        if let timer, abs(timer.timeInterval - interval) < 0.0001 { return }
        timer?.invalidate()
        let next = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.redraw() }
        }
        timer = next
        RunLoop.main.add(next, forMode: .common)
    }

    private func spin(at date: Date = Date()) -> Double {
        guard isRotating, !isDragging else { return baseSpin }
        let elapsed = date.timeIntervalSince(max(anchor, resumeAt))
        return baseSpin + max(0, elapsed) * degreesPerSecond
    }

    private func freeze(at date: Date = Date()) {
        baseSpin = spin(at: date)
        anchor = date
    }

    override func mouseDown(with event: NSEvent) {
        freeze()
        isDragging = true
    }

    override func mouseDragged(with event: NSEvent) {
        baseSpin += event.deltaX * 0.4
        tilt = max(-80, min(80, tilt + event.deltaY * 0.4))
        redraw()
    }

    override func mouseUp(with event: NSEvent) {
        isDragging = false
        anchor = Date()
        // Let the user inspect the place they turned to before rotation resumes.
        resumeAt = anchor.addingTimeInterval(2.5)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard metalLayer.isHidden, let model, let context = NSGraphicsContext.current?.cgContext else { return }
        AgentGlobeCoreGraphics.draw(
            model: model, atlas: atlas, home: home, tilt: tilt,
            in: context, size: bounds.size, spin: spin()
        )
    }
}

/// The globe without Metal: every line again for each frame.
enum AgentGlobeCoreGraphics {
    static func draw(
        model: GlobeModel,
        atlas: WorldAtlas?,
        home: HomeLocation.Resolved?,
        tilt: Double,
        in context: CGContext,
        size: CGSize,
        spin: Double
    ) {
        let side = min(size.width, size.height)
        let rect = CGRect(
            x: (size.width - side) / 2,
            y: (size.height - side) / 2,
            width: side,
            height: side
        )
        let projection = OrthographicProjection(
            centerLatitude: tilt,
            centerLongitude: (home?.longitude ?? 0) - spin
        )

        context.setFillColor(NSColor.systemBlue.withAlphaComponent(0.10).cgColor)
        context.fillEllipse(in: rect)
        context.setStrokeColor(NSColor.cyan.withAlphaComponent(0.35).cgColor)
        context.setLineWidth(1)
        context.strokeEllipse(in: rect)

        if let atlas {
            let land = CGMutablePath()
            let visitedLand = CGMutablePath()
            for country in atlas.countries {
                let isVisited = country.code.map(model.visitedCountryCodes.contains) ?? false
                for ring in country.rings {
                    var started = false
                    var visitedSegmentOpen = false
                    for point in ring {
                        guard let projected = projection.project(
                            latitude: point.latitude,
                            longitude: point.longitude,
                            in: rect
                        ) else {
                            started = false
                            if visitedSegmentOpen {
                                visitedLand.closeSubpath()
                                visitedSegmentOpen = false
                            }
                            continue
                        }
                        if started {
                            land.addLine(to: projected)
                        } else {
                            land.move(to: projected)
                            started = true
                        }
                        if isVisited {
                            if visitedSegmentOpen {
                                visitedLand.addLine(to: projected)
                            } else {
                                visitedLand.move(to: projected)
                                visitedSegmentOpen = true
                            }
                        }
                    }
                    if visitedSegmentOpen { visitedLand.closeSubpath() }
                }
            }
            context.saveGState()
            context.addEllipse(in: rect)
            context.clip()
            context.addPath(visitedLand)
            context.setFillColor(NSColor.systemTeal.withAlphaComponent(0.26).cgColor)
            context.drawPath(using: .eoFill)
            context.restoreGState()
            context.addPath(land)
            context.setStrokeColor(NSColor.cyan.withAlphaComponent(0.55).cgColor)
            context.setLineWidth(AgentGlobeStyle.landWidth)
            context.strokePath()
        }

        let homePoint = home.flatMap {
            projection.project(latitude: $0.latitude, longitude: $0.longitude, in: rect)
        }

        for point in AgentGlobeStyle.arcOrder(model) {
            guard let home else { break }
            let arc = GreatCircle.path(
                from: home.coordinate,
                to: (latitude: point.latitude, longitude: point.longitude)
            )
            let visible = CGMutablePath()
            let hidden = CGMutablePath()
            var visibleStarted = false
            var hiddenStarted = false
            for step in arc {
                if let projected = projection.project(
                    latitude: step.latitude,
                    longitude: step.longitude,
                    in: rect
                ) {
                    hiddenStarted = false
                    if visibleStarted { visible.addLine(to: projected) } else {
                        visible.move(to: projected)
                        visibleStarted = true
                    }
                } else {
                    visibleStarted = false
                    let edge = projection.projectClamped(
                        latitude: step.latitude,
                        longitude: step.longitude,
                        in: rect
                    )
                    let last = hidden.isEmpty ? edge : hidden.currentPoint
                    let isNear = hypot(edge.x - last.x, edge.y - last.y)
                        <= side / 2 * AgentGlobeStyle.longestHiddenStep
                    if hiddenStarted, isNear { hidden.addLine(to: edge) } else {
                        hidden.move(to: edge)
                        hiddenStarted = true
                    }
                }
            }
            context.addPath(hidden)
            context.setStrokeColor(NSColor.systemOrange.withAlphaComponent(AgentGlobeStyle.hiddenArcOpacity).cgColor)
            context.setLineWidth(AgentGlobeStyle.hiddenArcWidth)
            context.strokePath()
            context.addPath(visible)
            context.setStrokeColor(NSColor.systemOrange.withAlphaComponent(
                AgentGlobeStyle.arcOpacity(isRecent: point.isRecent, in: model)
            ).cgColor)
            context.setLineWidth(AgentGlobeStyle.arcWidth)
            context.strokePath()
        }

        for point in model.points {
            let radius = AgentGlobeStyle.markRadius(weight: point.weight, side: side)
            let front = projection.project(
                latitude: point.latitude,
                longitude: point.longitude,
                in: rect
            )
            let position = front ?? projection.projectClamped(
                latitude: point.latitude,
                longitude: point.longitude,
                in: rect
            )
            let mark = CGRect(
                x: position.x - radius,
                y: position.y - radius,
                width: radius * 2,
                height: radius * 2
            )
            context.setFillColor(
                NSColor.systemOrange.withAlphaComponent(
                    front == nil ? AgentGlobeStyle.hiddenMarkOpacity : AgentGlobeStyle.markOpacity
                ).cgColor
            )
            context.fillEllipse(in: mark)
        }

        if let homePoint {
            let marker = CGRect(x: homePoint.x - 4, y: homePoint.y - 4, width: 8, height: 8)
            context.setFillColor(NSColor.systemYellow.cgColor)
            context.fillEllipse(in: marker)
            context.setStrokeColor(NSColor.systemYellow.withAlphaComponent(0.5).cgColor)
            context.setLineWidth(1)
            context.strokeEllipse(in: marker.insetBy(dx: -3, dy: -3))
        }
    }
}
