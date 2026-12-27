import AppKit
import XCTest
@testable import EgressViewAgentUI

@MainActor
final class AgentAboutTextTests: XCTestCase {
    func test発行元とライセンスへのリンクが開ける形で入る() {
        let text = AgentAboutText.credits(thirdPartyNotices: "Natural Earth")
        var links: [String: URL] = [:]
        text.enumerateAttributes(in: NSRange(location: 0, length: text.length)) { attributes, range, _ in
            XCTAssertNotNil(attributes[.foregroundColor], "without one the text is black in Dark Mode")
            if let url = attributes[.link] as? URL {
                links[text.attributedSubstring(from: range).string] = url
            }
        }
        XCTAssertEqual(links["www.egressview.com"]?.host, "www.egressview.com")
        XCTAssertEqual(links["github.com/yo1t/egressview"]?.absoluteString, "https://github.com/yo1t/egressview")
        XCTAssertNotNil(links["GNU AGPL v3.0"]?.fragment, "to the README's license section")
        XCTAssertTrue(text.string.hasSuffix("Natural Earth"))
        XCTAssertFalse(AgentAboutText.credits(thirdPartyNotices: nil).string.contains("Natural Earth"))
    }
}
