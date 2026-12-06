import XCTest
@testable import EgressViewAgentCore

final class AgentInlineFormatTests: XCTestCase {
    private func runs(_ text: String) -> [String] {
        AgentInlineFormat.segments(text).map { $0.bold ? "[\($0.text)]" : $0.text }
    }

    func testBoldRunsAreSplitOut() {
        XCTAssertEqual(runs("今週は、**通信量は減った**一方、**warn 62**です。"),
                       ["今週は、", "[通信量は減った]", "一方、", "[warn 62]", "です。"])
        XCTAssertEqual(runs("**最優先**"), ["[最優先]"])
    }

    func testUnpairedEmptyAndMultilineStayAsWritten() {
        XCTAssertEqual(runs("a ** b"), ["a ** b"])
        XCTAssertEqual(runs("x****y"), ["x****y"])
        XCTAssertEqual(runs("**行を\nまたがない**"), ["**行を\nまたがない**"])
        XCTAssertEqual(runs("** **"), ["** **"])
        XCTAssertEqual(runs(""), [""])
    }

    func testOnlyBoldIsApplied() {
        let text = AgentInlineFormat.attributed("**[x](https://evil.example)** and [y](https://evil.example)")
        XCTAssertEqual(String(text.characters), "[x](https://evil.example) and [y](https://evil.example)")
        for run in text.runs {
            XCTAssertNil(run.link)
        }
        let bold = text.runs.filter { $0.inlinePresentationIntent == .stronglyEmphasized }
        XCTAssertEqual(bold.count, 1)
    }
}
