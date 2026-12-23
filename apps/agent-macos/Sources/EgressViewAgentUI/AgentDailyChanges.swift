import EgressViewAgentCore
import SwiftUI

/// "What was different today" on the Insights tab (P3-217).
public struct AgentDailyChangesView: View {
    let review: DailyChangeReview
    let judgments: [String: OutboundCandidateJudgment]
    let openLog: (String) -> Void
    let showCandidates: () -> Void
    @State private var showsSmaller = false

    public init(
        review: DailyChangeReview, judgments: [String: OutboundCandidateJudgment],
        openLog: @escaping (String) -> Void, showCandidates: @escaping () -> Void
    ) {
        self.review = review
        self.judgments = judgments
        self.openLog = openLog
        self.showCandidates = showCandidates
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(L("What was different today"), systemImage: "calendar.badge.exclamationmark").font(.headline)
            Text(Self.monitoredText(review.monitoredShare))
                .font(.caption).foregroundStyle(.secondary)
            if case .learning(let hours) = review.candidateState {
                note(L("Still learning this Mac (%lld of 168 monitored hours), so new pairs and unusual amounts cannot be judged yet.", Int(hours)))
            }
            if case .lowByteCoverage = review.candidateState {
                note(L("Much of the traffic has no byte count, so unusual amounts can be missed."))
            }
            if !review.hoursReady {
                note(L("Unusual hours need %lld monitored days of an hour first, so they are not judged yet.", DailyChangeRules.minimumMonitoredDays))
            }
            if review.changes.isEmpty {
                note(review.smallerUnusualHours.isEmpty
                    ? L("Nothing stood out today against this Mac's own past.")
                    : L("Only unusual hours under 1 MB, or without a byte count, stood out today."))
            } else {
                rows(review.changes)
            }
            if !review.smallerUnusualHours.isEmpty {
                DisclosureGroup(isExpanded: $showsSmaller) {
                    rows(review.smallerUnusualHours).padding(.top, 8)
                } label: {
                    Text(L("Unusual hours under 1 MB or without a byte count: %lld", review.smallerUnusualHours.count))
                        .font(.callout)
                }
            }
            note(L("A list of what changed, not a verdict: updates, new sites and late nights appear here too. Only this Mac's own history is used, and nothing is sent anywhere."))
        }
    }

    private func rows(_ changes: [DailyChange]) -> some View {
        LazyVStack(alignment: .leading, spacing: 8) {
            ForEach(changes) { change in
                row(change)
                if change.id != changes.last?.id { Divider() }
            }
        }
    }

    private func row(_ change: DailyChange) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: Self.symbol(change.kind)).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(Self.title(change.kind)).font(.callout.weight(.semibold))
                Spacer(minLength: 8)
                Text(answer(change)).font(.caption).foregroundStyle(.secondary)
            }
            Text(verbatim: [change.application ?? L("This Mac as a whole"), change.destination]
                .compactMap { $0 }.joined(separator: " → "))
                .font(.callout).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            Text(Self.reason(change)).font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 12) {
                if let application = change.application {
                    Button(L("Show in the connection log")) { openLog(application) }
                }
                if change.candidateID != nil {
                    Button(L("Open in Worth a look")) { showCandidates() }
                }
            }
            .buttonStyle(.link)
            .font(.caption)
        }
        .accessibilityElement(children: .contain)
    }

    private func answer(_ change: DailyChange) -> String {
        guard let id = change.candidateID else { return "" }
        switch judgments[id]?.verdict {
        case .expected: return L("Answered: expected")
        case .investigate: return L("Answered: look into it")
        case nil: return L("Not answered")
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    static func monitoredText(_ share: Double?) -> String {
        guard let share else { return L("Today: no complete hour yet to compare.") }
        return L("Today: %lld%% of the complete hours were monitored.", Int((share * 100).rounded()))
    }

    static func title(_ kind: DailyChange.Kind) -> String {
        switch kind {
        case .newPair: return L("New application and destination")
        case .aboveUsual: return L("More sent than usual")
        case .machine: return L("This Mac sent more than usual")
        case .unusualHour: return L("At an unusual hour")
        }
    }

    static func symbol(_ kind: DailyChange.Kind) -> String {
        switch kind {
        case .newPair: return "sparkle"
        case .aboveUsual, .machine: return "arrow.up.right"
        case .unusualHour: return "moon"
        }
    }

    static func reason(_ change: DailyChange) -> String {
        let sent = ByteCountFormatter.string(fromByteCount: Int64(clamping: change.bytes), countStyle: .binary)
        let usual = ByteCountFormatter.string(fromByteCount: Int64(clamping: change.usualBytes ?? 0), countStyle: .binary)
        let span = DateIntervalFormatter.localizedString(start: change.periodStart, end: change.periodEnd)
        switch change.kind {
        case .newPair:
            return L("First seen together since learning finished; %1$@ sent within a week. Counted for %2$@.", sent, span)
        case .aboveUsual:
            return L("%1$@ sent, usually up to %2$@ a day. Counted for %3$@.", sent, usual, span)
        case .machine:
            return L("%1$@ sent in 24 hours, usually up to %2$@. Counted for %3$@.", sent, usual, span)
        case .unusualHour:
            let days = change.comparedDays ?? 0
            if change.unmeasuredConnections > 0, change.bytes == 0 {
                return L("Not seen at this hour on any of the last %1$lld monitored days. The amount in %2$@ was not measured.", days, span)
            }
            let text = L("Not seen at this hour on any of the last %1$lld monitored days. %2$@ in %3$@.", days, sent, span)
            guard change.unmeasuredConnections > 0 else { return text }
            return text + " " + L("Some connections had no byte count, so the real amount may be larger.")
        }
    }
}

private extension DateIntervalFormatter {
    static func localizedString(start: Date, end: Date) -> String {
        let formatter = DateIntervalFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter.string(from: start, to: end)
    }
}
