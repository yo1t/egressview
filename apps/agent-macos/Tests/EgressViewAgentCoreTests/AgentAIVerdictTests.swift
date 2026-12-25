import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

/// Whether an answer reads the traffic as ordinary, above the answer.
final class AgentAIVerdictTests: XCTestCase {
    private let day = Date(timeIntervalSince1970: 1_766_448_000)

    private func finding(_ host: String, _ confidence: ThreatIndicator.Confidence, app: String = "Example Browser") -> ThreatFinding {
        ThreatFinding(
            candidate: ThreatCandidate(address: "192.0.2.10", hostname: host, processName: app, sessionCount: 4, lastObservedAt: day, bytes: 2_048),
            match: ThreatMatch(
                indicator: ThreatIndicator(kind: .domain, value: host, source: "Example feed", tag: "malware", confidence: confidence),
                matchedValue: host
            )
        )
    }

    private func context(
        _ findings: [ThreatFinding] = [], checked: Bool = true, attempts: [DecoyAttempt] = [],
        judged: OutboundCandidateVerdict? = nil, learning: Bool = false
    ) throws -> AgentLocalInsightContext {
        let candidate = OutboundCandidate(kind: .newPair, at: day, application: "Example Notes", destination: "files.example.org", bytesOut: 900)
        let judgments = judged.map { [candidate.id: OutboundCandidateJudgment(candidateID: candidate.id, candidateAt: day, verdict: $0, judgedAt: day)] } ?? [:]
        var context = try AgentLocalInsightBuilder.build(
            current: [.init(processName: "Example Browser", destination: "bad.example.net", sessionCount: 4, bytes: 2_048, observationsWithoutBytes: 0)],
            previous: [], periodStart: day, periodEnd: day.addingTimeInterval(3_600),
            candidates: AgentLocalInsightCandidateList(
                report: learning ? OutboundCandidateReport(state: .learning(monitoredHours: 3))
                    : OutboundCandidateReport(state: .ready, candidates: [candidate], total: 1), judgments: judgments
            ),
            threats: ThreatReport(findings: findings, availability: checked ? .checked(indicatorCount: 9, fetchedAt: day) : .notEnabled)
        ).context
        context.honeypots = AgentLocalInsightHoneypots(watching: true, attempts: attempts, attemptsAreAtLeast: false)
        return context
    }

    func test先頭の見立てと理由を本文から分ける() throws {
        let answer = AgentAIEvidenceReader.read(
            "[verdict:normal] 普段どおりの範囲です。 [s1]\n\n- Example Browserの接続は4件です。 [a1]", context: try context()
        )
        XCTAssertEqual(answer.verdict.level, .normal)
        XCTAssertEqual(answer.verdict.reason, "普段どおりの範囲です。")
        XCTAssertEqual(answer.verdict.shownLevel, .normal)
        XCTAssertEqual(answer.text, "- Example Browserの接続は4件です。")
        XCTAssertEqual(answer.evidence?.statements.count, 1)
    }

    func test書き方が少し違っても読み_本文に印を残さない() throws {
        for line in ["**[verdict: check]** 量が多めです。", "- `[Verdict:check]`: 量が多めです。", "[verdict:`check`] - 量が多めです。", "【verdict：check】量が多めです。"] {
            let answer = AgentAIEvidenceReader.read(line + "\n- 本文です。", context: try context())
            XCTAssertEqual(answer.verdict.level, .check, line)
            XCTAssertEqual(answer.verdict.reason, "量が多めです。", line)
            XCTAssertFalse(answer.text.lowercased().contains("verdict"), line)
        }
    }

    func test理由が次の行にあっても読む() throws {
        let answer = AgentAIEvidenceReader.read("[verdict:normal]\n普段どおりです [threats]。\n- 本文です。 [today]", context: try context())
        XCTAssertEqual(answer.verdict.reason, "普段どおりです。")
        XCTAssertEqual(answer.text, "- 本文です。")
        let bullets = AgentAIEvidenceReader.read("[verdict:normal]\n- 本文です。 [a1]", context: try context())
        XCTAssertEqual(bullets.verdict.reason, "")
        XCTAssertEqual(bullets.text, "- 本文です。")
        // A message without a body cannot be sent with the next question.
        XCTAssertEqual(AgentAIEvidenceReader.read("[verdict:normal] 普段どおりです。", context: try context()).text, "普段どおりです。")
    }

    func test普段が分からないうちは問題なしと表示しない() throws {
        let verdict = AgentAIEvidenceReader.read("[verdict:normal] 目立つ点はありません。\n- 本文", context: try context(learning: true)).verdict
        XCTAssertEqual(verdict.shownLevel, .unclear)
        XCTAssertFalse(AgentAIVerdictView.details(verdict).contains("目立つ点はありません。"))
        let check = AgentAIEvidenceReader.read("[verdict:check] 量が多めです。", context: try context(learning: true)).verdict
        XCTAssertEqual(check.shownLevel, .check)
    }

