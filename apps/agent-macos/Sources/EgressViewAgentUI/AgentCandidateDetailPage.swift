import Charts
import EgressViewAgentCore
import SwiftUI

/// The candidates being gone through: the ones still to answer, in the order
/// of the list, as they were when the first was opened. Fixed, so answering
/// one does not renumber or reorder the rest.
public struct AgentCandidateReview: Equatable {
    public private(set) var queue: [OutboundCandidate]
    public private(set) var index: Int

    /// An answered one is looked at alone.
    public init(_ candidate: OutboundCandidate, unanswered: [OutboundCandidate]) {
        if let index = unanswered.firstIndex(where: { $0.id == candidate.id }) {
            queue = unanswered
            self.index = index
        } else {
            queue = [candidate]
            index = 0
        }
    }

    public var current: OutboundCandidate { queue[index] }
    public var hasPrevious: Bool { index > 0 }
    public var hasNext: Bool { index + 1 < queue.count }
    public mutating func previous() { if hasPrevious { index -= 1 } }
    public mutating func next() { if hasNext { index += 1 } }
}

/// One candidate on a page of its own (P3-218): what was sent against what is
/// usual, how much of the time could be seen, what was answered before, and
/// the connections behind it, with the answer beside them.
public struct AgentCandidateDetailPage: View {
    @Binding var review: AgentCandidateReview?
    let judgments: [String: OutboundCandidateJudgment]
    let actions: AgentOutboundCandidateActions
    @Binding var notes: [String: String]
    let openLog: (String) -> Void
    private let preloaded: OutboundCandidateDetail?
    /// Set when a sentence of an AI answer led here, and back is to it.
    private let quote: AgentAIQuote?
    /// Esc belongs to the note while one is typed: it also cancels a Japanese
    /// conversion.
    @State private var isTyping = false

    public init(
        review: Binding<AgentCandidateReview?>, judgments: [String: OutboundCandidateJudgment],
        actions: AgentOutboundCandidateActions, notes: Binding<[String: String]>,
        preloaded: OutboundCandidateDetail? = nil, quote: AgentAIQuote? = nil, openLog: @escaping (String) -> Void
    ) {
        self.quote = quote
        _review = review
        self.judgments = judgments
        self.actions = actions
        _notes = notes
        self.preloaded = preloaded
        self.openLog = openLog
    }

