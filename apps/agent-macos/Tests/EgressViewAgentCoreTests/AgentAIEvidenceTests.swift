import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

/// From a sentence of an AI answer to the records behind it (P3-219).
final class AgentAIEvidenceTests: XCTestCase {
    private let day = Date(timeIntervalSince1970: 1_766_448_000)
    private let mib: UInt64 = 1 << 20

    private var photos: OutboundCandidate {
        OutboundCandidate(kind: .aboveUsual, at: day, application: "Example Photos",
                          destination: "storage.example.com", bytesOut: 1_434 * mib, usualBytesOut: 120 * mib)
    }

    private var sync: OutboundCandidate {
        OutboundCandidate(kind: .unusualHour, at: day, application: "com.example.sync", destination: "relay.example.net",
                          bytesOut: 12 * mib, usualBytesOut: 100_000,
                          unusualHours: .init(hours: [day, day.addingTimeInterval(3_600)], began: [day], process: "Example Sync"))
    }

    private func context() throws -> AgentLocalInsightContext {
        func total(_ app: String, _ host: String, _ count: Int, unknown: Int = 0) -> AppDestinationTotal {
            .init(processName: app, destination: host, sessionCount: count, bytes: UInt64(count) * mib, observationsWithoutBytes: unknown)
        }
        let report = OutboundCandidateReport(state: .ready, candidates: [photos, sync], total: 2)
        let review = DailyChangeReview(
            candidateState: .ready, hoursReady: true, monitoredShare: 1, dayStart: day, generatedAt: day,
            changes: [0.0, 1, 5].map {
                DailyChange(kind: .unusualHour, application: "Example Mail", destination: nil, bytes: 1_000,
                            periodStart: day.addingTimeInterval($0 * 3_600), periodEnd: day.addingTimeInterval(($0 + 1) * 3_600))
            }
        )
        var context = try AgentLocalInsightBuilder.build(
            current: [total("Example Photos", "storage.example.com", 80, unknown: 3), total("Example Browser", "cdn.example.net", 50),
                      total("", "192.0.2.7", 10)],
            previous: [total("Example Browser", "cdn.example.net", 60)],
            periodStart: day, periodEnd: day.addingTimeInterval(86_400),
            candidates: AgentLocalInsightCandidateList(report: report, judgments: [:]), today: review
        ).context
        context.honeypots = AgentLocalInsightHoneypots(
            watching: true, attempts: [DecoyAttempt(at: day, sourceAddress: "192.0.2.93", ports: [3389])], attemptsAreAtLeast: false
        )
        return context
    }

    private func read(_ answer: String) throws -> (text: String, evidence: AgentAIAnswerEvidence?) {
        let answer = AgentAIEvidenceReader.read(answer, question: "気になる点は？", context: try context())
        return (answer.text, answer.evidence)
    }

    // MARK: What is sent

    func test渡すのは短い番号だけで_開くための情報は送らない() throws {
        let json = String(decoding: try context().encodedPreview(), as: UTF8.self)
        for ref in ["s1", "a1", "a3", "d1", "c1", "c2", "t1", "h1"] { XCTAssertTrue(json.contains("\"ref\" : \"\(ref)\""), ref) }
        XCTAssertFalse(json.contains("source\""))
        XCTAssertFalse(json.contains("\"hours\""))
        XCTAssertFalse(json.contains("unusualHours\" : {"))
        // The connections without a size are sent for the totals, as before,
        // and not for each name.
        XCTAssertEqual(json.components(separatedBy: "connectionsWithoutBytes").count - 1, 3)
    }

