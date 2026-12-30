import XCTest
@testable import EgressViewAgentCore

/// The samples in `protocol/agent-notification-mutes/v1`, which the Hub and the
/// Windows Agent are tested against too (P3-216 C2-S).
final class NotificationMuteSharingGoldenTests: XCTestCase {
    private typealias Sharing = NotificationMuteSharing

    private func golden(_ name: String) throws -> Data {
        try Data(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("protocol/agent-notification-mutes/v1/\(name).json"))
    }

    private struct Golden: Decodable {
        let response: Sharing.Answer
        let responseOff: Sharing.Answer
    }

    func test送る形は見本と一致する() throws {
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: golden("golden")) as? [String: Any])
        let start: Int64 = 1_699_920_000_000, hour: Int64 = 3_600_000
        let request = Sharing.Request(requestNumber: start + 2 * hour, sharing: true, sentAt: start + 2 * hour, changes: [
            .init(
                changeId: "00000000-0000-4000-8000-000000000001",
                subject: .init(kind: "threat", application: "curl", destination: "blocked.example.net"),
                state: .muted, changedAt: start + hour, expiresAt: start + hour + 7 * 24 * hour, baseRevision: 0
            ),
            .init(
                changeId: "00000000-0000-4000-8000-000000000002",
                subject: .init(kind: "decoyPort", device: "192.0.2.20", ports: [23, 3389]),
                state: .removed, changedAt: start + 3 * hour / 2, expiresAt: nil, baseRevision: 3
            ),
        ])
        let off = Sharing.Request(requestNumber: start + 3 * hour, sharing: false, sentAt: start + 3 * hour, changes: [])
        for (name, value) in [("request", request), ("requestOff", off)] {
            let sent = try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? NSDictionary
            XCTAssertEqual(sent, object[name] as? NSDictionary, name)
        }
    }

    func test返る形を読める() throws {
        let answers = try JSONDecoder().decode(Golden.self, from: golden("golden"))
        XCTAssertEqual(answers.response.entries.map(\.origin), [.agent, .agent, .hub])
        XCTAssertEqual(answers.response.hubTime, 1_699_927_200_400)
        XCTAssertEqual(answers.response.results.map(\.result), ["taken", "taken"])
        XCTAssertFalse(answers.responseOff.sharing)
        XCTAssertEqual(MuteTime.text(1_699_927_200_007), "2023-11-14T02:00:00.007Z")
    }

    func test同じ対象かと_共有しない対象() throws {
        struct Pair: Decodable { let name: String; let left, right: Sharing.Subject; let same: Bool }
        struct Alone: Decodable { let name: String; let subject: Sharing.Subject }
        struct File: Decodable { let compared: [Pair]; let notShared: [Alone] }
        // Half a surrogate pair cannot be in a Swift string at all.
        let text = try XCTUnwrap(String(data: golden("subjects-golden"), encoding: .utf8))
        XCTAssertTrue(text.contains("curl\\ud800"))
        let file = try JSONDecoder().decode(File.self, from: Data(text.replacingOccurrences(of: "curl\\ud800", with: "").utf8))
        XCTAssertGreaterThanOrEqual(file.compared.count, 10)
        for pair in file.compared {
            let left = try XCTUnwrap(Sharing.Key(pair.left), pair.name), right = try XCTUnwrap(Sharing.Key(pair.right), pair.name)
            XCTAssertEqual(left == right, pair.same, pair.name)
        }
        for item in file.notShared { XCTAssertNil(Sharing.Key(item.subject), item.name) }
    }

    func test答えの受け取り方と通し番号() throws {
        let file = try XCTUnwrap(JSONSerialization.jsonObject(with: golden("merge-golden")) as? [String: Any])
        for item in try XCTUnwrap(file["numbers"] as? [[String: Any]]) {
            let next = Sharing.nextRequestNumber(
                after: (item["lastUsed"] as! NSNumber).int64Value, now: (item["now"] as! NSNumber).int64Value
            )
            XCTAssertEqual(next, (item["next"] as! NSNumber).int64Value, item["name"] as! String)
        }
        func time(_ value: Any?) throws -> Int64? {
            guard let text = value as? String else { return nil }
            let precise = ISO8601DateFormatter()
            precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return MuteTime.milliseconds(try XCTUnwrap(precise.date(from: text)))
        }
        func read<T: Decodable>(_ type: T.Type, _ value: Any?) throws -> T? {
            guard let value = value as? [String: Any] else { return nil }
            return try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: value))
        }
        let cases = try XCTUnwrap(file["agent"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(cases.count, 18)
        for item in cases {
            let name = item["name"] as! String
            let known: Sharing.Entry? = try (item["known"] as? [String: Any]).map { known in
                Sharing.Entry(
                    subject: .init(kind: "threat", application: "curl", destination: "blocked.example.net"),
                    changeId: known["changeId"] as! String, state: .init(rawValue: known["state"] as! String)!,
                    origin: .init(rawValue: known["origin"] as! String)!, changedAt: try time(known["changedAt"])!,
                    expiresAt: try time(known["expiresAt"]), revision: (known["revision"] as! NSNumber).int64Value,
                    isPending: known["pending"] as! Bool, rejection: nil
                )
            }
            let outcome = Sharing.take(
                known, result: try read(Sharing.Answer.Result.self, item["result"]),
                entry: try read(Sharing.Answer.Entry.self, item["entry"]),
                hubTime: try time(item["hubTime"])!, receivedAt: try time(item["receivedAt"])!
            )
            let then = item["then"] as! [String: Any]
            XCTAssertEqual(outcome, Sharing.Outcome(
                action: .init(rawValue: then["action"] as! String)!, isPending: then["pending"] as! Bool,
                revision: (then["revision"] as! NSNumber).int64Value,
                changedAt: try time(then["changedAt"]), expiresAt: try time(then["expiresAt"])
            ), name)
        }
    }
}

