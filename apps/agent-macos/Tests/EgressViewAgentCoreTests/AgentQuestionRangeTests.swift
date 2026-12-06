import XCTest
@testable import EgressViewAgentCore

final class AgentQuestionRangeTests: XCTestCase {
    private var calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Tokyo")!
        return calendar
    }()
    // Sunday 2026-12-06 17:50 in Tokyo.
    private lazy var now = calendar.date(from: DateComponents(year: 2026, month: 12, day: 6, hour: 17, minute: 50))!
    private func at(_ month: Int, _ day: Int, _ hour: Int = 0) -> Date {
        calendar.date(from: DateComponents(year: 2026, month: month, day: day, hour: hour))!
    }
    private func span(_ question: String) -> TimeInterval? {
        AgentQuestionRange.range(in: question, now: now, calendar: calendar).map { $0.to.timeIntervalSince($0.from) }
    }

    func testRollingPeriods() {
        XCTAssertEqual(span("この1週間の状況と脅威を教えて"), 7 * 86_400)
        XCTAssertEqual(span("過去１週間"), 7 * 86_400)
        XCTAssertEqual(span("直近3日で増えた通信は？"), 3 * 86_400)
        XCTAssertEqual(span("24時間の変化"), 86_400)
        XCTAssertEqual(span("ここ十四日"), 14 * 86_400)
        XCTAssertEqual(span("past 2 weeks"), 14 * 86_400)
        XCTAssertEqual(span("What changed in the past week?"), 7 * 86_400)
        XCTAssertEqual(span("last 24 hours"), 86_400)
    }

    func testCalendarPeriodsInLocalTime() {
        XCTAssertEqual(AgentQuestionRange.range(in: "昨日は？", now: now, calendar: calendar),
                       .init(from: at(12, 5), to: at(12, 6), clamped: false))
        XCTAssertEqual(AgentQuestionRange.range(in: "一昨日", now: now, calendar: calendar),
                       .init(from: at(12, 4), to: at(12, 5), clamped: false))
        XCTAssertEqual(AgentQuestionRange.range(in: "今日", now: now, calendar: calendar),
                       .init(from: at(12, 6), to: now, clamped: false))
        // Weeks start on Monday: 2026-11-30.
        XCTAssertEqual(AgentQuestionRange.range(in: "今週", now: now, calendar: calendar),
                       .init(from: at(11, 30), to: now, clamped: false))
        XCTAssertEqual(AgentQuestionRange.range(in: "先週", now: now, calendar: calendar),
                       .init(from: at(11, 23), to: at(11, 30), clamped: false))
    }

    func testLongerThanThirtyDaysIsNarrowedAndFlagged() {
        let range = AgentQuestionRange.range(in: "過去3か月", now: now, calendar: calendar)
        XCTAssertEqual(range?.clamped, true)
        XCTAssertEqual(range.map { $0.to.timeIntervalSince($0.from) }, AgentQuestionRange.maximum)
        XCTAssertEqual(AgentQuestionRange.range(in: "過去30日", now: now, calendar: calendar)?.clamped, false)
    }

    func testNoPeriodKeepsTheWindowPeriod() {
        XCTAssertNil(AgentQuestionRange.range(in: "Tailscaleは安全？", now: now, calendar: calendar))
        XCTAssertNil(AgentQuestionRange.range(in: "", now: now, calendar: calendar))
        XCTAssertNil(span("過去0日"))
    }

    func testKanjiNumbers() {
        XCTAssertEqual(AgentQuestionRange.toNumber("十四"), 14)
        XCTAssertEqual(AgentQuestionRange.toNumber("二十"), 20)
        XCTAssertEqual(AgentQuestionRange.toNumber("三"), 3)
        XCTAssertNil(AgentQuestionRange.toNumber("百"))
    }
}
