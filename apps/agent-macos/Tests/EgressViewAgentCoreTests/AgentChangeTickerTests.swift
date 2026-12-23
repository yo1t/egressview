import XCTest
import EgressViewAgentCore
@testable import EgressViewAgentUI

final class AgentChangeTickerTests: XCTestCase {
    func testALineThatFitsStandsStillAndALongerOneGoesAllTheWayRound() {
        XCTAssertNil(AgentMarqueeView.travel(line: 300, width: 800))
        XCTAssertNil(AgentMarqueeView.travel(line: 800, width: 800))
        XCTAssertNil(AgentMarqueeView.travel(line: 800, width: 0))
        XCTAssertEqual(AgentMarqueeView.travel(line: 1_000, width: 800), 1_000 + AgentMarqueeView.gap)
    }

    @MainActor func testTheMarkSaysUpDownOrSame() {
        func mark(_ now: Int, _ before: Int) -> String {
            AgentMovementMark.text(.init(kind: .application, name: "a", connections: now, previousConnections: before))
        }
        XCTAssertEqual(mark(150, 100), "▲50%")
        XCTAssertEqual(mark(50, 100), "▼50%")
        XCTAssertEqual(mark(100, 100), "±0%")
    }
}
