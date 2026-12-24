import XCTest
@testable import EgressViewAgentUI

final class AgentCardGridTests: XCTestCase {
    private func columns(_ width: CGFloat) -> Int {
        AgentCardGrid.columns(width: width, minimum: 190, spacing: 10)
    }

    func testMoreCardsFitSideBySideAsTheWindowWidens() {
        XCTAssertEqual(columns(389), 1)
        XCTAssertEqual(columns(390), 2)
        XCTAssertEqual(columns(1_070), 5)
        XCTAssertEqual(columns(1_600), 8)
    }

    func testAWidthThatIsTooSmallOrUnknownStillShowsOneColumn() {
        XCTAssertEqual(columns(0), 1)
        XCTAssertEqual(columns(100), 1)
        XCTAssertEqual(columns(.infinity), 1)
    }
}

final class AgentMetricRowTests: XCTestCase {
    func testTheHoneypotCardIsAsWideAsThreeOthersAndTheRowIsFilled() {
        let widths = AgentMetricRow.widths(count: 5, total: 1_094, spacing: 12)
        XCTAssertEqual(widths.count, 5)
        XCTAssertEqual(widths[4], widths[0] * 3 + 24, accuracy: 0.01)
        XCTAssertEqual(widths.reduce(0, +) + 12 * 4, 1_094, accuracy: 0.01)
    }

    func testAloneItTakesTheWholeRow() {
        XCTAssertEqual(AgentMetricRow.widths(count: 1, total: 800, spacing: 12), [800])
        XCTAssertEqual(AgentMetricRow.widths(count: 0, total: 800, spacing: 12), [])
    }
}
