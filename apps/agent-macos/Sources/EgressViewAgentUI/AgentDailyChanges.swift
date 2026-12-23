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
            }
            ForEach(review.sections) { section($0) }
            note(L("A list of what changed, not a verdict: updates, new sites and late nights appear here too. Only this Mac's own history is used, and nothing is sent anywhere."))
        }
    }

    private func section(_ section: DailyChangeSection) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: Self.symbol(section.topic)).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(Self.title(section.topic)).font(.body.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
            }
            note(Self.explanation(section.topic))
            applications(section.applications, topic: section.topic)
            if !section.smaller.isEmpty {
                DisclosureGroup(isExpanded: $showsSmaller) {
                    applications(section.smaller, topic: section.topic).padding(.top, 6)
                } label: {
                    Text(L("Apps under 1 MB or without a byte count: %lld", section.smaller.count))
                        .font(.callout)
                }
            }
        }
        .padding(.top, 10)
    }

    private func applications(
        _ applications: [DailyChangeSection.Application], topic: DailyChangeSection.Topic
    ) -> some View {
        AgentCardGrid {
            ForEach(applications) { application in
                AgentDailyChangeCard(application: application, topic: topic) {
                    if topic == .unusualHour {
                        AgentUnusualHoursDetail(application: application, openLog: openLog)
                    } else {
                        candidate(application)
                    }
                }
            }
        }
    }

    func candidate(_ application: DailyChangeSection.Application) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(application.changes) { change in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: change.destination ?? L("All destinations"))
                        .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                    Spacer(minLength: 8)
                    Text(verbatim: Self.size(change.bytes)).font(.callout.weight(.medium)).monospacedDigit()
                }
                .font(.callout)
                ForEach(details(change), id: \.self) { note($0) }
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { links(application) }
                VStack(alignment: .leading, spacing: 4) { links(application) }
            }
            .buttonStyle(.link)
            .font(.caption)
        }
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private func links(_ application: DailyChangeSection.Application) -> some View {
        if let name = application.name {
            Button(L("Show in the connection log")) { openLog(name) }
        }
        if application.changes.contains(where: { $0.candidateID != nil }) {
            Button(L("Open in Worth a look")) { showCandidates() }
        }
    }

    /// One fact per line, so a narrow card does not break them midway.
    private func details(_ change: DailyChange) -> [String] {
        [Self.usual(change), L("Counted for %@", Self.period(change.periodStart, change.periodEnd)), answer(change)]
            .compactMap { $0 }
    }

    private func answer(_ change: DailyChange) -> String? {
        guard let id = change.candidateID else { return nil }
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

    static func title(_ topic: DailyChangeSection.Topic) -> String {
        switch topic {
        case .aboveUsual: return L("More sent than usual")
        case .newPair: return L("New application and destination")
        case .unusualHour: return L("At an unusual hour")
        }
    }

    static func symbol(_ topic: DailyChangeSection.Topic) -> String {
        switch topic {
        case .aboveUsual: return "arrow.up.right"
        case .newPair: return "sparkle"
        case .unusualHour: return "moon"
        }
    }

    static func explanation(_ topic: DailyChangeSection.Topic) -> String {
        switch topic {
        case .aboveUsual: return L("Far more was sent than on this Mac's usual days.")
        case .newPair: return L("First seen together since learning finished. The amount is what was sent within a week.")
        case .unusualHour:
            return L("Not seen at that hour on any monitored day of the last %lld. Open an app for each hour.", DailyChangeRules.comparisonDays)
        }
    }

    static func usual(_ change: DailyChange) -> String? {
        switch change.kind {
        case .aboveUsual: return L("Usually up to %@ a day", size(change.usualBytes ?? 0))
        case .machine: return L("Usually up to %@ in 24 hours", size(change.usualBytes ?? 0))
        case .newPair, .unusualHour: return nil
        }
    }

    static func size(_ bytes: UInt64) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(clamping: bytes), countStyle: .binary)
    }

    /// The amount, never "0 bytes" for something that was not measured.
    static func amount(_ bytes: UInt64, unmeasured: Int) -> String {
        guard unmeasured > 0 else { return size(bytes) }
        return bytes == 0 ? L("Not measured") : L("%@ or more", size(bytes))
    }

    static func period(_ start: Date, _ end: Date) -> String {
        let formatter = DateIntervalFormatter()
        formatter.locale = AgentStrings.dateLocale
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter.string(from: start, to: end)
    }

    /// Two short times. The interval formatter spells hours out in Japanese,
    /// which is too long for a line of several spans.
    static func hours(_ start: Date, _ end: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = AgentStrings.dateLocale
        formatter.dateStyle = .none
        formatter.timeStyle = .short
        return formatter.string(from: start) + "–" + formatter.string(from: end)
    }

    /// Hours that follow each other as one span: 2:00-5:00, not three entries.
    static func spans(_ changes: [DailyChange]) -> [(start: Date, end: Date)] {
        var result: [(start: Date, end: Date)] = []
        for change in changes.sorted(by: { $0.periodStart < $1.periodStart }) {
            if let last = result.last, change.periodStart <= last.end {
                result[result.count - 1].end = max(last.end, change.periodEnd)
            } else {
                result.append((change.periodStart, change.periodEnd))
            }
        }
        return result
    }
}

