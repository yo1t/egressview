import XCTest
@testable import EgressViewAgentCore

final class AgentNotificationPolicyTests: XCTestCase {
    func test_同じ事象はcooldown中に繰り返さない() {
        let now = Date(timeIntervalSince1970: 10_000)
        var limiter = AgentNotificationLimiter()
        XCTAssertTrue(limiter.consume(key: "monitoring", now: now))
        XCTAssertFalse(limiter.consume(key: "monitoring", now: now.addingTimeInterval(3_599)))
        XCTAssertTrue(limiter.consume(key: "monitoring", now: now.addingTimeInterval(3_600)))
    }

    func test_異なる事象は独立して通知できる() {
        let now = Date(timeIntervalSince1970: 10_000)
        var limiter = AgentNotificationLimiter()
        XCTAssertTrue(limiter.consume(key: "monitoring", now: now))
        XCTAssertTrue(limiter.consume(key: "hub", now: now))
    }

    func test_日次上限は選択でき抑制数も記録する() {
        let now = Date(timeIntervalSince1970: 10_000)
        var limiter = AgentNotificationLimiter()
        for index in 0..<5 {
            XCTAssertTrue(limiter.consume(
                key: "event-\(index)", now: now, cooldown: 0, dailyLimit: .five
            ))
        }
        XCTAssertFalse(limiter.consume(
            key: "overflow", now: now, cooldown: 0, dailyLimit: .five
        ))
        XCTAssertEqual(limiter.state.suppressedToday, 1)
        XCTAssertTrue(limiter.consume(
            key: "tomorrow", now: now.addingTimeInterval(86_400), cooldown: 0,
            dailyLimit: .five
        ))
        XCTAssertEqual(limiter.state.suppressedToday, 0)
    }

    func test_無制限では日次上限を適用しない() {
        let now = Date(timeIntervalSince1970: 10_000)
        var limiter = AgentNotificationLimiter()
        for index in 0..<30 {
            XCTAssertTrue(limiter.consume(
                key: "event-\(index)", now: now, cooldown: 0, dailyLimit: .unlimited
            ))
        }
        XCTAssertEqual(limiter.state.sentToday, 30)
        XCTAssertEqual(limiter.state.suppressedToday, 0)
    }

    func test_監視通知は日次枠を消費せず上限到達後も通知する() {
        let now = Date(timeIntervalSince1970: 10_000)
        var limiter = AgentNotificationLimiter()
        for index in 0..<5 {
            XCTAssertTrue(limiter.consume(
                key: "regular-\(index)", now: now, cooldown: 0, dailyLimit: .five
            ))
        }

        XCTAssertTrue(limiter.consume(
            key: "monitoring-not-recording", now: now, cooldown: 3_600,
            dailyLimit: .five, countsTowardDailyLimit: false
        ))
        XCTAssertEqual(limiter.state.sentToday, 6)
        XCTAssertEqual(limiter.state.dailyLimitCountToday, 5)
        XCTAssertFalse(limiter.consume(
            key: "another-regular", now: now, cooldown: 0, dailyLimit: .five
        ))
    }

    func test_監視通知も同じ原因のcooldownは維持する() {
        let now = Date(timeIntervalSince1970: 10_000)
        var limiter = AgentNotificationLimiter()
        XCTAssertTrue(limiter.consume(
            key: "monitoring-not-recording", now: now,
            dailyLimit: .five, countsTowardDailyLimit: false
        ))
        XCTAssertFalse(limiter.consume(
            key: "monitoring-not-recording", now: now.addingTimeInterval(60),
            dailyLimit: .five, countsTowardDailyLimit: false
        ))
    }

    func test_時計が戻った場合も日次上限を安全に再開始する() {
        let now = Date(timeIntervalSince1970: 10_000)
        var limiter = AgentNotificationLimiter(state: AgentNotificationLimiterState(
            dayStartedAt: now,
            sentToday: AgentNotificationDailyLimit.defaultValue.rawValue,
            suppressedToday: 0,
            lastSentByKey: [:]
        ))
        XCTAssertTrue(limiter.consume(key: "clock-reset", now: now.addingTimeInterval(-60)))
    }

    func test_旧保存形式はsuppressedTodayなしでも読める() throws {
        let json = """
        {"dayStartedAt":0,"sentToday":3,"lastSentByKey":{}}
        """.data(using: .utf8)!
        let state = try JSONDecoder().decode(AgentNotificationLimiterState.self, from: json)
        XCTAssertEqual(state.sentToday, 3)
        XCTAssertEqual(state.dailyLimitCountToday, 3)
        XCTAssertEqual(state.suppressedToday, 0)
    }

    func test脅威情報の更新は20件までにして_ほかの通知を押し出さない() {
        let updates = (0..<150).map { (kind: AgentNotificationKind.threatIntelChange, id: $0) }
        var entries = updates
        entries.insert((.outboundAnomaly, 900), at: 100)
        entries.append((.threat, 901))
        let kept = AgentNotificationHistoryPolicy.kept(entries, kind: \.kind)
        XCTAssertEqual(kept.map(\.id), Array(0..<20) + [900, 901])
    }

    func test通知の履歴は全体で100件まで_新しいものを残す() {
        let entries = (0..<130).map { (kind: AgentNotificationKind.threat, id: $0) }
        XCTAssertEqual(AgentNotificationHistoryPolicy.kept(entries, kind: \.kind).map(\.id), Array(0..<100))
    }
}
