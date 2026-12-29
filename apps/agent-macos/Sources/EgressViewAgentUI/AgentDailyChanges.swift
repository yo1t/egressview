import EgressViewAgentCore
import SwiftUI

/// "What was different today" on the Insights tab (P3-217), and below it the
/// candidates of the 14 days before it that still want an answer. One card:
/// two lists of the same things, one to read and one to answer, made the
/// person look for each in the other.
public struct AgentDailyChangesView: View {
    /// Nil when it could not be read; the list below is shown all the same.
    let review: DailyChangeReview?
    let report: OutboundCandidateReport
    let judgments: [String: OutboundCandidateJudgment]
    let actions: AgentOutboundCandidateActions?
    let openLog: (String) -> Void
    @State private var showsSmaller = false
    @State private var showsPast: Bool
    /// Notes being typed, by candidate, kept while a card is closed and when
    /// the page of one opens.
    @Binding private var notes: [String: String]
    let look: ((AgentCandidateReview) -> Void)?

    public init(
        review: DailyChangeReview?, report: OutboundCandidateReport,
        judgments: [String: OutboundCandidateJudgment] = [:],
        actions: AgentOutboundCandidateActions? = nil, showsPast: Bool = true,
        notes: Binding<[String: String]> = .constant([:]), look: ((AgentCandidateReview) -> Void)? = nil,
        openLog: @escaping (String) -> Void
    ) {
        self.review = review
        self.report = report
        self.judgments = judgments
        self.actions = actions
        self.openLog = openLog
        _notes = notes
        self.look = look
        _showsPast = State(initialValue: showsPast)
    }

