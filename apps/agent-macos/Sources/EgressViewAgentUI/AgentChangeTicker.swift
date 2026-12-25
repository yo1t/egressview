import AppKit
import EgressViewAgentCore
import SwiftUI

/// "What changed" on the Insights tab as one line that moves like an old stock
/// board. It stops under the pointer, and a click lists everything at once, so
/// nothing has to be waited for.
public struct AgentChangeTicker: View {
    let summary: String
    let movements: [AgentLocalInsightMovement]
    /// Without earlier records every item would look new.
    let comparesPrevious: Bool
    @State private var showsAll = false
    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(summary: String, movements: [AgentLocalInsightMovement], comparesPrevious: Bool) {
        self.summary = summary
        self.movements = movements
        self.comparesPrevious = comparesPrevious
    }

    public var body: some View {
        HStack(spacing: 14) {
            Label(L("What changed"), systemImage: "arrow.left.arrow.right").font(.headline).fixedSize()
            Button { showsAll = true } label: {
                AgentMarquee(isMoving: !reduceMotion && !isHovered && !showsAll, content: line)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { isHovered = $0 }
            .help(L("Click to see all of it at once."))
            .agentCopyMenu { summary }
            .accessibilityLabel(L("What changed"))
            .accessibilityValue(summary)
            .popover(isPresented: $showsAll, arrowEdge: .bottom) { AgentChangeList(
                summary: summary, movements: movements, comparesPrevious: comparesPrevious
            ) }
        }
    }

    /// What passes by. Fixed size: the marquee measures it.
    var line: some View {
        HStack(spacing: 28) {
            Text(verbatim: summary)
            ForEach(AgentLocalInsightMovement.Kind.allCases, id: \.self) { kind in
                let items = movements.filter { $0.kind == kind }
                if !items.isEmpty {
                    Text(Self.title(kind)).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    ForEach(items) { item in
                        HStack(spacing: 7) {
                            Text(verbatim: Self.name(item)).fontWeight(.medium)
                            Text(verbatim: item.connections.formatted()).monospacedDigit()
                            AgentMovementMark(item: item, comparesPrevious: comparesPrevious)
                        }
                    }
                }
            }
        }
        .font(.callout)
        .lineLimit(1)
        .fixedSize()
    }

    static func title(_ kind: AgentLocalInsightMovement.Kind) -> String {
        switch kind {
        case .application: return L("Top applications")
        case .destination: return L("Top destinations")
        }
    }

    static func name(_ item: AgentLocalInsightMovement) -> String {
        item.name == "unknown" ? L("Unknown") : item.name
    }
}

/// Up or down against the previous period. One colour for both: more is not
/// worse here, and less is not better.
struct AgentMovementMark: View {
    let item: AgentLocalInsightMovement
    let comparesPrevious: Bool

    var body: some View {
        if comparesPrevious {
            Text(verbatim: Self.text(item)).monospacedDigit()
                .foregroundStyle(item.percent == 0 ? Color.secondary : .cyan)
        }
    }

    static func text(_ item: AgentLocalInsightMovement) -> String {
        guard let percent = item.percent else { return L("none before") }
        if percent == 0 { return "±0%" }
        return (percent > 0 ? "▲" : "▼") + abs(percent).formatted() + "%"
    }
}

/// Everything the line shows, standing still.
struct AgentChangeList: View {
    let summary: String
    let movements: [AgentLocalInsightMovement]
    let comparesPrevious: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(verbatim: summary).font(.callout.weight(.semibold))
            HStack(alignment: .top, spacing: 28) {
                ForEach(AgentLocalInsightMovement.Kind.allCases, id: \.self) { kind in
                    let items = movements.filter { $0.kind == kind }
                    if !items.isEmpty { column(kind, items) }
                }
            }
            if comparesPrevious {
                note(L("The number is connections in this period; ▲ and ▼ compare it with the previous period."))
            }
            note(L("These are counts, not a security verdict or an explanation of cause."))
        }
        .padding(16)
        .frame(width: 620, alignment: .leading)
    }

    private func column(_ kind: AgentLocalInsightMovement.Kind, _ items: [AgentLocalInsightMovement]) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(AgentChangeTicker.title(kind)).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(items) { item in
                HStack(spacing: 8) {
                    Text(verbatim: AgentChangeTicker.name(item)).lineLimit(1).truncationMode(.middle)
                        .textSelection(.enabled)
                    Spacer(minLength: 8)
                    Text(verbatim: item.connections.formatted()).monospacedDigit()
                    AgentMovementMark(item: item, comparesPrevious: comparesPrevious)
                        .frame(minWidth: 84, alignment: .trailing)
                }
            }
        }
        .font(.callout)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}