    public var body: some View {
        if let current = review {
            VStack(alignment: .leading, spacing: 12) {
                navigation(current)
                // Its own state for each: the next one must never show the
                // connections of the one before.
                AgentCandidateDetailContent(
                    candidate: current.current, judgment: judgments[current.current.id], actions: actions,
                    notes: $notes, openLog: openLog, preloaded: preloaded, quote: quote, onTyping: { isTyping = $0 }
                )
                .id(current.current.id)
                Text(L("For checking what changed, not a verdict on whether it is dangerous."))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    /// The note goes away without saying it lost the focus.
    private func leave(_ go: () -> Void) {
        isTyping = false
        go()
    }

    private func navigation(_ current: AgentCandidateReview) -> some View {
        HStack(spacing: 8) {
            Button { leave { review = nil } } label: { Label(quote == nil ? L("Back to the list") : L("Back to the AI answer"), systemImage: "chevron.left") }
                .keyboardShortcut(isTyping ? nil : .cancelAction)
            Spacer(minLength: 12)
            if current.queue.count > 1 {
                Text(L("To check: %1$lld of %2$lld", current.index + 1, current.queue.count))
                    .font(.caption).foregroundStyle(.secondary).monospacedDigit()
                Button(L("Previous")) { leave { review?.previous() } }.disabled(!current.hasPrevious)
                Button(L("Next")) { leave { review?.next() } }.disabled(!current.hasNext)
            }
        }
    }
}

extension AgentCandidateDetailPage {
    static func symbol(_ kind: OutboundCandidate.Kind) -> String { AgentCandidateDetailContent.symbol(kind) }
}

private struct AgentCandidateDetailContent: View {
    let candidate: OutboundCandidate
    let judgment: OutboundCandidateJudgment?
    let actions: AgentOutboundCandidateActions
    @Binding var notes: [String: String]
    let openLog: (String) -> Void
    let quote: AgentAIQuote?
    let onTyping: (Bool) -> Void

    private enum Loaded { case loading, failed, done(OutboundCandidateDetail) }
    @State private var loaded: Loaded

    init(
        candidate: OutboundCandidate, judgment: OutboundCandidateJudgment?, actions: AgentOutboundCandidateActions,
        notes: Binding<[String: String]>, openLog: @escaping (String) -> Void, preloaded: OutboundCandidateDetail?,
        quote: AgentAIQuote?, onTyping: @escaping (Bool) -> Void
    ) {
        self.candidate = candidate
        self.judgment = judgment
        self.actions = actions
        _notes = notes
        self.openLog = openLog
        self.quote = quote
        self.onTyping = onTyping
        _loaded = State(initialValue: preloaded.map { .done($0) } ?? .loading)
    }

    private var detail: OutboundCandidateDetail? {
        if case .done(let value) = loaded { return value }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let quote {
                // What is missing, and why, is said with the connections below.
                AgentAIQuoteBar(
                    quote: quote, now: readableNow,
                    warns: detail.map { $0.evidence.rawHistoryIsPartial && $0.evidence.bytesOut < candidate.bytesOut } ?? false
                )
            }
            title
            AgentHiddenDestinationNote(candidate.destination)
            HStack(alignment: .top, spacing: 10) { stats }.fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .top, spacing: 10) {
                box(chartTitle, symbol: "chart.bar") { chart }
                box(L("Do you recognise it?"), symbol: "questionmark.circle") { answer }.frame(width: 350)
            }
            .fixedSize(horizontal: false, vertical: true)
            box(L("Connections behind it"), symbol: "list.bullet") { connections }
        }
        .task {
            if case .done = loaded { return }
            if let value = await actions.loadDetail(candidate) { loaded = .done(value) } else { loaded = .failed }
        }
    }

    private var readableNow: String? {
        switch loaded {
        case .loading: return nil
        case .failed: return "—"
        case .done(let detail): return AgentDailyChangesView.size(detail.evidence.bytesOut)
        }
    }

    // MARK: Heading

    private var app: String {
        candidate.unusualHours?.process ?? candidate.application ?? L("This Mac as a whole")
    }

    private var title: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(verbatim: app).font(.title2.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                .accessibilityAddTraits(.isHeader)
            if let destination = candidate.destination {
                Image(systemName: "arrow.right").foregroundStyle(.secondary).accessibilityHidden(true)
                Text(verbatim: destination).font(.title3).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 12)
            Label(Self.kind(candidate.kind), systemImage: Self.symbol(candidate.kind))
                .font(.callout).foregroundStyle(.secondary).fixedSize()
            Text(verbatim: when).font(.caption).foregroundStyle(.secondary).fixedSize()
        }
        .textSelection(.enabled)
    }

    /// The hours really counted. A day here is a UTC day, so its bounds are
    /// said rather than only its date.
    private var when: String {
        if let sent = candidate.unusualHours {
            return candidate.at.agentText(date: .abbreviated, time: .omitted) + " " + AgentDailyChangesView.hours(sent)
        }
        let window = detail?.evidence.window ?? OutboundCandidateRules.evidenceWindow(for: candidate)
        return AgentOutboundCandidateDetail.spanText(window.start, window.end)
    }

    static func kind(_ kind: OutboundCandidate.Kind) -> String {
        AgentDailyChangesView.title(topic(kind))
    }

    static func symbol(_ kind: OutboundCandidate.Kind) -> String {
        AgentDailyChangesView.symbol(topic(kind))
    }

    private static func topic(_ kind: OutboundCandidate.Kind) -> DailyChangeSection.Topic {
        switch kind {
        case .aboveUsual, .machine: return .aboveUsual
        case .newPair: return .newPair
        case .unusualHour: return .unusualHourSend
        }
    }

    // MARK: The four figures

    @ViewBuilder
    private var stats: some View {
        stat(L("Sent"), AgentDailyChangesView.size(candidate.bytesOut), sentNote)
        stat(usualTitle, candidate.usualBytesOut.map { L("Up to %@", AgentDailyChangesView.size($0)) }
             ?? L("Nothing to compare"), usualNote)
        stat(L("Time monitored"), monitoredText, monitoredNote, warns: detail?.evidence.hasGaps == true)
        stat(L("Earlier answers"), earlierText, earlierNote)
    }

    private var sentNote: String {
        switch candidate.kind {
        case .aboveUsual: return L("In one day")
        case .newPair: return L("In the first week")
        case .machine: return L("In 24 hours")
        case .unusualHour: return L("In unusual hours: %lld", candidate.unusualHours?.hours.count ?? 0)
        }
    }

