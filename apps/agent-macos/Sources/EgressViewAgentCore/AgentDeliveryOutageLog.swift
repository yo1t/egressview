import Foundation

/// A time when nothing reached the Hub for five minutes or more.
///
/// The settings screen shows what delivery is doing now. Once it works again,
/// nothing could say that it had stopped, for how long, or why. No address,
/// no Hub name and no destination is in here.
public struct AgentDeliveryOutage: Codable, Equatable, Sendable {
    public enum Cause: String, Codable, Sendable {
        case noNetwork, noAnswer, hubError, authorization, rateLimited, refused, incompatible, clockOff, notStored

        init(statusCode: Int?) {
            switch statusCode {
            case nil: self = .noAnswer
            case 401, 403: self = .authorization
            case 429: self = .rateLimited
            case let code? where code >= 500: self = .hubError
            default: self = .refused
            }
        }
    }

    public internal(set) var startedAt: Date
    /// Nil while it lasts.
    public internal(set) var endedAt: Date?
    /// Whether it ended because the person turned delivery off, rather than
    /// because the Hub took something.
    public internal(set) var turnedOff = false
    /// The cause seen most often: a Hub that is starting again answers with
    /// an error or two at the end of hours of no answer at all.
    public var cause: Cause {
        causes.max { ($0.value, $1.key) < ($1.value, $0.key) }.flatMap { Cause(rawValue: $0.key) } ?? .noAnswer
    }
    var causes: [String: Int]
    /// The most observations waiting at once.
    public internal(set) var peakWaiting: Int
    /// Observations dropped meanwhile that the Hub will never get.
    public internal(set) var lost = 0

    public func duration(now: Date = Date()) -> TimeInterval {
        max(0, (endedAt ?? now).timeIntervalSince(startedAt))
    }
}

/// The outages, oldest first, in a small file beside the queue.
///
/// Only those of five minutes or more, the same bound as the notification:
/// most failures are over in seconds, and a list of those would push the
/// outage someone is looking for out of sight.
public final class AgentDeliveryOutageLog: @unchecked Sendable {
    public static let limit = 50
    public static let minimumDuration = AgentDeliveryHealthEvaluator.defaultGrace
    static let fileName = "delivery-outages.json"
    /// How often the numbers of an outage that goes on are saved again.
    private static let saveInterval: TimeInterval = 600

    private let fileURL: URL
    private let awakeTime: @Sendable () -> TimeInterval
    private let lock = NSLock()
    private var recorded: [AgentDeliveryOutage]
    private var current: AgentDeliveryOutage?
    private var isRecorded = false
    private var awakeAtStart: TimeInterval = 0
    private var lostAtStart: Int?
    private var savedAt = Date.distantPast

    /// - Parameter awakeTime: a clock that stands still while the Mac sleeps.
    ///   A Mac that sleeps all night with its network off has not had an
    ///   outage of eight hours.
    public init(
        fileURL: URL,
        awakeTime: @escaping @Sendable () -> TimeInterval = { AgentDeliveryOutageLog.secondsAwake() }
    ) {
        self.fileURL = fileURL
        self.awakeTime = awakeTime
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        recorded = (try? Data(contentsOf: fileURL)).flatMap {
            try? decoder.decode([AgentDeliveryOutage].self, from: $0)
        } ?? []
        // One that was going on when the app stopped still is, until the Hub
        // takes something.
        if let last = recorded.last, last.endedAt == nil {
            current = last
            isRecorded = true
            recorded.removeLast()
        }
    }

    public convenience init?(fileManager: FileManager = .default) {
        guard let container = fileManager.containerURL(
            forSecurityApplicationGroupIdentifier: ObservationJournal.appGroupIdentifier
        ) else { return nil }
        self.init(fileURL: container.appendingPathComponent(Self.fileName))
    }

    private static let origin = SuspendingClock.now

    /// Seconds this process has spent with the Mac awake. Counted from its own
    /// start, so nothing about when the Mac started is read.
    public static func secondsAwake() -> TimeInterval {
        let passed = origin.duration(to: .now).components
        return TimeInterval(passed.seconds) + TimeInterval(passed.attoseconds) / 1e18
    }

    /// Oldest first, the one going on last.
    public var outages: [AgentDeliveryOutage] {
        lock.withLock { recorded + (isRecorded ? current.map { [$0] } ?? [] : []) }
    }

    /// An attempt did not go through, or none can be made.
    func failed(_ cause: AgentDeliveryOutage.Cause, at date: Date, queue: AgentDeliveryQueueStatus) {
        lock.withLock {
            if current == nil {
                current = AgentDeliveryOutage(startedAt: date, causes: [:], peakWaiting: 0)
                isRecorded = false
                awakeAtStart = awakeTime()
                lostAtStart = nil
            }
            current?.causes[cause.rawValue, default: 0] += 1
            updateLocked(at: date, queue: queue)
        }
    }

    /// More is waiting while delivery is stopped. Some causes make no further
    /// attempts, so this is what notices that five minutes have passed.
    func waiting(at date: Date, queue: AgentDeliveryQueueStatus) {
        lock.withLock { updateLocked(at: date, queue: queue) }
    }

    /// The Hub took something, or nothing is waiting any more.
    func ended(at date: Date, turnedOff: Bool = false) {
        lock.withLock {
            guard var outage = current else { return }
            current = nil
            guard isRecorded || awakeTime() - awakeAtStart >= Self.minimumDuration else { return }
            isRecorded = false
            outage.endedAt = max(date, outage.startedAt)
            outage.turnedOff = turnedOff
            recorded.append(outage)
            saveLocked(at: date)
        }
    }

    private func updateLocked(at date: Date, queue: AgentDeliveryQueueStatus) {
        guard var outage = current else { return }
        let lost = queue.queueOverflowCount
            + (queue.contractRejectionReasons[AgentDeliveryQueue.ContractRejection.outsideHubRetention.rawValue] ?? 0)
        // Counted from what this outage had already lost before a restart.
        let base = lostAtStart ?? (lost - outage.lost)
        lostAtStart = base
        outage.lost = max(outage.lost, lost - base)
        outage.peakWaiting = max(outage.peakWaiting, queue.pendingCount)
        current = outage
        if !isRecorded {
            guard awakeTime() - awakeAtStart >= Self.minimumDuration else { return }
            isRecorded = true
            saveLocked(at: date)
        } else if abs(date.timeIntervalSince(savedAt)) >= Self.saveInterval {
            saveLocked(at: date)
        }
    }

    /// Being unable to keep the list must never be what stops delivery.
    private func saveLocked(at date: Date) {
        savedAt = date
        if recorded.count > Self.limit { recorded.removeFirst(recorded.count - Self.limit) }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        guard let data = try? encoder.encode(recorded + (isRecorded ? current.map { [$0] } ?? [] : [])) else { return }
        try? data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
    }
}
