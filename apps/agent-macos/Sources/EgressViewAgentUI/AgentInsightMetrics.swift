import EgressViewAgentCore
import SwiftUI

/// The top row of the Insights tab: four counts for the period and, in the
/// width of three of them, the honeypot ports.
public struct AgentInsightMetrics: View {
    /// Nil while there is no history to summarize. The honeypot ports are
    /// watched all the same, so their card stands alone then.
    let context: AgentLocalInsightContext?
    let decoys: AgentDecoyGlance
    let decoysSeen: ([DecoyAttempt]) -> Void
    let muting: AgentMuting?
    @Binding var showsDecoys: Bool

    public init(
        context: AgentLocalInsightContext?, decoys: AgentDecoyGlance, showsDecoys: Binding<Bool>,
        muting: AgentMuting? = nil, decoysSeen: @escaping ([DecoyAttempt]) -> Void
    ) {
        self.context = context
        self.decoys = decoys
        self.decoysSeen = decoysSeen
        self.muting = muting
        _showsDecoys = showsDecoys
    }

    public var body: some View {
        AgentMetricRow {
            if let context {
                count(
                    L("Connections"), current: context.current.connections,
                    previous: context.previous?.connections, symbol: "point.3.connected.trianglepath.dotted"
                )
                count(
                    L("Applications"), current: context.current.applications,
                    previous: context.previous?.applications, symbol: "app.dashed"
                )
                count(
                    L("Destinations"), current: context.current.destinations,
                    previous: context.previous?.destinations, symbol: "network"
                )
                card(
                    L("Measured data"), symbol: "arrow.up.arrow.down",
                    value: ByteCountFormatter.string(
                        fromByteCount: Int64(clamping: context.current.measuredBytes), countStyle: .binary
                    ),
                    note: L("%lld connections not measured", context.current.connectionsWithoutBytes)
                )
            }
            AgentDecoyCard(glance: decoys, isOpen: $showsDecoys, muting: muting, onSeen: decoysSeen)
        }
    }

    private func count(_ title: String, current: Int, previous: Int?, symbol: String) -> some View {
        card(
            title, symbol: symbol, value: current.formatted(),
            note: Self.comparison(current: current, previous: previous),
            noteColor: (previous ?? 0) > 0 && current != previous ? .cyan : .secondary
        )
    }

    private func card(
        _ title: String, symbol: String, value: String, note: String, noteColor: Color = .secondary
    ) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Label(title, systemImage: symbol).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.system(size: 24, weight: .semibold, design: .rounded))
                .lineLimit(1).minimumScaleFactor(0.7)
            Text(note).font(.caption).foregroundStyle(noteColor)
                .lineLimit(1).minimumScaleFactor(0.75)
        }
        .padding(14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    static func comparison(current: Int, previous: Int?) -> String {
        guard let previous else { return L("No previous baseline") }
        guard previous > 0 else {
            return current > 0 ? L("No previous baseline") : L("No change")
        }
        let percent = Int((Double(current - previous) / Double(previous) * 100).rounded())
        if percent == 0 { return L("No change from previous period") }
        return L("%+lld%% vs previous period", percent)
    }
}

/// One row of cards with the height of the tallest. The last is as wide as
/// three of the others with the gaps between them: narrower, the name of the
/// service that was tried is cut off in the narrowest window.
struct AgentMetricRow: Layout {
    var spacing: CGFloat = 12

    static func widths(count: Int, total: CGFloat, spacing: CGFloat) -> [CGFloat] {
        guard count > 1 else { return count == 1 ? [total] : [] }
        let columns = CGFloat(count + 2)
        let unit = max(0, (total - spacing * (columns - 1)) / columns)
        return Array(repeating: unit, count: count - 1) + [unit * 3 + spacing * 2]
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? 1_000
        let height = zip(subviews, Self.widths(count: subviews.count, total: width, spacing: spacing))
            .map { $0.sizeThatFits(ProposedViewSize(width: $1, height: nil)).height }.max() ?? 0
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        for (card, width) in zip(subviews, Self.widths(count: subviews.count, total: bounds.width, spacing: spacing)) {
            card.place(at: CGPoint(x: x, y: bounds.minY), proposal: ProposedViewSize(width: width, height: bounds.height))
            x += width + spacing
        }
    }
}
