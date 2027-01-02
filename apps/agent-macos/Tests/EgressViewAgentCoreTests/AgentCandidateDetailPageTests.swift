import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

/// The page one candidate opens to (P3-218).
final class AgentCandidateDetailPageTests: XCTestCase {
    private let day = Date(timeIntervalSince1970: 1_766_448_000)

    private func item(_ name: String, daysAgo: Double = 0) -> OutboundCandidate {
        OutboundCandidate(kind: .aboveUsual, at: day.addingTimeInterval(-daysAgo * 86_400),
                          application: name, destination: "one.example", bytesOut: 12 << 20, usualBytesOut: 1 << 20)
    }

    func test未回答は開いた時の並びのまま前後に進む() {
        let items = [item("a"), item("b"), item("c")]
        var review = AgentCandidateReview(items[1], unanswered: items)
        XCTAssertEqual(review.current, items[1])
        review.next()
        XCTAssertEqual(review.current, items[2])
        XCTAssertFalse(review.hasNext)
        review.next()
        XCTAssertEqual(review.current, items[2])
        review.previous(); review.previous(); review.previous()
        XCTAssertEqual(review.current, items[0])
        XCTAssertFalse(review.hasPrevious)
    }

    func test回答済みは1件だけを見る() {
        let review = AgentCandidateReview(item("done"), unanswered: [item("a"), item("b")])
        XCTAssertEqual(review.queue, [item("done")])
        XCTAssertFalse(review.hasNext || review.hasPrevious)
    }

    @MainActor
    func test並びは今日のカードから_回答済みを除く() {
        let today = item("today"), past = item("past", daysAgo: 1), answered = item("answered", daysAgo: 2)
        let change = DailyChange(
            kind: .aboveUsual, application: "today", destination: "one.example", bytes: today.bytesOut,
            periodStart: day, periodEnd: day.addingTimeInterval(3_600), candidateID: today.id
        )
        let view = AgentDailyChangesView(
            review: DailyChangeReview(
                candidateState: .ready, hoursReady: true, monitoredShare: 1, dayStart: day, generatedAt: day,
                changes: [change]
            ),
            report: OutboundCandidateReport(state: .ready, candidates: [past, answered, today], total: 3),
            judgments: [answered.id: OutboundCandidateJudgment(
                candidateID: answered.id, candidateAt: answered.at, verdict: .expected, judgedAt: day
            )], openLog: { _ in }
        )
        XCTAssertEqual(view.unansweredInOrder, [today, past])
    }

    func test縦軸の目盛りは最大を収める切りのよい量になる() {
        XCTAssertEqual(AgentCandidateDaysChart.ticks(0).last, 1_024)
        let days = [OutboundCandidateDetail.Day(start: day, bytesOut: 5 << 20, isCounted: true)]
        XCTAssertEqual(AgentCandidateDaysChart(days: days, usual: nil).largest, Double(5 << 20))
        let mib = Double(1 << 20)
        XCTAssertEqual(AgentCandidateDaysChart.ticks(130 * mib), [0, 100 * mib, 200 * mib])
        XCTAssertEqual(AgentCandidateDaysChart.ticks(1_434 * mib), [0, 1_024 * mib, 2_048 * mib])
        for largest in [1.0, 999, 1_023, 700 * mib, 1_023 * mib] {
            XCTAssertGreaterThanOrEqual(AgentCandidateDaysChart.ticks(largest).last ?? 0, largest)
        }
    }

    func test日付の目盛りは週に1つで端の日には付けない() {
        XCTAssertEqual(AgentCandidateDaysChart.labelledDays(30), [4, 11, 18, 25])
        for count in 0...31 {
            XCTAssertTrue(AgentCandidateDaysChart.labelledDays(count).allSatisfy { $0 >= 4 && $0 < count - 2 }, "\(count)")
        }
    }

    func test足りないものごとに理由を分けて言う() {
        func evidence(monitored: Int = 86_400, share: Double? = 1, partial: Bool = false, counted: Double? = nil) -> OutboundCandidateEvidence {
            OutboundCandidateEvidence(
                window: DateInterval(start: day, duration: 86_400), flows: [], flowTotal: 0, bytesOut: 0,
                monitoredSeconds: monitored, byteShare: share, rawHistoryIsPartial: partial, countedSeconds: counted
            )
        }
        func reasons(_ value: OutboundCandidateEvidence) -> Int { AgentCandidateLimits.texts(value).count }
        XCTAssertEqual(reasons(evidence()), 0)
        XCTAssertEqual(reasons(evidence(monitored: 40_000)), 1)
        XCTAssertEqual(reasons(evidence(monitored: 40_000, share: 0.5, partial: true)), 3)
        // Two separate hours of a day, both monitored in full, have no gap.
        XCTAssertEqual(reasons(evidence(monitored: 7_200, counted: 7_200)), 0)
    }
}