    private var sections: [DailyChangeSection] { review?.sections ?? [] }
    private var todayIDs: Set<String> { Set(review?.changes.compactMap(\.candidateID) ?? []) }
    /// Cards, as the person counts them: one can hold several destinations.
    private var unanswered: Int {
        sections.filter { $0.topic != .unusualHour }.flatMap(\.applications).count { answer($0) == .open }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Label(L("What was different today"), systemImage: "calendar.badge.exclamationmark").font(.headline)
                Spacer(minLength: 12)
                if unanswered > 0 {
                    Text(L("Not answered: %lld", unanswered))
                        .font(.caption.weight(.semibold)).foregroundStyle(.orange)
                }
            }
            if let review { Text(Self.monitoredText(review.monitoredShare)).font(.caption).foregroundStyle(.secondary) }
            state
            if let review {
                if !review.hoursReady {
                    note(L("Unusual hours need %lld monitored days of an hour first, so they are not judged yet.", DailyChangeRules.minimumMonitoredDays))
                }
                if review.changes.isEmpty {
                    note(review.smallerUnusualHours.isEmpty
                        ? L("Nothing stood out today against this Mac's own past.")
                        : L("Only unusual hours under 1 MB, or without a byte count, stood out today."))
                }
            } else {
                note(L("Today's changes could not be read."))
            }
            asked
            ForEach(sections.filter { $0.topic == .unusualHour }) { unusualHours($0) }
            if case .learning = report.state {} else {
                Divider().padding(.top, 8)
                AgentOutboundCandidatesView(
                    report: report, today: todayIDs, judgments: judgments, actions: actions, showsPast: showsPast,
                    notes: $notes, look: look == nil ? nil : { open($0) }
                )
            }
            note(L("A list of what changed, not a verdict: your own uploads, updates, new sites and late nights appear here too. It is judged against this Mac's own history. Small amounts, new places a browser or a virtual machine goes to, and transfers within your network are not asked about."))
        }
    }

    @ViewBuilder
    private var state: some View {
        switch report.state {
        case .learning(let hours):
            note(L(
                "Still learning this Mac: %1$@ of %2$lld monitored hours. Until then nothing can be judged, which is not the same as nothing unusual.",
                hours.formatted(.number.precision(.fractionLength(1))),
                OutboundCandidateRules.learningSeconds / 3600
            ))
        case .lowByteCoverage(let share):
            note(L(
                "Only %lld%% of recent connections have a byte count, so unusual amounts can be missed here. Counting from packet headers in Settings raises it.",
                Int((share * 100).rounded())
            ))
        case .ready:
            EmptyView()
        }
    }

    /// Every kind in one grid, the kind on the card: one or two cards of each
    /// kind under its own heading left most of the width empty.
    @ViewBuilder
    private var asked: some View {
        let groups = sections.filter { $0.topic != .unusualHour }
        if !groups.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                heading(L("To check with you"), symbol: "questionmark.circle")
                note(actions == nil ? L("Open a card to see why it is here.")
                     : L("Open a card to see why it is here and answer on the spot."))
                AgentCardGrid {
                    ForEach(groups) { group in
                        ForEach(group.applications) { application in
                            AgentDailyChangeCard(
                                application: application, topic: group.topic, answer: answer(application)
                            ) { candidate(application, topic: group.topic) }
                        }
                    }
                }
            }
            .padding(.top, 10)
        }
    }

    private func unusualHours(_ section: DailyChangeSection) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            heading(Self.title(section.topic), symbol: Self.symbol(section.topic))
            note(L("Traffic at an hour the app was not seen at on any monitored day of the last %lld. For looking over; no answer is needed.", DailyChangeRules.comparisonDays))
            hourCards(section.applications)
            if !section.smaller.isEmpty {
                DisclosureGroup(isExpanded: $showsSmaller) {
                    hourCards(section.smaller).padding(.top, 6)
                } label: {
                    Text(L("Apps under 1 MB or without a byte count: %lld", section.smaller.count))
                        .font(.callout)
                }
            }
        }
        .padding(.top, 10)
    }

    private func hourCards(_ applications: [DailyChangeSection.Application]) -> some View {
        AgentCardGrid {
            ForEach(applications) { application in
                AgentDailyChangeCard(application: application, topic: .unusualHour) {
                    AgentUnusualHoursDetail(application: application, openLog: openLog)
                }
            }
        }
    }

    private func heading(_ title: String, symbol: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: symbol).foregroundStyle(.secondary).accessibilityHidden(true)
            Text(title).font(.body.weight(.semibold)).accessibilityAddTraits(.isHeader)
        }
    }

    /// "Look into it" before "not answered" before "expected": the card says
    /// what is still open in it.
    func answer(_ application: DailyChangeSection.Application) -> AgentDailyChangeAnswer {
        let answers = application.changes.compactMap(\.candidateID).map { judgments[$0]?.verdict }
        if answers.contains(nil) { return .open }
        return answers.contains(.investigate) ? .investigate : .expected
    }

    /// Today's cards first and then the earlier ones, as they are listed.
    var unansweredInOrder: [OutboundCandidate] {
        let today = sections.filter { $0.topic != .unusualHour }.flatMap(\.applications).flatMap(\.changes)
            .compactMap(\.candidateID)
        let listed = Dictionary(report.candidates.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let earlier = report.candidates.filter { !today.contains($0.id) }
        return (today.compactMap { listed[$0] } + earlier).filter { judgments[$0.id] == nil }
    }

    private func open(_ candidate: OutboundCandidate) {
        look?(AgentCandidateReview(candidate, unanswered: unansweredInOrder))
    }

    /// What a card of the first grid opens to. Public for RenderCheck, which
    /// cannot open a popover.
    @ViewBuilder
    public func candidate(_ application: DailyChangeSection.Application, topic: DailyChangeSection.Topic) -> some View {
        let content = VStack(alignment: .leading, spacing: 12) {
            ForEach(application.changes) { change in
                if change.id != application.changes.first?.id { Divider() }
                item(change, topic: topic)
            }
            if let name = application.changes.compactMap(\.unusualHours?.process).first ?? application.name {
                Button(L("Show in the connection log")) { openLog(name) }
                    .buttonStyle(.link).font(.caption)
            }
        }
        // A popover does not scroll by itself and must not outgrow the screen.
        if application.changes.count > 1 {
            ScrollView { content.padding(.trailing, 12) }.frame(height: 440)
        } else {
            content
        }
    }

    private func item(_ change: DailyChange, topic: DailyChangeSection.Topic) -> some View {
        let candidate = report.candidates.first { $0.id == change.candidateID }
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: change.destination ?? L("All destinations"))
                    .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                Spacer(minLength: 8)
                Text(verbatim: Self.size(change.bytes)).fontWeight(.medium).monospacedDigit()
            }
            .font(.callout)
            AgentHiddenDestinationNote(change.destination)
            ForEach(reasons(change, topic: topic), id: \.self) { note($0) }
            if let candidate, let actions {
                AgentCandidateAnswer(
                    candidate: candidate, judgment: judgments[candidate.id], actions: actions,
                    note: Binding(
                        get: { notes[candidate.id] ?? judgments[candidate.id]?.note ?? "" },
                        set: { notes[candidate.id] = $0 }
                    ),
                    takeBack: { notes[candidate.id] = nil },
                    look: look == nil ? nil : { open(candidate) }
                )
            }
        }
        .accessibilityElement(children: .contain)
    }

    /// One fact per line, so a narrow card does not break them midway.
    func reasons(_ change: DailyChange, topic: DailyChangeSection.Topic) -> [String] {
        guard let sent = change.unusualHours else {
            return [
                Self.explanation(topic), Self.usual(change),
                L("Counted for %@", Self.period(change.periodStart, change.periodEnd)),
            ].compactMap { $0 }
        }
        let others = review?.otherUnusualHours(of: change) ?? []
        return [
            L("Sent at %@. In a usual hour this app sends up to %@.", Self.hours(sent), Self.size(change.usualBytes ?? 0)),
            L("It was not seen at that time of day on any monitored day of the last %lld.", DailyChangeRules.comparisonDays),
            change.destination == nil ? nil : L("The destination above got the most; the amount is for all of them."),
            others.isEmpty ? nil : L(
                "Also seen at %1$@, unusual too, with too little sent to ask about.",
                Self.spans(others).map { Self.hours($0.start, $0.end) }.joined(separator: " · ")
            ),
        ].compactMap { $0 }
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
        case .unusualHourSend: return L("Much sent at an unusual hour")
        case .unusualHour: return L("At an unusual hour")
        }
    }

    static func symbol(_ topic: DailyChangeSection.Topic) -> String {
        switch topic {
        case .aboveUsual: return "arrow.up.right"
        case .newPair: return "sparkle"
        case .unusualHourSend: return "moon.stars"
        case .unusualHour: return "moon"
        }
    }

    /// Nil for the kinds that say it otherwise.
    static func explanation(_ topic: DailyChangeSection.Topic) -> String? {
        switch topic {
        case .aboveUsual: return L("Far more was sent than on this Mac's usual days.")
        case .newPair: return L("First seen together since learning finished. The amount is what was sent within a week.")
        case .unusualHourSend, .unusualHour: return nil
        }
    }

    static func usual(_ change: DailyChange) -> String? {
        switch change.kind {
        case .aboveUsual: return L("Usually up to %@ a day", size(change.usualBytes ?? 0))
        case .machine: return L("Usually up to %@ in 24 hours", size(change.usualBytes ?? 0))
        case .newPair, .unusualHour, .unusualHourSend: return nil
        }
    }

    static func size(_ bytes: UInt64) -> String {
        AgentByteText.string(bytes)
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

    static func hours(_ sent: OutboundCandidate.UnusualHours) -> String {
        spans(sent.hours.map { ($0, $0.addingTimeInterval(3_600)) })
            .map { hours($0.start, $0.end) }.joined(separator: " · ")
    }

    static func spans(_ changes: [DailyChange]) -> [(start: Date, end: Date)] {
        spans(changes.map { ($0.periodStart, $0.periodEnd) })
    }

    /// Hours that follow each other as one span: 2:00-5:00, not three entries.
    static func spans(_ periods: [(start: Date, end: Date)]) -> [(start: Date, end: Date)] {
        var result: [(start: Date, end: Date)] = []
        for period in periods.sorted(by: { $0.start < $1.start }) {
            if let last = result.last, period.start <= last.end {
                result[result.count - 1].end = max(last.end, period.end)
            } else {
                result.append(period)
            }
        }
        return result
    }
}