    private var usualTitle: String {
        candidate.kind == .unusualHour ? L("A usual hour") : L("Usual")
    }

    private var usualNote: String {
        guard let usual = candidate.usualBytesOut else {
            return L("First seen together, so there is no usual amount.")
        }
        if candidate.kind == .unusualHour { return L("On 9 of 10 hours this app sends no more.") }
        let base = candidate.kind == .machine ? L("In most 24 hours.") : L("On 9 of 10 days it sends no more.")
        guard usual > 0 else { return base }
        let times = Double(candidate.bytesOut) / Double(usual)
        return base + " " + L("This is about %@ times that.", times.formatted(.number.precision(.fractionLength(times < 10 ? 1 : 0))))
    }

    private var monitoredText: String {
        switch loaded {
        case .loading: return "…"
        case .failed: return "—"
        case .done(let detail): return "\(Int((detail.evidence.monitoredShare * 100).rounded(.down)))%"
        }
    }

    private var monitoredNote: String {
        guard let evidence = detail?.evidence else { return " " }
        return evidence.hasGaps ? L("What was sent in the rest is not known.") : L("Hardly any gap in the time counted.")
    }

    private var earlierText: String {
        switch loaded {
        case .loading: return "…"
        case .failed: return "—"
        case .done(let detail):
            return detail.previousAnswers.first.map { AgentOutboundCandidatesView.verdictLabel($0.verdict) } ?? L("None")
        }
    }

    private var earlierNote: String {
        guard let answers = detail?.previousAnswers else { return " " }
        guard let latest = answers.first else {
            return candidate.kind == .unusualHour
                ? L("For this app at unusual hours") : L("For this app and destination")
        }
        return L("Latest of %1$lld, for %2$@", answers.count, Self.date(latest.candidateAt))
    }