    func test量は画面と同じ書き方で_時刻はこのMacの時刻で渡す() throws {
        let tokyo = try XCTUnwrap(TimeZone(identifier: "Asia/Tokyo"))
        let context = try context()
        let json = String(decoding: try context.encodedPreview(timeZone: tokyo), as: UTF8.self)
        let sent = 1_434 * mib
        XCTAssertTrue(json.contains("\"bytesOut\" : \"\(AgentDailyChangesView.size(sent)) (\(sent) bytes)\""))
        XCTAssertTrue(json.contains("\"usualBytesOut\" : \"\(AgentDailyChangesView.size(120 * mib)) (\(120 * mib) bytes)\""))
        XCTAssertTrue(json.contains("\"periodStart\" : \"2025-12-23T09:00:00+09:00\""), json)
        XCTAssertNil(json.range(of: #"\d\d:\d\d:\d\dZ"#, options: .regularExpression))
        // No amount goes as a bare number.
        XCTAssertNil(json.range(of: #""(measuredBytes|bytes|bytesOut|usualBytesOut)" : \d"#, options: .regularExpression))
    }

    func test量は渡した形からも数からも読み戻せる() throws {
        for json in ["[7935000000]", "[\"7.39 GB (7935000000 bytes)\"]"] {
            XCTAssertEqual(try JSONDecoder().decode([AgentShownBytes].self, from: Data(json.utf8)).first?.wrappedValue, 7_935_000_000)
        }
        XCTAssertThrowsError(try JSONDecoder().decode([AgentShownBytes].self, from: Data("[\"many\"]".utf8)))
    }

    // MARK: Reading

    func test番号を外した文と_渡した項目の数字を組にする() throws {
        let (text, evidence) = try read("* Example Photosの送信が増えています [c1]。\n* 全体の接続は140件です [s1]")
        XCTAssertEqual(text, "* Example Photosの送信が増えています。\n* 全体の接続は140件です")
        let found = try XCTUnwrap(evidence)
        XCTAssertEqual(found.statements.map(\.text), ["Example Photosの送信が増えています。", "全体の接続は140件です"])
        XCTAssertEqual(found.items(for: found.statements[0]).first?.candidate, photos)
        let total = try XCTUnwrap(found.items(for: found.statements[1]).first)
        XCTAssertEqual([total.connections, total.previousConnections, total.connectionsWithoutBytes], [140, 60, 3])
    }

    func testモデルごとの書き方の揺れを読む() throws {
        for (answer, refs) in [
            ("- 最も多い[ref a1][ref c2]。", ["a1", "c2"]), ("[h1] おとりポートへの試行が1回あります。", ["h1"]),
            ("- 増えました [current][previous]", ["s1"]), ("- 9時から [periodStart][periodEnd]", ["s1"]), ("- 増えました [a2, d2]", ["a2", "d2"]),
            ("- 増えました（a2、d2）", ["a2", "d2"]), ("- 増えました【d2】", ["d2"]), ("- 増えました `[d2]`", ["d2"]),
            ("- 増えました\n[d2]", ["d2"]), ("増えました [d2]\n[", ["d2"]), ("- 増えました [refs: d2]", ["d2"]),
        ] as [(String, [String])] {
            let evidence = try read(answer).evidence
            XCTAssertEqual(evidence?.statements.first?.refs, refs, answer)
            XCTAssertEqual(evidence?.statements.count, 1, answer)
            XCTAssertFalse(evidence?.statements.first?.text.contains(where: "[]()【】`".contains) ?? true, answer)
        }
    }

    func test計算用のバイト数は回答に残さない() throws {
        let (text, evidence) = try read("- 送信は1.4 GB (1503657984 bytes) です [c1]\n- 512 (512 bytes) と10 MB（10485760 bytes）")
        XCTAssertEqual(text, "- 送信は1.4 GB です\n- 512 (512 bytes) と10 MB")
        XCTAssertEqual(evidence?.statements.first?.text, "送信は1.4 GB です")
    }

    func test渡していない番号は開けないと分かるようにする() throws {
        let evidence = try XCTUnwrap(try read("- 別のアプリかもしれません [c9]\n- 増えました [d2][a77]").evidence)
        XCTAssertEqual(evidence.statements.map(\.refs), [[], ["d2"]])
        XCTAssertEqual(evidence.statements.map(\.namesUnknown), [true, true])
        XCTAssertEqual(evidence.items.map(\.ref), ["d2"])
    }

    func test回答の言葉は番号と取り違えない() throws {
        for answer in ["- ポート3389 (c9) です", "- 一覧 [詳細] を見てください", "- [a1b2] という名前です", "- a1とd1を見ました"] {
            let (text, evidence) = try read(answer)
            XCTAssertEqual(text, answer)
            XCTAssertNil(evidence, answer)
        }
    }

    func test番号のない回答は今までどおり1つの文章のまま() throws {
        let (text, evidence) = try read("目立つ変化はありません。\n確かめることもありません。")
        XCTAssertEqual(text, "目立つ変化はありません。\n確かめることもありません。")
        XCTAssertNil(evidence)
        XCTAssertEqual(try read("[c1]").text, "[c1]")
    }

    func test同じ通信を指す番号は候補の1枚にまとめる() throws {
        let evidence = try XCTUnwrap(try read("- 増えました [c1][a1][d1]\n- 夜に動きました [c2][a2][c2]").evidence)
        XCTAssertEqual(evidence.statements.map(\.refs), [["c1"], ["c2", "a2"]])
    }

    func test名前のないアプリは記録を出すだけで開かない() throws {
        let item = try XCTUnwrap(try read("- 名前のないものがあります [a3]").evidence?.items.first)
        XCTAssertNil(item.application)
        XCTAssertFalse(item.opensLog)
        XCTAssertNil(AgentAIEvidenceText.action(item))
        XCTAssertFalse(AgentAIEvidenceText.title(item).isEmpty)
    }

    func test離れた時間は離れたまま数える() throws {
        let item = try XCTUnwrap(try read("- 珍しい時間です [t1]").evidence?.items.first)
        XCTAssertEqual(item.periods, [DateInterval(start: day, duration: 7_200),
                                      DateInterval(start: day.addingTimeInterval(18_000), duration: 3_600)])
    }

    // MARK: Kept with the message

    func test会話を保存して読み直しても同じ記録を開ける() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent("h.jsonl")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let (text, evidence) = try read("- 増えました [c1][s1]\n- 夜 [c2][t1]\n- 試行 [h1]")
        let message = AgentAIConversationMessage(
            conversationID: UUID(), requestID: UUID(), role: .assistant, body: text, createdAt: day, model: "m", evidence: evidence
        )
        try AgentAIConversationStore(fileURL: url).append(message)
        let restored = try XCTUnwrap(try AgentAIConversationStore(fileURL: url).messages().first)
        XCTAssertEqual(restored, message)
        XCTAssertEqual(restored.evidence?.items.compactMap { $0.candidate?.id }, [photos.id, sync.id])
        XCTAssertFalse(restored.body.contains("["))
    }

    func test番号のない前の版の会話も読める() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: url) }
        let id = UUID().uuidString
        try Data(#"{"body":"old","conversationID":"\#(id)","createdAt":"2026-12-24T12:00:00Z","id":"\#(id)","model":"m","provider":"ollama","requestID":"\#(id)","role":"assistant","status":"complete"}"#.utf8 + [0x0A]).write(to: url)
        let old = try XCTUnwrap(try AgentAIConversationStore(fileURL: url).messages().first)
        XCTAssertEqual(old.body, "old")
        XCTAssertNil(old.evidence)
    }

    // MARK: What can be read now

    private func evidence(
        application: String? = nil, destination: String? = nil, periods: [DateInterval], connections: Int? = nil, bytes: UInt64? = nil
    ) -> AgentAIEvidence {
        AgentAIEvidence(
            ref: "a1", kind: destination != nil ? .destination : application != nil ? .application : .total,
            application: application, destination: destination, periods: periods, connections: connections, bytes: bytes
        )
    }

    func test過ぎた期間のその記録の通信だけを読む() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try ObservationStore(fileURL: directory.appendingPathComponent("o.sqlite"))
        let start = Date(timeIntervalSince1970: (Date().timeIntervalSince1970 / 3_600).rounded(.down) * 3_600 - 4 * 86_400)
        func add(_ app: String, _ host: String?, _ hours: Double, _ port: UInt16) throws {
            let at = start.addingTimeInterval(hours * 3_600)
            try store.append([ConnectionObservation(
                networkProtocol: .tcp, localAddress: "192.0.2.5", localPort: port, remoteAddress: "203.0.113.9", remotePort: 443,
                processID: 1, processName: app, bundleID: nil, firstObservedAt: at, lastObservedAt: at,
                bytesIn: 10, bytesOut: 5, collector: .networkExtension, confidence: .exact, remoteHostname: host
            )])
        }
        try add("curl", "one.example", -1, 1)
        try add("curl", "one.example", 0, 2)
        try add("curl", nil, 30, 3)
        try add("curl-helper", "one.example", 31, 4)
        try add("curl", "one.example", 47, 5)
        try add("curl", "one.example", 48, 6)
        let two = [DateInterval(start: start, duration: 2 * 86_400)]
        let byApp = try store.evidenceConnections(for: evidence(application: "curl", periods: two))
        XCTAssertEqual(byApp.rows.map(\.localPort), [5, 3, 2])
        XCTAssertEqual([byApp.connections, Int(byApp.bytes)], [3, 45])
        XCTAssertEqual(try store.evidenceConnections(for: evidence(destination: "one.example", periods: two)).connections, 3)
        XCTAssertEqual(try store.evidenceConnections(for: evidence(destination: "203.0.113.9", periods: two)).connections, 1)
        XCTAssertEqual(try store.evidenceConnections(for: evidence(periods: two)).connections, 4)
        // Only the hours named, not what lies between them.
        let hours = [0.0, 47].map { DateInterval(start: start.addingTimeInterval($0 * 3_600), duration: 3_600) }
        XCTAssertEqual(try store.evidenceConnections(for: evidence(application: "curl", periods: hours)).rows.map(\.localPort), [5, 2])
        // The count is of all of them even when the list is cut.
        let short = try store.evidenceConnections(for: evidence(periods: two), limit: 2)
        XCTAssertEqual([short.rows.count, short.connections], [2, 4])
        XCTAssertEqual(short.keptFrom, start.addingTimeInterval(-3_600))
    }

