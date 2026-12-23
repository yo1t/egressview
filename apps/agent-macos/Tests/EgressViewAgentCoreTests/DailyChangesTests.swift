import SQLite3
import XCTest
@testable import EgressViewAgentCore

final class DailyChangesTests: XCTestCase {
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

    /// Every hour of the last `days` days monitored in full, and today up to now.
    private func monitored(days: Int) -> [Double: Int] {
        var result: [Double: Int] = [:]
        for day in 1...days { for hourOfDay in 0..<24 { result[hour(daysAgo: day, at: hourOfDay)] = 3_600 } }
        for hourOfDay in 0..<15 { result[hour(daysAgo: 0, at: hourOfDay)] = 3_600 }
        return result
    }

    private let ready = OutboundCandidateReport(state: .ready)

    func test普段と違う時間帯のアプリだけを挙げる() {
        var rows: [DailyChangeRules.AppHour] = []
        for day in 1...10 {
            rows.append(.init(start: hour(daysAgo: day, at: 9), application: "Backup", bytes: 100))
            rows.append(.init(start: hour(daysAgo: day, at: 3), application: "Mail", bytes: 10))
        }
        rows.append(.init(start: hour(daysAgo: 0, at: 9), application: "Backup", bytes: 100))
        rows.append(.init(start: hour(daysAgo: 0, at: 2), application: "Backup", bytes: 5_000))
        rows.append(.init(start: hour(daysAgo: 0, at: 3), application: "Mail", bytes: 10))
        // Seen on two days only: no habit to differ from.
        rows.append(.init(start: hour(daysAgo: 1, at: 10), application: "New", bytes: 1))
        rows.append(.init(start: hour(daysAgo: 2, at: 10), application: "New", bytes: 1))
        rows.append(.init(start: hour(daysAgo: 0, at: 4), application: "New", bytes: 1))

        let review = DailyChangeRules.review(
            report: ready, appHours: rows, monitored: monitored(days: 14), now: now, calendar: calendar
        )
        XCTAssertTrue(review.hoursReady)
        XCTAssertTrue(review.changes.isEmpty, "under 1 MiB")
        XCTAssertEqual(review.smallerUnusualHours.map(\.application), ["Backup"])
        XCTAssertEqual(review.smallerUnusualHours.first?.kind, .unusualHour)
        XCTAssertEqual(review.smallerUnusualHours.first?.bytes, 5_000)
        XCTAssertEqual(review.smallerUnusualHours.first?.comparedDays, 14)
        XCTAssertEqual(review.smallerUnusualHours.first?.periodStart.timeIntervalSince1970, hour(daysAgo: 0, at: 2))
    }

    func test監視した日が足りない時間帯は比べず_準備中と分かる() {
        var rows: [DailyChangeRules.AppHour] = []
        for day in 1...5 { rows.append(.init(start: hour(daysAgo: day, at: 9), application: "Backup", bytes: 1)) }
        rows.append(.init(start: hour(daysAgo: 0, at: 2), application: "Backup", bytes: 1))
        let review = DailyChangeRules.review(
            report: ready, appHours: rows, monitored: monitored(days: 5), now: now, calendar: calendar
        )
        XCTAssertFalse(review.hoursReady)
        XCTAssertTrue(review.changes.isEmpty, "five monitored days do not make an hour unusual")
        XCTAssertTrue(review.smallerUnusualHours.isEmpty)
    }

    func test朝の大きな通信は_あとから小さな通信がいくつ出ても一覧に残る() {
        var rows: [DailyChangeRules.AppHour] = []
        for day in 1...10 {
            rows.append(.init(start: hour(daysAgo: day, at: 20), application: "Backup", bytes: 1))
            for index in 0..<40 {
                rows.append(.init(start: hour(daysAgo: day, at: 20), application: "Small\(index)", bytes: 1))
            }
        }
        rows.append(.init(start: hour(daysAgo: 0, at: 1), application: "Backup", bytes: 900 << 20))
        rows.append(.init(start: hour(daysAgo: 0, at: 2), application: "Backup", bytes: 1 << 20))
        for index in 0..<40 {
            rows.append(.init(start: hour(daysAgo: 0, at: 14), application: "Small\(index)", bytes: UInt64(index)))
        }
        let review = DailyChangeRules.review(
            report: ready, appHours: rows, monitored: monitored(days: 14), now: now, calendar: calendar
        )
        XCTAssertEqual(review.changes.map(\.bytes), [900 << 20, 1 << 20], "largest first, 1 MiB included")
        XCTAssertEqual(review.smallerUnusualHours.count, 40, "none is dropped")
        XCTAssertEqual(review.smallerUnusualHours.first?.bytes, 39)
    }