    func test存在しない番号は種類が違っても印を残さない() throws {
        let answer = AgentAIEvidenceReader.read("[verdict:check] 量が多めです[o1]。\n- 本文です[z9]。\n- 型番(b2)の話です。", context: try context())
        XCTAssertEqual(answer.verdict.reason, "量が多めです。")
        XCTAssertEqual(answer.text, "- 本文です。\n- 型番(b2)の話です。")
        XCTAssertEqual(answer.evidence?.statements.map(\.namesUnknown), [true, false])
    }

    func test見立てがなければ問題なしとは表示しない() throws {
        for answer in ["- 本文です。", "[verdict:safe] 安全です。\n- 本文です。"] {
            let verdict = AgentAIEvidenceReader.read(answer, context: try context()).verdict
            XCTAssertEqual(verdict.level, .missing)
            XCTAssertEqual(verdict.shownLevel, .missing)
        }
    }

    func testこのMacの記録に確認点があれば_問題なしと表示しない() throws {
        let attempt = DecoyAttempt(at: day, sourceAddress: "192.0.2.93", ports: [3389])
        let contexts = [
            try context([finding("bad.example.net", .high)]), try context(attempts: [attempt]), try context(judged: .investigate),
        ]
        for context in contexts {
            let verdict = AgentAIEvidenceReader.read("[verdict:normal] 問題ありません。\n- 本文", context: context).verdict
            XCTAssertEqual(verdict.level, .normal)
            XCTAssertEqual(verdict.shownLevel, .check)
            XCTAssertFalse(AgentAIVerdictView.details(verdict).contains("問題ありません。"))
            XCTAssertEqual(AgentAIVerdictView.details(verdict).count, 2)
        }
        // Not on their own: an everyday service that is listed, and a
        // candidate the person recognised.
        for context in [try context([finding("files.example.com", .low)]), try context(judged: .expected), try context()] {
            XCTAssertEqual(AgentAIEvidenceReader.read("[verdict:normal] 普段どおりです。", context: context).verdict.shownLevel, .normal)
        }
    }

    func test脅威リストと照合していないことを伝える() throws {
        let unchecked = AgentAIEvidenceReader.read("[verdict:normal] 普段どおりです。", context: try context(checked: false)).verdict
        XCTAssertFalse(unchecked.threatsChecked)
        XCTAssertEqual(AgentAIVerdictView.limits(unchecked).count, 2)
        XCTAssertEqual(AgentAIVerdictView.limits(AgentAIEvidenceReader.read("[verdict:normal] a", context: try context()).verdict).count, 1)
    }

    func test脅威リストの一致は確度の高い順に渡し_通信を開ける() throws {
        let context = try context([finding("files.example.com", .low), finding("bad.example.net", .high)])
        XCTAssertEqual(context.threats?.entries.map(\.destination), ["bad.example.net", "files.example.com"])
        let item = try XCTUnwrap(AgentAIEvidenceReader.read("- 一致があります。 [m1]", context: context).evidence?.items.first)
        XCTAssertEqual(item.kind, .threat)
        XCTAssertEqual(item.destination, "bad.example.net")
        XCTAssertTrue(item.opensLog)
        XCTAssertFalse(String(decoding: try context.encodedPreview(), as: UTF8.self).contains("192.0.2.10"))
    }

    func test根拠の記録に脅威リストの確度を出す() throws {
        let context = try context([finding("files.example.com", .low), finding("bad.example.net", .high)])
        let evidence = try XCTUnwrap(AgentAIEvidenceReader.read("- 一致があります。 [m1][m2]", context: context).evidence)
        XCTAssertEqual(evidence.items.map(\.threatConfidence), ["high", "low"])
        let notes = evidence.items.compactMap { AgentAIEvidenceText.notes($0).first }
        XCTAssertEqual(notes, ["On a threat list (high confidence)", "On a threat list (low confidence)"])

        // An answer kept from before does not claim either.
        var old = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(evidence.items[1])) as? [String: Any])
        XCTAssertNotNil(old.removeValue(forKey: "threatConfidence"))
        let read = try JSONDecoder().decode(AgentAIEvidence.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertNil(read.threatConfidence)
        XCTAssertEqual(AgentAIEvidenceText.notes(read).first, "On a threat list")
    }

    func test前の版で保存した回答も読める() throws {
        let message = AgentAIConversationMessage(
            conversationID: UUID(), requestID: UUID(), role: .assistant, body: "本文", model: "m",
            verdict: AgentAIEvidenceReader.read("[verdict:check] 理由", context: try context()).verdict
        )
        let data = try JSONEncoder().encode(message)
        XCTAssertEqual(try JSONDecoder().decode(AgentAIConversationMessage.self, from: data).verdict, message.verdict)
        var old = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        old["verdict"] = nil
        let read = try JSONDecoder().decode(AgentAIConversationMessage.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertNil(read.verdict)
        XCTAssertEqual(AgentAIVerdictView.copyText(read), "本文")
    }
}
