import EgressViewAgentCore
import SwiftUI

/// The sentence of an answer that led to a page or to the log, and what the
/// record behind it said when the question was asked (P3-219).
public struct AgentAIQuote: Equatable, Sendable {
    public let text: String
    public let askedAt: Date
    public let evidence: AgentAIEvidence
    /// The exchange to go back to.
    public let requestID: UUID

    public init(text: String, askedAt: Date, evidence: AgentAIEvidence, requestID: UUID) {
        self.text = text
        self.askedAt = askedAt
        self.evidence = evidence
        self.requestID = requestID
    }
}

/// An answer with the records it is based on beside each sentence.
///
/// The figures on the right are this Mac's own. Whether they support the
/// sentence is left to the reader: models name an existing entry for a
/// sentence about another one, so nothing here says "confirmed".
public struct AgentAIAnswerView: View {
    let evidence: AgentAIAnswerEvidence
    let open: (AgentAIEvidence, String) -> Void

    public init(evidence: AgentAIAnswerEvidence, open: @escaping (AgentAIEvidence, String) -> Void) {
        self.evidence = evidence
        self.open = open
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            AgentAnswerColumns {
                caption(L("What the AI says"))
                caption(L("The records behind it (this Mac's own figures)"))
            }
            .accessibilityHidden(true)
            ForEach(Array(evidence.statements.enumerated()), id: \.offset) { _, statement in
                Divider()
                AgentAnswerColumns {
                    sentence(statement)
                    records(statement)
                }
            }
            Divider()
            caption(L("The figures on the right are this Mac's records from when you asked. Open them to check whether what the AI says is right."))
        }
    }

    private func sentence(_ statement: AgentAIAnswerEvidence.Statement) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if statement.isBullet { Text(verbatim: "•").foregroundStyle(.secondary).accessibilityHidden(true) }
            Text(AgentInlineFormat.attributed(statement.text))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func records(_ statement: AgentAIAnswerEvidence.Statement) -> some View {
        let items = evidence.items(for: statement)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(0..<((items.count + 1) / 2), id: \.self) { row in
                let pair = Array(items[(row * 2)..<min(row * 2 + 2, items.count)])
                // Two beside each other where there is room, and one alone
                // takes the whole width.
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: 8) { ForEach(pair) { card($0, statement).frame(minWidth: 300) } }
                    VStack(spacing: 8) { ForEach(pair) { card($0, statement) } }
                }
            }
            if statement.namesUnknown {
                Label(L("The AI named something that was not in what it was given, so this cannot be checked."),
                      systemImage: "exclamationmark.triangle")
                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            } else if items.isEmpty {
                Label(L("The AI did not say what this is based on, so there is nothing to open."), systemImage: "minus.circle")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func card(_ item: AgentAIEvidence, _ statement: AgentAIAnswerEvidence.Statement) -> some View {
        if let action = AgentAIEvidenceText.action(item) {
            Button { open(item, statement.text) } label: { AgentAIEvidenceCard(item: item, action: action) }
                .buttonStyle(.plain)
                .accessibilityHint(action)
        } else {
            AgentAIEvidenceCard(item: item, action: nil)
        }
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct AgentAIEvidenceCard: View {
    let item: AgentAIEvidence
    let action: String?
    @State private var isHovered = false

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: AgentAIEvidenceText.symbol(item)).foregroundStyle(.tint).frame(width: 18)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                let title = AgentAIEvidenceText.title(item)
                Text(verbatim: title).font(.callout.weight(.semibold)).lineLimit(1).truncationMode(.middle).help(title)
                Text(verbatim: AgentAIEvidenceText.figure(item)).font(.callout).monospacedDigit()
                    .fixedSize(horizontal: false, vertical: true)
                // A line each: on one, the amount broke away from its label.
                ForEach(AgentAIEvidenceText.notes(item), id: \.self) { note in
                    Text(verbatim: note).font(.caption).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .multilineTextAlignment(.leading)
            Spacer(minLength: 6)
            if let action {
                HStack(spacing: 4) {
                    Text(action)
                    Image(systemName: "chevron.right").accessibilityHidden(true)
                }
                .font(.caption.weight(.medium)).foregroundStyle(.tint).fixedSize()
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(isHovered && action != nil ? 0.24 : 0.14), in: RoundedRectangle(cornerRadius: 9))
        .contentShape(RoundedRectangle(cornerRadius: 9))
        .onHover { isHovered = $0 }
        .agentCopyMenu {
            AgentClipboard.lines(
                [AgentAIEvidenceText.title(item), AgentAIEvidenceText.figure(item)] + AgentAIEvidenceText.notes(item)
            )
        }
        .accessibilityElement(children: .combine)
    }
}

/// The sentence and its records, side by side. The records get more of a wide
/// window, where two of them fit beside each other.
struct AgentAnswerColumns: Layout {
    var spacing: CGFloat = 18

    static func recordsWidth(_ width: CGFloat) -> CGFloat {
        let share: CGFloat = width >= 1_300 ? 0.56 : 0.42
        return (width * share).rounded()
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? 900
        let height = zip(subviews, widths(width)).map { $0.sizeThatFits(ProposedViewSize(width: $1, height: nil)).height }.max()
        return CGSize(width: width, height: height ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        for (view, width) in zip(subviews, widths(bounds.width)) {
            view.place(at: CGPoint(x: x, y: bounds.minY), proposal: ProposedViewSize(width: width, height: nil))
            x += width + spacing
        }
    }

    private func widths(_ width: CGFloat) -> [CGFloat] {
        let records = Self.recordsWidth(width)
        return [max(0, width - records - spacing), records]
    }
}

/// What a record says, in words. The same for its card and for the strip
/// above what it opens.
enum AgentAIEvidenceText {
    static func symbol(_ item: AgentAIEvidence) -> String {
        switch item.kind {
        case .total: return "sum"
        case .application: return "macwindow"
        case .destination: return "network"
        case .candidate: return item.candidate.map { AgentCandidateDetailPage.symbol($0.kind) } ?? "magnifyingglass"
        case .unusualHour: return "clock"
        case .honeypot: return "scope"
        case .threat: return "exclamationmark.shield"
        }
    }

    static func title(_ item: AgentAIEvidence) -> String {
        switch item.kind {
        case .total: return L("This Mac as a whole")
        case .application, .unusualHour: return item.application ?? L("Applications without a name")
        case .destination, .honeypot: return item.destination ?? "—"
        case .candidate, .threat:
            guard let application = item.application else { return L("This Mac as a whole") }
            return item.destination.map { "\(application) → \($0)" } ?? application
        }
    }

    static func figure(_ item: AgentAIEvidence) -> String {
        switch item.kind {
        case .total, .application, .destination, .threat:
            let count = L("%@ connections", (item.connections ?? 0).formatted())
            return item.previousConnections.map { L("%1$@ (%2$@ in the period before)", count, $0.formatted()) } ?? count
        case .unusualHour:
            return L("Sent and received: %@", amount(item))
        case .candidate:
            let sent = L("Sent %@", amount(item))
            guard let candidate = item.candidate else { return sent }
            guard let usual = candidate.usualBytesOut else { return L("%@ (first seen together)", sent) }
            return candidate.kind == .unusualHour
                ? L("%1$@ (up to %2$@ in a usual hour)", sent, AgentDailyChangesView.size(usual))
                : L("%1$@ (usually up to %2$@)", sent, AgentDailyChangesView.size(usual))
        case .honeypot:
            return L("Tried port %@", (item.ports ?? []).map(String.init).joined(separator: ", "))
        }
    }

    static func notes(_ item: AgentAIEvidence) -> [String] {
        switch item.kind {
        case .threat:
            return [threat(item), L("Sent and received: %@", amount(item)), when(item)]
        case .total, .application, .destination:
            return [L("Sent and received: %@", amount(item)), when(item)]
        case .candidate, .unusualHour:
            return [when(item)]
        case .honeypot:
            // One moment, not a stretch.
            return [item.periods.first?.start.agentText(date: .abbreviated, time: .shortened) ?? ""]
        }
    }

    /// An everyday service that once hosted something harmful is listed with
    /// low confidence; without saying so it reads as a danger.
    private static func threat(_ item: AgentAIEvidence) -> String {
        switch item.threatConfidence.flatMap(ThreatIndicator.Confidence.init(rawValue:)) {
        case .low: return L("On a threat list (low confidence)")
        case .high: return L("On a threat list (high confidence)")
        case nil: return L("On a threat list")
        }
    }

    static func when(_ item: AgentAIEvidence) -> String {
        guard let first = item.periods.first, let last = item.periods.last else { return "" }
        guard item.periods.count > 1 else { return AgentOutboundCandidateDetail.spanText(first.start, first.end) }
        // Separate hours of one day; the stretch between them was not counted.
        return (Calendar.current.isDate(first.start, inSameDayAs: last.start)
                ? first.start.agentText(date: .abbreviated, time: .omitted) + " "
                    + item.periods.map { AgentDailyChangesView.hours($0.start, $0.end) }.joined(separator: " · ")
                : item.periods.map { AgentOutboundCandidateDetail.spanText($0.start, $0.end) }.joined(separator: " · "))
    }

    /// Nil when there is nothing to open.
    static func action(_ item: AgentAIEvidence) -> String? {
        switch item.kind {
        case .candidate: return item.candidate == nil ? nil : L("Look closer")
        case .honeypot: return L("See the attempts")
        case .total, .application, .destination, .unusualHour, .threat: return item.opensLog ? L("Connection log") : nil
        }
    }

    private static func amount(_ item: AgentAIEvidence) -> String {
        AgentDailyChangesView.amount(item.bytes ?? 0, unmeasured: item.connectionsWithoutBytes)
    }

    /// The figure to hold against what can be read now. Bytes where the
    /// record is about an amount, connections where it is about a count.
    static func then(_ item: AgentAIEvidence) -> String {
        item.connections.map { L("%@ connections", $0.formatted()) } ?? amount(item)
    }

    static func now(_ item: AgentAIEvidence, _ found: AgentAIEvidenceConnections) -> String {
        item.connections != nil ? L("%@ connections", found.connections.formatted()) : AgentDailyChangesView.size(found.bytes)
    }

    static func isLess(_ item: AgentAIEvidence, _ found: AgentAIEvidenceConnections) -> Bool {
        item.connections.map { found.connections < $0 } ?? (found.bytes < item.bytes ?? 0)
    }

    /// Why the two figures differ, when they do.
    static func difference(_ item: AgentAIEvidence, _ found: AgentAIEvidenceConnections) -> (text: String, warns: Bool)? {
        if isLess(item, found), found.isPartial(for: item) {
            guard let kept = found.keptFrom, kept < item.periods.map(\.end).max() ?? .distantPast else {
                return (L("The connections of this time are no longer kept one by one, so none can be listed. The figure from when you asked was right for that moment."), true)
            }
            return (L("Connections before %@ are no longer kept one by one, so the figures do not match.",
                      kept.agentText(date: .abbreviated, time: .shortened)), true)
        }
        guard then(item) != now(item, found) else { return nil }
        return (L("The figures can differ a little: a connection is listed at the time it was last seen, and a long one can have moved out of this period."), false)
    }
}

/// Above what a record opened: the sentence that led here, and its figure
/// then and now.
public struct AgentAIQuoteBar: View {
    let quote: AgentAIQuote
    let now: String?
    let warns: Bool

    public init(quote: AgentAIQuote, now: String?, warns: Bool = false) {
        self.quote = quote
        self.now = now
        self.warns = warns
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 16) {
            Image(systemName: "text.bubble").foregroundStyle(.tint).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                caption(L("What the AI says (%@)", quote.askedAt.agentText(date: .abbreviated, time: .shortened)))
                Text(AgentInlineFormat.attributed(quote.text)).font(.callout)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            figure(L("When you asked"), AgentAIEvidenceText.then(quote.evidence), warns: false)
            figure(L("What can be read now"), now ?? "…", warns: warns)
        }
        .padding(12)
        .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
    }

    private func figure(_ title: String, _ value: String, warns: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            caption(title)
            HStack(spacing: 4) {
                if warns {
                    Image(systemName: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange)
                        .accessibilityHidden(true)
                }
                Text(verbatim: value).font(.callout.weight(.semibold)).monospacedDigit()
            }
        }
        .fixedSize()
        .accessibilityElement(children: .combine)
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary)
    }
}

