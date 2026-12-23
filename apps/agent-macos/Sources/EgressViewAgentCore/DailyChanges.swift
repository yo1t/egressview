import Foundation

/// "What was different today" (P3-217): today's outbound candidates and the
/// applications seen at an hour of the day they are not usually seen at, in
/// one list with the reason and the value compared against.
///
/// Nothing here is a verdict. A new pair is often an update or a new site, and
/// an unusual hour is often the person staying up late. The list says what
/// changed and what it was compared with, so the person can decide.
public struct DailyChange: Equatable, Sendable, Identifiable {
    public enum Kind: String, Sendable {
        /// From `OutboundCandidate.Kind`; the same rules, unchanged.
        case newPair
        case aboveUsual
        case machine
        /// An application seen at an hour of the day it was not seen at on
        /// any monitored day of the comparison period.
        case unusualHour
    }

    public var kind: Kind
    public var application: String?
    public var destination: String?
    /// Sent for the candidate kinds; all bytes in that hour for
    /// `.unusualHour`, where the chart history does not split directions.
    public var bytes: UInt64
    public var usualBytes: UInt64?
    /// For `.unusualHour`: connections in that hour with no byte count. `bytes`
    /// leaves them out, so 0 bytes with some of these is "not measured", not
    /// "nothing".
    public var unmeasuredConnections: Int
    /// The time the value is for. A candidate's day is the UTC day its rule
    /// counts in, so it is shown as a span, not as "today".
    public var periodStart: Date
    public var periodEnd: Date
    /// For `.unusualHour`: how many monitored days the hour was compared over.
    public var comparedDays: Int?
    /// The candidate this came from, to find its answer and its detail.
    public var candidateID: String?

    public var id: String {
        candidateID ?? "\(kind.rawValue)|\(periodStart.timeIntervalSince1970)|\(application ?? "")"
    }

    public init(
        kind: Kind, application: String?, destination: String?, bytes: UInt64, usualBytes: UInt64? = nil,
        unmeasuredConnections: Int = 0,
        periodStart: Date, periodEnd: Date, comparedDays: Int? = nil, candidateID: String? = nil
    ) {
        self.kind = kind
        self.application = application
        self.destination = destination
        self.bytes = bytes
        self.usualBytes = usualBytes
        self.unmeasuredConnections = unmeasuredConnections
        self.periodStart = periodStart
        self.periodEnd = periodEnd
        self.comparedDays = comparedDays
        self.candidateID = candidateID
    }
}

public struct DailyChangeReview: Equatable, Sendable {
    /// Whether the candidate kinds could be judged; from the candidate report.
    public var candidateState: OutboundCandidateReport.State
    /// False until enough days of an hour were monitored to call any hour
    /// unusual. That kind is then left out, and the list says why.
    public var hoursReady: Bool
    /// Share of today's complete hours that were monitored. Nil before the
    /// first complete hour: there is nothing to divide by yet, and that is
    /// not 0%.
    public var monitoredShare: Double?
    public var dayStart: Date
    public var generatedAt: Date
    /// Candidates first, newest first, then the unusual hours of at least
    /// `DailyChangeRules.unusualHourMainBytes`, largest first.
    public var changes: [DailyChange]
    /// Every other unusual hour, largest first. Kept in full: a program that
    /// checks in with a few bytes at an odd hour can matter too.
    public var smallerUnusualHours: [DailyChange]

    public init(
        candidateState: OutboundCandidateReport.State, hoursReady: Bool, monitoredShare: Double?,
        dayStart: Date, generatedAt: Date, changes: [DailyChange], smallerUnusualHours: [DailyChange] = []
    ) {
        self.candidateState = candidateState
        self.hoursReady = hoursReady
        self.monitoredShare = monitoredShare
        self.dayStart = dayStart
        self.generatedAt = generatedAt
        self.changes = changes
        self.smallerUnusualHours = smallerUnusualHours
    }
}

public enum DailyChangeRules {
    /// One application in one hour, external destinations only.
    public struct AppHour: Equatable, Sendable {
        public var start: Double
        public var application: String
        public var bytes: UInt64
        /// Connections with no byte count, which `bytes` leaves out.
        public var unmeasured: Int

        public init(start: Double, application: String, bytes: UInt64, unmeasured: Int = 0) {
            self.start = start
            self.application = application
            self.bytes = bytes
            self.unmeasured = unmeasured
        }
    }

    /// Two weeks, so a weekly habit is in it at least twice.
    public static let comparisonDays = 14
    /// An hour is compared only once it was monitored on this many days.
    public static let minimumMonitoredDays = 7
    /// Half an hour of monitoring makes a day count for that hour.
    public static let monitoredSecondsForHour = 1_800
    /// An application seen on fewer days has no habit to differ from, and its
    /// first days would make every hour look unusual.
    public static let minimumApplicationDays = 3
    /// Unusual hours of at least this many bytes are listed at once; the rest
    /// open on request. The list used to keep the newest 30 whatever their
    /// size: over 14 days on one Mac that left out 11 hours of 1 MiB or more,
    /// one of 904 MiB, while 322 of the 373 found were smaller (2026-12-23).
    public static let unusualHourMainBytes: UInt64 = 1 << 20

