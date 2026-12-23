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