    private func stat(_ title: String, _ value: String, _ note: String, warns: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            caption(title)
            Text(verbatim: value).font(.title2.weight(.semibold)).monospacedDigit()
                .lineLimit(1).minimumScaleFactor(0.7)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                if warns {
                    Image(systemName: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange)
                        .accessibilityHidden(true)
                }
                caption(note)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .combine)
    }

    // MARK: Against the usual

    private var chartTitle: String {
        switch candidate.kind {
        case .unusualHour: return L("Hours this app is active (the %lld days before)", DailyChangeRules.comparisonDays)
        case .machine: return L("Sent by this Mac each day (%lld days)", OutboundCandidateDetail.dayCount)
        case .aboveUsual, .newPair: return L("Sent to this destination each day (%lld days)", OutboundCandidateDetail.dayCount)
        }
    }

    @ViewBuilder
    private var chart: some View {
        switch loaded {
        case .loading: reading.frame(height: 150, alignment: .topLeading)
        case .failed: caption(L("The history could not be read."))
        case .done(let detail):
            if candidate.kind == .unusualHour {
                AgentCandidateHoursChart(hours: detail.hours)
                caption(L("Bars: days the app was active at that hour. Orange: the hours of this item."))
            } else {
                AgentCandidateDaysChart(
                    days: detail.days, usual: candidate.kind == .aboveUsual ? candidate.usualBytesOut : nil
                )
                caption([
                    L("Darker: the days of this item."),
                    detail.days.contains { $0.bytesOut == nil }
                        ? L("×: no record of that day, which is not the same as nothing sent.") : nil,
                    detail.days.first.flatMap { Self.dayBegins($0.start) },
                ].compactMap { $0 }.joined(separator: " "))
            }
        }
    }

    /// Nil where a day here begins at midnight.
    static func dayBegins(_ start: Date, calendar: Calendar = .current) -> String? {
        guard calendar.startOfDay(for: start) != start else { return nil }
        return L("A day here begins at %@.", start.agentText(date: .omitted, time: .shortened))
    }

    // MARK: The answer

    @ViewBuilder
    private var answer: some View {
        let note = Binding(
            get: { notes[candidate.id] ?? judgment?.note ?? "" },
            set: { notes[candidate.id] = $0 }
        )
        HStack(spacing: 8) {
            AgentVerdictButton(verdict: .expected, candidate: candidate, judgment: judgment, note: note.wrappedValue, actions: actions)
            AgentVerdictButton(verdict: .investigate, candidate: candidate, judgment: judgment, note: note.wrappedValue, actions: actions)
        }
        AgentOutboundCandidateDetail(
            candidate: candidate, judgment: judgment, actions: actions, note: note, isInCard: true,
            takeBack: { notes[candidate.id] = nil }, onTyping: onTyping
        )
        Divider()
        Text(L("Earlier answers")).font(.caption.weight(.semibold))
        if let answers = detail?.previousAnswers {
            if answers.isEmpty {
                caption(L("None is kept. An answer is kept for about %lld days.", OutboundCandidateDetail.answerDays))
            }
            ForEach(answers.prefix(3)) { item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: Self.date(item.candidateAt)).foregroundStyle(.secondary).monospacedDigit()
                    Text(AgentOutboundCandidatesView.verdictLabel(item.verdict))
                    Text(verbatim: item.note).foregroundStyle(.secondary).lineLimit(1).help(item.note)
                }
                .font(.caption)
                .accessibilityElement(children: .combine)
            }
        }
        Divider()
        caption(AgentOutboundCandidateDetail.reason(candidate))
    }

    // MARK: Connections

    @ViewBuilder
    private var connections: some View {
        switch loaded {
        case .loading: reading
        case .failed: caption(L("The connections could not be read."))
        case .done(let detail):
            let evidence = detail.evidence
            if evidence.flows.isEmpty {
                caption(L("No connection is left in the history for this time."))
            } else {
                table(evidence)
            }
            ForEach(AgentCandidateLimits.texts(evidence), id: \.self) { text in
                Label(text, systemImage: "exclamationmark.triangle")
                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            HStack(alignment: .firstTextBaseline) {
                if !evidence.flows.isEmpty { caption(Self.total(evidence, of: candidate)) }
                Spacer(minLength: 12)
                // The log reaches back 24 hours from here.
                if candidate.application != nil, evidence.window.end > Date().addingTimeInterval(-86_400) {
                    Button(L("Show in the connection log")) { openLog(app) }.buttonStyle(.link).font(.caption)
                }
            }
        }
    }

    private func table(_ evidence: OutboundCandidateEvidence) -> some View {
        let largest = max(1, evidence.flows.map(\.bytesOut).max() ?? 1)
        return Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 6) {
            GridRow {
                if candidate.application == nil { caption(L("Application")) }
                caption(L("Destination"))
                caption(L("Name from"))
                caption(L("Address"))
                caption(L("Sent"))
                Color.clear.frame(height: 1).gridCellUnsizedAxes(.vertical)
                caption(L("Connections"))
                caption(L("Time"))
            }
            ForEach(evidence.flows) { flow in
                GridRow {
                    if candidate.application == nil { cell(flow.application) }
                    cell(flow.hostname ?? "—")
                    Text(verbatim: AgentNameOriginText.short(flow.hostnameSources, hostname: flow.hostname))
                        .foregroundStyle(.secondary).fixedSize()
                        .help(AgentNameOriginText.sentences(flow.hostnameSources, hostname: flow.hostname))
                    cell(flow.address).foregroundStyle(.secondary)
                    Text(verbatim: AgentDailyChangesView.size(flow.bytesOut)).monospacedDigit().fixedSize()
                    bar(Double(flow.bytesOut) / Double(largest))
                    Text(verbatim: flow.connections.formatted()).monospacedDigit()
                    Text(verbatim: AgentOutboundCandidateDetail.spanText(flow.firstAt, flow.lastAt))
                        .foregroundStyle(.secondary).fixedSize()
                }
                .font(.callout)
                .accessibilityElement(children: .combine)
            }
        }
        .textSelection(.enabled)
    }

    private func cell(_ text: String) -> some View {
        Text(verbatim: text).lineLimit(1).truncationMode(.middle).help(text)
    }

    private func bar(_ share: Double) -> some View {
        GeometryReader { proxy in
            RoundedRectangle(cornerRadius: 2).fill(Color.accentColor.opacity(0.55))
                .frame(width: max(2, proxy.size.width * share))
        }
        .frame(minWidth: 80, maxWidth: .infinity, minHeight: 8, maxHeight: 8)
        .accessibilityHidden(true)
    }

    static func total(_ evidence: OutboundCandidateEvidence, of candidate: OutboundCandidate) -> String {
        let count = evidence.flowTotal > evidence.flows.count
            ? L("Showing the largest %1$lld of %2$lld.", evidence.flows.count, evidence.flowTotal)
            : L("All shown: %lld.", evidence.flowTotal)
        let shown = AgentDailyChangesView.size(evidence.bytesOut), sent = AgentDailyChangesView.size(candidate.bytesOut)
        return count + " " + (shown == sent
            ? L("Together they are the %@ above.", sent)
            : L("Together they are %1$@; %2$@ was counted above.", shown, sent))
    }

    // MARK: Parts

    private var reading: some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.small)
            caption(L("Reading the connections…"))
        }
    }

    private func box<Content: View>(
        _ title: String, symbol: String, @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: symbol).font(.callout.weight(.semibold)).accessibilityAddTraits(.isHeader)
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    static func date(_ date: Date) -> String {
        date.formatted(.dateTime.month(.defaultDigits).day().locale(AgentStrings.dateLocale))
    }
}

