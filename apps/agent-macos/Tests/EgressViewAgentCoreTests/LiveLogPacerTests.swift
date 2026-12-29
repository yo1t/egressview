import XCTest
@testable import EgressViewAgentCore

/// How often the live connection log is allowed to read.
final class LiveLogPacerTests: XCTestCase {
    func test_時間のかかる絞り込みほど_間をあけて読み直す() {
        XCTAssertEqual(LiveLogPacer.interval(usual: 1, afterReadTaking: 0.01), 1)
        XCTAssertEqual(LiveLogPacer.interval(usual: 5, afterReadTaking: 0.03), 5)
        XCTAssertEqual(LiveLogPacer.interval(usual: 5, afterReadTaking: 0.2), 10)
        XCTAssertEqual(LiveLogPacer.interval(usual: 5, afterReadTaking: 0.7), 30)
        XCTAssertEqual(LiveLogPacer.interval(usual: 60, afterReadTaking: 9), 60, "never sooner than usual")
    }

    private let now = Date(timeIntervalSince1970: 10_000)

    func test一気に届いても読み出しは1回() {
        // A page load is dozens of flows inside a second.
        var pacer = LiveLogPacer(lastRefreshAt: now)
        XCTAssertNotNil(pacer.schedule(now: now))
        for _ in 0..<100 {
            XCTAssertNil(pacer.schedule(now: now), "burst中に追加の読み出しが積まれた")
        }
    }

    func test直前に読んでいれば待つ() {
        var pacer = LiveLogPacer(interval: 1, lastRefreshAt: now)
        let delay = pacer.schedule(now: now.addingTimeInterval(0.2))
        XCTAssertEqual(try XCTUnwrap(delay), 0.8, accuracy: 0.001)
    }

    func test間隔を過ぎていれば待たない() {
        var pacer = LiveLogPacer(interval: 1, lastRefreshAt: now)
        let delay = pacer.schedule(now: now.addingTimeInterval(30))
        XCTAssertEqual(try XCTUnwrap(delay), 0, accuracy: 0.001)
    }

    func test読み出し後はまた予約できる() {
        var pacer = LiveLogPacer(interval: 1, lastRefreshAt: now)
        _ = pacer.schedule(now: now)
        pacer.refreshed(at: now.addingTimeInterval(1))
        XCTAssertNotNil(pacer.schedule(now: now.addingTimeInterval(2)))
    }

    func test取り消しても次が予約できる() {
        // The defect this prevents: a pending read abandoned because the tab
        // changed would leave the pacer believing one is still coming, and the
        // log would never update again -- quietly, which is the worst way for
        // a live screen to stop.
        var pacer = LiveLogPacer(interval: 1, lastRefreshAt: now)
        _ = pacer.schedule(now: now)
        pacer.cancelled()
        XCTAssertNotNil(pacer.schedule(now: now.addingTimeInterval(2)), "予約が永久に残った")
    }

    func test間隔は取り込み周期から導かれる() {
        // Slower than the drain would leave arrived rows off the screen.
        XCTAssertEqual(LiveLogPacer.defaultInterval, FullMonitoringXPC.pollInterval)
        XCTAssertGreaterThan(FullMonitoringXPC.pollInterval, 0)
        XCTAssertLessThanOrEqual(LiveLogPacer.defaultInterval, FullMonitoringXPC.drainInterval)
    }

    /// The network tab follows arrivals through the same rule at its own pace.
    ///
    /// It used to redraw on a 15-second timer alone, which is what "this period
    /// at a glance" being 15 seconds stale meant. Following arrivals is what
    /// makes it live; a slower interval than the log's is what keeps that from
    /// becoming a read per second for totals nobody reads line by line.
    func test概要は独自の間隔でまとめて読む() {
        var pacer = LiveLogPacer(interval: 5, lastRefreshAt: now)
        let delay = pacer.schedule(now: now.addingTimeInterval(1))
        XCTAssertEqual(try XCTUnwrap(delay), 4, accuracy: 0.001)
        // Still one read for a burst, which is the whole point of reusing this.
        for _ in 0..<50 {
            XCTAssertNil(pacer.schedule(now: now.addingTimeInterval(1)))
        }
    }

    func test30日だけ概要を30秒ごとに読む() {
        XCTAssertEqual(TimeScale.month.networkFollowInterval, 30)
        for scale in TimeScale.allCases where scale != .month {
            XCTAssertEqual(scale.networkFollowInterval, scale.liveFollowInterval)
        }
        // The log filtered to one app keeps following a month closely.
        XCTAssertEqual(TimeScale.month.liveFollowInterval, 5)
    }

    func test期間の変更などで読んだ直後は間隔だけ待つ() {
        var pacer = LiveLogPacer(interval: 30)
        pacer.readElsewhere(at: now)
        XCTAssertEqual(try XCTUnwrap(pacer.schedule(now: now.addingTimeInterval(2))), 28, accuracy: 0.001)
        // A read for another reason does not queue a second one.
        pacer.readElsewhere(at: now.addingTimeInterval(3))
        XCTAssertNil(pacer.schedule(now: now.addingTimeInterval(4)))
    }

    func test15秒のタイマーは30秒の間隔を縮めない() {
        var pacer = LiveLogPacer(interval: 30)
        XCTAssertTrue(pacer.isTimerReadDue(now: now), "一度も読んでいないのに読まない")
        pacer.readElsewhere(at: now)
        XCTAssertFalse(pacer.isTimerReadDue(now: now.addingTimeInterval(15)))
        XCTAssertTrue(pacer.isTimerReadDue(now: now.addingTimeInterval(29.9)))
        _ = pacer.schedule(now: now.addingTimeInterval(20))
        XCTAssertFalse(pacer.isTimerReadDue(now: now.addingTimeInterval(30)), "予約と重ねて読む")
        pacer.cancelled()
        XCTAssertTrue(pacer.isTimerReadDue(now: now.addingTimeInterval(30)))
    }
}