/// Moves its content from right to left without end. Content that fits stands
/// still. Drawn by Core Animation, which costs this process nothing while it
/// runs; a SwiftUI animation would lay the line out again for every frame.
struct AgentMarquee<Content: View>: NSViewRepresentable {
    let isMoving: Bool
    let content: Content

    func makeNSView(context: Context) -> AgentMarqueeView {
        AgentMarqueeView(first: NSHostingView(rootView: AnyView(content)), second: NSHostingView(rootView: AnyView(content)))
    }

    func updateNSView(_ view: AgentMarqueeView, context: Context) {
        view.show(AnyView(content))
        view.isMoving = isMoving
    }
}

final class AgentMarqueeView: NSView {
    static let pointsPerSecond: CGFloat = 45
    static let gap: CGFloat = 60

    private let first: NSHostingView<AnyView>
    private let second: NSHostingView<AnyView>
    let track = NSView()
    private var lineWidth: CGFloat = 0

    init(first: NSHostingView<AnyView>, second: NSHostingView<AnyView>) {
        self.first = first
        self.second = second
        super.init(frame: .zero)
        wantsLayer = true
        layer?.masksToBounds = true
        track.wantsLayer = true
        track.addSubview(first)
        track.addSubview(second)
        addSubview(track)
        setAccessibilityChildren([])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    var isMoving = false { didSet { if isMoving != oldValue { isMoving ? resume() : pause() } } }

    /// How far one round goes, or nil when the line fits and stands still.
    static func travel(line: CGFloat, width: CGFloat) -> CGFloat? {
        line > width && width > 0 ? line + gap : nil
    }

    func show(_ content: AnyView) {
        first.rootView = content
        second.rootView = content
        invalidateIntrinsicContentSize()
        needsLayout = true
    }

    override var intrinsicContentSize: NSSize {
        NSSize(width: NSView.noIntrinsicMetric, height: ceil(first.fittingSize.height))
    }

    /// The button around it takes the click, wherever the line has moved to.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        let size = first.fittingSize
        let travel = Self.travel(line: size.width, width: bounds.width)
        let y = (bounds.height - size.height) / 2
        track.frame = NSRect(x: 0, y: 0, width: size.width * 2 + Self.gap, height: bounds.height)
        first.frame = NSRect(x: 0, y: y, width: size.width, height: size.height)
        second.frame = NSRect(x: size.width + Self.gap, y: y, width: size.width, height: size.height)
        second.isHidden = travel == nil
        let changed = size.width != lineWidth || (travel == nil) != (track.layer?.animation(forKey: "ticker") == nil)
        lineWidth = size.width
        if changed { restart() }
    }

    // An animation does not survive its layer leaving the window.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        restart()
    }

    private func restart() {
        guard let layer = track.layer else { return }
        // New numbers change the width; go on from where the line was.
        let passed = -(layer.presentation()?.value(forKeyPath: "transform.translation.x") as? CGFloat ?? 0)
        layer.removeAnimation(forKey: "ticker")
        layer.speed = 1
        layer.timeOffset = 0
        layer.beginTime = 0
        guard window != nil, let travel = Self.travel(line: lineWidth, width: bounds.width) else { return }
        let move = CABasicAnimation(keyPath: "transform.translation.x")
        move.fromValue = 0
        move.toValue = -travel
        move.duration = CFTimeInterval(travel / Self.pointsPerSecond)
        move.timeOffset = CFTimeInterval(min(max(passed, 0), travel) / Self.pointsPerSecond)
        move.repeatCount = .infinity
        move.isRemovedOnCompletion = false
        layer.add(move, forKey: "ticker")
        if !isMoving { pause() }
    }

    private func pause() {
        guard let layer = track.layer, layer.speed != 0 else { return }
        let now = layer.convertTime(CACurrentMediaTime(), from: nil)
        layer.speed = 0
        layer.timeOffset = now
    }

    private func resume() {
        guard let layer = track.layer, layer.speed == 0 else { return }
        let stopped = layer.timeOffset
        layer.speed = 1
        layer.timeOffset = 0
        layer.beginTime = 0
        layer.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) - stopped
    }
}
