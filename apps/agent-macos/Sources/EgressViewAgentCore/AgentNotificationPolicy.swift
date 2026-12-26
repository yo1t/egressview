import Foundation

public enum AgentNotificationKind: String, CaseIterable, Codable, Sendable {
    case threat
    case monitoring
    case hubDelivery
    case threatIntelChange
    case outboundAnomaly
    case recovery
    case newVersion

    /// The daily limit is for traffic that keeps producing notices. Losing
    /// sight of monitoring is told regardless, and so is a new version, which
    /// comes once and would otherwise never be told on a busy day.
    public var countsTowardDailyLimit: Bool { self != .monitoring && self != .newVersion }
}

/// Which notices the local history keeps.
public enum AgentNotificationHistoryPolicy {
    public static let capacity = 100
    /// Feed updates arrive many times a day and say the same thing. Without a
    /// limit of their own they took 93 of the 100 places on a real Mac, and
    /// pushed out the notices about traffic within five days.
    public static let threatIntelChangeCapacity = 20

    /// `entries` newest first, and what is kept of them in the same order.
    public static func kept<Entry>(_ entries: [Entry], kind: (Entry) -> AgentNotificationKind) -> [Entry] {
        var feedUpdates = 0
        return Array(entries.filter { entry in
            guard kind(entry) == .threatIntelChange else { return true }
            feedUpdates += 1
            return feedUpdates <= threatIntelChangeCapacity
        }.prefix(capacity))
    }
}

public enum AgentNotificationDailyLimit: Int, CaseIterable, Codable, Sendable {
    case five = 5
    case twelve = 12
    case twentyFive = 25
    /// Zero means that only the per-event cooldown limits delivery.
    case unlimited = 0

    public static let defaultValue = AgentNotificationDailyLimit.twelve
}

public struct AgentNotificationLimiterState: Codable, Equatable, Sendable {
    public var dayStartedAt: Date
    /// All notifications accepted today, including monitoring alerts that do
    /// not consume the configurable daily budget.
    public var sentToday: Int
    /// Notifications that count toward the configurable daily budget.
    public var dailyLimitCountToday: Int
    public var suppressedToday: Int
    public var lastSentByKey: [String: Date]

    public init(
        dayStartedAt: Date = Date(timeIntervalSince1970: 0),
        sentToday: Int = 0,
        dailyLimitCountToday: Int? = nil,
        suppressedToday: Int = 0,
        lastSentByKey: [String: Date] = [:]
    ) {
        self.dayStartedAt = dayStartedAt
        self.sentToday = sentToday
        self.dailyLimitCountToday = dailyLimitCountToday ?? sentToday
        self.suppressedToday = suppressedToday
        self.lastSentByKey = lastSentByKey
    }

    private enum CodingKeys: String, CodingKey {
        case dayStartedAt, sentToday, dailyLimitCountToday, suppressedToday, lastSentByKey
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        dayStartedAt = try values.decode(Date.self, forKey: .dayStartedAt)
        sentToday = try values.decode(Int.self, forKey: .sentToday)
        dailyLimitCountToday = try values.decodeIfPresent(
            Int.self, forKey: .dailyLimitCountToday
        ) ?? sentToday
        suppressedToday = try values.decodeIfPresent(Int.self, forKey: .suppressedToday) ?? 0
        lastSentByKey = try values.decode([String: Date].self, forKey: .lastSentByKey)
    }
}

/// Bounds local notifications before asking macOS to deliver them.
public struct AgentNotificationLimiter: Sendable {
    public static let defaultCooldown: TimeInterval = 60 * 60

    public private(set) var state: AgentNotificationLimiterState

    public init(state: AgentNotificationLimiterState = AgentNotificationLimiterState()) {
        self.state = state
    }

    public mutating func consume(
        key: String,
        now: Date = Date(),
        cooldown: TimeInterval = defaultCooldown,
        dailyLimit: AgentNotificationDailyLimit = .defaultValue,
        countsTowardDailyLimit: Bool = true
    ) -> Bool {
        if !Calendar.current.isDate(now, inSameDayAs: state.dayStartedAt)
            || now < state.dayStartedAt {
            state.dayStartedAt = now
            state.sentToday = 0
            state.dailyLimitCountToday = 0
            state.suppressedToday = 0
        }
        if let last = state.lastSentByKey[key], now.timeIntervalSince(last) < cooldown {
            return false
        }
        if countsTowardDailyLimit, dailyLimit != .unlimited,
           state.dailyLimitCountToday >= dailyLimit.rawValue {
            state.suppressedToday += 1
            return false
        }
        state.sentToday += 1
        if countsTowardDailyLimit { state.dailyLimitCountToday += 1 }
        state.lastSentByKey[key] = now
        state.lastSentByKey = state.lastSentByKey.filter {
            now.timeIntervalSince($0.value) < 7 * 24 * 60 * 60
        }
        return true
    }
}
