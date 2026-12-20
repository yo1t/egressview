import Foundation

/// Payload bytes and packets, each way.
public struct TrafficCounts: Codable, Equatable, Sendable {
    public var bytesIn: UInt64
    public var bytesOut: UInt64
    public var packetsIn: UInt64
    public var packetsOut: UInt64

    public init(bytesIn: UInt64 = 0, bytesOut: UInt64 = 0, packetsIn: UInt64 = 0, packetsOut: UInt64 = 0) {
        self.bytesIn = bytesIn
        self.bytesOut = bytesOut
        self.packetsIn = packetsIn
        self.packetsOut = packetsOut
    }

    public var bytes: UInt64 { bytesIn &+ bytesOut }
    public var packets: UInt64 { packetsIn &+ packetsOut }

    public static func += (left: inout TrafficCounts, right: TrafficCounts) {
        left.bytesIn &+= right.bytesIn
        left.bytesOut &+= right.bytesOut
        left.packetsIn &+= right.packetsIn
        left.packetsOut &+= right.packetsOut
    }
}

/// What each application sent and received since the previous report, from
/// packet headers. It stays on this Mac: the extension hands it to the app,
/// which keeps half an hour of it.
public struct AppTrafficReport: Codable, Equatable, Sendable {
    public var applications: [String: TrafficCounts]
    /// Packets no open connection of one application accounts for: incoming
    /// connections, or two applications talking to the same server before
    /// macOS says which local port each has.
    public var unattributed: TrafficCounts

    public init(applications: [String: TrafficCounts] = [:], unattributed: TrafficCounts = TrafficCounts()) {
        self.applications = applications
        self.unattributed = unattributed
    }
}

public enum AppTrafficMeasure: String, CaseIterable, Identifiable, Sendable {
    case bytes
    case packets

    public var id: String { rawValue }

    public func value(_ counts: TrafficCounts) -> UInt64 {
        self == .bytes ? counts.bytes : counts.packets
    }
}

/// The last half hour of per-application traffic, in steps of five seconds.
public struct AppTrafficHistory: Sendable {
    public static let windowSeconds = 1_800
    public static let stepSeconds = 5
    public static var stepCount: Int { windowSeconds / stepSeconds }

    public struct Series: Equatable, Identifiable, Sendable {
        public let application: String
        public let total: TrafficCounts
        /// One per finished step, oldest first. The step still filling up is
        /// left out: it would draw every line falling to zero at its end.
        public let steps: [TrafficCounts]
        public var id: String { application }
    }

    private struct Step: Sendable {
        let index: Int
        var applications: [String: TrafficCounts] = [:]
        var unattributed = TrafficCounts()
    }

    /// How many steps may pass without a report and still have been counted:
    /// the extension goes on for 30 seconds when nobody asks, and the next
    /// report then holds all of it.
    private static let countedWithoutReport = 30 / stepSeconds

    private var steps: [Step] = []
    public private(set) var firstRecordedAt: Date?

    public init() {}

    public mutating func record(_ report: AppTrafficReport, at now: Date) {
        var index = Self.index(now)
        if let last = steps.last?.index, index < last {
            // The clock was set back. A little is absorbed; after more than
            // that the kept steps say nothing about the time now shown.
            if last - index < Self.stepCount / 10 { index = last } else { self = AppTrafficHistory() }
        }
        if firstRecordedAt == nil { firstRecordedAt = now }
        if steps.last?.index != index { steps.append(Step(index: index)) }
        for (application, counts) in report.applications {
            steps[steps.count - 1].applications[application, default: TrafficCounts()] += counts
        }
        steps[steps.count - 1].unattributed += report.unattributed
        steps.removeAll { $0.index <= index - Self.stepCount }
    }

    /// The applications with the most of `measure`, most first. `chosen` is
    /// added at the end when it is not among them, also with nothing left to
    /// show: a row somebody picked must not go away under them.
    public func top(
        _ limit: Int = 10, by measure: AppTrafficMeasure, at now: Date, keeping chosen: String? = nil
    ) -> [Series] {
        let kept = steps(at: now)
        var totals: [String: TrafficCounts] = [:]
        for step in kept {
            for (application, counts) in step.applications { totals[application, default: TrafficCounts()] += counts }
        }
        var leading = Array(totals
            .filter { $0.value.packets > 0 }
            .sorted {
                let (left, right) = (measure.value($0.value), measure.value($1.value))
                return left == right ? $0.key < $1.key : left > right
            }
            .prefix(limit))
        if let chosen, !leading.contains(where: { $0.key == chosen }) {
            leading.append((key: chosen, value: totals[chosen] ?? TrafficCounts()))
        }
        let first = Self.index(now) - Self.stepCount + 1
        return leading.map { application, total in
            var points = [TrafficCounts](repeating: TrafficCounts(), count: Self.stepCount - 1)
            for step in kept where step.index - first < points.count {
                points[step.index - first] = step.applications[application] ?? TrafficCounts()
            }
            return Series(application: application, total: total, steps: points)
        }
    }