    func test量を測れなかった通信を_0バイトと区別できる() {
        var rows: [DailyChangeRules.AppHour] = []
        for day in 1...10 { rows.append(.init(start: hour(daysAgo: day, at: 9), application: "Tool", bytes: 1)) }
        rows.append(.init(start: hour(daysAgo: 0, at: 2), application: "Tool", bytes: 0, unmeasured: 3))
        let review = DailyChangeRules.review(
            report: ready, appHours: rows, monitored: monitored(days: 14), now: now, calendar: calendar
        )
        XCTAssertEqual(review.smallerUnusualHours.map(\.unmeasuredConnections), [3])
    }

    private func change(
        _ kind: DailyChange.Kind, _ application: String?, hour hourOfDay: Int, bytes: UInt64, unmeasured: Int = 0,
        destination: String? = nil
    ) -> DailyChange {
        let start = Date(timeIntervalSince1970: hour(daysAgo: 0, at: hourOfDay))
        return DailyChange(kind: kind, application: application, destination: destination, bytes: bytes,
                           unmeasuredConnections: unmeasured, periodStart: start,
                           periodEnd: start.addingTimeInterval(3_600),
                           candidateID: kind == .unusualHour ? nil : "\(kind.rawValue)-\(application ?? "")-\(destination ?? "")")
    }

    private func review(_ changes: [DailyChange], smaller: [DailyChange] = []) -> DailyChangeReview {
        DailyChangeReview(candidateState: .ready, hoursReady: true, monitoredShare: 1, dayStart: now,
                          generatedAt: now, changes: changes, smallerUnusualHours: smaller)
    }

    func test種類ごとに分け_同じアプリの時間帯を1つにまとめて合計する() {
        let sections = review([
            change(.newPair, "Notes", hour: 9, bytes: 3 << 20, destination: "a.example"),
            change(.machine, nil, hour: 9, bytes: 9 << 20),
            change(.unusualHour, "Sync", hour: 4, bytes: 5 << 20),
            change(.unusualHour, "Backup", hour: 3, bytes: 4 << 20),
            change(.unusualHour, "Backup", hour: 2, bytes: 2 << 20),
        ], smaller: [
            change(.unusualHour, "Backup", hour: 5, bytes: 10, unmeasured: 2),
            change(.unusualHour, "Tool", hour: 5, bytes: 20),
        ]).sections
        XCTAssertEqual(sections.map(\.topic), [.aboveUsual, .newPair, .unusualHour])
        XCTAssertEqual(sections[0].applications.map(\.name), [nil], "the Mac as a whole")
        let hours = sections[2]
        XCTAssertEqual(hours.applications.map(\.name), ["Backup", "Sync"], "largest total first")
        XCTAssertEqual(hours.applications[0].changes.map(\.bytes), [2 << 20, 4 << 20, 10], "in time order")
        XCTAssertEqual(hours.applications[0].totalBytes, (6 << 20) + 10)
        XCTAssertEqual(hours.applications[0].unmeasuredConnections, 2)
        XCTAssertEqual(hours.smaller.map(\.name), ["Tool"], "an application is in one of the two only")
    }

    func test小さな時間帯も合計が1MiBに届けば折りたたまない() {
        let sections = review([], smaller: [
            change(.unusualHour, "Slow", hour: 1, bytes: 600 << 10), change(.unusualHour, "Slow", hour: 2, bytes: 600 << 10),
            change(.unusualHour, "Tiny", hour: 1, bytes: 1),
        ]).sections
        XCTAssertEqual(sections.first?.applications.map(\.name), ["Slow"])
        XCTAssertEqual(sections.first?.smaller.map(\.name), ["Tiny"])
    }

    func testまとめても1件も欠けず_重ならない() {
        let main = (0..<12).map { change(.unusualHour, "App\($0 % 5)", hour: $0, bytes: 2 << 20) }
            + [change(.aboveUsual, "Sync", hour: 1, bytes: 9, destination: "a.example"),
               change(.aboveUsual, "Sync", hour: 1, bytes: 8, destination: "b.example")]
        let small = (0..<14).map { change(.unusualHour, "App\($0 % 7)", hour: $0 + 1, bytes: UInt64($0)) }
        let grouped = review(main, smaller: small).sections
            .flatMap { ($0.applications + $0.smaller).flatMap(\.changes) }
        XCTAssertEqual(grouped.count, main.count + small.count)
        for item in main + small { XCTAssertTrue(grouped.contains(item)) }
        XCTAssertTrue(review([]).sections.isEmpty)
    }

