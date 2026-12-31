import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

/// "Why" a destination is listed reads in the language of the app, whichever
/// Hub sent the list.
final class ThreatTagNoteTests: XCTestCase {
    private var previous: String?
    private let hosted = "URLhaus: malware hosted on files.example.net"

    override func setUp() {
        super.setUp()
        previous = UserDefaults.standard.string(forKey: AgentLanguage.defaultsKey)
        AgentStrings.resourceDirectoryOverride = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()   // EgressViewAgentCoreTests
            .deletingLastPathComponent()   // Tests
            .deletingLastPathComponent()   // agent-macos
            .appendingPathComponent("Xcode/Host")
    }

    override func tearDown() {
        UserDefaults.standard.set(previous, forKey: AgentLanguage.defaultsKey)
        super.tearDown()
    }

    private func reason(_ tag: String?, _ language: AgentLanguage) -> String {
        UserDefaults.standard.set(language.rawValue, forKey: AgentLanguage.defaultsKey)
        return AgentThreatText.reason(tag)
    }

    func testAnOlderHubsJapaneseNoteIsKeptInEnglish() {
        let indicator = ThreatIndicator(
            kind: .domain, value: "files.example.net", source: "urlhaus",
            tag: "\(hosted) (正規サービス — 要パス確認)", confidence: .low
        )
        XCTAssertEqual(indicator.tag, "\(hosted) (legitimate service — check the URL path)")
    }

    func testTheNoteFollowsTheLanguageOfTheApp() {
        for tag in ["\(hosted) (正規サービス — 要パス確認)", "\(hosted) (legitimate service — check the URL path)"] {
            XCTAssertEqual(reason(tag, .english), "\(hosted) (legitimate service — check the URL path)")
            XCTAssertEqual(reason(tag, .japanese), "\(hosted) (正規サービス — 要パス確認)")
        }
        XCTAssertEqual(reason("X (compromised legitimate site)", .japanese), "X (改ざんされた正規サイト)")
        XCTAssertEqual(reason("X (改ざんされた正規サイト)", .english), "X (compromised legitimate site)")
        XCTAssertEqual(reason("X (file hosting service)", .japanese), "X (ファイル共有サービス)")
    }

    func testOtherTagsAreLeftAlone() {
        XCTAssertEqual(reason("Feodo C2 (Emotet/Dridex/TrickBot)", .japanese), "Feodo C2 (Emotet/Dridex/TrickBot)")
        XCTAssertEqual(reason(nil, .english), "Listed")
    }
}