/// Mutes made here and on the Hub follow each other, against a Hub that
/// answers over the transport.
@MainActor
final class NotificationMuteSyncTests: XCTestCase {
    /// Takes every change, as a Hub alone with this Mac would.
    private final class Hub: GeoCacheTransport, @unchecked Sendable {
        var isShared = false
        var entries: [[String: Any]] = []
        var requests: [(method: String, body: [String: Any])] = []
        var revision = 10
        var isOld = false, isDown = false
        var staleOnce: Int64?
        var refuses: String?
        var beforeAnswering: (@MainActor () -> Void)?

        func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            if isDown { throw URLError(.cannotConnectToHost) }
            let path = request.url!.path
            if path.hasSuffix("capabilities") {
                return reply(200, isOld ? [:] : ["notificationMutes": true, "maxNotificationMuteChanges": 2])
            }
            if isOld { return reply(404, [:]) }
            let body = try request.httpBody.map { try JSONSerialization.jsonObject(with: $0) as! [String: Any] } ?? [:]
            requests.append((request.httpMethod!, body))
            var results: [[String: Any]] = []
            if request.httpMethod == "PUT" {
                if let last = staleOnce {
                    staleOnce = nil
                    return reply(409, ["stale": true, "lastRequestNumber": last])
                }
                isShared = body["sharing"] as! Bool
                if !isShared { entries = [] }
                for change in body["changes"] as! [[String: Any]] {
                    if let refuses {
                        results.append(["changeId": change["changeId"]!, "result": "rejected", "reason": refuses])
                        continue
                    }
                    put(change["subject"] as! [String: Any], change["state"] as! String, change["changedAt"]!, change["expiresAt"]!, "agent", change["changeId"] as! String)
                    results.append(["changeId": change["changeId"]!, "result": "taken"])
                }
            }
            let answer: [String: Any] = [
                "sharing": isShared, "version": revision, "hubTime": MuteTime.text(NotificationMuteSyncTests.time),
                "results": results, "entries": isShared ? entries : [],
            ]
            if let hook = beforeAnswering { beforeAnswering = nil; await hook() }
            return reply(200, answer)
        }