    func test今日に重なる候補を同じ値で含め_昨日以前は含めない() {
        let todayUTC = (now.timeIntervalSince1970 / 86_400).rounded(.down) * 86_400
        let report = OutboundCandidateReport(state: .ready, candidates: [
            OutboundCandidate(kind: .newPair, at: Date(timeIntervalSince1970: todayUTC),
                              application: "Tool", destination: "example.com", bytesOut: 2 << 20),
            OutboundCandidate(kind: .aboveUsual, at: Date(timeIntervalSince1970: todayUTC - 3 * 86_400),
                              application: "Sync", destination: "cloud.example", bytesOut: 50 << 20, usualBytesOut: 1 << 20),
        ], total: 2)
        let review = DailyChangeRules.review(report: report, appHours: [], monitored: [:], now: now, calendar: calendar)
        XCTAssertEqual(review.changes.map(\.kind), [.newPair])
        XCTAssertEqual(review.changes.first?.candidateID, report.candidates[0].id)
        XCTAssertEqual(review.changes.first?.bytes, 2 << 20)
        XCTAssertLessThanOrEqual(review.changes.first!.periodEnd, now, "no time after now")
    }

    func test今日の監視率は終わった時間だけで割る() {
        var watched = monitored(days: 1)
        watched[hour(daysAgo: 0, at: 0)] = 1_800
        for hourOfDay in 10..<15 { watched[hour(daysAgo: 0, at: hourOfDay)] = nil }
        let review = DailyChangeRules.review(report: ready, appHours: [], monitored: watched, now: now, calendar: calendar)
        // 15 complete hours; 9 full and one half watched.
        XCTAssertEqual(review.monitoredShare!, 9.5 / 15, accuracy: 0.0001)

        let early = calendar.date(byAdding: .minute, value: 20, to: calendar.startOfDay(for: now))!
        XCTAssertNil(DailyChangeRules.review(report: ready, appHours: [], monitored: watched, now: early, calendar: calendar).monitoredShare,
                     "before the first complete hour there is nothing to divide by")
    }

    func test学習中の状態をそのまま伝える() {
        let review = DailyChangeRules.review(
            report: OutboundCandidateReport(state: .learning(monitoredHours: 20)),
            appHours: [], monitored: [:], now: now, calendar: calendar
        )
        XCTAssertEqual(review.candidateState, .learning(monitoredHours: 20))
        XCTAssertTrue(review.changes.isEmpty)
    }
    func test保存された履歴から読み_宛先がLANだけのアプリは数えない() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("daily-\(UUID().uuidString).sqlite")
        defer { try? FileManager.default.removeItem(at: url) }
        _ = try ObservationStore(fileURL: url)
        var raw: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &raw), SQLITE_OK)
        var sql = ""
        for (start, seconds) in monitored(days: 14) {
            sql += "INSERT INTO baseline_hours VALUES (\(start), \(seconds), 0, 1, 1, 1);"
        }
        for day in 1...10 {
            sql += "INSERT INTO chart_hourly VALUES (\(hour(daysAgo: day, at: 9)), 'Backup', '203.0.113.5', '', 1, 100, 0);"
            sql += "INSERT INTO chart_hourly VALUES (\(hour(daysAgo: day, at: 9)), 'Printer', '192.168.1.20', '', 1, 100, 0);"
        }
        sql += "INSERT INTO chart_hourly VALUES (\(hour(daysAgo: 0, at: 2)), 'Backup', '203.0.113.5', 'backup.example', 1, 300, 0);"
        sql += "INSERT INTO chart_hourly VALUES (\(hour(daysAgo: 0, at: 2)), 'Backup', '203.0.113.6', '', 1, 200, 1);"
        sql += "INSERT INTO chart_hourly VALUES (\(hour(daysAgo: 0, at: 2)), 'Printer', '192.168.1.20', '', 1, 100, 0);"
        XCTAssertEqual(sqlite3_exec(raw, sql, nil, nil, nil), SQLITE_OK)
        sqlite3_close(raw)

        let review = try ObservationStore(fileURL: url).dailyChangeReview(now: now, calendar: calendar)
        XCTAssertEqual(review.smallerUnusualHours.map(\.application), ["Backup"])
        XCTAssertEqual(review.smallerUnusualHours.first?.bytes, 500, "both addresses in that hour")
        XCTAssertEqual(review.smallerUnusualHours.first?.unmeasuredConnections, 1)
        XCTAssertEqual(review.monitoredShare, 1)
    }
}