    public func unattributed(at now: Date) -> TrafficCounts {
        steps(at: now).reduce(into: TrafficCounts()) { $0 += $1.unattributed }
    }

    /// For each step of a series, whether anything was being counted then. No
    /// traffic and nobody counting are different things, and only the first
    /// may be drawn as a line at zero.
    public func counted(at now: Date) -> [Bool] {
        let first = Self.index(now) - Self.stepCount + 1
        var counted = [Bool](repeating: false, count: Self.stepCount - 1)
        var previous: Int?
        for step in steps where step.index <= Self.index(now) {
            var from = step.index
            if let previous, step.index - previous <= Self.countedWithoutReport { from = previous + 1 }
            for index in from...step.index where counted.indices.contains(index - first) { counted[index - first] = true }
            previous = step.index
        }
        // The newest report may simply not be here yet.
        if let previous, Self.index(now) - previous <= Self.countedWithoutReport {
            for index in previous...Self.index(now) where counted.indices.contains(index - first) { counted[index - first] = true }
        }
        return counted
    }

    /// When the step at `position` in a series began.
    public static func time(ofStep position: Int, at now: Date) -> Date {
        Date(timeIntervalSince1970: Double((index(now) - stepCount + 1 + position) * stepSeconds))
    }

    private func steps(at now: Date) -> [Step] {
        let last = Self.index(now)
        return steps.filter { $0.index > last - Self.stepCount && $0.index <= last }
    }

    private static func index(_ date: Date) -> Int {
        Int((date.timeIntervalSince1970 / Double(stepSeconds)).rounded(.down))
    }
}

/// Kept in a file from one run of the app to the next, so that an update or a
/// restart does not empty the chart.
extension AppTrafficHistory {
    /// Four numbers instead of four names and numbers: the names would be most
    /// of the file.
    private struct Saved: Codable {
        struct Step: Codable {
            var index: Int
            var applications: [String: [UInt64]]
            var unattributed: [UInt64]
        }

        var firstRecordedAt: Date
        var steps: [Step]
    }

    /// Nil when nothing was counted in the last half hour.
    public func saved(at now: Date) -> Data? {
        let kept = steps(at: now)
        guard let firstRecordedAt, !kept.isEmpty else { return nil }
        return try? JSONEncoder().encode(Saved(firstRecordedAt: firstRecordedAt, steps: kept.map { step in
            Saved.Step(index: step.index, applications: step.applications.mapValues(Self.numbers),
                       unattributed: Self.numbers(step.unattributed))
        }))
    }

    /// What is left of the half hour before `now`, or nil when nothing is.
    public init?(saved: Data, at now: Date) {
        guard let saved = try? JSONDecoder().decode(Saved.self, from: saved) else { return nil }
        self.init()
        let last = Self.index(now)
        for step in saved.steps.sorted(by: { $0.index < $1.index })
        where step.index > last - Self.stepCount && step.index <= last && step.index != steps.last?.index {
            guard let unattributed = Self.counts(step.unattributed) else { return nil }
            steps.append(Step(index: step.index, applications: step.applications.compactMapValues(Self.counts),
                              unattributed: unattributed))
        }
        guard !steps.isEmpty else { return nil }
        firstRecordedAt = min(saved.firstRecordedAt, now)
    }

    private static func numbers(_ counts: TrafficCounts) -> [UInt64] {
        [counts.bytesIn, counts.bytesOut, counts.packetsIn, counts.packetsOut]
    }

    private static func counts(_ numbers: [UInt64]) -> TrafficCounts? {
        guard numbers.count == 4 else { return nil }
        return TrafficCounts(bytesIn: numbers[0], bytesOut: numbers[1], packetsIn: numbers[2], packetsOut: numbers[3])
    }
}
