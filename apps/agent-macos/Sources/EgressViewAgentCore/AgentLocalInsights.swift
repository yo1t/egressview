import Foundation

/// Traffic amounts in words, the same for every screen and for what the AI is
/// given. 1 GB is 1,073,741,824 bytes throughout: the same amount written two
/// ways reads as two amounts.
public enum AgentByteText {
    public static func string(_ bytes: UInt64) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(clamping: bytes), countStyle: .binary)
    }
}

/// An amount that is sent the way the screens write it, with the exact number
/// after it to calculate with. Given only the number, a model writes "7.94 GB"
/// next to a card that says 7.39 GB.
@propertyWrapper
public struct AgentShownBytes: Codable, Equatable, Sendable {
    public var wrappedValue: UInt64

    public init(wrappedValue: UInt64) { self.wrappedValue = wrappedValue }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let number = try? container.decode(UInt64.self) {
            wrappedValue = number
            return
        }
        let text = try container.decode(String.self)
        guard let number = text.split(separator: "(").last.flatMap({ UInt64($0.prefix { $0.isNumber }) }) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "No byte count")
        }
        wrappedValue = number
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode("\(AgentByteText.string(wrappedValue)) (\(wrappedValue) bytes)")
    }
}

public struct AgentLocalInsightCounts: Codable, Equatable, Sendable {
    public let connections: Int
    public let applications: Int
    public let destinations: Int
    @AgentShownBytes public private(set) var measuredBytes: UInt64
    public let connectionsWithoutBytes: Int
    /// What an answer can name this entry by (P3-219). Only on the period
    /// asked about, which carries the one before beside it.
    public var ref: String? = nil
}

public struct AgentLocalInsightItem: Codable, Equatable, Sendable, Identifiable {
    public let name: String
    public let connections: Int
    @AgentShownBytes public private(set) var measuredBytes: UInt64
    /// In the period before; absent when nothing was recorded in it.
    public var previousConnections: Int? = nil
    public var ref: String? = nil
    /// Not sent: `measuredBytes` leaves these out.
    var connectionsWithoutBytes: Int? = nil

    private enum CodingKeys: String, CodingKey { case name, connections, measuredBytes, previousConnections, ref }

    public var id: String { name }
}

/// The exact bounded value a future AI provider may receive after explicit
/// consent. Keeping this type separate from `ConnectionObservation` makes it
/// impossible to accidentally serialize raw flows, credentials or device
/// notes through the Phase 1 path.
public struct AgentLocalInsightContext: Codable, Equatable, Sendable {
    public static let schemaVersion = 6

    public let schemaVersion: Int
    public let generatedAt: Date
    public let periodStart: Date
    public let periodEnd: Date
    /// Set when this Mac has no records of the start of the period: the
    /// counts then cover only the time from here.
    public var recordedFrom: Date? = nil
    public let current: AgentLocalInsightCounts
    /// The period of the same length before it. Absent when it was not
    /// recorded in full: part of a period is nothing to compare with.
    public let previous: AgentLocalInsightCounts?
    public let topApplications: [AgentLocalInsightItem]
    public let topDestinations: [AgentLocalInsightItem]
    /// Traffic worth a look over the last 14 days, with the person's answers
    /// (P3-194). Absent when it could not be read.
    public var outboundCandidates: AgentLocalInsightCandidateList? = nil
    /// The rest of what the Insights tab shows (P3-217), so a question can be
    /// about anything on it.
    public var today: AgentLocalInsightToday? = nil
    public var honeypots: AgentLocalInsightHoneypots? = nil
    /// Not on the tab, but an answer that nothing stands out must not be given
    /// without it.
    public var threats: AgentLocalInsightThreats? = nil
    /// Names above that are not the real destination (P3-227). Worked out when
    /// encoded, from everything that is sent.
    public private(set) var hiddenDestinationNames: [String]? = nil

    private var namesHidingTheDestination: [String]? {
        let names = topDestinations.map(\.name) + (outboundCandidates?.entries ?? []).compactMap(\.destination)
            + (threats?.entries ?? []).map(\.destination)
        let hidden = Set(names.filter { DestinationName.hidesRealDestination($0) })
        return hidden.isEmpty ? nil : hidden.sorted()
    }