        func put(_ subject: [String: Any], _ state: String, _ from: Any, _ until: Any, _ origin: String, _ id: String = UUID().uuidString.lowercased()) {
            revision += 1
            entries.removeAll { NSDictionary(dictionary: $0["subject"] as! [String: Any]).isEqual(to: subject) }
            entries.append(["changeId": id, "subject": subject, "state": state, "changedAt": from, "expiresAt": until, "origin": origin, "revision": revision])
        }

        private func reply(_ status: Int, _ body: [String: Any]) -> (Data, HTTPURLResponse) {
            (try! JSONSerialization.data(withJSONObject: body),
             HTTPURLResponse(url: URL(string: "https://hub.example.com")!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        }
    }

    private final class Holder: NotificationMuteHolding {
        var mutes = NotificationMuteList() {
            // What is held is what was saved.
            didSet { saved = try! JSONEncoder().encode(mutes) }
        }
        private(set) var saved = Data()
        func restart() { mutes = try! JSONDecoder().decode(NotificationMuteList.self, from: saved) }
    }

    nonisolated static let time: Int64 = 1_798_330_000_123
    private let now = MuteTime.date(time)
    private let hub = Hub()
    private let holder = Holder()
    private let curl = NotificationMuteSubject(kind: .threat, application: "curl", destination: "blocked.example.net")!
    private let other = NotificationMuteSubject(kind: .threat, application: "Example Browser", destination: "files.example.net")!

    private func sync(asks: Bool = false, mayShare: Bool = true, url: String = "https://hub.example.com") async throws {
        try await NotificationMuteSync.run(
            NotificationMuteClient(hubURL: URL(string: url)!, token: "t", userAgent: "test", transport: hub),
            holder: holder, asks: asks, mayShare: { mayShare }, now: { self.now }
        )
    }

    private func mute(_ subject: NotificationMuteSubject, days: Int = 7, note: String = "") throws -> NotificationMute {
        let made = try XCTUnwrap(holder.mutes.add(subject, days: days, note: note, now: now))
        holder.mutes.noteChangesForHub(now: now)
        return made
    }

    private func muteOnHub(_ subject: [String: Any], days: Int64 = 7) {
        hub.put(subject, "muted", MuteTime.text(Self.time - 1_000), MuteTime.text(Self.time - 1_000 + days * 86_400_000), "hub")
    }

    func testオフのままなら何も送らない() async throws {
        _ = try mute(curl)
        try await sync(asks: true)
        XCTAssertTrue(hub.requests.isEmpty)
        XCTAssertNil(holder.mutes.reach(of: holder.mutes.mutes[0]))
    }

    func testオンにすると今の停止を全部送り_メモと対象外は送らない() async throws {
        let first = try mute(curl, note: "private words")
        _ = try mute(other)
        _ = try mute(NotificationMuteSubject(decoyDevice: "192.0.2.20", ports: [3389, 23])!, days: 1)
        let upload = try mute(NotificationMuteSubject(kind: .outboundAnomaly, application: "curl", destination: "example.net")!)
        let unnamed = try mute(NotificationMuteSubject(kind: .threat, application: "pid-42", destination: "example.net")!)
        XCTAssertEqual(holder.mutes.shareable(at: now), 3)
        holder.mutes.startSharing(now: now)
        XCTAssertEqual(holder.mutes.reach(of: first), .waiting)
        try await sync()
        // The Hub takes two at a time.
        XCTAssertEqual(hub.requests.count, 2)
        XCTAssertEqual(hub.entries.count, 3)
        for request in hub.requests {
            XCTAssertFalse(String(describing: request.body).contains("private"))
        }
        XCTAssertEqual(holder.mutes.reach(of: first), .hubToo)
        XCTAssertEqual(holder.mutes.reach(of: upload), .onlyHere)
        XCTAssertEqual(holder.mutes.reach(of: unnamed), .onlyHere)
        XCTAssertEqual(holder.mutes.overWhenSharingStops(at: now).onHub, 3)
        try await sync()
        XCTAssertEqual(hub.requests.count, 2, "nothing is owed")
    }

    func testこのMacで戻すとHubでも戻る() async throws {
        holder.mutes.startSharing(now: now)
        let made = try mute(curl)
        try await sync()
        holder.mutes.remove(id: made.id, now: now)
        holder.mutes.noteChangesForHub(now: now)
        holder.restart()
        try await sync()
        XCTAssertEqual(hub.entries.map { $0["state"] as? String }, ["removed"])
    }

    func testHubで止めるとこのMacも止まり_Hubで戻すと戻る() async throws {
        holder.mutes.startSharing(now: now)
        try await sync()
        let subject: [String: Any] = ["kind": "threat", "application": "CURL", "destination": "blocked.example.net"]
        muteOnHub(subject, days: 30)
        try await sync(asks: true)
        holder.restart()
        let taken = try XCTUnwrap(holder.mutes.mute(for: curl, at: now), "30 days survive being saved")
        XCTAssertEqual(holder.mutes.reach(of: taken), .madeOnHub)
        XCTAssertEqual(hub.requests.count, 2, "it is not sent back")
        hub.put(subject, "removed", MuteTime.text(Self.time), NSNull(), "hub")
        try await sync(asks: true)
        XCTAssertNil(holder.mutes.mute(for: curl, at: now))
        XCTAssertEqual(holder.mutes.ended(at: now).first?.isEndedOnHub, true)
    }

    func testHubで止めたものをこのMacで戻す() async throws {
        holder.mutes.startSharing(now: now)
        muteOnHub(["kind": "threat", "application": "curl", "destination": "blocked.example.net"])
        try await sync()
        let taken = try XCTUnwrap(holder.mutes.mute(for: curl, at: now))
        holder.mutes.remove(id: taken.id, now: now)
        try await sync()
        XCTAssertEqual(hub.entries.map { $0["state"] as? String }, ["removed"])
        XCTAssertNil(holder.mutes.mute(for: curl, at: now))
    }

    func testオフにすると相手から来た停止が両方から消え_届くまで覚えている() async throws {
        holder.mutes.startSharing(now: now)
        let made = try mute(curl)
        muteOnHub(["kind": "threat", "application": "Example Browser", "destination": "files.example.net"])
        try await sync()
        XCTAssertEqual(holder.mutes.overWhenSharingStops(at: now).here, 1)
        XCTAssertEqual(holder.mutes.overWhenSharingStops(at: now).onHub, 1)
        hub.isDown = true
        holder.mutes.stopSharing(now: now)
        XCTAssertNil(holder.mutes.mute(for: other, at: now))
        XCTAssertEqual(holder.mutes.active(at: now).map(\.id), [made.id])
        do { try await sync(); XCTFail("the Hub is down") } catch {}
        holder.restart()
        XCTAssertTrue(holder.mutes.sharing.owesOff)
        hub.isDown = false
        try await sync(mayShare: false)
        XCTAssertFalse(hub.isShared)
        XCTAssertFalse(holder.mutes.sharing.owesOff)
        // Ones from before are not brought back when it is turned on again.
        holder.mutes.startSharing(now: now)
        try await sync()
        XCTAssertEqual(holder.mutes.active(at: now).map(\.id), [made.id])
    }

    func testオフを伝える前に戻したものは_もう一度オンにしても止まらない() async throws {
        holder.mutes.startSharing(now: now)
        let made = try mute(curl)
        try await sync()
        holder.mutes.stopSharing(now: now)
        holder.mutes.remove(id: made.id, now: now)
        holder.mutes.startSharing(now: now)
        try await sync()
        XCTAssertEqual(hub.requests.map { $0.body["sharing"] as? Bool }, [true, false, true])
        XCTAssertTrue(holder.mutes.active(at: now).isEmpty)
    }

    func test応答を待つ間の操作は負けない() async throws {
        holder.mutes.startSharing(now: now)
        let made = try mute(curl)
        hub.beforeAnswering = { [holder, now] in
            holder.mutes.remove(id: made.id, now: now)
            holder.mutes.noteChangesForHub(now: now)
        }
        try await sync()
        XCTAssertTrue(holder.mutes.active(at: now).isEmpty)
        XCTAssertEqual(hub.entries.map { $0["state"] as? String }, ["removed"])
    }

    func test待つ間にオフにしたら_届いた答えを取り込まない() async throws {
        holder.mutes.startSharing(now: now)
        muteOnHub(["kind": "threat", "application": "curl", "destination": "blocked.example.net"])
        hub.beforeAnswering = { [holder, now] in holder.mutes.stopSharing(now: now) }
        try await sync()
        XCTAssertTrue(holder.mutes.active(at: now).isEmpty)
        XCTAssertFalse(hub.isShared)
    }

    func test断られたものはこのMacだけで止まり_送り直さない() async throws {
        hub.refuses = "full"
        holder.mutes.startSharing(now: now)
        let made = try mute(curl)
        try await sync()
        try await sync()
        XCTAssertEqual(hub.requests.count, 1)
        XCTAssertEqual(holder.mutes.reach(of: made), .onlyHere)
        XCTAssertNotNil(holder.mutes.mute(for: curl, at: now))
    }

    func test番号が古いと言われたら_その先の番号で送り直す() async throws {
        hub.staleOnce = Self.time + 5_000
        holder.mutes.startSharing(now: now)
        _ = try mute(curl)
        try await sync()
        XCTAssertEqual((hub.requests.last?.body["requestNumber"] as? NSNumber)?.int64Value, Self.time + 5_001)
        XCTAssertEqual(hub.entries.count, 1)
    }

    func test別のHubへ登録し直すと_自分の分を送り直し_前のHubの分は消える() async throws {
        holder.mutes.startSharing(now: now)
        let made = try mute(curl)
        muteOnHub(["kind": "threat", "application": "Example Browser", "destination": "files.example.net"])
        try await sync()
        hub.entries = []
        hub.isShared = false
        hub.revision = 0
        try await sync(asks: true)
        XCTAssertEqual(holder.mutes.active(at: now).map(\.id), [made.id])
        XCTAssertTrue(hub.isShared)
        XCTAssertEqual(hub.entries.count, 1)
    }

    func test古いHubと暗号化されないHubには送らない() async throws {
        holder.mutes.startSharing(now: now)
        _ = try mute(curl)
        hub.isOld = true
        do { try await sync(); XCTFail("too old") } catch { XCTAssertEqual(error as? NotificationMuteSyncError, .hubTooOld) }
        do { try await sync(url: "http://hub.example.com"); XCTFail("not HTTPS") } catch {
            XCTAssertEqual(error as? NotificationMuteSyncError, .insecureURL)
        }
        XCTAssertTrue(hub.requests.isEmpty)
        try await sync(mayShare: false)
    }

    func testHubからの分は_自分の50件とは別に数える() async throws {
        for index in 0..<NotificationMuteList.capacity {
            _ = try mute(XCTUnwrap(NotificationMuteSubject(kind: .outboundAnomaly, application: "curl", destination: "host\(index).example.net")))
        }
        holder.mutes.startSharing(now: now)
        muteOnHub(["kind": "threat", "application": "curl", "destination": "blocked.example.net"])
        try await sync()
        holder.restart()
        XCTAssertEqual(holder.mutes.active(at: now).count, 51)
        XCTAssertNil(holder.mutes.add(curl, days: 7, now: now), "taking it over would make 51 of one's own")
    }

    func test前の版が保存したものを読める() throws {
        _ = try mute(curl)
        var old = try XCTUnwrap(JSONSerialization.jsonObject(with: holder.saved) as? [String: Any])
        old["sharing"] = nil
        let read = try JSONDecoder().decode(NotificationMuteList.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertEqual(read.active(at: now).count, 1)
        XCTAssertFalse(read.sharing.isEnabled)
        old["sharing"] = ["broken": true]
        let broken = try JSONDecoder().decode(NotificationMuteList.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertEqual(broken.active(at: now).count, 1)
    }
}
