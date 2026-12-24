import Foundation

/// Much sent at an hour the application is not usually active (P3-217).
///
/// An unusual hour alone is too common to ask about: 384 on one Mac in 15
/// days, nearly all of them small. With an amount far above the application's
/// own usual hour it was a handful, few enough to answer.
extension OutboundCandidateRules {
    /// What one application sent on connections that began in `began` and
    /// ended in `start`. A connection's bytes arrive when it ends, so both are
    /// kept: a long one that began at a usual hour is not "sent at night".
    public struct AppHour: Equatable, Sendable {
        public var start: Double
        public var began: Double
        /// As `OutboundBaselineKeys.application` names it.
        public var application: String
        /// As the connection log and the chart history name it.
        public var process: String
        public var bytesOut: UInt64
        /// The destination that was sent the most, and how much.
        public var destination: String
        public var destinationBytesOut: UInt64

        public init(
            start: Double, began: Double? = nil, application: String, process: String? = nil,
            bytesOut: UInt64, destination: String, destinationBytesOut: UInt64? = nil
        ) {
            self.start = start
            self.began = began ?? start
            self.application = application
            self.process = process ?? application
            self.bytesOut = bytesOut
            self.destination = destination
            self.destinationBytesOut = destinationBytesOut ?? bytesOut
        }
    }

    public static let unusualHourBytes: UInt64 = 1 << 20
    public static let unusualHourFactor: UInt64 = 5
    /// Days of `AppHour` to keep: the list window, and before its first day
    /// the days that day is compared with.
    public static let appHourDays: Double = 30

    /// One candidate per application and local day, its hours put together.
    /// An hour counts when the application was not seen at that hour of the
    /// day on any of the 14 days before, and it sent at least 1 MiB and five
    /// times the 90th percentile of its hours in those days.
    /// - Parameter monitored: monitored seconds by hour start.
    public static func unusualHourSends(
        appHours: [AppHour], monitored: [Double: Int], now: Date, calendar: Calendar
    ) -> [OutboundCandidate] {
        // Before the first kept hour nothing says who was active, so a
        // monitored day from then would read as "not seen".
        guard let recordedFrom = appHours.map(\.start).min() else { return [] }
        struct Local { let hour: Int; let day: Double }
        var known: [Double: Local] = [:]
        func local(_ start: Double) -> Local {
            if let value = known[start] { return value }
            let date = Date(timeIntervalSince1970: start)
            let value = Local(
                hour: calendar.component(.hour, from: date),
                day: calendar.startOfDay(for: date).timeIntervalSince1970
            )
            known[start] = value
            return value
        }
        var watchedDays: [Int: Set<Double>] = [:]
        for (hour, seconds) in monitored
        where hour >= recordedFrom && seconds >= DailyChangeRules.monitoredSecondsForHour {
            watchedDays[local(hour).hour, default: []].insert(local(hour).day)
        }
        let oldest = now.timeIntervalSince1970 - listWindow
        var found: [OutboundCandidate] = []
        for (application, rows) in Dictionary(grouping: appHours, by: \.application) {
            var seenAt: [Int: Set<Double>] = [:]
            var seenOn: Set<Double> = []
            var sentIn: [Double: UInt64] = [:]
            for row in rows {
                for hour in Set([row.start, row.began]) {
                    seenAt[local(hour).hour, default: []].insert(local(hour).day)
                    seenOn.insert(local(hour).day)
                }
                sentIn[row.start, default: 0] &+= row.bytesOut
            }
            for (day, today) in Dictionary(grouping: rows, by: { local($0.start).day }) where day >= oldest {
                let from = calendar.date(
                    byAdding: .day, value: -DailyChangeRules.comparisonDays, to: Date(timeIntervalSince1970: day)
                )?.timeIntervalSince1970 ?? day
                func before(_ days: Set<Double>?) -> Int { days?.count { $0 >= from && $0 < day } ?? 0 }
                guard before(seenOn) >= DailyChangeRules.minimumApplicationDays else { continue }
                func isUnusual(_ hour: Double) -> Bool {
                    before(watchedDays[local(hour).hour]) >= DailyChangeRules.minimumMonitoredDays
                        && before(seenAt[local(hour).hour]) == 0
                }
                let odd = Dictionary(grouping: today.filter { isUnusual($0.start) && isUnusual($0.began) }, by: \.start)
                guard !odd.isEmpty else { continue }
                let usual = sentIn.filter { local($0.key).day >= from && local($0.key).day < day }.values.sorted()
                let yardstick = usual.isEmpty ? 0 : usual[Int(0.9 * Double(usual.count - 1))]
                let (limit, overflow) = yardstick.multipliedReportingOverflow(by: unusualHourFactor)
                guard !overflow else { continue }
                let large = odd.filter { _, rows in
                    let sent = rows.reduce(UInt64(0)) { $0 &+ $1.bytesOut }
                    return sent >= unusualHourBytes && sent >= limit
                }
                let counted = large.values.flatMap { $0 }
                guard !counted.isEmpty else { continue }
                var destinations: [String: UInt64] = [:]
                for row in counted { destinations[row.destination, default: 0] &+= row.destinationBytesOut }
                let top = destinations.max { ($0.value, $1.key) < ($1.value, $0.key) }
                found.append(OutboundCandidate(
                    kind: .unusualHour, at: Date(timeIntervalSince1970: day),
                    application: application, destination: top?.key,
                    bytesOut: counted.reduce(UInt64(0)) { $0 &+ $1.bytesOut }, usualBytesOut: yardstick,
                    unusualHours: .init(
                        hours: large.keys.sorted().map { Date(timeIntervalSince1970: $0) },
                        began: Set(counted.map(\.began)).sorted().map { Date(timeIntervalSince1970: $0) },
                        process: counted.max { ($0.bytesOut, $1.process) < ($1.bytesOut, $0.process) }?.process
                            ?? application
                    )
                ))
            }
        }
        return found
    }
}

extension OutboundCandidateReport {
    /// With the sends at unusual hours, newest first. Left alone while
    /// learning. An application and destination already listed for a day that
    /// overlaps is not asked about twice.
    func adding(unusualHours: [OutboundCandidate], now: Date) -> OutboundCandidateReport {
        if case .learning = state { return self }
        let cutoff = now.addingTimeInterval(-OutboundCandidateRules.listWindow)
        let new = unusualHours.filter { item in
            item.at >= cutoff && !candidates.contains { listed in
                listed.application == item.application && listed.destination == item.destination
                    && item.unusualHours?.hours.contains {
                        $0 >= listed.at && $0 < listed.at.addingTimeInterval(86_400)
                    } == true
            }
        }.sorted { ($0.at, $0.id) > ($1.at, $1.id) }
        var result = self
        // Beside the others' own limit, so these push none of them out.
        result.candidates = (candidates + new.prefix(OutboundCandidateRules.listLimit))
            .sorted { ($0.at, $0.id) > ($1.at, $1.id) }
        result.total = total + new.count
        result.unusualHourTotal = new.count
        return result
    }

    /// The list for the Hub, which takes only the kinds it knows and refuses
    /// the whole list over one it does not.
    public var withoutUnusualHours: OutboundCandidateReport {
        OutboundCandidateReport(
            state: state, candidates: candidates.filter { $0.kind != .unusualHour }, total: total - unusualHourTotal
        )
    }
}
