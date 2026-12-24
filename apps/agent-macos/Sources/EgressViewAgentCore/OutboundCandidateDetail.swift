import Foundation

/// One candidate looked into (P3-218): the connections behind it, what is
/// usual, and what was answered before, read together when it is opened.
public struct OutboundCandidateDetail: Equatable, Sendable {
    /// One day of the baseline. Its days are UTC days, so in Tokyo one begins
    /// at 9:00; the candidates are counted over the same ones.
    public struct Day: Equatable, Sendable, Identifiable {
        public var start: Date
        /// Nil when nothing was sent and nothing was monitored. Zero would
        /// say it was watched and quiet.
        public var bytesOut: UInt64?
        /// The candidate counts this day.
        public var isCounted: Bool
        public var id: Date { start }

        public init(start: Date, bytesOut: UInt64?, isCounted: Bool) {
            self.start = start
            self.bytesOut = bytesOut
            self.isCounted = isCounted
        }
    }

    /// An hour of the day, over the days before the candidate's.
    public struct HourOfDay: Equatable, Sendable, Identifiable {
        public var hour: Int
        /// Days the application was seen at this hour.
        public var daysSeen: Int
        public var isCounted: Bool
        public var id: Int { hour }

        public init(hour: Int, daysSeen: Int, isCounted: Bool) {
            self.hour = hour
            self.daysSeen = daysSeen
            self.isCounted = isCounted
        }
    }

    public struct Answer: Equatable, Sendable, Identifiable {
        public var candidateID: String
        public var candidateAt: Date
        public var verdict: OutboundCandidateVerdict
        public var note: String
        public var id: String { candidateID }

        public init(candidateID: String, candidateAt: Date, verdict: OutboundCandidateVerdict, note: String) {
            self.candidateID = candidateID
            self.candidateAt = candidateAt
            self.verdict = verdict
            self.note = note
        }
    }

    public static let dayCount = 30
    /// An answer is kept while its candidate can be listed and for a while
    /// after, so "none" only speaks for this long.
    public static let answerDays = Int(
        (OutboundCandidateRules.listWindow + OutboundCandidateRules.judgmentRetention) / 86_400
    )

    public var evidence: OutboundCandidateEvidence
    /// Oldest first. Empty for `.unusualHour`, which has `hours`.
    public var days: [Day]
    /// All 24, only for `.unusualHour`.
    public var hours: [HourOfDay]
    /// To other candidates of the same application and destination, or for
    /// `.unusualHour` of the same application, newest first.
    public var previousAnswers: [Answer]

    public init(evidence: OutboundCandidateEvidence, days: [Day], hours: [HourOfDay], previousAnswers: [Answer]) {
        self.evidence = evidence
        self.days = days
        self.hours = hours
        self.previousAnswers = previousAnswers
    }

    /// - Parameters:
    ///   - sent: bytes by the start of a UTC day.
    ///   - monitored: the UTC days with any monitored time.
    static func days(
        sent: [Double: UInt64], monitored: Set<Double>, counted: DateInterval, now: Date
    ) -> [Day] {
        let today = (now.timeIntervalSince1970 / 86_400).rounded(.down) * 86_400
        return (0..<dayCount).reversed().map { back in
            let start = today - Double(back) * 86_400
            return Day(
                start: Date(timeIntervalSince1970: start),
                bytesOut: sent[start] ?? (monitored.contains(start) ? 0 : nil),
                isCounted: start < counted.end.timeIntervalSince1970
                    && start + 86_400 > counted.start.timeIntervalSince1970
            )
        }
    }

    /// - Parameter seen: hours the application was active in.
    static func hours(
        seen: Set<Double>, candidate: OutboundCandidate, calendar: Calendar
    ) -> [HourOfDay] {
        let from = calendar.date(byAdding: .day, value: -DailyChangeRules.comparisonDays, to: candidate.at) ?? candidate.at
        var days: [Int: Set<Date>] = [:]
        for hour in seen.map(Date.init(timeIntervalSince1970:)) where hour >= from && hour < candidate.at {
            days[calendar.component(.hour, from: hour), default: []].insert(calendar.startOfDay(for: hour))
        }
        let counted = Set((candidate.unusualHours?.hours ?? []).map { calendar.component(.hour, from: $0) })
        return (0..<24).map {
            HourOfDay(hour: $0, daysSeen: days[$0]?.count ?? 0, isCounted: counted.contains($0))
        }
    }
}