    public func encodedPreview(timeZone: TimeZone = .current) throws -> Data {
        let encoder = JSONEncoder()
        // In this Mac's own time, as on its screens. In UTC a model repeats
        // the UTC hour, which is another hour of the day to the reader.
        let formatter = ISO8601DateFormatter()
        formatter.timeZone = timeZone
        encoder.dateEncodingStrategy = .custom { date, encoder in
            var container = encoder.singleValueContainer()
            try container.encode(formatter.string(from: date))
        }
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        var sent = self
        sent.hiddenDestinationNames = namesHidingTheDestination
        return try encoder.encode(sent)
    }
}

/// Applications seen today at an hour they are not usually active.
public struct AgentLocalInsightToday: Codable, Equatable, Sendable {
    public struct Entry: Codable, Equatable, Sendable {
        public let application: String
        public let localHours: [String]
        /// Sent and received.
        @AgentShownBytes public private(set) var bytes: UInt64
        public let connectionsWithoutBytes: Int
        public var ref: String? = nil
        /// Not sent: the hours themselves, to read their connections.
        var hours: [Date] = []

        private enum CodingKeys: String, CodingKey { case application, localHours, bytes, connectionsWithoutBytes, ref }
    }

    public static let entryLimit = 20

    public let dayStart: Date
    /// Of the complete hours. Absent before the first one.
    public let monitoredShare: Double?
    /// False until enough days were monitored to call an hour unusual. The
    /// list is then empty because nothing can be judged.
    public let unusualHoursJudged: Bool
    public let unusualHourApplications: Int
    public let unusualHours: [Entry]

    public init(review: DailyChangeReview) {
        let hours = (review.changes + review.smallerUnusualHours).filter { $0.kind == .unusualHour }
        let applications = Dictionary(grouping: hours) { $0.application ?? "unknown" }
        dayStart = review.dayStart
        monitoredShare = review.monitoredShare
        unusualHoursJudged = review.hoursReady
        unusualHourApplications = applications.count
        unusualHours = applications.map { name, changes in
            Entry(
                application: String(name.prefix(AgentLocalInsightBuilder.nameCharacterLimit)),
                localHours: AgentLocalInsightBuilder.localHours(changes.map(\.periodStart)),
                bytes: changes.reduce(UInt64(0)) { $0 &+ $1.bytes },
                connectionsWithoutBytes: changes.reduce(0) { $0 + $1.unmeasuredConnections },
                hours: changes.map(\.periodStart).sorted()
            )
        }
        .sorted { ($0.bytes, $1.application) > ($1.bytes, $0.application) }
        .prefix(Self.entryLimit).enumerated().map { index, entry in
            var entry = entry
            entry.ref = "t\(index + 1)"
            return entry
        }
    }
}

/// Attempts on this Mac's honeypot ports in the period, newest first.
public struct AgentLocalInsightHoneypots: Codable, Equatable, Sendable {
    public struct Entry: Codable, Equatable, Sendable {
        public let at: Date
        public let sourceAddress: String
        public let ports: [UInt16]
        public var ref: String? = nil
    }

    public static let entryLimit = 10

    /// False when an attempt would not be seen now, so none is not "quiet".
    public let watching: Bool
    public let attemptsInPeriod: Int
    /// The oldest are no longer kept, so there were at least this many.
    public let attemptsAreAtLeast: Bool
    public let attempts: [Entry]

    public init(watching: Bool, attempts: [DecoyAttempt], attemptsAreAtLeast: Bool) {
        self.watching = watching
        self.attemptsInPeriod = attempts.count
        self.attemptsAreAtLeast = attemptsAreAtLeast
        self.attempts = attempts.sorted { $0.at > $1.at }.prefix(Self.entryLimit).enumerated().map {
            Entry(at: $1.at, sourceAddress: $1.sourceAddress, ports: $1.ports, ref: "h\($0 + 1)")
        }
    }
}

/// The candidate list as an AI provider sees it: what stood out, against
/// what, and what the person said about it. A note is the person's own words
/// and goes as data, shown in the preview first.
public struct AgentLocalInsightCandidateList: Codable, Equatable, Sendable {
    public struct Entry: Codable, Equatable, Sendable {
        /// `newPair`, `aboveUsual`, `machine` or `unusualHour`.
        public let kind: String
        public let day: Date
        public let application: String?
        public let destination: String?
        @AgentShownBytes public private(set) var bytesOut: UInt64
        public let usualBytesOut: AgentShownBytes?
        /// For `unusualHour`, when it was sent.
        public let localHours: [String]?
        /// `expected`, `investigate`, or absent when not answered yet.
        public let answer: String?
        public let note: String?
        public var ref: String? = nil
        /// Not sent: the candidate itself, to open the page about it.
        var source: OutboundCandidate? = nil

