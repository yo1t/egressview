import SQLite3
import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

/// Much sent at an hour the app is not usually active (P3-217).
final class OutboundUnusualHoursTests: XCTestCase {
    private typealias Rules = OutboundCandidateRules
    private let mib: UInt64 = 1 << 20
    private var calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Tokyo")!
        return calendar
    }()

    /// 2026-12-22 15:30 in Tokyo.
    private var now: Date {
        calendar.date(from: DateComponents(year: 2026, month: 12, day: 22, hour: 15, minute: 30))!
    }

    private func hour(daysAgo: Int, at hourOfDay: Int) -> Double {
        let day = calendar.date(byAdding: .day, value: -daysAgo, to: calendar.startOfDay(for: now))!
        return calendar.date(byAdding: .hour, value: hourOfDay, to: day)!.timeIntervalSince1970
    }

    private func monitored(days: Int) -> [Double: Int] {
        var result: [Double: Int] = [:]
        for day in 0...days { for at in 0..<24 where hour(daysAgo: day, at: at) + 3_600 <= now.timeIntervalSince1970 {
            result[hour(daysAgo: day, at: at)] = 3_600
        } }
        return result
    }

    private func row(
        _ application: String = "sync", daysAgo: Int, at: Int, began: Double? = nil, bytes: UInt64,
        to destination: String = "relay.example"
    ) -> Rules.AppHour {
        .init(start: hour(daysAgo: daysAgo, at: at), began: began, application: application,
              process: "Example Sync", bytesOut: bytes, destination: destination)
    }

    /// Ten days of 100 KiB at 9:00.
    private var habit: [Rules.AppHour] { (1...10).map { row(daysAgo: $0, at: 9, bytes: 100 << 10) } }

    private func find(_ rows: [Rules.AppHour], days: Int = 14) -> [OutboundCandidate] {
        Rules.unusualHourSends(appHours: rows, monitored: monitored(days: days), now: now, calendar: calendar)
    }

    func test珍しい時間帯に多く送ったアプリを1日1件にまとめる() throws {
        let found = find(habit + [
            row(daysAgo: 0, at: 9, bytes: 900 * mib),
            row(daysAgo: 0, at: 2, bytes: 3 * mib),
            row(daysAgo: 0, at: 4, bytes: 5 * mib, to: "other.example"),
            row(daysAgo: 0, at: 6, bytes: 10),
        ])
        XCTAssertEqual(found.count, 1, "the usual 9:00 is not in it, whatever it sent")
        let item = try XCTUnwrap(found.first)
        XCTAssertEqual(item.kind, .unusualHour)
        XCTAssertEqual(item.bytesOut, 8 * mib)
        XCTAssertEqual(item.usualBytesOut, 100 << 10)
        XCTAssertEqual(item.destination, "other.example")
        XCTAssertEqual(item.at, calendar.startOfDay(for: now), "the local day")
        XCTAssertEqual(item.unusualHours?.hours.map(\.timeIntervalSince1970), [hour(daysAgo: 0, at: 2), hour(daysAgo: 0, at: 4)])
        XCTAssertEqual(item.unusualHours?.process, "Example Sync")
    }

    /// The bytes of a connection arrive when it ends.
    func test普段の時間に始まった長い接続は夜の送信として数えない() {
        let late = row(daysAgo: 0, at: 2, began: hour(daysAgo: 1, at: 9), bytes: 50 * mib)
        XCTAssertTrue(find(habit + [late]).isEmpty)
        let overnight = row(daysAgo: 0, at: 2, began: hour(daysAgo: 0, at: 1), bytes: 50 * mib)
        XCTAssertEqual(find(habit + [overnight]).first?.unusualHours?.began.map(\.timeIntervalSince1970), [hour(daysAgo: 0, at: 1)])
    }

    func test量が少ないか普段の5倍に届かなければ候補にしない() {
        XCTAssertTrue(find(habit + [row(daysAgo: 0, at: 2, bytes: mib - 1)]).isEmpty)
        let heavy = (1...10).map { row(daysAgo: $0, at: 9, bytes: 10 * mib) }
        XCTAssertTrue(find(heavy + [row(daysAgo: 0, at: 2, bytes: 50 * mib - 1)]).isEmpty)
        XCTAssertEqual(find(heavy + [row(daysAgo: 0, at: 2, bytes: 50 * mib)]).count, 1)
    }

    func test比べる記録が足りなければ候補にしない() {
        let large = row(daysAgo: 0, at: 2, bytes: 90 * mib)
        XCTAssertTrue(find(habit + [large], days: 6).isEmpty, "six monitored days")
        XCTAssertTrue(find([row(daysAgo: 1, at: 9, bytes: 1), row(daysAgo: 2, at: 9, bytes: 1), large]).isEmpty,
                      "seen on two days only")
        // Monitored for two weeks, but this table began four days ago: the
        // days before it say nothing about who was active.
        XCTAssertTrue(find((1...4).map { row(daysAgo: $0, at: 9, bytes: 1) } + [large]).isEmpty)
        XCTAssertTrue(find([]).isEmpty)
    }

    func testその日の後の送信で宛先が変わっても回答はそのまま() {
        let morning = find(habit + [row(daysAgo: 0, at: 2, bytes: 3 * mib)])
        let later = find(habit + [row(daysAgo: 0, at: 2, bytes: 3 * mib), row(daysAgo: 0, at: 4, bytes: 9 * mib, to: "other.example")])
        XCTAssertNotEqual(morning.first?.destination, later.first?.destination)
        XCTAssertEqual(morning.first?.id, later.first?.id)
    }

    private func sent(_ destination: String = "relay.example") -> OutboundCandidate {
        let two = Date(timeIntervalSince1970: hour(daysAgo: 0, at: 2))
        return OutboundCandidate(
            kind: .unusualHour, at: calendar.startOfDay(for: now), application: "sync", destination: destination,
            bytesOut: 3 * mib, usualBytesOut: 1,
            unusualHours: .init(hours: [two], began: [two], process: "Example Sync")
        )
    }

    private func pair(at: Date) -> OutboundCandidate {
        OutboundCandidate(kind: .newPair, at: at, application: "sync", destination: "relay.example", bytesOut: 4 * mib)
    }

    func test同じ日の同じ組を二度尋ねず_学習中は加えない() {
        // 2:00 in Tokyo is in the UTC day before.
        let utcDay = Date(timeIntervalSince1970: (hour(daysAgo: 0, at: 2) / 86_400).rounded(.down) * 86_400)
        let listed = OutboundCandidateReport(state: .ready, candidates: [pair(at: utcDay)], total: 1)
        XCTAssertEqual(listed.adding(unusualHours: [sent()], now: now), listed)
        let both = listed.adding(unusualHours: [sent("other.example")], now: now)
        XCTAssertEqual(both.total, 2)
        XCTAssertEqual(both.candidates.map(\.kind), [.unusualHour, .newPair], "newest first")
        let learning = OutboundCandidateReport(state: .learning(monitoredHours: 9))
        XCTAssertEqual(learning.adding(unusualHours: [sent()], now: now), learning)
    }

    /// A Hub refuses the whole list over a kind it does not know.
    func testHubへ送る一覧には入れず件数も引き_AIには時間も渡す() throws {
        let report = OutboundCandidateReport(state: .ready, candidates: [pair(at: now)], total: 61)
            .adding(unusualHours: [sent("other.example")], now: now)
        XCTAssertEqual(report.total, 62)
        let payload = OutboundCandidateSharePayload(report: report, judgments: [:], includesNotes: true)
        XCTAssertEqual(payload.entries.map(\.kind), ["newPair"])
        XCTAssertEqual(payload.total, 61)
        let list = AgentLocalInsightCandidateList(report: report, judgments: [:])
        XCTAssertEqual(Set(list.entries.map(\.kind)), ["newPair", "unusualHour"])
        XCTAssertEqual(list.entries.first { $0.kind == "unusualHour" }?.localHours?.count, 1)
        XCTAssertEqual(list.total, 62)
    }

    func test今日の一覧では候補になったアプリを眺める一覧に重ねない() throws {
        let report = OutboundCandidateReport(state: .ready).adding(unusualHours: [sent()], now: now)
        var rows: [DailyChangeRules.AppHour] = []
        for day in 1...10 { for name in ["Example Sync", "Tool"] {
            rows.append(.init(start: hour(daysAgo: day, at: 9), application: name, bytes: 1))
        } }
        for name in ["Example Sync", "Tool"] {
            rows.append(.init(start: hour(daysAgo: 0, at: 2), application: name, bytes: 4 * mib))
            rows.append(.init(start: hour(daysAgo: 0, at: 5), application: name, bytes: 7))
        }
        let review = DailyChangeRules.review(
            report: report, appHours: rows, monitored: monitored(days: 14), now: now, calendar: calendar
        )
        XCTAssertEqual(review.sections.map(\.topic), [.unusualHourSend, .unusualHour])
        XCTAssertEqual(review.sections[1].applications.map(\.name), ["Tool"])
        let asked = try XCTUnwrap(review.sections[0].applications.first?.changes.first)
        XCTAssertEqual(review.otherUnusualHours(of: asked).map(\.bytes), [7], "the small hour is still told")

        // Yesterday's has a local day, so it is over at midnight.
        var yesterday = sent()
        yesterday.at = Date(timeIntervalSince1970: hour(daysAgo: 1, at: 0))
        let old = DailyChangeRules.review(
            report: .init(state: .ready, candidates: [yesterday], total: 1), appHours: [], monitored: [:],
            now: now, calendar: calendar
        )
        XCTAssertTrue(old.changes.isEmpty)
    }

    @MainActor
    func testカードは未回答と要調査を想定内より先に示す() {
        let first = pair(at: now), second = sent("other.example")
        func answer(_ verdicts: [OutboundCandidateVerdict?]) -> AgentDailyChangeAnswer {
            var judgments: [String: OutboundCandidateJudgment] = [:]
            for (item, verdict) in zip([first, second], verdicts) {
                judgments[item.id] = verdict.map {
                    .init(candidateID: item.id, candidateAt: item.at, verdict: $0, judgedAt: now)
                }
            }
            let changes = [first, second].map {
                DailyChange(kind: .newPair, application: "sync", destination: $0.destination, bytes: 1,
                            periodStart: now, periodEnd: now, candidateID: $0.id)
            }
            return AgentDailyChangesView(
                review: nil, report: .init(state: .ready), judgments: judgments, openLog: { _ in }
            ).answer(.init(name: "sync", changes: changes))
        }
        XCTAssertEqual(answer([.expected, nil]), .open)
        XCTAssertEqual(answer([.expected, .investigate]), .investigate)
        XCTAssertEqual(answer([.expected, .expected]), .expected)
    }

    // MARK: - From the store

    private func makeStore() throws -> (ObservationStore, URL) {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("unusual-\(UUID().uuidString).sqlite")
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return (try ObservationStore(fileURL: url), url)
    }

    private func observe(
        _ store: ObservationStore, from start: Double, to end: Double? = nil, bytes: UInt64,
        address: String = "203.0.113.7", host: String = "a.relay.example"
    ) throws {
        try store.append([ConnectionObservation(
            networkProtocol: .tcp, localAddress: "192.0.2.5", localPort: 50_000,
            remoteAddress: address, remotePort: 443, processID: 1,
            processName: "Example Sync", bundleID: "com.example.sync",
            firstObservedAt: Date(timeIntervalSince1970: start), lastObservedAt: Date(timeIntervalSince1970: end ?? start),
            bytesIn: 10, bytesOut: bytes, collector: .networkExtension, confidence: .exact, remoteHostname: host
        )])
    }

    private func fill(_ store: ObservationStore) throws {
        try store.beginCoverageSession(at: Date(timeIntervalSince1970: hour(daysAgo: 13, at: 0)))
        for day in 1...12 { try observe(store, from: hour(daysAgo: day, at: 9) + 60, bytes: 1_000) }
        let two = hour(daysAgo: 0, at: 2)
        try observe(store, from: two + 60, bytes: 3 * mib)
        try observe(store, from: two - 3_000, to: two + 90, bytes: 2 * mib, address: "203.0.113.8", host: "b.other.example")
        try observe(store, from: hour(daysAgo: 1, at: 9) + 60, to: two + 90, bytes: 4 * mib)
        try observe(store, from: two + 60, bytes: 90 * mib, address: "192.168.1.20", host: "nas.local")
    }

    func test履歴から候補を作り_根拠の合計が候補の量と一致する() throws {
        let (store, _) = try makeStore()
        try fill(store)
        try store.captureBaselineHours(now: now, maxHours: 1_000)
        let report = try store.outboundCandidates(now: now, calendar: calendar)
        let item = try XCTUnwrap(report.candidates.first { $0.kind == .unusualHour })
        XCTAssertEqual(item.application, "com.example.sync")
        XCTAssertEqual(item.unusualHours?.process, "Example Sync")
        XCTAssertEqual(item.bytesOut, 5 * mib, "without the LAN and the connection that began at a usual hour")
        XCTAssertEqual(item.destination, "relay.example")

        let evidence = try store.outboundCandidateEvidence(for: item)
        XCTAssertEqual(evidence.bytesOut, item.bytesOut)
        XCTAssertEqual(evidence.flows.map(\.address), ["203.0.113.7", "203.0.113.8"])
        XCTAssertEqual(evidence.window, DateInterval(start: Date(timeIntervalSince1970: hour(daysAgo: 0, at: 2)), duration: 3_600))
        XCTAssertEqual(evidence.monitoredSeconds, 3_600)

        let detail = try store.outboundCandidateDetail(for: item, now: now, calendar: calendar)
        XCTAssertEqual(detail.hours.count, 24)
        XCTAssertEqual(detail.hours.filter(\.isCounted).map(\.hour), [2])
        XCTAssertEqual(detail.hours[2].daysSeen, 0)
        XCTAssertEqual(detail.hours[9].daysSeen, 12)
        XCTAssertTrue(detail.days.isEmpty)

        let review = try store.dailyChangeReview(now: now, calendar: calendar)
        XCTAssertTrue(review.changes.contains { $0.kind == .unusualHourSend && $0.candidateID == item.id })

        try store.setOutboundCandidateJudgment(item, verdict: .expected, note: "backup")
        XCTAssertEqual(try store.outboundCandidateJudgments()[item.id]?.verdict, .expected)
    }

    func test履歴を消すと時間ごとの記録も候補も消える() throws {
        let (store, _) = try makeStore()
        try fill(store)
        try store.captureBaselineHours(now: now, maxHours: 1_000)
        XCTAssertTrue(try store.outboundCandidates(now: now, calendar: calendar).candidates.contains { $0.kind == .unusualHour })
        _ = try store.removeAll()
        XCTAssertFalse(try store.outboundCandidates(now: now, calendar: calendar).candidates.contains { $0.kind == .unusualHour })
    }

    /// An update must not make everyone wait two weeks: the history is there.
    func test前の版の履歴は次の取り込みで読み直す() throws {
        let (first, url) = try makeStore()
        try fill(first)
        try first.captureBaselineHours(now: now, maxHours: 1_000)
        var raw: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &raw), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(raw, """
        DROP TABLE baseline_app_hours; ALTER TABLE baseline_state DROP COLUMN app_hours_through; PRAGMA user_version=22;
        """, nil, nil, nil), SQLITE_OK)
        sqlite3_close(raw)

        let store = try ObservationStore(fileURL: url)
        XCTAssertEqual(store.schemaVersion(), ObservationStore.latestSchemaVersion)
        XCTAssertFalse(try store.outboundCandidates(now: now, calendar: calendar).candidates.contains { $0.kind == .unusualHour })
        XCTAssertEqual(try store.captureBaselineHours(now: now, maxHours: 1_000), 0, "the baseline itself is up to date")
        XCTAssertEqual(try store.outboundCandidates(now: now, calendar: calendar).candidates.first { $0.kind == .unusualHour }?.bytesOut, 5 * mib)
    }
}