enum AgentCandidateLimits {
    /// Each reason by itself: "may be more" with three possible causes told
    /// nobody which one it was.
    static func texts(_ evidence: OutboundCandidateEvidence) -> [String] {
        var result: [String] = []
        if evidence.rawHistoryIsPartial {
            result.append(evidence.rawHistoryFrom.map {
                L("Connections before %@ are no longer kept one by one, so they are missing here. That does not mean there was nothing to see.",
                  $0.agentText(date: .abbreviated, time: .shortened))
            } ?? L("No connection is kept one by one any more. That does not mean there was nothing to see."))
        }
        if evidence.hasGaps {
            result.append(L(
                "Only %lld%% of the time was monitored, so more may have been sent.",
                Int((evidence.monitoredShare * 100).rounded(.down))
            ))
        }
        if evidence.lacksByteCounts {
            result.append(L(
                "Only %lld%% of this Mac's connections in that time had a byte count, so more may have been sent.",
                Int(((evidence.byteShare ?? 1) * 100).rounded(.down))
            ))
        }
        return result
    }
}

/// Sent each day, the candidate's own days darker, its usual as a line.
struct AgentCandidateDaysChart: View {
    let days: [OutboundCandidateDetail.Day]
    let usual: UInt64?

    var body: some View {
        Chart {
            ForEach(days) { mark($0) }
            if let usual {
                RuleMark(y: .value(L("Usual"), Double(usual)))
                    .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                    .foregroundStyle(Color.primary.opacity(0.7))
                    .annotation(position: .top, alignment: .leading) {
                        Text(L("Usually up to %@", AgentDailyChangesView.size(usual))).font(.caption)
                    }
            }
        }
        .chartXAxis {
            // Which days get a label is decided here, not by `values:`. An app
            // built with a recent SDK gets a mark for every one of the named
            // days whatever `values:` says, and thirty dates on top of each
            // other cannot be read.
            let labelled = Set(Self.labelledDays(days.count).map { key(days[$0]) })
            AxisMarks(values: days.map(key)) { value in
                if let day = value.as(String.self), labelled.contains(day) {
                    AxisValueLabel { Text(verbatim: label(day)) }
                }
            }
        }
        .chartXScale(domain: days.map(key))
        .chartYAxis {
            AxisMarks(values: Self.ticks(max(largest, Double(usual ?? 0)))) { value in
                AxisGridLine()
                AxisValueLabel { Text(verbatim: tick(value.as(Double.self) ?? 0)) }
            }
        }
        .chartYScale(domain: 0...(Self.ticks(max(largest, Double(usual ?? 0))).last ?? 1))
        .frame(minHeight: 150, maxHeight: .infinity)
    }

    /// One a week. Not the last days: a label there is cut off at the edge.
    static func labelledDays(_ count: Int) -> [Int] { Array(stride(from: 4, to: count - 2, by: 7)) }

    /// Not `map(Double.init)`: for a `UInt64` that picks the bit pattern.
    var largest: Double { Double(days.compactMap(\.bytesOut).max() ?? 0) }

    private func key(_ day: OutboundCandidateDetail.Day) -> String { String(Int(day.start.timeIntervalSince1970)) }

    /// The formatter's "Zero KB" is not a label for an axis.
    private func tick(_ value: Double) -> String { value > 0 ? AgentDailyChangesView.size(UInt64(value)) : "0" }

    private func label(_ key: String) -> String {
        guard let seconds = Double(key) else { return "" }
        return AgentCandidateDetailContent.date(Date(timeIntervalSince1970: seconds))
    }