enum AgentDailyChangeAnswer { case open, investigate, expected }

/// One application as a small card: what it is, how much, and when or where.
/// The rest opens beside it, so opening one never moves the others.
struct AgentDailyChangeCard<Detail: View>: View {
    let application: DailyChangeSection.Application
    let topic: DailyChangeSection.Topic
    /// Nil on a card that asks nothing.
    var answer: AgentDailyChangeAnswer?
    @ViewBuilder let detail: () -> Detail
    @State private var isOpen = false
    @State private var isHovered = false

    private var name: String {
        application.changes.compactMap(\.unusualHours?.process).first ?? application.name ?? L("This Mac as a whole")
    }

    var body: some View {
        Button { isOpen = true } label: {
            VStack(alignment: .leading, spacing: 4) {
                if answer != nil {
                    Label(AgentDailyChangesView.title(topic), systemImage: AgentDailyChangesView.symbol(topic))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
                }
                Text(verbatim: name).font(.callout.weight(.medium)).lineLimit(1).truncationMode(.middle)
                Text(verbatim: amount).font(.title3.weight(.semibold)).monospacedDigit()
                    .lineLimit(1).minimumScaleFactor(0.7)
                ForEach(facts, id: \.self) {
                    Text(verbatim: $0).font(.caption).foregroundStyle(.secondary)
                        .lineLimit(2).truncationMode(.middle)
                }
                if let answer {
                    Spacer(minLength: 2)
                    badge(answer)
                }
            }
            .multilineTextAlignment(.leading)
            .padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Color.secondary.opacity(isHovered || isOpen ? 0.18 : 0.1), in: RoundedRectangle(cornerRadius: 12))
            .overlay {
                if answer == .open || answer == .investigate {
                    RoundedRectangle(cornerRadius: 12).strokeBorder(Color.orange.opacity(0.45))
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help(name)
        .agentCopyMenu { AgentClipboard.lines([name, amount] + facts) }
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

    @ViewBuilder
    private func badge(_ answer: AgentDailyChangeAnswer) -> some View {
        switch answer {
        case .open:
            Text(L("Not answered")).font(.caption.weight(.semibold)).foregroundStyle(.orange)
        case .investigate:
            Label(L("Look into it"), systemImage: "magnifyingglass")
                .font(.caption.weight(.semibold)).foregroundStyle(.orange)
        case .expected:
            Label(L("Expected"), systemImage: "checkmark").font(.caption).foregroundStyle(.secondary)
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
            largest.unusualHours.map { AgentDailyChangesView.hours($0) },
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