/// One application as a small card: what it is, how much, and when or where.
/// The rest opens beside it, so opening one never moves the others.
struct AgentDailyChangeCard<Detail: View>: View {
    let application: DailyChangeSection.Application
    let topic: DailyChangeSection.Topic
    @ViewBuilder let detail: () -> Detail
    @State private var isOpen = false
    @State private var isHovered = false

    private var name: String { application.name ?? L("This Mac as a whole") }

    var body: some View {
        Button { isOpen = true } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: name).font(.callout.weight(.medium)).lineLimit(1).truncationMode(.middle)
                Text(verbatim: amount).font(.title3.weight(.semibold)).monospacedDigit()
                    .lineLimit(1).minimumScaleFactor(0.7)
                ForEach(facts, id: \.self) {
                    Text(verbatim: $0).font(.caption).foregroundStyle(.secondary)
                        .lineLimit(2).truncationMode(.middle)
                }
            }
            .multilineTextAlignment(.leading)
            .padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Color.secondary.opacity(isHovered || isOpen ? 0.18 : 0.1), in: RoundedRectangle(cornerRadius: 12))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help(name)
        .accessibilityElement(children: .combine)
        .popover(isPresented: $isOpen, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: name).font(.headline).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                detail()
            }
            .padding(16)
            .frame(width: 340, alignment: .leading)
        }
    }

    /// Candidates can count the same bytes, so the largest one stands for the
    /// card and the others are counted, not added.
    private var largest: DailyChange? { application.changes.max { $0.bytes < $1.bytes } }

    private var amount: String {
        guard topic == .unusualHour else { return AgentDailyChangesView.size(largest?.bytes ?? 0) }
        return AgentDailyChangesView.amount(application.totalBytes, unmeasured: application.unmeasuredConnections)
    }

    private var facts: [String] {
        guard topic != .unusualHour else {
            return [AgentDailyChangesView.spans(application.changes)
                .map { AgentDailyChangesView.hours($0.start, $0.end) }.joined(separator: " · ")]
        }
        guard let largest else { return [] }
        let others = application.changes.count - 1
        return [
            largest.destination ?? L("All destinations"),
            AgentDailyChangesView.usual(largest),
            others > 0 ? L("Other destinations: %lld", others) : nil,
        ].compactMap { $0 }
    }
}

/// Each unusual hour of one application.
struct AgentUnusualHoursDetail: View {
    let application: DailyChangeSection.Application
    let openLog: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(application.changes) { change in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: AgentDailyChangesView.hours(change.periodStart, change.periodEnd))
                    Text(L("compared with %lld days", change.comparedDays ?? 0)).foregroundStyle(.secondary)
                    Spacer(minLength: 8)
                    Text(verbatim: AgentDailyChangesView.amount(change.bytes, unmeasured: change.unmeasuredConnections))
                }
                .monospacedDigit()
            }
            if application.unmeasuredConnections > 0, application.totalBytes > 0 {
                Text(L("Some connections had no byte count, so the real amount may be larger."))
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if let name = application.name {
                Button(L("Show in the connection log")) { openLog(name) }.buttonStyle(.link)
            }
        }
        .font(.caption)
    }
}