    @ChartContentBuilder
    private func mark(_ day: OutboundCandidateDetail.Day) -> some ChartContent {
        let date = AgentCandidateDetailContent.date(day.start)
        if let bytes = day.bytesOut {
            BarMark(x: .value(L("Day"), key(day)), y: .value(L("Sent"), Double(bytes)), width: .ratio(0.7))
                .foregroundStyle(day.isCounted ? Color.accentColor : Color.accentColor.opacity(0.4))
                .cornerRadius(2)
                .accessibilityLabel(date)
                .accessibilityValue(AgentDailyChangesView.size(bytes))
        } else {
            PointMark(x: .value(L("Day"), key(day)), y: .value(L("Sent"), 0))
                .symbol(.cross).symbolSize(18).foregroundStyle(Color.secondary)
                .accessibilityLabel(date)
                .accessibilityValue(L("No record"))
        }
    }

    /// Zero, half and all of a round binary amount that holds the largest, so
    /// the axis reads "512 MB", not "953.7 MB".
    static func ticks(_ largest: Double) -> [Double] {
        guard largest > 0 else { return [0, 512, 1_024] }
        var unit = 1.0
        while largest / unit >= 1_024 { unit *= 1_024 }
        let top = [2.0, 4, 10, 20, 50, 100, 200, 500, 1_024].first { $0 * unit >= largest } ?? 1_024
        return [0, top * unit / 2, top * unit]
    }
}

/// On how many days the application was active at each hour, and the hours it
/// is asked about.
struct AgentCandidateHoursChart: View {
    let hours: [OutboundCandidateDetail.HourOfDay]

    var body: some View {
        Chart {
            ForEach(hours.filter(\.isCounted)) { item in
                RectangleMark(
                    xStart: .value(L("Hour"), Double(item.hour) - 0.5), xEnd: .value(L("Hour"), Double(item.hour) + 0.5)
                )
                .foregroundStyle(Color.orange.opacity(0.22))
                .accessibilityLabel(Self.name(item.hour))
                .accessibilityValue(L("The hours of this item"))
                PointMark(x: .value(L("Hour"), Double(item.hour)), y: .value(L("Days"), 1.2))
                    .symbol(.diamond).foregroundStyle(Color.orange).accessibilityHidden(true)
            }
            ForEach(hours) { item in
                BarMark(x: .value(L("Hour"), Double(item.hour)), y: .value(L("Days"), item.daysSeen), width: .fixed(14))
                    .foregroundStyle(Color.accentColor.opacity(0.5)).cornerRadius(2)
                    .accessibilityLabel(Self.name(item.hour))
                    .accessibilityValue(L("%lld days", item.daysSeen))
            }
        }
        .chartXScale(domain: -0.5...23.5)
        .chartYScale(domain: 0...Double(DailyChangeRules.comparisonDays))
        .chartXAxis {
            AxisMarks(values: [0.0, 6, 12, 18]) { value in
                AxisValueLabel { Text(verbatim: Self.name(Int(value.as(Double.self) ?? 0))) }
            }
        }
        .chartYAxis {
            AxisMarks(values: [0, DailyChangeRules.comparisonDays / 2, DailyChangeRules.comparisonDays]) { value in
                AxisGridLine()
                AxisValueLabel { Text(L("%lld days", value.as(Int.self) ?? 0)) }
            }
        }
        .frame(minHeight: 150, maxHeight: .infinity)
    }

    static func name(_ hour: Int) -> String {
        let date = Calendar.current.date(bySettingHour: hour, minute: 0, second: 0, of: Date()) ?? Date()
        return date.agentText(date: .omitted, time: .shortened)
    }
}

extension Date {
    /// In the language chosen in the app, which can differ from the Mac's.
    func agentText(date: Date.FormatStyle.DateStyle, time: Date.FormatStyle.TimeStyle) -> String {
        formatted(Date.FormatStyle(date: date, time: time, locale: AgentStrings.dateLocale))
    }
}

/// From a card or a row to the page.
struct AgentLookCloserButton: View {
    /// A card's popover stays over the page unless it is closed first. Not
    /// called elsewhere: outside a popover `dismiss` can close the window.
    let closesPopover: Bool
    let open: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Button {
            if closesPopover { dismiss() }
            open()
        } label: {
            Label(L("Look closer"), systemImage: "magnifyingglass")
        }
        .controlSize(.small)
        .help(L("The usual amount, earlier answers and the connections behind it"))
    }
}