/// The head of the connection log while it shows one record of an answer.
public struct AgentAIEvidenceLogHeader: View {
    let quote: AgentAIQuote
    let found: AgentAIEvidenceConnections?
    let back: () -> Void
    let showAll: () -> Void

    public init(
        quote: AgentAIQuote, found: AgentAIEvidenceConnections?, back: @escaping () -> Void, showAll: @escaping () -> Void
    ) {
        self.quote = quote
        self.found = found
        self.back = back
        self.showAll = showAll
    }

    public var body: some View {
        let item = quote.evidence
        let difference = found.flatMap { AgentAIEvidenceText.difference(item, $0) }
        VStack(alignment: .leading, spacing: 10) {
            Button(action: back) { Label(L("Back to the AI answer"), systemImage: "chevron.left") }
            AgentAIQuoteBar(
                quote: quote, now: found.map { AgentAIEvidenceText.now(item, $0) }, warns: difference?.warns == true
            )
            HStack(spacing: 8) {
                chip(L("Period"), AgentAIEvidenceText.when(item))
                if let application = item.application { chip(L("Application"), application) }
                if let destination = item.destination { chip(L("Destination"), destination) }
                Spacer(minLength: 8)
                Button(L("Show the whole log"), action: showAll).buttonStyle(.link).font(.caption)
            }
            if let difference {
                Label(difference.text, systemImage: difference.warns ? "exclamationmark.triangle" : "info.circle")
                    .font(.caption).foregroundStyle(difference.warns ? Color.orange : Color.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func chip(_ title: String, _ value: String) -> some View {
        HStack(spacing: 6) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(verbatim: value).font(.callout).lineLimit(1).truncationMode(.middle).help(value)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(Color.secondary.opacity(0.16), in: Capsule())
        .accessibilityElement(children: .combine)
    }
}
