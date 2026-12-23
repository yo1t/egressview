import SwiftUI

/// Cards side by side, as many as the width has room for, filling each row.
/// Cards in a row share the height of the tallest, which `LazyVGrid` does not
/// do: there a card keeps its own height and the row's lower edge is ragged.
struct AgentCardGrid: Layout {
    var minimumCardWidth: CGFloat = 190
    var spacing: CGFloat = 10

    static func columns(width: CGFloat, minimum: CGFloat, spacing: CGFloat) -> Int {
        guard width.isFinite, width > minimum else { return 1 }
        return max(1, Int((width + spacing) / (minimum + spacing)))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = Self.width(proposal, minimum: minimumCardWidth)
        let heights = rows(width: width, subviews: subviews).heights
        return CGSize(width: width, height: heights.reduce(0, +) + spacing * CGFloat(max(0, heights.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let (columns, card, heights) = rows(width: bounds.width, subviews: subviews)
        var y = bounds.minY
        for (row, height) in heights.enumerated() {
            for column in 0..<columns {
                let index = row * columns + column
                guard index < subviews.count else { break }
                subviews[index].place(
                    at: CGPoint(x: bounds.minX + CGFloat(column) * (card + spacing), y: y),
                    proposal: ProposedViewSize(width: card, height: height)
                )
            }
            y += height + spacing
        }
    }

    private static func width(_ proposal: ProposedViewSize, minimum: CGFloat) -> CGFloat {
        guard let width = proposal.width, width.isFinite else { return minimum }
        return width
    }

    private func rows(width: CGFloat, subviews: Subviews) -> (columns: Int, card: CGFloat, heights: [CGFloat]) {
        let columns = Self.columns(width: width, minimum: minimumCardWidth, spacing: spacing)
        let card = max(0, (width - spacing * CGFloat(columns - 1)) / CGFloat(columns))
        let heights = stride(from: 0, to: subviews.count, by: columns).map { start in
            subviews[start..<min(start + columns, subviews.count)]
                .map { $0.sizeThatFits(ProposedViewSize(width: card, height: nil)).height }
                .max() ?? 0
        }
        return (columns, card, heights)
    }
}
