import Foundation
import SQLite3

/// Where the delivery queue's overflow waits for the Hub.
///
/// The queue holds 10,000 observations. While a Hub was unreachable for longer
/// than that lasts, the oldest used to be deleted, and the Hub never heard of
/// them. They have never been sent, so they can go later under the same id
/// without the Hub counting anything twice. Windows has done this since
/// 0.1.171, after a blocked queue deleted 66,847 observations (2026-11-15).
///
/// A file of its own, which exists only while something is in it: the queue's
/// own file is rewritten whole from time to time, and 200,000 more entries in
/// it would make that a hundred megabytes each time.
///
/// Not thread-safe; the queue calls it under its own lock. Any failure turns
/// it off for the rest of the run, and the queue drops its overflow as it did
/// before: a full disk must not be what stops collection.
final class AgentDeliverySpill {
    struct Row {
        let id: UUID
        /// Reports of one flow share this, so a later one completes the
        /// earlier instead of waiting beside it.
        let identity: String
        let queuedAt: Date
        let lastObservedAt: Date
        let data: Data
    }

    private struct Failure: Error {}

    private let fileURL: URL
    private let capacity: Int
    private var handle: OpaquePointer?
    private var isBroken = false
    private(set) var count = 0

    init(fileURL: URL, capacity: Int) {
        self.fileURL = fileURL
        self.capacity = max(0, capacity)
        guard FileManager.default.fileExists(atPath: fileURL.path) else { return }
        attempt(or: ()) {
            try open()
            removeFileIfEmpty()
        }
    }

    deinit { sqlite3_close_v2(handle) }

    static func files(for fileURL: URL) -> [URL] {
        ["", "-wal", "-shm"].map { URL(fileURLWithPath: fileURL.path + $0) }
    }

    /// When the oldest one waiting here was queued.
    var oldestQueuedAt: Date? {
        guard count > 0 else { return nil }
        return attempt(or: nil) {
            try query("SELECT queued_at FROM spill ORDER BY queued_at LIMIT 1") {
                Date(timeIntervalSince1970: sqlite3_column_double($0, 0))
            }.first
        }
    }

    /// Sets rows aside, and returns how many are lost: the oldest past the
    /// capacity, or all of them when they could not be stored.
    func add(_ rows: [Row], merging: (_ older: Data, _ newer: Data) -> Data?) -> Int {
        guard !rows.isEmpty else { return 0 }
        guard capacity > 0 else { return rows.count }
        return attempt(or: rows.count) {
            if handle == nil { try open() }
            var added = 0
            var lost = 0
            try transaction {
                for row in rows {
                    let waiting = try query(
                        "SELECT id, entry FROM spill WHERE identity = ? LIMIT 1", { self.bind(row.identity, 1, $0) }
                    ) { (self.text($0, 0), self.blob($0, 1)) }.first
                    if let waiting, let merged = merging(waiting.1, row.data) {
                        try run("UPDATE spill SET entry = ?, last_observed_at = MAX(last_observed_at, ?) WHERE id = ?") {
                            self.bind(merged, 1, $0)
                            sqlite3_bind_double($0, 2, row.lastObservedAt.timeIntervalSince1970)
                            self.bind(waiting.0, 3, $0)
                        }
                    } else {
                        try run("INSERT OR IGNORE INTO spill(id, identity, queued_at, last_observed_at, entry) VALUES(?, ?, ?, ?, ?)") {
                            self.bind(row.id.uuidString, 1, $0)
                            self.bind(row.identity, 2, $0)
                            sqlite3_bind_double($0, 3, row.queuedAt.timeIntervalSince1970)
                            sqlite3_bind_double($0, 4, row.lastObservedAt.timeIntervalSince1970)
                            self.bind(row.data, 5, $0)
                        }
                        added += changes
                    }
                }
                let excess = count + added - capacity
                if excess > 0 {
                    try run("DELETE FROM spill WHERE rowid IN (SELECT rowid FROM spill ORDER BY queued_at, rowid LIMIT \(excess))")
                    lost = changes
                }
            }
            count += added - lost
            return lost
        }
    }

    /// The oldest rows, which stay until `remove` takes them out. A row that
    /// can no longer be read comes back without data.
    func oldest(_ limit: Int) -> [(id: UUID, data: Data)] {
        guard count > 0, limit > 0 else { return [] }
        return attempt(or: []) {
            try query("SELECT id, entry FROM spill ORDER BY queued_at, rowid LIMIT \(limit)") {
                (UUID(uuidString: self.text($0, 0)) ?? UUID(), self.blob($0, 1))
            }
        }
    }