    func test数字が合わない理由を_残っていないときと数え方の違いで分ける() {
        let item = evidence(application: "a", periods: [DateInterval(start: day, duration: 86_400)], connections: 350)
        func found(_ connections: Int, keptFrom: Date?) -> AgentAIEvidenceConnections {
            var value = AgentAIEvidenceConnections()
            value.connections = connections
            value.keptFrom = keptFrom
            return value
        }
        let before = day.addingTimeInterval(-1), middle = day.addingTimeInterval(3_600), after = day.addingTimeInterval(90_000)
        XCTAssertNil(AgentAIEvidenceText.difference(item, found(350, keptFrom: before)))
        XCTAssertEqual(AgentAIEvidenceText.difference(item, found(348, keptFrom: before))?.warns, false)
        XCTAssertEqual(AgentAIEvidenceText.difference(item, found(212, keptFrom: middle))?.warns, true)
        XCTAssertEqual(AgentAIEvidenceText.difference(item, found(0, keptFrom: after))?.warns, true)
        XCTAssertNotEqual(AgentAIEvidenceText.difference(item, found(212, keptFrom: middle))?.text,
                          AgentAIEvidenceText.difference(item, found(0, keptFrom: after))?.text)
        XCTAssertEqual(AgentAIEvidenceText.difference(item, found(0, keptFrom: nil))?.warns, true)
    }

    // MARK: Every provider is told the same

    func testどのAIにも同じ指示を渡す() throws {
        XCTAssertTrue(AgentAIEvidenceReader.instruction.contains("never invent one"))
    }
}