        private enum CodingKeys: String, CodingKey {
            case kind, day, application, destination, bytesOut, usualBytesOut, localHours, answer, note, ref
        }
    }

    /// `learning`, `lowByteCoverage` or `ready`. While learning the list is
    /// empty because nothing can be judged, not because nothing stood out.
    public let state: String
    public let total: Int
    public let entries: [Entry]

    public static let entryLimit = 20

    public init(report: OutboundCandidateReport, judgments: [String: OutboundCandidateJudgment]) {
        switch report.state {
        case .learning: state = "learning"
        case .lowByteCoverage: state = "lowByteCoverage"
        case .ready: state = "ready"
        }
        total = report.total
        entries = report.candidates.prefix(Self.entryLimit).enumerated().map { index, candidate in
            let judgment = judgments[candidate.id]
            let note = judgment?.note.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return Entry(
                kind: candidate.kind.rawValue, day: candidate.at,
                application: candidate.application.map { String($0.prefix(AgentLocalInsightBuilder.nameCharacterLimit)) },
                destination: candidate.destination.map { String($0.prefix(AgentLocalInsightBuilder.nameCharacterLimit)) },
                bytesOut: candidate.bytesOut, usualBytesOut: candidate.usualBytesOut.map(AgentShownBytes.init(wrappedValue:)),
                localHours: candidate.unusualHours.map { AgentLocalInsightBuilder.localHours($0.hours) },
                answer: judgment?.verdict.rawValue, note: note.isEmpty ? nil : note,
                ref: "c\(index + 1)", source: candidate
            )
        }
    }
}

/// One of the busiest applications or destinations against the previous period.
public struct AgentLocalInsightMovement: Equatable, Sendable, Identifiable {
    public enum Kind: String, CaseIterable, Sendable {
        case application, destination
    }

    public let kind: Kind
    public let name: String
    public let connections: Int
    public let previousConnections: Int

    public init(kind: Kind, name: String, connections: Int, previousConnections: Int) {
        self.kind = kind
        self.name = name
        self.connections = connections
        self.previousConnections = previousConnections
    }

    public var id: String { kind.rawValue + "|" + name }
    /// Nil when there was nothing before to compare with.
    public var percent: Int? {
        guard previousConnections > 0 else { return nil }
        return Int((Double(connections - previousConnections) / Double(previousConnections) * 100).rounded())
    }
}

public struct AgentLocalInsightSnapshot: Equatable, Sendable {
    public let context: AgentLocalInsightContext
    public let previewSizeBytes: Int
    /// For the screen. The context carries the same comparison as each item's
    /// `previousConnections`.
    public let movements: [AgentLocalInsightMovement]

    /// The same snapshot after an answer changed, so the preview and the next
    /// question carry it without waiting for the next refresh.
    public func replacingCandidates(_ candidates: AgentLocalInsightCandidateList?) throws -> AgentLocalInsightSnapshot {
        try replacing { $0.outboundCandidates = candidates }
    }

    public func replacing(_ change: (inout AgentLocalInsightContext) -> Void) throws -> AgentLocalInsightSnapshot {
        var context = context
        change(&context)
        return AgentLocalInsightSnapshot(
            context: context, previewSizeBytes: try context.encodedPreview().count, movements: movements
        )
    }
}

public enum AgentLocalInsightBuilder {
    public static let itemLimit = 10
    public static let nameCharacterLimit = 255
    /// What traffic without a name is listed under.
    static let unknownName = "unknown"

    public static func build(
        current: [AppDestinationTotal],
        previous: [AppDestinationTotal],
        periodStart: Date,
        periodEnd: Date,
        generatedAt: Date = Date(),
        recordedFrom: Date? = .distantPast,
        candidates: AgentLocalInsightCandidateList? = nil,
        today: DailyChangeReview? = nil,
        threats: ThreatReport? = nil
    ) throws -> AgentLocalInsightSnapshot {
        let duration = periodEnd.timeIntervalSince(periodStart)
        // Old records go an hour at a time, so with as many days kept as the
        // period has, its first hour is often gone. That is not worth a word.
        let allowance = min(3_600, duration / 24)
        func isRecorded(since start: Date) -> Bool {
            recordedFrom.map { $0 <= start.addingTimeInterval(allowance) } ?? false
        }
        let comparable = isRecorded(since: periodStart.addingTimeInterval(-duration))
        let previous = comparable ? previous : []
        var now = counts(current)
        now.ref = AgentLocalInsightContext.totalRef
        let context = AgentLocalInsightContext(
            schemaVersion: AgentLocalInsightContext.schemaVersion,
            generatedAt: generatedAt,
            periodStart: periodStart,
            periodEnd: periodEnd,
            recordedFrom: isRecorded(since: periodStart) ? nil : recordedFrom,
            current: now,
            previous: comparable ? counts(previous) : nil,
            topApplications: ranked(current, previous, ref: "a", name: \AppDestinationTotal.processName),
            topDestinations: ranked(current, previous, ref: "d", name: \AppDestinationTotal.destination),
            outboundCandidates: candidates,
            today: today.map(AgentLocalInsightToday.init(review:)),
            threats: threats.map(AgentLocalInsightThreats.init(report:))
        )
        return AgentLocalInsightSnapshot(
            context: context,
            previewSizeBytes: try context.encodedPreview().count,
            movements: movements(.application, context.topApplications, previous, name: \.processName)
                + movements(.destination, context.topDestinations, previous, name: \.destination)
        )
    }