    /// - Parameters:
    ///   - monitored: monitored seconds by UTC hour start, from the baseline.
    ///   - appHours: the comparison period and today, from the chart history.
    public static func review(
        report: OutboundCandidateReport, appHours: [AppHour], monitored: [Double: Int],
        now: Date, calendar: Calendar
    ) -> DailyChangeReview {
        let dayStart = calendar.startOfDay(for: now)
        let today = dayStart.timeIntervalSince1970
        let current = now.timeIntervalSince1970
        let from = (calendar.date(byAdding: .day, value: -comparisonDays, to: dayStart) ?? dayStart)
            .timeIntervalSince1970

        // Candidates whose day overlaps today, as the candidate list shows them.
        let candidates: [DailyChange] = report.candidates.compactMap { candidate in
            let start = candidate.at.timeIntervalSince1970
            guard start + 86_400 > today, start < current else { return nil }
            return DailyChange(
                kind: DailyChange.Kind(candidate.kind), application: candidate.application,
                destination: candidate.destination, bytes: candidate.bytesOut,
                usualBytes: candidate.usualBytesOut, periodStart: candidate.at,
                periodEnd: Date(timeIntervalSince1970: min(start + 86_400, current)),
                candidateID: candidate.id
            )
        }

        // Which hours of the day were watched on enough past days.
        var watchedDays: [Int: Set<Double>] = [:]
        for (hour, seconds) in monitored where hour >= from && hour < today && seconds >= monitoredSecondsForHour {
            let date = Date(timeIntervalSince1970: hour)
            watchedDays[calendar.component(.hour, from: date), default: []]
                .insert(calendar.startOfDay(for: date).timeIntervalSince1970)
        }
        let hoursReady = watchedDays.values.contains { $0.count >= minimumMonitoredDays }

        var seenAt: Set<String> = []
        var seenOn: [String: Set<Double>] = [:]
        var todayByHour: [Double: [String: (bytes: UInt64, unmeasured: Int)]] = [:]
        for row in appHours where row.start >= from && row.start < current {
            if row.start >= today {
                todayByHour[row.start, default: [:]][row.application, default: (0, 0)].bytes &+= row.bytes
                todayByHour[row.start]?[row.application]?.unmeasured += row.unmeasured
                continue
            }
            let date = Date(timeIntervalSince1970: row.start)
            seenAt.insert("\(calendar.component(.hour, from: date))|\(row.application)")
            seenOn[row.application, default: []].insert(calendar.startOfDay(for: date).timeIntervalSince1970)
        }
        var unusual: [DailyChange] = []
        for (start, applications) in todayByHour {
            let hourOfDay = calendar.component(.hour, from: Date(timeIntervalSince1970: start))
            let days = watchedDays[hourOfDay]?.count ?? 0
            guard days >= minimumMonitoredDays else { continue }
            for (application, amount) in applications
            where (seenOn[application]?.count ?? 0) >= minimumApplicationDays
                && !seenAt.contains("\(hourOfDay)|\(application)") {
                unusual.append(DailyChange(
                    kind: .unusualHour, application: application, destination: nil, bytes: amount.bytes,
                    unmeasuredConnections: amount.unmeasured,
                    periodStart: Date(timeIntervalSince1970: start),
                    periodEnd: Date(timeIntervalSince1970: min(start + 3_600, current)),
                    comparedDays: days
                ))
            }
        }
        // Largest first; the newer one first when they are the same size.
        unusual.sort {
            ($0.bytes, $0.periodStart, $0.application ?? "") > ($1.bytes, $1.periodStart, $1.application ?? "")
        }

        // Complete hours only: the current one has not been folded yet, and
        // counting it would show monitoring falling every time an hour began.
        let completeHours = Int((current - today) / 3_600)
        var watched = 0
        for index in 0..<completeHours {
            watched += min(3_600, monitored[today + Double(index) * 3_600] ?? 0)
        }
        let share = completeHours == 0 ? nil : Double(watched) / Double(completeHours * 3_600)

        return DailyChangeReview(
            candidateState: report.state, hoursReady: hoursReady, monitoredShare: share,
            dayStart: dayStart, generatedAt: now,
            changes: candidates.sorted { ($0.periodStart, $0.id) > ($1.periodStart, $1.id) }
                + unusual.filter { $0.bytes >= unusualHourMainBytes },
            smallerUnusualHours: unusual.filter { $0.bytes < unusualHourMainBytes }
        )
    }
}

private extension DailyChange.Kind {
    init(_ kind: OutboundCandidate.Kind) {
        switch kind {
        case .newPair: self = .newPair
        case .aboveUsual: self = .aboveUsual
        case .machine: self = .machine
        }
    }
}
