import AppKit
import XCTest
@testable import EgressViewAgentUI

final class AgentClipboardTests: XCTestCase {
    func testコピーは前の内容を置き換え空の行を残さない() {
        let pasteboard = NSPasteboard(name: NSPasteboard.Name("com.egressview.agent.tests.copy"))
        defer { pasteboard.releaseGlobally() }
        AgentClipboard.copy("before", to: pasteboard)
        AgentClipboard.copy(AgentClipboard.lines(["Example Photos", nil, "", " 7.39 GB "]), to: pasteboard)
        XCTAssertEqual(pasteboard.string(forType: .string), "Example Photos\n7.39 GB")
    }

    func test選んだ行だけを表の順に列ごとに区切ってコピーする() {
        struct Row: Identifiable { let id: Int; let name: String }
        let copy = AgentRowCopy(
            rows: [Row(id: 3, name: "c"), Row(id: 1, name: "a\tb\nc"), Row(id: 2, name: "x")], selection: []
        ) { [String($0.id), $0.name] }
        XCTAssertEqual(copy.text([1, 3, 99]), "3\tc\n1\ta b c")
        XCTAssertEqual(copy.text([]), "")
    }
}