    /// Takes rows out once `save` has stored them elsewhere. If the app stops
    /// between the two they are in both places, and the id tells them apart.
    func remove(_ ids: [UUID], after save: () throws -> Void) throws {
        try save()
        guard !ids.isEmpty, count > 0 else { return }
        attempt(or: ()) {
            var removed = 0
            try transaction {
                for id in ids {
                    try run("DELETE FROM spill WHERE id = ?") { self.bind(id.uuidString, 1, $0) }
                    removed += changes
                }
            }
            count -= removed
            removeFileIfEmpty()
        }
    }

    /// Takes out what the Hub would refuse for its age.
    func removeLastSeen(before limit: Date) -> Int { removeLastSeen("<", limit) }
    /// Takes out what a wrong clock stamped in the future.
    func removeLastSeen(after limit: Date) -> Int { removeLastSeen(">", limit) }

    private func removeLastSeen(_ comparison: String, _ limit: Date) -> Int {
        guard count > 0 else { return 0 }
        return attempt(or: 0) {
            try run("DELETE FROM spill WHERE last_observed_at \(comparison) ?") {
                sqlite3_bind_double($0, 1, limit.timeIntervalSince1970)
            }
            let removed = changes
            count -= removed
            if removed > 0 { removeFileIfEmpty() }
            return removed
        }
    }

    // MARK: - SQLite

    private func attempt<Value>(or fallback: Value, _ body: () throws -> Value) -> Value {
        guard !isBroken else { return fallback }
        do {
            return try body()
        } catch {
            isBroken = true
            count = 0
            sqlite3_close_v2(handle)
            handle = nil
            return fallback
        }
    }

    private func open() throws {
        guard sqlite3_open_v2(
            fileURL.path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil
        ) == SQLITE_OK else { throw Failure() }
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        for statement in [
            "PRAGMA journal_mode=WAL",
            "PRAGMA synchronous=NORMAL",
            """
            CREATE TABLE IF NOT EXISTS spill(
              id TEXT NOT NULL UNIQUE,
              identity TEXT NOT NULL,
              queued_at REAL NOT NULL,
              last_observed_at REAL NOT NULL,
              entry BLOB NOT NULL
            )
            """,
            "CREATE INDEX IF NOT EXISTS spill_identity ON spill(identity)",
            "CREATE INDEX IF NOT EXISTS spill_queued ON spill(queued_at)",
            "CREATE INDEX IF NOT EXISTS spill_last_observed ON spill(last_observed_at)",
        ] {
            guard sqlite3_exec(handle, statement, nil, nil, nil) == SQLITE_OK else { throw Failure() }
        }
        count = try query("SELECT COUNT(*) FROM spill") { Int(sqlite3_column_int64($0, 0)) }.first ?? 0
    }

    /// SQLite keeps the space of deleted rows; removing the file gives it back.
    private func removeFileIfEmpty() {
        guard count == 0, handle != nil else { return }
        sqlite3_close_v2(handle)
        handle = nil
        for url in Self.files(for: fileURL) { try? FileManager.default.removeItem(at: url) }
    }

    private func transaction(_ body: () throws -> Void) throws {
        guard sqlite3_exec(handle, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK else { throw Failure() }
        do {
            try body()
            guard sqlite3_exec(handle, "COMMIT", nil, nil, nil) == SQLITE_OK else { throw Failure() }
        } catch {
            sqlite3_exec(handle, "ROLLBACK", nil, nil, nil)
            throw error
        }
    }

    private var changes: Int { Int(sqlite3_changes(handle)) }

    private func run(_ sql: String, _ bindings: (OpaquePointer?) -> Void = { _ in }) throws {
        _ = try query(sql, bindings) { _ in }
    }

    private func query<Value>(
        _ sql: String, _ bindings: (OpaquePointer?) -> Void = { _ in }, _ read: (OpaquePointer?) -> Value
    ) throws -> [Value] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &statement, nil) == SQLITE_OK else { throw Failure() }
        defer { sqlite3_finalize(statement) }
        bindings(statement)
        var values: [Value] = []
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW: values.append(read(statement))
            case SQLITE_DONE: return values
            default: throw Failure()
            }
        }
    }

    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    private func bind(_ value: String, _ index: Int32, _ statement: OpaquePointer?) {
        sqlite3_bind_text(statement, index, value, -1, Self.transient)
    }

    private func bind(_ value: Data, _ index: Int32, _ statement: OpaquePointer?) {
        _ = value.withUnsafeBytes {
            sqlite3_bind_blob(statement, index, $0.baseAddress, Int32($0.count), Self.transient)
        }
    }

    private func text(_ statement: OpaquePointer?, _ column: Int32) -> String {
        sqlite3_column_text(statement, column).map { String(cString: $0) } ?? ""
    }

    private func blob(_ statement: OpaquePointer?, _ column: Int32) -> Data {
        guard let bytes = sqlite3_column_blob(statement, column) else { return Data() }
        return Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, column)))
    }
}
