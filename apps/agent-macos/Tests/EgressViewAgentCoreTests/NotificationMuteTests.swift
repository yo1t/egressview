import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

/// Holding back one kind of notice about one application and destination, for
/// a time (P3-216 C2-A). The Windows Agent keeps the same rules.
final class NotificationMuteTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_798_330_000)
    private let day: TimeInterval = 86_400
    private let mebibyte: UInt64 = 1_024 * 1_024

    private func match(
        _ application: String = "Example Browser", _ hostname: String? = "files.example.com",
        _ address: String = "192.0.2.1", confidence: ThreatIndicator.Confidence = .high, ago: TimeInterval = 0
    ) -> ThreatFinding {
        ThreatFinding(
            candidate: ThreatCandidate(
                address: address, hostname: hostname, processName: application, sessionCount: 1,
                lastObservedAt: now.addingTimeInterval(-ago)
            ),
            match: ThreatMatch(
                indicator: ThreatIndicator(
                    kind: .domain, value: hostname ?? address, source: "test", tag: nil, confidence: confidence
                ),
                matchedValue: hostname ?? address
            )
        )
    }

    private func report(_ findings: ThreatFinding...) -> ThreatReport {
        ThreatReport(findings: findings, availability: .checked(indicatorCount: 1, fetchedAt: now))
    }

    private func threat(_ destination: String = "files.example.com") throws -> NotificationMuteSubject {
        try XCTUnwrap(NotificationMuteSubject(kind: .threat, application: "Example Browser", destination: destination))
    }

    private func list(_ subjects: NotificationMuteSubject..., days: Int = 7) throws -> NotificationMuteList {
        var list = NotificationMuteList()
        for subject in subjects { XCTAssertNotNil(list.add(subject, days: days, now: now)) }
        return list
    }

    private func restarted(_ list: NotificationMuteList) throws -> NotificationMuteList {
        try JSONDecoder().decode(NotificationMuteList.self, from: JSONEncoder().encode(list))
    }

    // MARK: - What one covers

    func test選んだ種類とアプリと宛先だけを止める() throws {
        let mutes = try list(threat())
        func isMuted(_ finding: ThreatFinding) -> Bool {
            mutes.mute(for: NotificationMuteSubject(finding), at: now) != nil
        }
        XCTAssertTrue(isMuted(match()))
        XCTAssertTrue(isMuted(match("example browser", "Files.Example.com.", "192.0.2.99")), "the name counts, not the address behind it")
        XCTAssertFalse(isMuted(match("Other")))
        XCTAssertFalse(isMuted(match("Example Browser", "example.com")))
        XCTAssertFalse(isMuted(match("Example Browser", nil)))
        XCTAssertNil(mutes.mute(for: NotificationMuteSubject(
            OutboundPair(application: "Example Browser", destination: "files.example.com", bytesOut: 1)
        ), at: now))
    }

    func testアプリが分からない通信は止められない() {
        for name in ["unknown", "Unknown", "(unknown)", " ", ""] {
            XCTAssertNil(NotificationMuteSubject(match(name)), name)
        }
        XCTAssertNotNil(NotificationMuteSubject(match("macOS (file sharing)")))
        XCTAssertNil(NotificationMuteSubject(kind: .threat, application: "a", destination: " . "))
        XCTAssertNil(NotificationMuteSubject(decoyDevice: "192.0.2.5", ports: []))
    }

    func test期間は1日と7日と30日だけ() throws {
        var mutes = NotificationMuteList()
        for days in [0, 2, 365, -1] { XCTAssertNil(mutes.add(try threat(), days: days, now: now)) }
        for days in [1, 7, 30] {
            XCTAssertEqual(mutes.add(try threat(), days: days, now: now)?.expiresAt, now.addingTimeInterval(TimeInterval(days) * day))
        }
        XCTAssertEqual(mutes.mutes.count, 1, "the same thing again sets its time anew")
    }

    // MARK: - Time

    func test期限が来るか取り消すと通知が戻り_再起動しても同じ() throws {
        var mutes = try list(threat())
        let made = try XCTUnwrap(mutes.mutes.first)
        XCTAssertTrue(mutes.countHeld(made, about: "a", now: now))
        XCTAssertFalse(mutes.countHeld(made, about: "A", now: now.addingTimeInterval(3_600)), "once a day")
        XCTAssertTrue(mutes.countHeld(made, about: "b", now: now))
        mutes = try restarted(mutes)
        XCTAssertFalse(mutes.countHeld(made, about: "a", now: now.addingTimeInterval(7_200)), "a restart does not count it twice")
        XCTAssertTrue(mutes.countHeld(made, about: "a", now: now.addingTimeInterval(day)))

        let subject = try threat()
        XCTAssertEqual(mutes.mute(for: subject, at: now.addingTimeInterval(7 * day - 1))?.held, 3)
        XCTAssertNil(mutes.mute(for: subject, at: now.addingTimeInterval(7 * day)))
        XCTAssertNil(mutes.mute(for: subject, at: now.addingTimeInterval(-60 * day)), "a clock set back does not extend it")
        XCTAssertEqual(mutes.ended(at: now.addingTimeInterval(8 * day)).map(\.held), [3])
        XCTAssertTrue(mutes.ended(at: now.addingTimeInterval(37 * day)).isEmpty)

        XCTAssertTrue(mutes.remove(id: made.id, now: now))
        XCTAssertFalse(mutes.remove(id: made.id, now: now))
        mutes = try restarted(mutes)
        XCTAssertNil(mutes.mute(for: subject, at: now))
        XCTAssertEqual(mutes.ended(at: now).first?.state(at: now), .removed)
    }

    func test50件を超えると断り_動いているものを黙って捨てない() throws {
        var mutes = NotificationMuteList()
        let first = try XCTUnwrap(mutes.add(threat("host0.example.com"), days: 30, now: now))
        mutes.remove(id: first.id, now: now)
        for index in 1...NotificationMuteList.capacity {
            XCTAssertNotNil(mutes.add(try threat("host\(index).example.com"), days: 30, now: now))
        }
        XCTAssertNil(mutes.add(try threat("host99.example.com"), days: 30, now: now))
        XCTAssertNotNil(mutes.add(try threat("host5.example.com"), days: 7, now: now))
        XCTAssertEqual(mutes.active(at: now).count, NotificationMuteList.capacity)
    }

    // MARK: - Damage

    func test読めないものは止めない() throws {
        XCTAssertThrowsError(try JSONDecoder().decode(NotificationMuteList.self, from: Data("{ no".utf8)))
        let good = try XCTUnwrap(list(threat()).mutes.first)
        func json(_ mute: NotificationMute) throws -> [String: Any] {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(mute)) as? [String: Any])
        }
        var endless = try json(good)
        endless["id"] = "endless"
        endless["expiresAt"] = (endless["mutedAt"] as? Double ?? 0) + 365 * day
        var wide = try json(good)
        wide["id"] = "wide"
        wide["subject"] = ["kind": "threat", "destination": "files.example.com"]
        var strange = try json(good)
        strange["id"] = "strange"
        strange["subject"] = ["kind": "monitoring", "application": "a", "destination": "b"]
        let data = try JSONSerialization.data(withJSONObject: ["mutes": [endless, wide, strange, 3, try json(good)]])
        XCTAssertEqual(try JSONDecoder().decode(NotificationMuteList.self, from: data).mutes, [good])
    }

    // MARK: - Threats

    func test止めた一致だけを外し_同じ宛先の別のアプリは知らせる() throws {
        let mutes = try list(threat())
        let since = now.addingTimeInterval(-60)
        let planner = ThreatNotificationPlanner()
        XCTAssertNil(planner.notice(report(match()), since: since, now: now, mutes: mutes))
        let all = report(match(), match("Other"), match("Example Browser", "bad.example.net", "198.51.100.7"))
        let notice = try XCTUnwrap(planner.notice(all, since: since, now: now, mutes: mutes))
        XCTAssertEqual(notice.addresses, ["192.0.2.1", "198.51.100.7"])
        XCTAssertFalse(notice.findings.contains(match()))
        XCTAssertEqual(planner.notice(all, since: since, now: now)?.findings.count, 3)
        XCTAssertEqual(planner.held(all, since: since, now: now, mutes: mutes).map(\.finding), [match()])
    }

    func test確度の低い一致と古い一致は_知らせも数えもしない() throws {
        let mutes = try list(threat())
        let since = now.addingTimeInterval(-60)
        let planner = ThreatNotificationPlanner()
        for old in [report(match(confidence: .low)), report(match(ago: 120))] {
            XCTAssertNil(planner.notice(old, since: since, now: now))
            XCTAssertTrue(planner.held(old, since: since, now: now, mutes: mutes).isEmpty)
        }
    }

    func test一日に一度だけ知らせ_断られたら覚えない() throws {
        let since = now.addingTimeInterval(-60)
        var planner = ThreatNotificationPlanner()
        let notice = try XCTUnwrap(planner.notice(report(match()), since: since, now: now))
        XCTAssertNotNil(planner.notice(report(match()), since: since, now: now), "refused, so tried again")
        planner.told(notice, now: now)
        XCTAssertNil(planner.notice(report(match(), match("Other")), since: since, now: now))
        XCTAssertNotNil(planner.notice(report(match()), since: since, now: now.addingTimeInterval(day)))
    }

    func test知らせたあとに止めても_同じ宛先の別のアプリは一日待たずに知らせる() throws {
        let since = now.addingTimeInterval(-60)
        var planner = ThreatNotificationPlanner()
        planner.told(try XCTUnwrap(planner.notice(report(match()), since: since, now: now)), now: now)
        let mutes = try list(threat())
        let both = report(match(), match("Other"))
        let next = try XCTUnwrap(planner.notice(both, since: since, now: now, mutes: mutes))
        XCTAssertEqual(next.findings, [match("Other")])
        planner.told(next, now: now)
        XCTAssertNil(planner.notice(both, since: since, now: now, mutes: mutes))
        XCTAssertTrue(planner.held(both, since: since, now: now, mutes: mutes).isEmpty, "told today, so nothing was held back")
    }

    // MARK: - Unusual outbound traffic

    private func anomaly(
        _ kind: OutboundAnomalyKind = .largeTransfer, total: UInt64, usual: UInt64 = 10, pairs: [(String, String, UInt64)]?
    ) -> OutboundAnomalyRecord {
        OutboundAnomalyRecord(
            kind: kind, windowStart: now, bytesOut: total * mebibyte, applicationCount: 2, destinationCount: 2,
            breakdown: .init(
                usualBytesOut: usual * mebibyte, applications: [], destinations: [], sendingDestinationCount: 2,
                pairs: pairs?.map { OutboundPair(application: $0.0, destination: $0.1, bytesOut: $0.2 * mebibyte) }
            )
        )
    }

    private let spread: [(String, String, UInt64)] = [("A", "a.example", 260), ("B", "b.example", 260), ("C", "c.example", 260), ("D", "d.example", 260)]

    func test少数の大きな送信と_本当に分散した送信を分ける() {
        func isFew(_ total: UInt64, _ pairs: [(String, String, UInt64)]?, kind: OutboundAnomalyKind = .distributedTransfer) -> Bool {
            anomaly(kind, total: total, pairs: pairs).isFewLargeTransfers
        }
        XCTAssertTrue(isFew(1_000, [("A", "a.example", 500), ("B", "b.example", 450)]))
        XCTAssertTrue(isFew(1_000, [("A", "a.example", 300), ("B", "b.example", 300), ("C", "c.example", 300)]))
        XCTAssertFalse(isFew(1_040, spread), "four are spread")
        XCTAssertTrue(isFew(1_000, [("A", "a.example", 400), ("B", "b.example", 400)]), "exactly 80%")
        XCTAssertFalse(isFew(1_000, [("A", "a.example", 400), ("B", "b.example", 399)]), "79.9%")
        XCTAssertFalse(isFew(1_000, [("A", "a.example", 750), ("B", "b.example", 99)]), "less than a tenth is not large")
        XCTAssertTrue(isFew(1_000, [("A", "a.example", 750), ("B", "b.example", 100)]), "exactly a tenth is")
        XCTAssertTrue(isFew(1_000, [("A", "a.example", 90), ("a", "A.example", 90), ("B", "b.example", 700)]), "one pair in two spellings")
        XCTAssertFalse(isFew(1_000, nil), "kept before the pairs were")
        XCTAssertFalse(isFew(1_000, []))
        XCTAssertFalse(isFew(1_000, [("A", "a.example", 1_000)], kind: .largeTransfer), "already told as one")
        XCTAssertFalse(anomaly(.distributedTransfer, total: 1_000, pairs: nil).canBeMuted)
    }

    func test少数の大きな送信は_全部を止めたときだけ控える() throws {
        let uploads: [(String, String, UInt64)] = [("gh", "github.example", 147), ("aws", "s3.example", 147)]
        let record = anomaly(.distributedTransfer, total: 300, pairs: uploads)
        let subjects = try uploads.map {
            try XCTUnwrap(NotificationMuteSubject(kind: .outboundAnomaly, application: $0.0, destination: $0.1))
        }
        var mutes = try list(subjects[0])
        XCTAssertTrue(mutes.explaining(record, at: now).isEmpty, "the other upload is still a lot")
        XCTAssertEqual(AgentMuteChoice.outbound(record, mutes: mutes, now: now).map(\.obstacle), [.alreadyMuted, nil])
        XCTAssertNotNil(mutes.add(subjects[1], days: 1, now: now))
        XCTAssertEqual(mutes.explaining(record, at: now).count, 2)
        let third = anomaly(.distributedTransfer, total: 450, pairs: uploads + [("wermgr", "reports.example", 150)])
        XCTAssertTrue(third.isFewLargeTransfers)
        XCTAssertTrue(mutes.explaining(third, at: now).isEmpty, "another large transfer is news")
        let small = anomaly(.distributedTransfer, total: 700, pairs: uploads.map { ($0.0, $0.1, 300) })
        XCTAssertTrue(small.isFewLargeTransfers)
        XCTAssertTrue(mutes.explaining(small, at: now).isEmpty, "100 MiB of small ones is news")
        let muted = NotificationMuteSubject(kind: .outboundAnomaly, application: "A", destination: "a.example")
        XCTAssertTrue(try list(XCTUnwrap(muted)).explaining(anomaly(.distributedTransfer, total: 1_040, pairs: spread), at: now).isEmpty)
    }

    func test残りだけで多ければ_止めていても知らせる() throws {
        let backup = try XCTUnwrap(NotificationMuteSubject(
            kind: .outboundAnomaly, application: "Backup", destination: "example.com"
        ))
        let mutes = try list(backup)
        func isHeld(_ record: OutboundAnomalyRecord) -> Bool { !mutes.explaining(record, at: now).isEmpty }
        XCTAssertTrue(isHeld(anomaly(total: 1_099, pairs: [("Backup", "example.com", 1_000)])))
        XCTAssertFalse(isHeld(anomaly(total: 1_100, pairs: [("Backup", "example.com", 1_000)])), "100 MiB is left")
        XCTAssertTrue(isHeld(anomaly(total: 1_149, usual: 50, pairs: [("Backup", "example.com", 1_000)])), "three times the usual is more")
        XCTAssertFalse(isHeld(anomaly(total: 1_150, usual: 50, pairs: [("Backup", "example.com", 1_000)])))
        XCTAssertFalse(isHeld(anomaly(total: 1_050, pairs: [("Other", "example.com", 1_000)])))
        XCTAssertFalse(isHeld(anomaly(total: 60, pairs: [("Other", "example.com", 60)])), "nothing muted took part")
        XCTAssertTrue(isHeld(anomaly(.distributedTransfer, total: 1_010, pairs: [("Backup", "example.com", 1_000)])), "one large transfer, not spread")
        XCTAssertFalse(isHeld(anomaly(total: 1_010, pairs: nil)), "kept before the pairs were")
    }

    func test組のない古い内訳も読める() throws {
        let old = #"{"usualBytesOut":1,"applications":[],"destinations":[],"sendingDestinationCount":0}"#
        XCTAssertNil(try JSONDecoder().decode(OutboundAnomalyRecord.Breakdown.self, from: Data(old.utf8)).pairs)
    }

    // MARK: - Decoy ports

    private func decoys(_ attempts: (String, [UInt16])...) -> DecoyAttemptLog {
        var log = DecoyAttemptLog()
        log.record(attempts.map { source, ports in
            InboundProbeSummary(
                windowStart: now.addingTimeInterval(-120), windowSeconds: 120, localAddress: "192.0.2.10",
                sourceAddress: source, networkProtocol: .tcp, distinctPorts: ports.count,
                packets: ports.count, samplePorts: ports
            )
        }, now: now)
        return log
    }

    func testおとりポートは機器と試したポートで止める() throws {
        let mutes = try list(XCTUnwrap(NotificationMuteSubject(decoyDevice: "192.0.2.50", ports: [3389, 23])))
        let log = decoys(("192.0.2.50", [23]), ("192.0.2.51", [23]))
        XCTAssertEqual(log.due(now: now, mutes: mutes).map(\.sourceAddress), ["192.0.2.51"])
        XCTAssertEqual(log.held(now: now, mutes: mutes).map(\.attempt.sourceAddress), ["192.0.2.50"])
        XCTAssertEqual(decoys(("192.0.2.50", [23, 5985])).due(now: now, mutes: mutes).count, 1, "another port is news")
        XCTAssertEqual(log.due(now: now).count, 2)
    }

    func test知らせたあとに止めても_ほかのおとりポートは一日待たずに知らせる() throws {
        var log = decoys(("192.0.2.50", [23]))
        log.settle(log.due(now: now), now: now)
        log.record([InboundProbeSummary(
            windowStart: now, windowSeconds: 120, localAddress: "192.0.2.10", sourceAddress: "192.0.2.50",
            networkProtocol: .tcp, distinctPorts: 1, packets: 1, samplePorts: [3389]
        )], now: now)
        log = try JSONDecoder().decode(DecoyAttemptLog.self, from: JSONEncoder().encode(log))
        XCTAssertTrue(log.due(now: now).isEmpty, "without a mute a device is told once a day")
        let mutes = try list(XCTUnwrap(NotificationMuteSubject(decoyDevice: "192.0.2.50", ports: [23])))
        let next = log.due(now: now, mutes: mutes)
        XCTAssertEqual(next.map(\.ports), [[3389]])
        log.settle(next, now: now)
        XCTAssertTrue(log.due(now: now, mutes: mutes).isEmpty)
    }

    // MARK: - What the screen offers

    func testこれだけ止めても足りない組は_そう伝える() throws {
        let record = anomaly(total: 1_300, pairs: [("Backup", "example.com", 1_000), ("Sync", "example.org", 250), ("(unknown)", "example.net", 50)])
        var mutes = NotificationMuteList()
        var choices = AgentMuteChoice.outbound(record, mutes: mutes, now: now)
        XCTAssertEqual(choices.map(\.restIsUnusual), [true, true, true])
        XCTAssertEqual(choices.map(\.obstacle), [nil, nil, .unknownApplication])
        _ = mutes.add(try XCTUnwrap(choices[1].subject), days: 1, now: now)
        choices = AgentMuteChoice.outbound(record, mutes: mutes, now: now)
        XCTAssertEqual(choices.map(\.restIsUnusual), [false, true, true], "with the other muted, this one is enough")
        XCTAssertEqual(choices.map(\.obstacle), [nil, .alreadyMuted, .unknownApplication])
        XCTAssertTrue(AgentMuteChoice.outbound(
            anomaly(.distributedTransfer, total: 1_040, pairs: spread), mutes: mutes, now: now
        ).isEmpty, "a mute never holds back spread traffic, so none is offered")
    }

    func testおとりポートは機器ごとに_試したポートをまとめて出す() {
        let log = decoys(("192.0.2.51", [23]), ("192.0.2.50", [3389]))
        let choices = AgentMuteChoice.decoys(log.attempts + [
            DecoyAttempt(at: now, sourceAddress: "192.0.2.51", ports: [5985]),
        ], mutes: NotificationMuteList(), now: now)
        XCTAssertEqual(choices.map(\.subject?.destination), ["192.0.2.50", "192.0.2.51"])
        XCTAssertEqual(choices.last?.subject?.ports, [23, 5985])
    }

    func test止められない通知は_行ごとに理由を言い分ける() {
        let spread = AgentMuteChoice.obstacle(outbound: anomaly(.distributedTransfer, total: 1_040, pairs: spread))
        let old = AgentMuteChoice.obstacle(outbound: anomaly(total: 1_300, pairs: nil))
        let unknown = AgentMuteChoice.obstacle(outbound: anomaly(total: 1_300, pairs: [("(unknown)", "example.com", 1_000)]))
        XCTAssertEqual(Set([spread, old, unknown]).count, 3)
        XCTAssertEqual(old, AgentMuteChoice.obstacleNotRecorded)
        XCTAssertEqual(AgentMuteChoice.obstacle(outbound: nil), old)
    }
}