    private static func movements(
        _ kind: AgentLocalInsightMovement.Kind, _ items: [AgentLocalInsightItem],
        _ previous: [AppDestinationTotal], name: KeyPath<AppDestinationTotal, String>
    ) -> [AgentLocalInsightMovement] {
        let before = totals(previous, name: name)
        return items.map {
            AgentLocalInsightMovement(
                kind: kind, name: $0.name, connections: $0.connections,
                previousConnections: before[$0.name]?.connections ?? 0
            )
        }
    }

    private static func counts(_ rows: [AppDestinationTotal]) -> AgentLocalInsightCounts {
        AgentLocalInsightCounts(
            connections: rows.reduce(0) { $0 + $1.sessionCount },
            applications: Set(rows.map(\AppDestinationTotal.processName)).count,
            destinations: Set(rows.map(\AppDestinationTotal.destination)).count,
            measuredBytes: rows.reduce(0) { $0 + $1.bytes },
            connectionsWithoutBytes: rows.reduce(0) { $0 + $1.observationsWithoutBytes }
        )
    }

    /// Hours that follow each other as one span.
    static func spans(_ starts: [Date]) -> [DateInterval] {
        var spans: [DateInterval] = []
        for start in starts.sorted() {
            let end = start.addingTimeInterval(3_600)
            if let last = spans.last, start <= last.end { spans[spans.count - 1].end = end } else {
                spans.append(DateInterval(start: start, end: end))
            }
        }
        return spans
    }

    /// Those spans in words, in this Mac's own time: an
    /// ISO time in UTC would be read as the wrong hour of the day.
    static func localHours(_ starts: [Date], calendar: Calendar = .current) -> [String] {
        func time(_ date: Date) -> String {
            String(format: "%02d:%02d", calendar.component(.hour, from: date), calendar.component(.minute, from: date))
        }
        return spans(starts).map { "\(time($0.start))-\(time($0.end))" }
    }

    private static func ranked(
        _ rows: [AppDestinationTotal], _ previous: [AppDestinationTotal], ref: String,
        name: KeyPath<AppDestinationTotal, String>
    ) -> [AgentLocalInsightItem] {
        let before = totals(previous, name: name)
        return totals(rows, name: name).map {
            AgentLocalInsightItem(
                name: $0.key,
                connections: $0.value.connections,
                measuredBytes: $0.value.bytes,
                previousConnections: previous.isEmpty ? nil : before[$0.key]?.connections ?? 0,
                connectionsWithoutBytes: $0.value.withoutBytes
            )
        }
        .sorted {
            if $0.connections != $1.connections { return $0.connections > $1.connections }
            return $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
        .prefix(itemLimit)
        .enumerated().map { index, item in
            var item = item
            item.ref = "\(ref)\(index + 1)"
            return item
        }
    }

    private static func totals(
        _ rows: [AppDestinationTotal],
        name: KeyPath<AppDestinationTotal, String>
    ) -> [String: (connections: Int, bytes: UInt64, withoutBytes: Int)] {
        var totals: [String: (connections: Int, bytes: UInt64, withoutBytes: Int)] = [:]
        for row in rows {
            let rawName = row[keyPath: name].trimmingCharacters(in: .whitespacesAndNewlines)
            let nonemptyName = rawName.isEmpty ? unknownName : rawName
            let key = String(nonemptyName.prefix(nameCharacterLimit))
            totals[key, default: (0, 0, 0)].connections += row.sessionCount
            totals[key, default: (0, 0, 0)].bytes += row.bytes
            totals[key, default: (0, 0, 0)].withoutBytes += row.observationsWithoutBytes
        }
        return totals
    }
}
