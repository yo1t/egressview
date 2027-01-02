import Foundation
import SQLite3

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// Binds a coordinate, or SQL NULL when the source had none.
private func bindOptionalDouble(_ statement: OpaquePointer?, _ index: Int32, _ value: Double?) {
    if let value {
        sqlite3_bind_double(statement, index, value)
    } else {
        sqlite3_bind_null(statement, index)
    }
}

public enum ObservationStoreError: Error, Equatable {
    case open(String)
    case statement(String)
    case retentionShorterThanRawWindow
}

/// How long history is kept, and how much of it stays as individual
/// observations.
///
/// The two are separate because they answer different questions. The traffic
/// log needs individual sessions; every chart needs "which app, where, how
/// much, when", which survives being folded into hourly totals. Keeping raw
/// rows for the whole retention period would cost gigabytes to answer
/// questions nobody asks of month-old data.
public struct ObservationRetention: Equatable, Sendable {
    public static let allowedRetentionDays = [1, 7, 30, 90]

    public let retentionDays: Int
    public let rawDays: Int

    /// `rawDays` is clamped rather than rejected: a user lowering retention to
    /// 1 day should not have to also remember to lower the raw window, and a
    /// setting that keeps raw rows past the retention period cannot be honoured
    /// anyway.
    public init(retentionDays: Int = 30, rawDays: Int = 14) {
        let retention = ObservationRetention.allowedRetentionDays.contains(retentionDays)
            ? retentionDays
            : 30
        self.retentionDays = retention
        self.rawDays = min(max(1, rawDays), retention)
    }
}

/// Which destination the diagram groups by.
///
/// This is not a display choice. One name spreads across many addresses and one
/// address serves many names, so the two settings produce genuinely different
/// diagrams and answer different questions: what the Mac is talking to, versus
/// how far that traffic is actually spread.
public enum DestinationGrouping: String, Equatable, Sendable, CaseIterable {
    /// The name the application asked for, falling back to the address.
    case name
    case address
}

public struct AppDestinationTotal: Equatable, Sendable {
    public let processName: String
    public let destination: String
    public let sessionCount: Int
    public let bytes: UInt64
    public let observationsWithoutBytes: Int

    public init(
        processName: String,
        destination: String,
        sessionCount: Int,
        bytes: UInt64,
        observationsWithoutBytes: Int
    ) {
        self.processName = processName
        self.destination = destination
        self.sessionCount = sessionCount
        self.bytes = bytes
        self.observationsWithoutBytes = observationsWithoutBytes
    }
}

public struct GeoLocation: Equatable, Sendable {
    public let ip: String
    /// Absent when the source knows the country but not where in it.
    ///
    /// The country table kept on this Mac is the country edition: it places an
    /// address in a country and says nothing about where. The map and the glow
    /// need only that; the globe draws arcs and cannot use such a row, which is
    /// the stated limit of the country edition rather than something to paper
    /// over with a centroid (P3-117).
    public let latitude: Double?
    public let longitude: Double?
    public let countryCode: String?
    public let city: String?

    /// A country, with no position inside it.
    public static func country(_ code: String, ip: String) -> GeoLocation {
        GeoLocation(ip: ip, latitude: nil, longitude: nil, countryCode: code, city: nil)
    }

    public init(ip: String, latitude: Double?, longitude: Double?, countryCode: String?, city: String?) {
        self.ip = ip
        self.latitude = latitude
        self.longitude = longitude
        self.countryCode = countryCode
        self.city = city
    }
}

public struct PlacedDestination: Equatable, Sendable {
    public let latitude: Double
    public let longitude: Double
    public let countryCode: String?
    public let city: String?
    public let sessionCount: Int
    public let bytes: UInt64
}

public struct AppTimelineTotal: Equatable, Sendable {
    public let bucketIndex: Int
    public let processName: String
    public let sessionCount: Int
    public let bytes: UInt64
    public let observationsWithoutBytes: Int

    public init(
        bucketIndex: Int,
        processName: String,
        sessionCount: Int,
        bytes: UInt64,
        observationsWithoutBytes: Int
    ) {
        self.bucketIndex = bucketIndex
        self.processName = processName
        self.sessionCount = sessionCount
        self.bytes = bytes
        self.observationsWithoutBytes = observationsWithoutBytes
    }
}

public struct ObservationStoreStatistics: Equatable, Sendable {
    public let rawCount: Int
    public let rolledUpCount: Int
    public let oldestObservedAt: Date?
    public let newestObservedAt: Date?
    public let monitoringStartedAt: Date?
    public let fileSizeBytes: Int64
}

/// Directional byte totals for one selected period.
///
/// Unknown observations are reported separately. A zero-byte counter and an
/// unmeasured flow are different facts, so the UI can mark these totals as a
/// lower bound instead of presenting missing close reports as no traffic.
public struct PeriodTrafficSummary: Equatable, Sendable {
    public let bytesIn: UInt64
    public let bytesOut: UInt64
    public let observationsWithoutBytes: Int

    public init(bytesIn: UInt64, bytesOut: UInt64, observationsWithoutBytes: Int) {
        self.bytesIn = bytesIn
        self.bytesOut = bytesOut
        self.observationsWithoutBytes = observationsWithoutBytes
    }
}

/// The durable, period-independent record used to shade countries on the globe.
///
/// One row represents one country, not one destination. This keeps the table
/// bounded by the number of ISO regions even when the Mac runs for years.
public struct CountryVisitSummary: Equatable, Sendable, Identifiable {
    public let countryCode: String
    public let firstObservedAt: Date
    public let lastObservedAt: Date
    public let lastSiteName: String
    public let lastProcessName: String
    public let connectionCount: Int

    public var id: String { countryCode }

    public init(
        countryCode: String,
        firstObservedAt: Date,
        lastObservedAt: Date,
        lastSiteName: String,
        lastProcessName: String,
        connectionCount: Int
    ) {
        self.countryCode = countryCode
        self.firstObservedAt = firstObservedAt
        self.lastObservedAt = lastObservedAt
        self.lastSiteName = lastSiteName
        self.lastProcessName = lastProcessName
        self.connectionCount = connectionCount
    }
}

public enum LegacyObservationImportResult: Equatable, Sendable {
    case imported(Int)
    case alreadyImported(Int)
}

/// One hour of traffic for one app to one destination.
public struct ObservationRollupRow: Equatable, Sendable {
    public let hourStart: Date
    public let processName: String
    public let bundleID: String?
    public let remoteAddress: String
    public let sessionCount: Int
    public let bytesIn: UInt64
    public let bytesOut: UInt64
}

/// Local history for the agent.
///
/// Replaces the JSON Lines journal, which rotated at 10 MiB and kept one
/// archive: about six hours at the observed production rate, while the settings
/// screen offered 1, 7, 30 and 90 days. **The stated retention was not being
/// honoured, and nothing said so.**
public final class ObservationStore: @unchecked Sendable {
    private var handle: OpaquePointer?
    private let lock = NSLock()
    private let fileURL: URL
    public private(set) var retention: ObservationRetention
    private let countrySummaryFlushInterval: TimeInterval
    private var knownVisitedCountries: Set<String> = []
    private var pendingCountryUpdates: [String: CountryVisitAccumulator] = [:]
    private var countryByAddressCache: [String: String] = [:]
    private var unresolvedCountryAddresses: Set<String> = []
    private var lastCountrySummaryFlush = Date()

    private struct CountryVisitAccumulator {
        var firstObservedAt: Date
        var lastObservedAt: Date
        var lastSiteName: String
        var lastProcessName: String
        var connectionCount: Int

        mutating func merge(_ other: CountryVisitAccumulator) {
            firstObservedAt = min(firstObservedAt, other.firstObservedAt)
            connectionCount += other.connectionCount
            if other.lastObservedAt >= lastObservedAt {
                lastObservedAt = other.lastObservedAt
                if !other.lastSiteName.isEmpty { lastSiteName = other.lastSiteName }
                lastProcessName = other.lastProcessName
            }
        }
    }

    public init(
        fileURL: URL,
        retention: ObservationRetention = ObservationRetention(),
        countrySummaryFlushInterval: TimeInterval = 60
    ) throws {
        self.fileURL = fileURL
        self.retention = retention
        self.countrySummaryFlushInterval = max(0, countrySummaryFlushInterval)
        try FileManager.default.createDirectory(
            at: fileURL.deletingLastPathComponent(),
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        guard sqlite3_open_v2(
            fileURL.path, &handle,
            SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil
        ) == SQLITE_OK else {
            throw ObservationStoreError.open(lastMessage)
        }
        // WAL keeps a reader (the UI) from being blocked by the writer (the
        // collector), which run in the same process but different queues.
        try execute("PRAGMA journal_mode=WAL")
        try execute("PRAGMA synchronous=NORMAL")
        try execute("PRAGMA foreign_keys=ON")
        try registerOutboundAnomalyDestinationFunction()
        try migrate()
        knownVisitedCountries = try loadVisitedCountryCodes()
        try? FileManager.default.setAttributes(
            [.posixPermissions: 0o600], ofItemAtPath: fileURL.path
        )
    }

    /// Where the records live, without opening them.
    ///
    /// Needed by anything that has to look beside the database before it is
    /// opened -- the note a failed migration leaves, for instance, which is
    /// cleared by the very open that would otherwise reveal it.
    public static func defaultFileURL(fileManager: FileManager = .default) throws -> URL {
        guard let containerURL = fileManager.containerURL(
            forSecurityApplicationGroupIdentifier: ObservationJournal.appGroupIdentifier
        ) else {
            throw ObservationStoreError.open("The EgressView App Group container is unavailable")
        }
        return containerURL.appendingPathComponent("observations.sqlite")
    }

    public convenience init(
        fileManager: FileManager = .default,
        retention: ObservationRetention = ObservationRetention()
    ) throws {
        try self.init(
            fileURL: Self.defaultFileURL(fileManager: fileManager),
            retention: retention
        )
    }

    deinit { sqlite3_close_v2(handle) }

    private func registerOutboundAnomalyDestinationFunction() throws {
        let result = sqlite3_create_function_v2(
            handle, "egressview_external_destination", 1,
            SQLITE_UTF8 | SQLITE_DETERMINISTIC, nil,
            { context, _, values in
                guard let context, let value = values?[0],
                      let bytes = sqlite3_value_text(value) else {
                    sqlite3_result_int(context, 1)
                    return
                }
                let address = String(cString: UnsafeRawPointer(bytes).assumingMemoryBound(to: CChar.self))
                sqlite3_result_int(context, NonPublicAddress.isExcludedFromOutboundAnomaly(address) ? 0 : 1)
            }, nil, nil, nil
        )
        guard result == SQLITE_OK else { throw ObservationStoreError.statement(lastMessage) }
    }

    /// The schema the open database is on. Read for the diagnostics report,
    /// which could not say what version a store was (P3-161).
    public func schemaVersion() -> Int {
        lock.withLock { (try? scalar("PRAGMA user_version")) .flatMap { $0 } ?? 0 }
    }

    public func setRetention(_ retention: ObservationRetention) {
        lock.withLock { self.retention = retention }
    }

    // MARK: - Schema

    /// The newest schema this build knows how to produce.
    ///
    /// Named rather than counted from the code so the backup and the progress
    /// file can say where the migration is heading before it starts.
    static let latestSchemaVersion = 24

    private func migrate() throws {
        let version = try scalar("PRAGMA user_version") ?? 0
        // An upgrade, not a fresh database: make a copy first, and say what is
        // happening while it runs.
        //
        // Both for the same reason. Opening the database is the first thing the
        // agent does and, on a large one, the longest -- and until now it did
        // it silently and without a way back. On Windows the equivalent took
        // 145 seconds during which the agent looked broken, and a migration
        // that failed halfway had nothing to restore from (P3-161).
        //
        // A fresh database skips both: there is nothing to lose and nothing to
        // wait for.
        let isUpgrade = version > 0 && version < Self.latestSchemaVersion
        if isUpgrade {
            reportMigration(.init(
                stage: .backingUp, fromVersion: Int(version),
                toVersion: Self.latestSchemaVersion
            ))
            backUpBeforeMigrating(fromVersion: Int(version))
            reportMigration(.init(
                stage: .migrating, fromVersion: Int(version),
                toVersion: Self.latestSchemaVersion, currentVersion: Int(version)
            ))
        }
        defer { if isUpgrade { MigrationProgressFile.clear(forDatabaseAt: fileURL) } }
        if version < 1 {
            try execute("""
            CREATE TABLE IF NOT EXISTS observations (
                id INTEGER PRIMARY KEY,
                network_protocol TEXT NOT NULL,
                local_address TEXT NOT NULL,
                local_port INTEGER NOT NULL,
                remote_address TEXT NOT NULL,
                remote_port INTEGER NOT NULL,
                process_id INTEGER NOT NULL,
                process_name TEXT NOT NULL,
                bundle_id TEXT,
                first_observed_at REAL NOT NULL,
                last_observed_at REAL NOT NULL,
                bytes_in INTEGER,
                bytes_out INTEGER,
                collector TEXT NOT NULL,
                confidence TEXT NOT NULL
            )
            """)
            // Every query is "this period", so the time column carries the
            // index. Without it, retention alone would make the UI unusable.
            try execute(
                "CREATE INDEX IF NOT EXISTS observations_last_observed "
                + "ON observations(last_observed_at)"
            )
            try execute("""
            CREATE TABLE IF NOT EXISTS hourly_rollup (
                hour_start REAL NOT NULL,
                process_name TEXT NOT NULL,
                bundle_id TEXT,
                remote_address TEXT NOT NULL,
                session_count INTEGER NOT NULL,
                bytes_in INTEGER NOT NULL,
                bytes_out INTEGER NOT NULL,
                PRIMARY KEY (hour_start, process_name, bundle_id, remote_address)
            )
            """)
            try execute(
                "CREATE INDEX IF NOT EXISTS hourly_rollup_hour ON hourly_rollup(hour_start)"
            )
            try execute("PRAGMA user_version=1")
            reportMigrationStep(1)
        }
        if version < 2 {
            try execute("""
            CREATE TABLE IF NOT EXISTS legacy_imports (
                fingerprint TEXT PRIMARY KEY,
                imported_at REAL NOT NULL,
                observation_count INTEGER NOT NULL,
                malformed_line_count INTEGER NOT NULL
            )
            """)
            try execute("PRAGMA user_version=2")
            reportMigrationStep(2)
        }
        if version < 3 {
            // Local only. The name the application asked for is not part of the
            // ingest contract, so it lives here and nowhere else.
            try execute("ALTER TABLE observations ADD COLUMN remote_hostname TEXT")
            try execute("PRAGMA user_version=3")
            reportMigrationStep(3)
        }
        if version < 4 {
            // Locations for destinations. Received in bulk from the Hub, or
            // absent entirely when the agent runs on its own -- in which case
            // the map says so rather than showing an empty world.
            try execute("""
            CREATE TABLE IF NOT EXISTS geo_locations (
                ip TEXT PRIMARY KEY,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                country_code TEXT,
                city TEXT,
                received_at REAL NOT NULL
            )
            """)
            try execute("PRAGMA user_version=4")
            reportMigrationStep(4)
        }
        if version < 5 {
            // When monitoring was actually running. Without this, a period with
            // no connections and a period that was never watched look
            // identical, and every chart quietly presents the second as the
            // first. `ended_at` is null while a session is open.
            try execute("""
            CREATE TABLE IF NOT EXISTS coverage_sessions (
                id INTEGER PRIMARY KEY,
                started_at REAL NOT NULL,
                ended_at REAL
            )
            """)
            try execute(
                "CREATE INDEX IF NOT EXISTS coverage_sessions_started ON coverage_sessions(started_at)"
            )
            // History collected before this table existed has no record of when
            // monitoring was running, so it is credited with one session
            // spanning what was observed. That is an inference, and it can
            // cover a real outage inside the span -- but the alternative is
            // telling the user that months of data they watched arrive were
            // never monitored, which is both false and more alarming. Periods
            // after this upgrade are measured rather than inferred.
            try execute("""
            INSERT INTO coverage_sessions (started_at, ended_at)
            SELECT min(first_observed_at), max(last_observed_at) FROM observations
            HAVING count(*) > 0
            """)
            try execute("PRAGMA user_version=5")
            reportMigrationStep(5)
        }
        if version < 6 {
            // When the Mac was asleep. A sleep and a monitoring failure both
            // leave a hole in the record, and they mean opposite things: one is
            // the machine not running, the other is this agent not working.
            // Without this they are indistinguishable, and a sleep gets read as
            // a fault -- which is exactly what happened on 2026-08-15.
            try execute("""
            CREATE TABLE IF NOT EXISTS sleep_periods (
                id INTEGER PRIMARY KEY,
                started_at REAL NOT NULL,
                ended_at REAL
            )
            """)
            try execute(
                "CREATE INDEX IF NOT EXISTS sleep_periods_started ON sleep_periods(started_at)"
            )
            try execute("PRAGMA user_version=6")
            reportMigrationStep(6)
        }
        if version < 7 {
            // Threat indicators, received whole and matched locally. Kept here
            // rather than in memory so a restart does not leave the screen
            // unable to say anything until the next fetch.
            try execute("""
            CREATE TABLE IF NOT EXISTS threat_indicators (
                kind TEXT NOT NULL,
                value TEXT NOT NULL,
                source TEXT,
                tag TEXT,
                PRIMARY KEY (kind, value)
            )
            """)
            try execute("PRAGMA user_version=7")
            reportMigrationStep(7)
        }
        if version < 8 {
            // Hourly totals for the charts.
            //
            // Distinct from `hourly_rollup`, which exists to keep *old* history
            // small and is only written when data ages out. This one covers
            // every hour, including the most recent, so a chart never has to
            // aggregate hundreds of thousands of raw rows: measured on this
            // machine, a thirty-day diagram went from 473 ms to 31 ms, over
            // 35,396 rows instead of 756,429.
            //
            // It keeps the hostname, which `hourly_rollup` drops. Without it,
            // "destinations by name" would stop working for anything but the
            // last few minutes.
            try execute("""
            CREATE TABLE IF NOT EXISTS chart_hourly (
                hour_start REAL NOT NULL,
                process_name TEXT NOT NULL,
                remote_address TEXT NOT NULL,
                remote_hostname TEXT NOT NULL DEFAULT '',
                session_count INTEGER NOT NULL,
                bytes INTEGER NOT NULL,
                unknown_bytes INTEGER NOT NULL,
                PRIMARY KEY (hour_start, process_name, remote_address, remote_hostname)
            )
            """)
            try execute("CREATE INDEX IF NOT EXISTS chart_hourly_hour ON chart_hourly(hour_start)")
            // How far the fold has got. Hours at or after this are still only
            // in `observations`; hours before it are in both until retention
            // deletes the raw rows.
            try execute("""
            CREATE TABLE IF NOT EXISTS chart_hourly_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                folded_through REAL NOT NULL
            )
            """)
            try execute("PRAGMA user_version=8")
            reportMigrationStep(8)
        }
        if version < 9 {
            // A bounded, period-independent memory of countries reached. The
            // normal observation tables obey retention and cannot answer
            // "have I ever connected there?" after their rows age out.
            try execute("""
            CREATE TABLE IF NOT EXISTS country_visit_summary (
                country_code TEXT PRIMARY KEY,
                first_observed_at REAL NOT NULL,
                last_observed_at REAL NOT NULL,
                last_site_name TEXT NOT NULL DEFAULT '',
                last_process_name TEXT NOT NULL,
                connection_count INTEGER NOT NULL
            )
            """)
            try execute("""
            CREATE TABLE IF NOT EXISTS pending_destination_country (
                remote_address TEXT PRIMARY KEY,
                last_site_name TEXT NOT NULL DEFAULT '',
                last_process_name TEXT NOT NULL,
                first_observed_at REAL NOT NULL,
                last_observed_at REAL NOT NULL,
                connection_count INTEGER NOT NULL
            )
            """)
            try execute(
                "CREATE INDEX IF NOT EXISTS pending_destination_country_last "
                + "ON pending_destination_country(last_observed_at)"
            )
            try execute("""
            CREATE TABLE IF NOT EXISTS country_visit_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                retained_history_backfilled_at REAL
            )
            """)
            try execute("PRAGMA user_version=9")
            reportMigrationStep(9)
        }
        if version < 10 {
            // Network Extension reports the same flow when it opens and when
            // it closes. The second report may add SNI and byte counts; it is
            // an update, not another connection. Existing history has no
            // trustworthy flow identity and remains nullable rather than being
            // guessed from an address that may be shared by many hostnames.
            try execute("ALTER TABLE observations ADD COLUMN flow_id TEXT")
            try execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS observations_flow_id "
                + "ON observations(flow_id) WHERE flow_id IS NOT NULL"
            )
            try execute("PRAGMA user_version=10")
            reportMigrationStep(10)
        }
        if version < 11 {
            // Confidence for stored indicators (P3-19). Existing rows become
            // `high`, which is the stricter reading: an indicator whose level
            // is unknown must not be quietly downgraded. The next feed fetch
            // replaces the table wholesale and fills the real values in.
            if try !columnExists(table: "threat_indicators", column: "confidence") {
                try execute(
                    "ALTER TABLE threat_indicators ADD COLUMN confidence TEXT NOT NULL DEFAULT 'high'"
                )
            }
            try execute("PRAGMA user_version=11")
            reportMigrationStep(11)
        }
        if version < 12 {
            // Two reasons an address should stop being asked about.
            //
            // The first is that nothing outside this network can place it. Those
            // rows were queued before `upsertPendingDestinationsLocked` learned
            // to refuse them, so they are still here and still being sent; the
            // delete is what stops an existing install spending tomorrow's
            // budget on its own LAN.
            //
            // The second is that it was asked and could not be answered. The
            // queue is read newest-first, so without a record of that the same
            // unplaceable addresses are re-sent every run, forever, and a
            // permanently unknown destination consumes the whole daily
            // allowance. `last_lookup_failed_at` is that record, and the reader
            // skips a row for `pendingCountryRetryInterval` after it.
            //
            // The sweep is done in Swift rather than as a `LIKE` pattern
            // because the ranges do not fall on decimal boundaries: `172.1%`
            // would also match the public 172.1.0.0/16, and deleting a public
            // address here means a destination silently loses its country.
            try purgeNonPublicPendingLocked()
            if try !columnExists(
                table: "pending_destination_country", column: "last_lookup_failed_at"
            ) {
                try execute(
                    "ALTER TABLE pending_destination_country "
                    + "ADD COLUMN last_lookup_failed_at REAL"
                )
            }
            try execute("PRAGMA user_version=12")
            reportMigrationStep(12)
        }
        if version < 13 {
            // A bounded baseline for outbound anomaly detection. One row per
            // completed 15-minute window keeps detection off the collection
            // hot path and makes a restart unable to evaluate the same window
            // twice.
            try execute("""
            CREATE TABLE IF NOT EXISTS outbound_traffic_windows (
                window_start REAL PRIMARY KEY,
                bytes_out INTEGER NOT NULL,
                observation_count INTEGER NOT NULL,
                observations_with_bytes INTEGER NOT NULL,
                application_count INTEGER NOT NULL,
                destination_count INTEGER NOT NULL,
                largest_application_bytes_out INTEGER NOT NULL
            )
            """)
            try execute("PRAGMA user_version=13")
            reportMigrationStep(13)
        }
        if version < 14 {
            // One row per hour keeps directional overview cards independent
            // of the raw retention window. `chart_hourly` predates those cards
            // and stores only combined bytes, which cannot be split later.
            try execute("""
            CREATE TABLE IF NOT EXISTS traffic_hourly (
                hour_start REAL PRIMARY KEY,
                bytes_in INTEGER NOT NULL,
                bytes_out INTEGER NOT NULL,
                observations_without_bytes INTEGER NOT NULL
            )
            """)
            // Compaction deletes each raw row after adding it to
            // `hourly_rollup`, so the two sources are disjoint even when a
            // retention cutoff passes through the middle of an hour. Sum both
            // before grouping; preferring either source would undercount that
            // boundary hour during this one-time migration.
            try execute("""
            INSERT INTO traffic_hourly (
                hour_start, bytes_in, bytes_out, observations_without_bytes
            )
            SELECT hour_start, SUM(bytes_in), SUM(bytes_out), SUM(unknown)
            FROM (
                SELECT CAST(last_observed_at / 3600 AS INTEGER) * 3600.0 AS hour_start,
                       COALESCE(bytes_in, 0) AS bytes_in,
                       COALESCE(bytes_out, 0) AS bytes_out,
                       CASE WHEN bytes_in IS NULL AND bytes_out IS NULL THEN 1 ELSE 0 END AS unknown
                FROM observations
                UNION ALL
                SELECT hour_start, bytes_in, bytes_out, 0 AS unknown
                FROM hourly_rollup
            )
            GROUP BY hour_start
            ON CONFLICT(hour_start) DO UPDATE SET
                bytes_in = excluded.bytes_in,
                bytes_out = excluded.bytes_out,
                observations_without_bytes = excluded.observations_without_bytes
            """)
            if try !columnExists(table: "outbound_traffic_windows", column: "anomaly_kind") {
                try execute("ALTER TABLE outbound_traffic_windows ADD COLUMN anomaly_kind TEXT")
            }
            try execute("PRAGMA user_version=14")
            reportMigrationStep(14)
        }
        if version < 15 {
            // Coordinates become optional. A country table kept on this Mac
            // answers "which country" and nothing else, and SQLite cannot drop
            // a NOT NULL constraint in place -- so the table is rebuilt. It
            // holds tens of thousands of rows, not millions (P3-117).
            try execute("""
            CREATE TABLE IF NOT EXISTS geo_locations_v15 (
                ip TEXT PRIMARY KEY,
                latitude REAL,
                longitude REAL,
                country_code TEXT,
                city TEXT,
                received_at REAL NOT NULL
            )
            """)
            try execute("""
            INSERT OR REPLACE INTO geo_locations_v15
                (ip, latitude, longitude, country_code, city, received_at)
            SELECT ip, latitude, longitude, country_code, city, received_at
            FROM geo_locations
            """)
            try execute("DROP TABLE geo_locations")
            try execute("ALTER TABLE geo_locations_v15 RENAME TO geo_locations")
            try execute("PRAGMA user_version=15")
            reportMigrationStep(15)
        }
        if version < 16 {
            // One row per time a flow was open, not per flow id. macOS reuses
            // a UDP socket's flow id each time it opens again, and the one row
            // it used to get kept only the last time's byte counts: on
            // 2026-09-27 a rapportd socket that sent 288 bytes every minute
            // for two and a half hours was one row of 288 bytes. The Hub
            // already had a row for each time.
            //
            // Existing rows each become one time the flow was open, which is
            // what the history already showed for them.
            if try !columnExists(table: "observations", column: "flow_episode") {
                try execute("ALTER TABLE observations ADD COLUMN flow_episode REAL")
            }
            try execute(
                "UPDATE observations SET flow_episode = first_observed_at "
                + "WHERE flow_id IS NOT NULL AND flow_episode IS NULL"
            )
            try execute("DROP INDEX IF EXISTS observations_flow_id")
            try execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS observations_flow_episode "
                + "ON observations(flow_id, flow_episode) WHERE flow_id IS NOT NULL"
            )
            try execute("PRAGMA user_version=16")
            reportMigrationStep(16)
        }
        if version < 17 {
            // What an anomaly was compared with and who sent it, kept with the
            // window. Both are known only when the anomaly is found: the usual
            // level is not stored elsewhere, and the window's connections age
            // out. Without them the overview could count anomalies but not
            // explain one.
            if try !columnExists(table: "outbound_traffic_windows", column: "anomaly_breakdown") {
                try execute("ALTER TABLE outbound_traffic_windows ADD COLUMN anomaly_breakdown TEXT")
            }
            try execute("PRAGMA user_version=17")
            reportMigrationStep(17)
        }
        if version < 18 {
            // Keep historical findings but never compare old all-destination
            // windows with the new Internet-only anomaly definition.
            if try !columnExists(table: "outbound_traffic_windows", column: "scope_version") {
                try execute("ALTER TABLE outbound_traffic_windows ADD COLUMN scope_version INTEGER NOT NULL DEFAULT 1")
            }
            try execute("PRAGMA user_version=18")
            reportMigrationStep(18)
        }
        if version < 19 {
            // What each Agent keeps about its own machine (P3-192, P3-193
            // phase 1). The same tables and keys as the Windows Agent's
            // schema 32; times are epoch seconds, as everywhere in this file.
            //
            // Derived from the history, so they follow it: retention bounds
            // them and deleting history deletes them. Bounded on their own
            // as well -- hours by the retention, pair-days by 35 days, pairs
            // by `baselinePairCapacity`.
            try execute("""
            CREATE TABLE IF NOT EXISTS baseline_hours (
                hour_start REAL PRIMARY KEY,
                monitored_seconds INTEGER NOT NULL,
                bytes_out INTEGER NOT NULL,
                observations INTEGER NOT NULL,
                observations_with_bytes INTEGER NOT NULL,
                named_observations INTEGER NOT NULL
            )
            """)
            try execute("""
            CREATE TABLE IF NOT EXISTS baseline_pair_days (
                day REAL NOT NULL,
                application TEXT NOT NULL,
                destination TEXT NOT NULL,
                bytes_out INTEGER NOT NULL,
                PRIMARY KEY (day, application, destination)
            ) WITHOUT ROWID
            """)
            try execute("""
            CREATE TABLE IF NOT EXISTS baseline_pairs (
                application TEXT NOT NULL,
                destination TEXT NOT NULL,
                first_seen REAL NOT NULL,
                last_seen REAL NOT NULL,
                PRIMARY KEY (application, destination)
            ) WITHOUT ROWID
            """)
            try execute(
                "CREATE INDEX IF NOT EXISTS baseline_pairs_last_seen ON baseline_pairs(last_seen)"
            )
            try execute("""
            CREATE TABLE IF NOT EXISTS baseline_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                captured_through REAL
            )
            """)
            try execute("INSERT OR IGNORE INTO baseline_state (id) VALUES (1)")
            try execute("PRAGMA user_version=19")
            reportMigrationStep(19)
        }
        if version < 20 {
            // What the person decided about a candidate (P3-194 phase 1).
            // Apart from the candidates, which are recomputed every time and
            // never stored. Mac only for now; the Windows Agent follows once
            // this has been used for two weeks.
            try execute("""
            CREATE TABLE IF NOT EXISTS outbound_candidate_judgments (
                candidate_id TEXT PRIMARY KEY,
                candidate_at REAL NOT NULL,
                application TEXT,
                destination TEXT,
                verdict TEXT NOT NULL CHECK (verdict IN ('expected', 'investigate')),
                note TEXT NOT NULL DEFAULT '',
                judged_at REAL NOT NULL
            ) WITHOUT ROWID
            """)
            try execute("""
            CREATE INDEX IF NOT EXISTS outbound_candidate_judgments_at
            ON outbound_candidate_judgments(candidate_at)
            """)
            try execute("""
            CREATE INDEX IF NOT EXISTS outbound_candidate_judgments_pair
            ON outbound_candidate_judgments(application, destination, judged_at)
            """)
            try execute("PRAGMA user_version=20")
            reportMigrationStep(20)
        }
        if version < 21 {
            // Where an answer was given: NULL on this Mac, 'hub' when the
            // Hub's administrator gave it and the Mac took it in (P3-194
            // stage 2). Shown beside the answer, so the person knows they did
            // not give it themselves.
            if try !columnExists(table: "outbound_candidate_judgments", column: "answered_on") {
                try execute(
                    "ALTER TABLE outbound_candidate_judgments ADD COLUMN answered_on TEXT "
                        + "CHECK (answered_on IS NULL OR answered_on = 'hub')"
                )
            }
            try execute("PRAGMA user_version=21")
            reportMigrationStep(21)
        }
        if version < 22 {
            // The same rows, in the order they are written. With the random
            // flow id first, nearly every connection changed a page of its
            // own: on one Mac 484 of the 535 pages a checkpoint copied into
            // the database were this index's (2026-12-20, P3-211).
            //
            // Finding a flow by its id alone is needed only while it is open,
            // so that has an index of its own, of open flows only.
            try execute("DROP INDEX IF EXISTS observations_flow_episode")
            try execute(
                "CREATE UNIQUE INDEX observations_flow_episode "
                + "ON observations(flow_episode, flow_id) WHERE flow_id IS NOT NULL"
            )
            try execute(
                "CREATE INDEX IF NOT EXISTS observations_open_flow "
                + "ON observations(flow_id) "
                + "WHERE flow_id IS NOT NULL AND bytes_in IS NULL AND bytes_out IS NULL"
            )
            try execute("PRAGMA user_version=22")
            reportMigrationStep(22)
        }
        if version < 23 {
            // What each application sent in an hour, to tell a large send at
            // an hour it is not usually active (P3-217). Derived like the
            // other baseline tables and bounded to 30 days: about 1,500 rows
            // a day on a busy Mac. Filled from the raw history by the next
            // `captureBaselineHours`, not here, so opening is not held up.
            try execute("""
            CREATE TABLE IF NOT EXISTS baseline_app_hours (
                hour_start REAL NOT NULL,
                application TEXT NOT NULL,
                began_hour REAL NOT NULL,
                process_name TEXT NOT NULL,
                bytes_out INTEGER NOT NULL,
                destination TEXT NOT NULL,
                destination_bytes_out INTEGER NOT NULL,
                PRIMARY KEY (hour_start, application, began_hour)
            ) WITHOUT ROWID
            """)
            if try !columnExists(table: "baseline_state", column: "app_hours_through") {
                try execute("ALTER TABLE baseline_state ADD COLUMN app_hours_through REAL")
            }
            try execute("PRAGMA user_version=23")
            reportMigrationStep(23)
        }
        if version < 24 {
            // How each name was learned (P3-227). Empty for the rows already
            // here: nothing recorded it, and it is not guessed.
            if try !columnExists(table: "observations", column: "remote_hostname_source") {
                try execute("ALTER TABLE observations ADD COLUMN remote_hostname_source TEXT")
            }
            try execute("PRAGMA user_version=24")
            reportMigrationStep(24)
        }
    }

    /// Says where the migration has got to, for a window that cannot ask.
    private func reportMigration(_ progress: MigrationProgress) {
        MigrationProgressFile.write(progress, forDatabaseAt: fileURL)
    }

    /// Reports a completed step, so a long migration does not look stuck on
    /// the one it started with.
    private func reportMigrationStep(_ version: Int) {
        guard let existing = MigrationProgressFile.read(forDatabaseAt: fileURL) else { return }
        reportMigration(.init(
            stage: .migrating, fromVersion: existing.fromVersion,
            toVersion: existing.toVersion, currentVersion: version,
            startedAt: existing.startedAt
        ))
    }

    /// Copies the database before changing its shape, so a migration that fails
    /// can be undone.
    ///
    /// `VACUUM INTO` rather than a file copy: it takes a consistent snapshot of
    /// a database that is already open, and it leaves out the free pages, which
    /// on a real Mac were thirty percent of the file. Measured there: 311.5 MB
    /// became 177.2 MB in 459 ms.
    ///
    /// Failing to make the copy does not stop the upgrade. The copy is
    /// insurance, and refusing to start the agent because the insurance could
    /// not be written would turn a full disk into an outage. It is logged, and
    /// the previous copy is kept rather than replaced by nothing.
    private func backUpBeforeMigrating(fromVersion: Int) {
        let backup = fileURL.deletingPathExtension()
            .appendingPathExtension("pre-v\(fromVersion).sqlite")
        let temporary = backup.appendingPathExtension("partial")
        try? FileManager.default.removeItem(at: temporary)
        do {
            try execute("VACUUM INTO '\(temporary.path)'")
            // Only now is the previous copy replaced: an interrupted vacuum
            // must not be able to destroy a good backup from an earlier run.
            try? FileManager.default.removeItem(at: backup)
            try FileManager.default.moveItem(at: temporary, to: backup)
            try? FileManager.default.setAttributes(
                [.posixPermissions: 0o600], ofItemAtPath: backup.path
            )
        } catch {
            try? FileManager.default.removeItem(at: temporary)
        }
    }

    /// Removes queued addresses nothing outside this network can place.
    ///
    /// Exact, one address at a time, using the same test that now keeps them
    /// out. A pattern match would be shorter and would take public addresses
    /// with it.
    private func purgeNonPublicPendingLocked() throws {
        let read = try prepare("SELECT remote_address FROM pending_destination_country")
        var doomed: [String] = []
        while sqlite3_step(read) == SQLITE_ROW {
            if let address = text(read, 0), NonPublicAddress.isNonPublic(address) {
                doomed.append(address)
            }
        }
        sqlite3_finalize(read)
        guard !doomed.isEmpty else { return }
        for start in stride(from: 0, to: doomed.count, by: 400) {
            let chunk = Array(doomed[start..<min(start + 400, doomed.count)])
            let placeholders = Array(repeating: "?", count: chunk.count).joined(separator: ",")
            let deletion = try prepare(
                "DELETE FROM pending_destination_country WHERE remote_address IN (\(placeholders))"
            )
            for (index, address) in chunk.enumerated() {
                bindText(deletion, Int32(index + 1), address)
            }
            let stepped = sqlite3_step(deletion)
            sqlite3_finalize(deletion)
            guard stepped == SQLITE_DONE else { throw ObservationStoreError.statement(lastMessage) }
        }
    }

    // MARK: - Coverage

    /// Records that monitoring started. Any session left open by a previous run
    /// is closed first, at the last moment we know data was arriving -- an
    /// abrupt end is still an end, and leaving it open would claim coverage for
    /// a period that has none.
    public func beginCoverageSession(at date: Date) throws {
        try closeOpenCoverageSessions(fallbackEnd: date)
        try execute(
            "INSERT INTO coverage_sessions (started_at, ended_at) VALUES (\(date.timeIntervalSince1970), NULL)"
        )
    }

    public func endCoverageSession(at date: Date) throws {
        try execute("""
        UPDATE coverage_sessions SET ended_at = \(date.timeIntervalSince1970)
        WHERE ended_at IS NULL
        """)
    }

    private func closeOpenCoverageSessions(fallbackEnd: Date) throws {
        // The last observation is the last proof of coverage. Falling back to
        // the session's own start means a crashed run claims nothing.
        try execute("""
        UPDATE coverage_sessions
        SET ended_at = max(
            started_at,
            coalesce((SELECT max(last_observed_at) FROM observations), started_at)
        )
        WHERE ended_at IS NULL
        """)
    }

    /// Country codes for the addresses given, for the ones that are known.
    ///
    /// Looked up for the rows on screen rather than by loading the whole cache:
    /// it holds tens of thousands of entries and the log shows at most a few
    /// hundred addresses.
    public func countryCodes(forAddresses addresses: [String]) throws -> [String: String] {
        let unique = Array(Set(addresses))
        guard !unique.isEmpty else { return [:] }
        var result: [String: String] = [:]
        // Chunked: SQLite has a limit on how many values a statement may bind.
        for chunk in stride(from: 0, to: unique.count, by: 400).map({
            Array(unique[$0..<min($0 + 400, unique.count)])
        }) {
            let placeholders = Array(repeating: "?", count: chunk.count).joined(separator: ",")
            let statement = try prepare("""
            SELECT ip, country_code FROM geo_locations
            WHERE country_code IS NOT NULL AND ip IN (\(placeholders))
            """)
            defer { sqlite3_finalize(statement) }
            for (index, address) in chunk.enumerated() {
                bindText(statement, Int32(index + 1), address)
            }
            while sqlite3_step(statement) == SQLITE_ROW {
                guard let ip = text(statement, 0), let code = text(statement, 1) else { continue }
                result[ip] = code
            }
        }
        return result
    }

    /// Records that the Mac went to sleep. Any period left open is closed
    /// first: a sleep that was never woken from is a sleep that ended when the
    /// machine came back, and leaving it open would swallow everything since.
    public func beginSleepPeriod(at date: Date) throws {
        try execute("""
        UPDATE sleep_periods SET ended_at = \(date.timeIntervalSince1970)
        WHERE ended_at IS NULL
        """)
        try execute(
            "INSERT INTO sleep_periods (started_at, ended_at) VALUES (\(date.timeIntervalSince1970), NULL)"
        )
    }

    public func endSleepPeriod(at date: Date) throws {
        try execute("""
        UPDATE sleep_periods SET ended_at = \(date.timeIntervalSince1970)
        WHERE ended_at IS NULL
        """)
    }

    public func sleepPeriods(from: Date, to: Date) throws -> [DateInterval] {
        let statement = try prepare("""
        SELECT started_at, coalesce(ended_at, \(to.timeIntervalSince1970)) FROM sleep_periods
        WHERE started_at <= \(to.timeIntervalSince1970)
          AND coalesce(ended_at, \(Date.distantFuture.timeIntervalSince1970)) >= \(from.timeIntervalSince1970)
        ORDER BY started_at
        """)
        defer { sqlite3_finalize(statement) }
        var result: [DateInterval] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            let start = max(from, Date(timeIntervalSince1970: sqlite3_column_double(statement, 0)))
            let end = min(to, Date(timeIntervalSince1970: sqlite3_column_double(statement, 1)))
            if end > start { result.append(DateInterval(start: start, end: end)) }
        }
        return result
    }

    // MARK: - Threat indicators

    /// Replaces the whole indicator set in one transaction.
    ///
    /// Whole, not merged: a feed dropping an entry means it is no longer
    /// considered dangerous, and merging would keep condemning it forever.
    public func replaceThreatIndicators(_ indicators: [ThreatIndicator]) throws {
        try execute("BEGIN IMMEDIATE")
        do {
            try execute("DELETE FROM threat_indicators")
            let statement = try prepare("""
            INSERT OR REPLACE INTO threat_indicators (kind, value, source, tag, confidence)
            VALUES (?, ?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(statement) }
            for indicator in indicators {
                sqlite3_reset(statement)
                bindText(statement, 1, indicator.kind.rawValue)
                bindText(statement, 2, indicator.value)
                bindOptionalText(statement, 3, indicator.source)
                bindOptionalText(statement, 4, indicator.tag)
                bindText(statement, 5, indicator.confidence.rawValue)
                guard sqlite3_step(statement) == SQLITE_DONE else {
                    throw ObservationStoreError.statement(lastMessage)
                }
            }
            try execute("COMMIT")
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    public func threatIndicators() throws -> [ThreatIndicator] {
        let statement = try prepare("SELECT kind, value, source, tag, confidence FROM threat_indicators")
        defer { sqlite3_finalize(statement) }
        var result: [ThreatIndicator] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            guard let kindText = text(statement, 0),
                  let kind = ThreatIndicator.Kind(rawValue: kindText),
                  let value = text(statement, 1)
            else { continue }
            result.append(ThreatIndicator(
                kind: kind, value: value, source: text(statement, 2), tag: text(statement, 3),
                confidence: text(statement, 4)
                    .flatMap(ThreatIndicator.Confidence.init(rawValue:)) ?? .high
            ))
        }
        return result
    }

    public func threatIndicatorCount() throws -> Int {
        try scalar("SELECT count(*) FROM threat_indicators") ?? 0
    }

    /// How much is stored and over what span -- counts and dates only.
    ///
    /// Deliberately returns no address, process name or hostname. This is what
    /// the diagnostics export reads, and the export must not be able to carry
    /// the user's traffic out of the machine even by accident. Keeping the
    /// return type incapable of holding one is stronger than remembering not
    /// to put one in.
    public func storageSummary() throws -> ObservationStorageSummary {
        let rawCount = try scalar("SELECT count(*) FROM observations") ?? 0
        let rolledUpCount = try scalar("SELECT count(*) FROM hourly_rollup") ?? 0
        let chartCount = try scalar("SELECT count(*) FROM chart_hourly") ?? 0
        let oldest = try scalarDouble("SELECT min(first_observed_at) FROM observations")
            .map { Date(timeIntervalSince1970: $0) }
        let newest = try scalarDouble("SELECT max(last_observed_at) FROM observations")
            .map { Date(timeIntervalSince1970: $0) }
        return ObservationStorageSummary(
            rawObservationCount: rawCount,
            rolledUpHourCount: rolledUpCount,
            chartHourCount: chartCount,
            threatIndicatorCount: try threatIndicatorCount(),
            oldestObservationAt: oldest,
            newestObservationAt: newest
        )
    }

    /// Distinct destinations in the period, for matching against the
    /// indicators. Matching happens in Swift rather than in SQL because the
    /// parent-domain and CIDR rules are not expressible as a join, and having
    /// two implementations of the rules is exactly what is being avoided.
    public func destinationsForThreatMatching(
        from: Date, to: Date
    ) throws -> [ThreatCandidate] {
        // An hour at a time. Grouping the whole period in one statement sorts
        // every row in it, and SQLite writes a sort that outgrows its cache to
        // a temporary file: 11 MB for a day and 233 MB for thirty on one Mac,
        // every few seconds while the window was open. An hour fits in memory.
        struct Key: Hashable {
            let address: String
            let hostname: String?
            let processName: String
        }
        let start = from.timeIntervalSince1970, end = to.timeIntervalSince1970
        return try lock.withLock {
            let statement = try prepare("""
            SELECT remote_address, remote_hostname, process_name,
                   count(*), max(last_observed_at), min(first_observed_at),
                   sum(coalesce(bytes_in, 0) + coalesce(bytes_out, 0)),
                   sum(CASE WHEN bytes_in IS NULL AND bytes_out IS NULL THEN 1 ELSE 0 END)
            FROM observations
            WHERE last_observed_at >= ?1 AND last_observed_at < ?2
              AND last_observed_at <= ?3
            GROUP BY remote_address, remote_hostname, process_name
            """)
            defer { sqlite3_finalize(statement) }
            // Start at the oldest row: a period can reach far back past it.
            var slice = max(start, try scalarDouble("SELECT MIN(last_observed_at) FROM observations") ?? end)
            var found: [Key: ThreatCandidate] = [:]
            while slice <= end {
                let next = slice + Self.threatMatchingSlice
                sqlite3_reset(statement)
                sqlite3_bind_double(statement, 1, slice)
                sqlite3_bind_double(statement, 2, next)
                sqlite3_bind_double(statement, 3, end)
                while sqlite3_step(statement) == SQLITE_ROW {
                    guard let address = text(statement, 0) else { continue }
                    let key = Key(
                        address: address, hostname: text(statement, 1), processName: text(statement, 2) ?? ""
                    )
                    let earlier = found[key]
                    let last = Date(timeIntervalSince1970: sqlite3_column_double(statement, 4))
                    let first = Date(timeIntervalSince1970: sqlite3_column_double(statement, 5))
                    found[key] = ThreatCandidate(
                        address: address,
                        hostname: key.hostname,
                        processName: key.processName,
                        sessionCount: (earlier?.sessionCount ?? 0) + Int(sqlite3_column_int64(statement, 3)),
                        lastObservedAt: max(earlier?.lastObservedAt ?? last, last),
                        firstObservedAt: min(earlier?.firstObservedAt ?? first, first),
                        bytes: (earlier?.bytes ?? 0) + UInt64(max(0, sqlite3_column_int64(statement, 6))),
                        observationsWithoutBytes: (earlier?.observationsWithoutBytes ?? 0)
                            + Int(sqlite3_column_int64(statement, 7))
                    )
                }
                slice = next
            }
            // The order one statement gave: address, then name, then process.
            return found.values.sorted {
                ($0.address, $0.hostname ?? "", $0.processName) < ($1.address, $1.hostname ?? "", $1.processName)
            }
        }
    }

    private static let threatMatchingSlice: TimeInterval = 3_600

    /// A period cut into stretches short enough to group without a temporary
    /// file. The charts read every few seconds while the window is open, and
    /// thirty days in one statement wrote about 100 MB each time. Giving SQLite
    /// more memory instead kept it from writing, but the freed blocks stayed
    /// with the process and it grew by about 50 MB per refresh.
    ///
    /// Each stretch reads the hourly table where the whole period would have,
    /// and the raw rows elsewhere, so nothing is counted twice or missed.
    private func chartSlices(
        from: Date, to: Date, aggregateStart: Double, aggregateEnd: Double
    ) -> [(start: Double, end: Double, aggregateStart: Double, aggregateEnd: Double)] {
        let last = to.timeIntervalSince1970
        return stride(from: from.timeIntervalSince1970, to: last, by: Self.chartSlice).map { start in
            let end = min(start + Self.chartSlice, last)
            return (start, end, min(max(aggregateStart, start), end), min(max(aggregateEnd, start), end))
        }
    }

    private static let chartSlice: TimeInterval = 6 * 3_600

    public func coverageSessions(from: Date, to: Date) throws -> [CoverageSession] {
        let statement = try prepare("""
        SELECT started_at, ended_at FROM coverage_sessions
        WHERE started_at <= \(to.timeIntervalSince1970)
          AND coalesce(ended_at, \(Date.distantFuture.timeIntervalSince1970)) >= \(from.timeIntervalSince1970)
        ORDER BY started_at
        """)
        defer { sqlite3_finalize(statement) }
        var result: [CoverageSession] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            let end = sqlite3_column_type(statement, 1) == SQLITE_NULL
                ? nil : sqlite3_column_double(statement, 1)
            result.append(CoverageSession(
                start: Date(timeIntervalSince1970: sqlite3_column_double(statement, 0)),
                end: end.map(Date.init(timeIntervalSince1970:))
            ))
        }
        return result
    }

    /// The first time this database has proof that monitoring was active.
    /// Unlike a selected period's coverage, this does not move when the user
    /// changes the chart range or when observation retention removes old rows.
    public func monitoringStartedAt() throws -> Date? {
        try lock.withLock { try monitoringStartedAtLocked() }
    }

    private func monitoringStartedAtLocked() throws -> Date? {
        try scalarDouble("SELECT MIN(started_at) FROM coverage_sessions")
            .map { Date(timeIntervalSince1970: $0) }
    }

    // MARK: - Writing

    public func append(_ observations: [ConnectionObservation]) throws {
        guard !observations.isEmpty else { return }
        try lock.withLock {
            let countriesBefore = knownVisitedCountries
            let updatesBefore = pendingCountryUpdates
            let flushBefore = lastCountrySummaryFlush
            try execute("BEGIN IMMEDIATE")
            do {
                let countryVisitInputs = try newFlowObservationsForCountryHistory(observations)
                try insert(observations)
                try recordCountryVisitsLocked(countryVisitInputs, now: Date())
                try execute("COMMIT")
            } catch {
                try? execute("ROLLBACK")
                knownVisitedCountries = countriesBefore
                pendingCountryUpdates = updatesBefore
                lastCountrySummaryFlush = flushBefore
                throw error
            }
        }
    }

    /// Imports one immutable snapshot of the legacy journal exactly once.
    /// The marker and rows commit together, so a crash cannot leave a marker
    /// without data or duplicate the data on the next launch.
    public func importLegacyJournal(
        _ batch: LegacyObservationBatch,
        importedAt: Date = Date()
    ) throws -> LegacyObservationImportResult {
        try lock.withLock {
            try execute("BEGIN IMMEDIATE")
            do {
                if let count = try importedLegacyCount(fingerprint: batch.fingerprint) {
                    try execute("COMMIT")
                    return .alreadyImported(count)
                }
                try insert(batch.observations)
                let statement = try prepare("""
                INSERT INTO legacy_imports (
                    fingerprint, imported_at, observation_count, malformed_line_count
                ) VALUES (?, ?, ?, ?)
                """)
                defer { sqlite3_finalize(statement) }
                bindText(statement, 1, batch.fingerprint)
                sqlite3_bind_double(statement, 2, importedAt.timeIntervalSince1970)
                sqlite3_bind_int64(statement, 3, Int64(batch.observations.count))
                sqlite3_bind_int64(statement, 4, Int64(batch.malformedLineCount))
                guard sqlite3_step(statement) == SQLITE_DONE else {
                    throw ObservationStoreError.statement(lastMessage)
                }
                try execute("COMMIT")
                return .imported(batch.observations.count)
            } catch {
                try? execute("ROLLBACK")
                throw error
            }
        }
    }

    // MARK: - Reading

    /// Captures the last completed 15-minute window and returns its preceding
    /// seven-day baseline. A window already captured by this or an earlier run
    /// returns nil, preventing duplicate notifications after restart.
    public func captureOutboundTrafficWindow(
        now: Date = Date()
    ) throws -> (current: OutboundTrafficWindow, baseline: [OutboundTrafficWindow])? {
        try lock.withLock {
            let duration: TimeInterval = 15 * 60
            let end = floor(now.timeIntervalSince1970 / duration) * duration
            let start = end - duration
            guard (try scalar(
                "SELECT COUNT(*) FROM outbound_traffic_windows WHERE window_start = ?",
                bindDouble: start
            ) ?? 0) == 0 else { return nil }
            try execute("BEGIN IMMEDIATE")
            do {
                let current = try outboundTrafficWindowLocked(start: start, end: end)
                let insert = try prepare("""
                INSERT INTO outbound_traffic_windows (
                    window_start, bytes_out, observation_count, observations_with_bytes,
                    application_count, destination_count, largest_application_bytes_out, scope_version
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 2)
                """)
                defer { sqlite3_finalize(insert) }
                sqlite3_bind_double(insert, 1, start)
                sqlite3_bind_int64(insert, 2, Int64(clamping: current.bytesOut))
                sqlite3_bind_int64(insert, 3, Int64(current.observationCount))
                sqlite3_bind_int64(insert, 4, Int64(current.observationsWithBytes))
                sqlite3_bind_int64(insert, 5, Int64(current.applicationCount))
                sqlite3_bind_int64(insert, 6, Int64(current.destinationCount))
                sqlite3_bind_int64(insert, 7, Int64(clamping: current.largestApplicationBytesOut))
                guard sqlite3_step(insert) == SQLITE_DONE else {
                    throw ObservationStoreError.statement(lastMessage)
                }

                let cutoff = start - 7 * 24 * 60 * 60
                let baseline = try outboundTrafficWindowsLocked(from: cutoff, before: start)
                try execute("DELETE FROM outbound_traffic_windows WHERE window_start < \(cutoff)")
                try execute("COMMIT")
                return (current, baseline)
            } catch {
                try? execute("ROLLBACK")
                throw error
            }
        }
    }

    private func outboundTrafficWindowLocked(start: Double, end: Double) throws -> OutboundTrafficWindow {
        let summary = try prepare("""
        SELECT COALESCE(SUM(bytes_out), 0), COUNT(*), COUNT(bytes_out),
               COUNT(DISTINCT process_name), COUNT(DISTINCT remote_address)
        FROM observations
        WHERE last_observed_at >= ? AND last_observed_at < ?
          AND egressview_external_destination(remote_address) = 1
        """)
        defer { sqlite3_finalize(summary) }
        sqlite3_bind_double(summary, 1, start)
        sqlite3_bind_double(summary, 2, end)
        guard sqlite3_step(summary) == SQLITE_ROW else {
            throw ObservationStoreError.statement(lastMessage)
        }
        let largest = try prepare("""
        SELECT COALESCE(MAX(app_bytes), 0) FROM (
            SELECT SUM(COALESCE(bytes_out, 0)) AS app_bytes
            FROM observations
            WHERE last_observed_at >= ? AND last_observed_at < ?
              AND egressview_external_destination(remote_address) = 1
            GROUP BY process_name
        )
        """)
        defer { sqlite3_finalize(largest) }
        sqlite3_bind_double(largest, 1, start)
        sqlite3_bind_double(largest, 2, end)
        guard sqlite3_step(largest) == SQLITE_ROW else {
            throw ObservationStoreError.statement(lastMessage)
        }
        return OutboundTrafficWindow(
            startedAt: Date(timeIntervalSince1970: start),
            bytesOut: UInt64(max(0, sqlite3_column_int64(summary, 0))),
            observationCount: Int(sqlite3_column_int64(summary, 1)),
            observationsWithBytes: Int(sqlite3_column_int64(summary, 2)),
            applicationCount: Int(sqlite3_column_int64(summary, 3)),
            destinationCount: Int(sqlite3_column_int64(summary, 4)),
            largestApplicationBytesOut: UInt64(max(0, sqlite3_column_int64(largest, 0)))
        )
    }

    private func outboundTrafficWindowsLocked(from: Double, before: Double) throws -> [OutboundTrafficWindow] {
        let statement = try prepare("""
        SELECT window_start, bytes_out, observation_count, observations_with_bytes,
               application_count, destination_count, largest_application_bytes_out
        FROM outbound_traffic_windows
        WHERE window_start >= ? AND window_start < ? AND scope_version = 2
        ORDER BY window_start
        """)
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_double(statement, 1, from)
        sqlite3_bind_double(statement, 2, before)
        var rows: [OutboundTrafficWindow] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            rows.append(OutboundTrafficWindow(
                startedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 0)),
                bytesOut: UInt64(max(0, sqlite3_column_int64(statement, 1))),
                observationCount: Int(sqlite3_column_int64(statement, 2)),
                observationsWithBytes: Int(sqlite3_column_int64(statement, 3)),
                applicationCount: Int(sqlite3_column_int64(statement, 4)),
                destinationCount: Int(sqlite3_column_int64(statement, 5)),
                largestApplicationBytesOut: UInt64(max(0, sqlite3_column_int64(statement, 6)))
            ))
        }
        return rows
    }

    /// Persists a detector result independently of notification delivery.
    /// Daily limits and user notification settings must not change the number
    /// shown in the period overview.
    public func recordOutboundAnomaly(
        windowStart: Date, kind: OutboundAnomalyKind
    ) throws {
        try lock.withLock {
            let statement = try prepare("""
            UPDATE outbound_traffic_windows SET anomaly_kind = ? WHERE window_start = ?
            """)
            defer { sqlite3_finalize(statement) }
            bindText(statement, 1, kind.rawValue)
            sqlite3_bind_double(statement, 2, windowStart.timeIntervalSince1970)
            guard sqlite3_step(statement) == SQLITE_DONE else {
                throw ObservationStoreError.statement(lastMessage)
            }
        }
    }

    /// Who sent the traffic in one 15-minute window, and where to.
    ///
    /// A notice that says only "845.6 MB against a usual 674 KB" leaves the
    /// reader with no way to tell a speed test from something to worry about.
    /// The names are what make it a judgement they can actually make, and they
    /// are already in the store -- the window has only just closed, so its raw
    /// rows are still there (P3-122).
    public func outboundWindowContributors(
        windowStart: Date, windowLength: TimeInterval = 900, limit: Int = 3
    ) throws -> (applications: [(name: String, bytesOut: UInt64)],
                 destinations: [(name: String, bytesOut: UInt64)],
                 destinationCount: Int) {
        try lock.withLock {
            func top(_ column: String) throws -> [(String, UInt64)] {
                let statement = try prepare("""
                SELECT \(column) AS name, SUM(COALESCE(bytes_out, 0)) AS sent
                FROM observations
                WHERE last_observed_at >= ? AND last_observed_at < ?
                  AND egressview_external_destination(remote_address) = 1
                GROUP BY name
                HAVING sent > 0
                ORDER BY sent DESC
                LIMIT ?
                """)
                defer { sqlite3_finalize(statement) }
                sqlite3_bind_double(statement, 1, windowStart.timeIntervalSince1970)
                sqlite3_bind_double(statement, 2, windowStart.timeIntervalSince1970 + windowLength)
                sqlite3_bind_int64(statement, 3, Int64(max(1, limit)))
                var rows: [(String, UInt64)] = []
                while sqlite3_step(statement) == SQLITE_ROW {
                    guard let name = text(statement, 0), !name.isEmpty else { continue }
                    rows.append((name, UInt64(max(0, sqlite3_column_int64(statement, 1)))))
                }
                return rows
            }
            let applications = try top("process_name")
            let destinations = try top("COALESCE(NULLIF(remote_hostname, \'\'), remote_address)")

            let counter = try prepare("""
            SELECT COUNT(DISTINCT COALESCE(NULLIF(remote_hostname, ''), remote_address))
            FROM observations
            WHERE last_observed_at >= ? AND last_observed_at < ?
              AND COALESCE(bytes_out, 0) > 0
              AND egressview_external_destination(remote_address) = 1
            """)
            defer { sqlite3_finalize(counter) }
            sqlite3_bind_double(counter, 1, windowStart.timeIntervalSince1970)
            sqlite3_bind_double(counter, 2, windowStart.timeIntervalSince1970 + windowLength)
            let total = sqlite3_step(counter) == SQLITE_ROW ? Int(sqlite3_column_int64(counter, 0)) : 0
            return (applications, destinations, total)
        }
    }

    /// Keeps what explains an anomaly with its window. See migration 17.
    public func recordOutboundAnomalyBreakdown(
        windowStart: Date, breakdown: OutboundAnomalyRecord.Breakdown
    ) throws {
        let json = String(decoding: try JSONEncoder().encode(breakdown), as: UTF8.self)
        try lock.withLock {
            let statement = try prepare("""
            UPDATE outbound_traffic_windows SET anomaly_breakdown = ? WHERE window_start = ?
            """)
            defer { sqlite3_finalize(statement) }
            bindText(statement, 1, json)
            sqlite3_bind_double(statement, 2, windowStart.timeIntervalSince1970)
            guard sqlite3_step(statement) == SQLITE_DONE else {
                throw ObservationStoreError.statement(lastMessage)
            }
        }
    }

    /// The period's anomalies, newest first, with whatever was kept about them.
    public func outboundAnomalies(from: Date, to: Date, limit: Int = 5) throws -> [OutboundAnomalyRecord] {
        try lock.withLock {
            let statement = try prepare("""
            SELECT window_start, anomaly_kind, bytes_out, application_count,
                   destination_count, anomaly_breakdown
            FROM outbound_traffic_windows
            WHERE window_start >= ? AND window_start < ? AND anomaly_kind IS NOT NULL
            ORDER BY window_start DESC
            LIMIT ?
            """)
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(statement, 1, from.timeIntervalSince1970)
            sqlite3_bind_double(statement, 2, to.timeIntervalSince1970)
            sqlite3_bind_int64(statement, 3, Int64(max(1, limit)))
            var rows: [OutboundAnomalyRecord] = []
            while sqlite3_step(statement) == SQLITE_ROW {
                // A kind this build does not know is skipped rather than
                // shown as something it is not.
                guard let raw = text(statement, 1),
                      let kind = OutboundAnomalyKind(rawValue: raw) else { continue }
                let breakdown = text(statement, 5).flatMap {
                    try? JSONDecoder().decode(
                        OutboundAnomalyRecord.Breakdown.self, from: Data($0.utf8)
                    )
                }
                rows.append(OutboundAnomalyRecord(
                    kind: kind,
                    windowStart: Date(timeIntervalSince1970: sqlite3_column_double(statement, 0)),
                    bytesOut: UInt64(max(0, sqlite3_column_int64(statement, 2))),
                    applicationCount: Int(sqlite3_column_int64(statement, 3)),
                    destinationCount: Int(sqlite3_column_int64(statement, 4)),
                    breakdown: breakdown
                ))
            }
            return rows
        }
    }

    public func outboundAnomalyCount(from: Date, to: Date) throws -> Int {
        try lock.withLock {
            let statement = try prepare("""
            SELECT COUNT(*) FROM outbound_traffic_windows
            WHERE window_start >= ? AND window_start < ? AND anomaly_kind IS NOT NULL
            """)
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(statement, 1, from.timeIntervalSince1970)
            sqlite3_bind_double(statement, 2, to.timeIntervalSince1970)
            guard sqlite3_step(statement) == SQLITE_ROW else {
                throw ObservationStoreError.statement(lastMessage)
            }
            return Int(sqlite3_column_int64(statement, 0))
        }
    }

    /// Directional totals using whole-hour aggregates plus only the raw rows
    /// at the ragged period edges and in the current unfinished hour.
    public func periodTrafficSummary(from: Date, to: Date) throws -> PeriodTrafficSummary {
        try lock.withLock {
            let watermark = try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0
            let ranges = chartRanges(from: from, to: to, watermark: watermark)
            let statement = try prepare("""
            SELECT COALESCE(SUM(bytes_in), 0), COALESCE(SUM(bytes_out), 0),
                   COALESCE(SUM(unknown), 0)
            FROM (
                SELECT bytes_in, bytes_out, observations_without_bytes AS unknown
                FROM traffic_hourly
                WHERE hour_start >= ?3 AND hour_start < ?4
                UNION ALL
                SELECT COALESCE(bytes_in, 0), COALESCE(bytes_out, 0),
                       CASE WHEN bytes_in IS NULL AND bytes_out IS NULL THEN 1 ELSE 0 END
                FROM observations
                -- Two ranges, named. The same rows can be asked for as "the
                -- period, minus the middle", and SQLite answers that by
                -- seeking the whole period and filtering every row in it.
                -- Naming both ends makes each one an index seek: measured on
                -- this machine, thirty days went from 20 ms to 1 ms for the
                -- same answer (P3-149).
                WHERE (last_observed_at >= ?1 AND last_observed_at < ?3)
                   OR (last_observed_at >= ?4 AND last_observed_at < ?2)
            )
            """)
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(statement, 1, from.timeIntervalSince1970)
            sqlite3_bind_double(statement, 2, to.timeIntervalSince1970)
            sqlite3_bind_double(statement, 3, ranges.aggregateStart)
            sqlite3_bind_double(statement, 4, ranges.aggregateEnd)
            guard sqlite3_step(statement) == SQLITE_ROW else {
                throw ObservationStoreError.statement(lastMessage)
            }
            return PeriodTrafficSummary(
                bytesIn: UInt64(max(0, sqlite3_column_int64(statement, 0))),
                bytesOut: UInt64(max(0, sqlite3_column_int64(statement, 1))),
                observationsWithoutBytes: Int(sqlite3_column_int64(statement, 2))
            )
        }
    }

    /// Individual sessions, newest first. Only the traffic-log table needs
    /// these, and only within the raw window.
    ///
    /// With a filter, the newest that match it, however far back in the period
    /// they are. Filtering the newest 500 of all left nothing of an app, a
    /// destination or a port that had been quiet for a while, and an empty
    /// table reads as "it never happened".
    ///
    /// `grouping` is how destinations are shown, because that is the text the
    /// destination filter is typed against.
    public func observations(
        since: Date? = nil, limit: Int = 500, filter: ConnectionLogFilter = ConnectionLogFilter(),
        grouping: DestinationGrouping = .name
    ) throws -> [ConnectionObservation] {
        guard filter.isActive else {
            return try lock.withLock {
                try newestObservations(from: since?.timeIntervalSince1970, until: nil, limit: limit, match: nil)
            }
        }
        return try newestObservations(
            matching: LogMatch(filter: filter, grouping: grouping),
            since: since?.timeIntervalSince1970, limit: limit
        )
    }

    /// The countries, and the networks that have none, that this period went
    /// to: what the log's country menu offers. Taken from the newest rows
    /// alone, it left out the rare country one would open the menu for.
    public func countryKeys(since: Date) throws -> Set<String> {
        let addresses = try lock.withLock { () -> [String] in
            let watermark = try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0
            let statement = try prepare("""
            SELECT remote_address FROM chart_hourly WHERE hour_start >= ?1 AND hour_start < ?2
            UNION
            SELECT remote_address FROM observations WHERE last_observed_at >= ?3
            """)
            defer { sqlite3_finalize(statement) }
            let from = since.timeIntervalSince1970
            sqlite3_bind_double(statement, 1, (from / 3600).rounded(.down) * 3600)
            sqlite3_bind_double(statement, 2, watermark)
            sqlite3_bind_double(statement, 3, max(from, watermark))
            var found: [String] = []
            while sqlite3_step(statement) == SQLITE_ROW { found.append(text(statement, 0) ?? "") }
            return found
        }
        var keys = Set<String>()
        var located: [String] = []
        for address in addresses {
            if let name = NonPublicAddress.networkName(address) { keys.insert(name) } else { located.append(address) }
        }
        return keys.union(try countryCodes(forAddresses: located).values)
    }

    /// The connections behind one record an AI answer named (P3-219): the
    /// newest `limit`, and how many and how much there are in all.
    ///
    /// Unlike the log's own reads, the period can end in the past and may be
    /// several separate hours. A day is read at a time, so that writing new
    /// connections never waits for the whole of it: fourteen days of the
    /// busiest application take half a second.
    public func evidenceConnections(for evidence: AgentAIEvidence, limit: Int = 500) throws -> AgentAIEvidenceConnections {
        var result = AgentAIEvidenceConnections()
        guard evidence.opensLog else { return result }
        let blanks = "' ' || char(9, 160, 12288)"
        var condition = "last_observed_at >= ?1 AND last_observed_at < ?2"
        if evidence.application != nil { condition += " AND TRIM(process_name, \(blanks)) = ?3" }
        if evidence.destination != nil {
            condition += " AND TRIM(COALESCE(NULLIF(remote_hostname, ''), remote_address), \(blanks)) = ?4"
        }
        func bind(_ statement: OpaquePointer?, _ from: Double, _ to: Double) {
            sqlite3_bind_double(statement, 1, from)
            sqlite3_bind_double(statement, 2, to)
            if let application = evidence.application { bindText(statement, 3, application) }
            if let destination = evidence.destination { bindText(statement, 4, destination) }
        }
        for period in evidence.periods.sorted(by: { $0.start > $1.start }) {
            let start = period.start.timeIntervalSince1970
            var to = period.end.timeIntervalSince1970
            while to > start {
                let from = max(start, to - 86_400)
                try lock.withLock {
                    let totals = try prepare("""
                    SELECT COUNT(*), COALESCE(SUM(COALESCE(bytes_in, 0) + COALESCE(bytes_out, 0)), 0)
                    FROM observations WHERE \(condition)
                    """)
                    defer { sqlite3_finalize(totals) }
                    bind(totals, from, to)
                    guard sqlite3_step(totals) == SQLITE_ROW else { throw ObservationStoreError.statement(lastMessage) }
                    let count = Int(sqlite3_column_int64(totals, 0))
                    result.connections += count
                    result.bytes &+= UInt64(max(0, sqlite3_column_int64(totals, 1)))
                    guard count > 0, result.rows.count < limit else { return }
                    let rows = try prepare("""
                    SELECT \(Self.observationColumns) FROM observations WHERE \(condition)
                    ORDER BY last_observed_at DESC LIMIT \(limit - result.rows.count)
                    """)
                    defer { sqlite3_finalize(rows) }
                    bind(rows, from, to)
                    while sqlite3_step(rows) == SQLITE_ROW { result.rows.append(decodeObservation(rows)) }
                }
                to = from
            }
        }
        result.keptFrom = try lock.withLock {
            try scalarDouble("SELECT MIN(last_observed_at) FROM observations").map(Date.init(timeIntervalSince1970:))
        }
        return result
    }

    /// A log filter, with what it has already decided remembered: each
    /// application and each destination is compared once, not once per row.
    private final class LogMatch {
        let filter: ConnectionLogFilter
        let grouping: DestinationGrouping
        private var applications: [String: Bool] = [:]
        private var destinations: [String: [String: Bool]] = [:]

        init(filter: ConnectionLogFilter, grouping: DestinationGrouping) {
            self.filter = filter
            self.grouping = grouping
        }

        var asksForApplication: Bool { !filter.application.isEmpty }
        var asksForDestination: Bool { !filter.destination.isEmpty || filter.asksForCountry }

        /// What a row says of itself. Bound by `bindOwnColumns`.
        var ownColumns: [String] {
            var conditions: [String] = []
            if filter.networkProtocol != nil { conditions.append("network_protocol = ?") }
            if filter.collector != nil { conditions.append("collector = ?") }
            // The beginning of the number, as typed. Not LIKE: "%" is not a port.
            if !filter.port.isEmpty {
                conditions.append("substr(CAST(remote_port AS TEXT), 1, \(filter.port.count)) = ?")
            }
            switch filter.volume {
            case .any: break
            case .measured: conditions.append("(bytes_in IS NOT NULL OR bytes_out IS NOT NULL)")
            case .unmeasured: conditions.append("bytes_in IS NULL AND bytes_out IS NULL")
            }
            return conditions
        }

        var ownValues: [String] {
            [filter.networkProtocol?.rawValue, filter.collector?.rawValue, filter.port.isEmpty ? nil : filter.port]
                .compactMap { $0 }
        }

        func application(_ name: String, processID: Int32) -> Bool {
            guard !name.isEmpty else { return filter.matchesApplication(processName: name, processID: processID) }
            if let known = applications[name] { return known }
            let verdict = filter.matchesApplication(processName: name, processID: processID)
            applications[name] = verdict
            return verdict
        }

        /// An hour's total for unnamed processes stands for all of them, shown
        /// as "PID n". Typed text can only match that if it is made of those
        /// characters.
        func foldedApplication(_ name: String) -> Bool {
            guard name.isEmpty else { return application(name, processID: 0) }
            if let chosen = filter.chosenApplication { return chosen.hasPrefix("PID ") }
            return filter.application.lowercased().allSatisfy { "pid 0123456789".contains($0) }
        }

        func destination(
            hostname: String, address: String, countryCode: (String) throws -> String?
        ) rethrows -> Bool {
            if let known = destinations[address]?[hostname] { return known }
            let shown = ConnectionLogFilter.destinationText(hostname: hostname, address: address, grouping: grouping)
            var verdict = filter.matchesDestination(shown)
            if verdict, filter.asksForCountry {
                verdict = filter.matchesCountry(try NonPublicAddress.networkName(address) ?? countryCode(address))
            }
            destinations[address, default: [:]][hostname] = verdict
            return verdict
        }
    }

    /// The newest rows that match a filter, without reading every row of the
    /// period.
    ///
    /// Reading the whole period and comparing each name took 0.3 to 1 s for an
    /// application that had not been seen for weeks, with the store locked, and
    /// the log asks again every few seconds (P3-212). `chart_hourly` already
    /// says in which hours each application and destination was seen, so only
    /// those hours are read: the raw rows after the fold watermark first, then
    /// the folded hours, newest first, until the limit is reached. A row stored
    /// in an hour after that hour was folded is not in `chart_hourly` either,
    /// so the chart and this list leave out the same rows.
    ///
    /// The port, protocol, volume and collection method are only in the rows
    /// themselves; with nothing else to go by, every hour is read. The lock is
    /// taken a day at a time, so that collection does not wait for a month.
    private func newestObservations(
        matching match: LogMatch, since: Double?, limit: Int
    ) throws -> [ConnectionObservation] {
        let (watermark, oldestHour, newest) = try lock.withLock {
            let watermark = try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0
            return (
                watermark,
                try scalarDouble("SELECT MIN(hour_start) FROM chart_hourly"),
                try newestObservations(from: max(since ?? 0, watermark), until: nil, limit: limit, match: match)
            )
        }
        var rows = newest
        guard let oldestHour else { return rows }
        let firstHour = max(oldestHour, ((since ?? 0) / 3600).rounded(.down) * 3600)
        var end = watermark
        while rows.count < limit, end > firstHour {
            let start = max(firstHour, end - 86_400)
            try lock.withLock {
                for span in try foldedSpans(matching: match, from: start, to: end) where rows.count < limit {
                    rows += try newestObservations(
                        from: max(span.lowerBound, since ?? 0), until: span.upperBound,
                        limit: limit - rows.count, match: match
                    )
                }
            }
            end = start
        }
        return rows
    }

    /// The folded hours in `[from, to)` that can hold a match, newest first.
    private func foldedSpans(matching match: LogMatch, from: Double, to: Double) throws -> [Range<Double>] {
        guard match.asksForApplication || match.asksForDestination else { return [from..<to] }
        let statement = try prepare("""
        SELECT DISTINCT hour_start,
               \(match.asksForApplication ? "process_name" : "''"),
               \(match.asksForDestination ? "remote_address, remote_hostname" : "'', ''")
        FROM chart_hourly WHERE hour_start >= ? AND hour_start < ?
        """)
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_double(statement, 1, from)
        sqlite3_bind_double(statement, 2, to)
        var hours = Set<Double>()
        while sqlite3_step(statement) == SQLITE_ROW {
            let hour = sqlite3_column_double(statement, 0)
            guard !hours.contains(hour) else { continue }
            if match.asksForApplication, !match.foldedApplication(text(statement, 1) ?? "") { continue }
            if match.asksForDestination, try !match.destination(
                hostname: text(statement, 3) ?? "", address: text(statement, 2) ?? "",
                countryCode: countryCodeLocked
            ) { continue }
            hours.insert(hour)
        }
        return hours.sorted(by: >).map { $0..<($0 + 3600) }
    }

    private func countryCodeLocked(_ address: String) throws -> String? {
        let statement = try prepare("SELECT country_code FROM geo_locations WHERE ip = ?")
        defer { sqlite3_finalize(statement) }
        bindText(statement, 1, address)
        return sqlite3_step(statement) == SQLITE_ROW ? text(statement, 0) : nil
    }

    /// Rows in `[from, until)`, newest first, keeping only the matching ones
    /// when there is something to match.
    private func newestObservations(
        from: Double?, until: Double?, limit: Int, match: LogMatch?
    ) throws -> [ConnectionObservation] {
        var conditions: [String] = []
        if from != nil { conditions.append("last_observed_at >= ?") }
        if until != nil { conditions.append("last_observed_at < ?") }
        conditions += match?.ownColumns ?? []
        // Compared here rather than in SQL, so SQL cannot count them.
        let comparesHere = match.map { $0.asksForApplication || $0.asksForDestination } ?? false
        let statement = try prepare("""
        SELECT \(Self.observationColumns), process_name, process_id, remote_address, remote_hostname FROM observations
        \(conditions.isEmpty ? "" : "WHERE " + conditions.joined(separator: " AND "))
        ORDER BY last_observed_at DESC LIMIT ?
        """)
        defer { sqlite3_finalize(statement) }
        var index: Int32 = 1
        for bound in [from, until] {
            guard let bound else { continue }
            sqlite3_bind_double(statement, index, bound)
            index += 1
        }
        for value in match?.ownValues ?? [] {
            bindText(statement, index, value)
            index += 1
        }
        sqlite3_bind_int64(statement, index, comparesHere ? -1 : Int64(max(0, limit)))

        let extra = sqlite3_column_count(statement) - 4
        var rows: [ConnectionObservation] = []
        while rows.count < limit, sqlite3_step(statement) == SQLITE_ROW {
            if let match, comparesHere {
                if match.asksForApplication, !match.application(
                    text(statement, extra) ?? "", processID: sqlite3_column_int(statement, extra + 1)
                ) { continue }
                if match.asksForDestination, try !match.destination(
                    hostname: text(statement, extra + 3) ?? "", address: text(statement, extra + 2) ?? "",
                    countryCode: countryCodeLocked
                ) { continue }
            }
            rows.append(decodeObservation(statement))
        }
        return rows
    }

    /// Hourly totals across both storage shapes, so a chart spanning the
    /// boundary between raw and folded data does not show a cliff where the
    /// fold happened.
    public func hourlyRollup(from: Date, to: Date) throws -> [ObservationRollupRow] {
        try lock.withLock {
            let sql = """
            SELECT hour_start, process_name, bundle_id, remote_address,
                   SUM(session_count), SUM(bytes_in), SUM(bytes_out)
            FROM (
                SELECT hour_start, process_name, bundle_id, remote_address,
                       session_count, bytes_in, bytes_out
                FROM hourly_rollup
                WHERE hour_start >= ?1 AND hour_start < ?2
                UNION ALL
                SELECT CAST(last_observed_at / 3600 AS INTEGER) * 3600.0,
                       process_name, bundle_id, remote_address,
                       1, COALESCE(bytes_in, 0), COALESCE(bytes_out, 0)
                FROM observations
                WHERE last_observed_at >= ?1 AND last_observed_at < ?2
            )
            GROUP BY hour_start, process_name, bundle_id, remote_address
            ORDER BY hour_start
            """
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(statement, 1, from.timeIntervalSince1970)
            sqlite3_bind_double(statement, 2, to.timeIntervalSince1970)

            var rows: [ObservationRollupRow] = []
            while sqlite3_step(statement) == SQLITE_ROW {
                rows.append(ObservationRollupRow(
                    hourStart: Date(timeIntervalSince1970: sqlite3_column_double(statement, 0)),
                    processName: text(statement, 1) ?? "",
                    bundleID: text(statement, 2),
                    remoteAddress: text(statement, 3) ?? "",
                    sessionCount: Int(sqlite3_column_int64(statement, 4)),
                    bytesIn: UInt64(max(0, sqlite3_column_int64(statement, 5))),
                    bytesOut: UInt64(max(0, sqlite3_column_int64(statement, 6)))
                ))
            }
            return rows
        }
    }

    /// Since when connections can be counted; nil without any record. Raw rows
    /// go after 14 days, but their hours stay until the retention ends.
    public func countsRecordedFrom() throws -> Date? {
        try lock.withLock {
            let raw = try scalarDouble("SELECT MIN(last_observed_at) FROM observations")
            let hours = [
                try scalarDouble("SELECT MIN(hour_start) FROM chart_hourly"),
                try scalarDouble("SELECT MIN(hour_start) FROM hourly_rollup"),
            ].compactMap { $0 }.min()
            // An hour begins before the first thing seen in it.
            if let raw, let hours, Self.floorHour(raw) <= hours { return Date(timeIntervalSince1970: raw) }
            return (hours ?? raw).map(Date.init(timeIntervalSince1970:))
        }
    }

    /// One application talking to one destination over the selected period.
    ///
    /// `bytes` is the total of the flows whose counts are known.
    /// `observationsWithoutBytes` is reported alongside rather than folded in
    /// as zero: with byte counts arriving only when a flow closes, treating an
    /// unknown as zero would draw silence where nothing was measured.
    public func appDestinationTotals(
        from: Date,
        to: Date,
        grouping: DestinationGrouping = .name
    ) throws -> [AppDestinationTotal] {
        try lock.withLock {
            let destinationExpression = grouping == .name
                ? "COALESCE(NULLIF(remote_hostname, ''), remote_address)"
                : "remote_address"
            // Three sources, and each covers a stretch the others do not.
            //
            // `chart_hourly` holds every complete hour and is what makes this
            // fast: 31 ms instead of 473 ms over thirty days on this machine,
            // because it is a twentieth of the rows. `observations` covers only
            // the hour still in progress, past the fold watermark. And
            // `hourly_rollup` covers history so old that the raw rows have been
            // deleted -- kept for databases folded by an older version, where
            // `chart_hourly` was never written for those hours.
            let watermark = (try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0)
            let ranges = chartRanges(from: from, to: to, watermark: watermark)
            let sql = """
            SELECT process_name, destination,
                   SUM(sessions) AS sessions,
                   SUM(total_bytes) AS total_bytes,
                   SUM(unknown) AS unknown
            FROM (
                SELECT process_name,
                       \(grouping == .name
                         ? "COALESCE(NULLIF(remote_hostname, ''), remote_address)"
                         : "remote_address") AS destination,
                       SUM(session_count) AS sessions,
                       SUM(bytes) AS total_bytes,
                       SUM(unknown_bytes) AS unknown
                FROM chart_hourly
                WHERE hour_start >= ?3 AND hour_start < ?4
                GROUP BY process_name, destination
                UNION ALL
                SELECT process_name,
                       \(destinationExpression) AS destination,
                       COUNT(*) AS sessions,
                       COALESCE(SUM(COALESCE(bytes_in, 0) + COALESCE(bytes_out, 0)), 0) AS total_bytes,
                       SUM(CASE WHEN bytes_in IS NULL AND bytes_out IS NULL THEN 1 ELSE 0 END) AS unknown
                FROM observations
                -- Two ranges, named. The same rows can be asked for as "the
                -- period, minus the middle", and SQLite answers that by
                -- seeking the whole period and filtering every row in it.
                -- Naming both ends makes each one an index seek: measured on
                -- this machine, thirty days went from 20 ms to 1 ms for the
                -- same answer (P3-149).
                WHERE (last_observed_at >= ?1 AND last_observed_at < ?3)
                   OR (last_observed_at >= ?4 AND last_observed_at < ?2)
                GROUP BY process_name, destination
                UNION ALL
                SELECT process_name,
                       remote_address AS destination,
                       SUM(session_count) AS sessions,
                       SUM(bytes_in + bytes_out) AS total_bytes,
                       0 AS unknown
                FROM hourly_rollup
                WHERE hour_start >= ?1 AND hour_start < ?2
                  AND hour_start NOT IN (SELECT hour_start FROM chart_hourly)
                GROUP BY process_name, destination
            )
            GROUP BY process_name, destination
            """
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            struct Key: Hashable {
                let processName: String
                let destination: String
            }
            var found: [Key: (sessions: Int, bytes: UInt64, unknown: Int)] = [:]
            for slice in chartSlices(from: from, to: to, aggregateStart: ranges.aggregateStart, aggregateEnd: ranges.aggregateEnd) {
                sqlite3_reset(statement)
                sqlite3_bind_double(statement, 1, slice.start)
                sqlite3_bind_double(statement, 2, slice.end)
                sqlite3_bind_double(statement, 3, slice.aggregateStart)
                sqlite3_bind_double(statement, 4, slice.aggregateEnd)
                while sqlite3_step(statement) == SQLITE_ROW {
                    let key = Key(processName: text(statement, 0) ?? "", destination: text(statement, 1) ?? "")
                    var total = found[key] ?? (0, 0, 0)
                    total.sessions += Int(sqlite3_column_int64(statement, 2))
                    total.bytes += UInt64(max(0, sqlite3_column_int64(statement, 3)))
                    total.unknown += Int(sqlite3_column_int64(statement, 4))
                    found[key] = total
                }
            }
            return found.map { key, total in
                AppDestinationTotal(
                    processName: key.processName, destination: key.destination,
                    sessionCount: total.sessions, bytes: total.bytes,
                    observationsWithoutBytes: total.unknown
                )
            }.sorted {
                $0.sessionCount != $1.sessionCount
                    ? $0.sessionCount > $1.sessionCount
                    : ($0.processName, $0.destination) < ($1.processName, $1.destination)
            }
        }
    }

    /// How many of the destinations the sankey draws this Mac could name.
    ///
    /// The same three sources, the same ranges, the same period as
    /// `appDestinationTotals`, so the number on the card and the rows in the
    /// chart are about one population. Asking a different question of a
    /// different table would produce a percentage nobody could check against
    /// what they are looking at (P3-162).
    ///
    /// Counted per unique address, not per observation and not per DNS event:
    /// a destination contacted a thousand times counts once, and one with
    /// several names counts once. The value therefore does not move when the
    /// chart is switched between sessions and bytes, or between showing names
    /// and showing addresses -- it is about the data behind the chart, not the
    /// way it is drawn.
    ///
    /// One source cannot contribute a name: `hourly_rollup` has no hostname
    /// column. It covers only hours so old that their raw rows are gone and
    /// `chart_hourly` was never written for them, which is history from an
    /// older version of this agent. Those addresses are counted in the total
    /// and can never be named, so a period reaching that far back reads lower
    /// than the traffic deserves. Stated rather than hidden: the alternative
    /// is leaving them out of the total, which would make the denominator
    /// disagree with the chart.
    public func destinationNameCoverage(from: Date, to: Date) throws -> DestinationNameCoverage {
        try lock.withLock {
            let watermark = (try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0)
            let ranges = chartRanges(from: from, to: to, watermark: watermark)
            // Every distinct (address, name) pair with its connections, and the
            // name test done in Swift. Not MAX(hostname) per address: the
            // largest string need not be the usable one -- a hostname that is
            // the address written out again sorts above a name beginning with
            // a digit -- and one wrong pick turns a named destination into an
            // unnamed one. The pairs are few: chart_hourly is already one row
            // per hour, application and pair, and the raw rows are at most the
            // hour in progress and the part-hour the period opens with.
            let sql = """
            SELECT address, hostname, SUM(sessions)
            FROM (
                SELECT remote_address AS address,
                       NULLIF(TRIM(COALESCE(remote_hostname, '')), '') AS hostname,
                       session_count AS sessions
                FROM chart_hourly
                WHERE hour_start >= ?3 AND hour_start < ?4
                UNION ALL
                SELECT remote_address AS address,
                       NULLIF(TRIM(COALESCE(remote_hostname, '')), '') AS hostname,
                       1 AS sessions
                FROM observations
                WHERE (last_observed_at >= ?1 AND last_observed_at < ?3)
                   OR (last_observed_at >= ?4 AND last_observed_at < ?2)
                UNION ALL
                SELECT remote_address AS address, NULL AS hostname,
                       session_count AS sessions
                FROM hourly_rollup
                WHERE hour_start >= ?1 AND hour_start < ?2
                  AND hour_start NOT IN (SELECT hour_start FROM chart_hourly)
            )
            GROUP BY address, hostname
            """
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            var addresses = Set<String>()
            var namedAddresses = Set<String>()
            var connections = 0
            var namedConnections = 0
            for slice in chartSlices(from: from, to: to, aggregateStart: ranges.aggregateStart, aggregateEnd: ranges.aggregateEnd) {
                sqlite3_reset(statement)
                sqlite3_bind_double(statement, 1, slice.start)
                sqlite3_bind_double(statement, 2, slice.end)
                sqlite3_bind_double(statement, 3, slice.aggregateStart)
                sqlite3_bind_double(statement, 4, slice.aggregateEnd)
                while sqlite3_step(statement) == SQLITE_ROW {
                    guard let address = text(statement, 0) else { continue }
                    let sessions = Int(sqlite3_column_int64(statement, 2))
                    addresses.insert(address)
                    connections += sessions
                    // Done here rather than in SQL because it needs to parse an
                    // address: a hostname that is a literal address is not a
                    // name, and SQL cannot tell one from a short hostname.
                    if DestinationName.isUsable(text(statement, 1), for: address) {
                        namedAddresses.insert(address)
                        namedConnections += sessions
                    }
                }
            }
            return DestinationNameCoverage(
                named: namedAddresses.count, total: addresses.count,
                namedConnections: namedConnections, connections: connections
            )
        }
    }

    /// Per-application totals placed into a fixed number of equal buckets.
    ///
    /// The bucket count is fixed and the width follows the period, so drawing
    /// thirty days costs no more than drawing one hour.
    // MARK: - Chart aggregate

    /// Folds every complete hour that has not been folded yet.
    ///
    /// Only *complete* hours: the hour in progress keeps arriving, and folding
    /// it would either be wrong or have to be redone. Charts read the aggregate
    /// up to the watermark and the raw rows after it, so nothing is counted
    /// twice and nothing is missing.
    ///
    /// Cheap enough to run on a timer while collection continues: 20 ms for an
    /// hour of 11,740 observations on this machine.
    @discardableResult
    public func foldCompletedHoursForCharts(now: Date = Date()) throws -> Int {
        try lock.withLock {
            let currentHour = (now.timeIntervalSince1970 / 3600).rounded(.down) * 3600
            let watermark = try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0
            guard currentHour > watermark else { return 0 }

            try execute("BEGIN IMMEDIATE")
            do {
                try execute("""
                INSERT INTO chart_hourly (
                    hour_start, process_name, remote_address, remote_hostname,
                    session_count, bytes, unknown_bytes
                )
                SELECT CAST(last_observed_at / 3600 AS INTEGER) * 3600.0,
                       process_name, remote_address,
                       COALESCE(NULLIF(remote_hostname, ''), ''),
                       COUNT(*),
                       SUM(COALESCE(bytes_in, 0) + COALESCE(bytes_out, 0)),
                       SUM(CASE WHEN bytes_in IS NULL AND bytes_out IS NULL THEN 1 ELSE 0 END)
                FROM observations
                WHERE last_observed_at >= \(watermark) AND last_observed_at < \(currentHour)
                GROUP BY 1, process_name, remote_address, 4
                ON CONFLICT(hour_start, process_name, remote_address, remote_hostname) DO UPDATE SET
                    session_count = session_count + excluded.session_count,
                    bytes = bytes + excluded.bytes,
                    unknown_bytes = unknown_bytes + excluded.unknown_bytes
                """)
                try execute("""
                INSERT INTO chart_hourly_state (id, folded_through) VALUES (1, \(currentHour))
                ON CONFLICT(id) DO UPDATE SET folded_through = excluded.folded_through
                """)
                // Replaces the hour, where `chart_hourly` above adds to it.
                // The asymmetry is deliberate: the v14 migration fills this
                // table for every hour it can see, including hours after the
                // fold watermark that the next fold will compute again from
                // the same raw rows. Adding there would double them. Folding
                // only ever covers whole hours from the watermark forward, so
                // recomputing an hour yields the same total -- which makes
                // replace the idempotent choice here and add the wrong one.
                try execute("""
                INSERT INTO traffic_hourly (
                    hour_start, bytes_in, bytes_out, observations_without_bytes
                )
                SELECT CAST(last_observed_at / 3600 AS INTEGER) * 3600.0,
                       SUM(COALESCE(bytes_in, 0)), SUM(COALESCE(bytes_out, 0)),
                       SUM(CASE WHEN bytes_in IS NULL AND bytes_out IS NULL THEN 1 ELSE 0 END)
                FROM observations
                WHERE last_observed_at >= \(watermark) AND last_observed_at < \(currentHour)
                GROUP BY 1
                ON CONFLICT(hour_start) DO UPDATE SET
                    bytes_in = excluded.bytes_in,
                    bytes_out = excluded.bytes_out,
                    observations_without_bytes = excluded.observations_without_bytes
                """)
                try execute("COMMIT")
            } catch {
                try? execute("ROLLBACK")
                throw error
            }
            return try scalar(
                "SELECT COUNT(*) FROM chart_hourly WHERE hour_start >= \(watermark)"
            ) ?? 0
        }
    }

    /// Which stretch each source may answer for, so no hour is counted twice
    /// and no minute is dropped.
    ///
    /// The aggregate is hourly and the period is not: "the last 24 hours" ends
    /// wherever now happens to be. Reading `hour_start >= from` silently drops
    /// the part-hour at the start and swallows the whole hour at the end -- an
    /// error of up to an hour at each edge, which is nothing across a month and
    /// everything across an hour.
    ///
    /// So the aggregate answers only for **whole hours inside the period that
    /// have been folded**, and the raw rows answer for the ragged ends and for
    /// everything since the fold.
    struct ChartRanges {
        /// Whole folded hours: `[aggregateStart, aggregateEnd)`, empty when
        /// `aggregateEnd <= aggregateStart`.
        let aggregateStart: Double
        let aggregateEnd: Double

        var hasAggregate: Bool { aggregateEnd > aggregateStart }
    }

    func chartRanges(from: Date, to: Date, watermark: Double) -> ChartRanges {
        let fromSeconds = from.timeIntervalSince1970
        let toSeconds = to.timeIntervalSince1970
        let start = (fromSeconds / 3600).rounded(.up) * 3600
        let end = min((toSeconds / 3600).rounded(.down) * 3600, watermark)
        return ChartRanges(aggregateStart: start, aggregateEnd: max(start, end))
    }

    /// The boundary between the aggregate and the raw rows.
    public func chartFoldWatermark() throws -> Date {
        let seconds = try lock.withLock {
            try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0
        }
        return Date(timeIntervalSince1970: seconds)
    }

    /// Writes an hourly total directly, for tests that need history older than
    /// the raw window without waiting `rawDays` for it.
    ///
    /// Exposed rather than reached around, so the tests exercise the same table
    /// the retention job writes.
    public func insertRolledUpHourForTesting(
        hourStart: Date, processName: String, bundleID: String? = nil,
        remoteAddress: String, sessionCount: Int, bytesIn: Int, bytesOut: Int
    ) throws {
        try lock.withLock {
            let statement = try prepare("""
            INSERT OR REPLACE INTO hourly_rollup
                (hour_start, process_name, bundle_id, remote_address,
                 session_count, bytes_in, bytes_out)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(statement, 1, hourStart.timeIntervalSince1970)
            bindText(statement, 2, processName)
            bindOptionalText(statement, 3, bundleID)
            bindText(statement, 4, remoteAddress)
            sqlite3_bind_int64(statement, 5, Int64(sessionCount))
            sqlite3_bind_int64(statement, 6, Int64(bytesIn))
            sqlite3_bind_int64(statement, 7, Int64(bytesOut))
            guard sqlite3_step(statement) == SQLITE_DONE else {
                throw ObservationStoreError.statement(lastMessage)
            }
        }
    }

    /// The moment before which individual observations no longer exist: older
    /// history survives only as hourly totals.
    public func rawHistoryCutoff(now: Date = Date()) -> Date {
        now.addingTimeInterval(-Double(retention.rawDays) * 86_400)
    }

    /// True when the period reaches back into hours that were folded up, so the
    /// screen can say what changes about them: no hostnames, no byte-coverage
    /// counts, and no resolution finer than an hour.
    public func periodUsesRolledUpHistory(from: Date, to: Date, now: Date = Date()) throws -> Bool {
        guard from < rawHistoryCutoff(now: now) else { return false }
        return try lock.withLock {
            let statement = try prepare("""
            SELECT 1 FROM hourly_rollup
            WHERE hour_start >= \(from.timeIntervalSince1970)
              AND hour_start < \(to.timeIntervalSince1970)
            LIMIT 1
            """)
            defer { sqlite3_finalize(statement) }
            return sqlite3_step(statement) == SQLITE_ROW
        }
    }

    public func appTimeline(from: Date, to: Date, buckets: Int) throws -> [AppTimelineTotal] {
        let bucketCount = max(1, min(240, buckets))
        let span = to.timeIntervalSince(from)
        guard span > 0 else { return [] }
        let width = span / Double(bucketCount)

        return try lock.withLock {
            // Hourly rows land in the bucket their hour starts in. Every
            // period that reaches back past the fold watermark has buckets an
            // hour or wider, so nothing is smeared across a bucket it did not
            // belong to.
            // The aggregate is hourly, so it can only be read into buckets an
            // hour or wider. Reading it into six-minute buckets put a whole
            // hour into one of them and left the other nine empty -- a chart of
            // spikes and gaps that looked like the Mac had stopped talking.
            // Below that width the raw rows answer for the whole period, which
            // they can: anything finer than an hour is well inside the window
            // where individual observations are still kept.
            let watermark = width >= 3600
                ? (try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0)
                : 0
            let ranges = chartRanges(from: from, to: to, watermark: watermark)
            let sql = """
            SELECT bucket, process_name,
                   SUM(sessions) AS sessions,
                   SUM(total_bytes) AS total_bytes,
                   SUM(unknown) AS unknown
            FROM (
                SELECT MIN(CAST((hour_start - ?1) / ?3 AS INTEGER), ?4) AS bucket,
                       process_name,
                       SUM(session_count) AS sessions,
                       SUM(bytes) AS total_bytes,
                       SUM(unknown_bytes) AS unknown
                FROM chart_hourly
                WHERE hour_start >= ?6 AND hour_start < ?7
                GROUP BY bucket, process_name
                UNION ALL
                SELECT MIN(CAST((last_observed_at - ?1) / ?3 AS INTEGER), ?4) AS bucket,
                       process_name,
                       COUNT(*) AS sessions,
                       COALESCE(SUM(COALESCE(bytes_in, 0) + COALESCE(bytes_out, 0)), 0) AS total_bytes,
                       SUM(CASE WHEN bytes_in IS NULL AND bytes_out IS NULL THEN 1 ELSE 0 END) AS unknown
                FROM observations
                WHERE last_observed_at >= ?5 AND last_observed_at < ?2
                  AND (last_observed_at < ?6 OR last_observed_at >= ?7)
                GROUP BY bucket, process_name
                UNION ALL
                SELECT MIN(CAST((hour_start - ?1) / ?3 AS INTEGER), ?4) AS bucket,
                       process_name,
                       SUM(session_count) AS sessions,
                       SUM(bytes_in + bytes_out) AS total_bytes,
                       0 AS unknown
                FROM hourly_rollup
                WHERE hour_start >= ?5 AND hour_start < ?2
                  AND hour_start NOT IN (SELECT hour_start FROM chart_hourly)
                GROUP BY bucket, process_name
            )
            GROUP BY bucket, process_name
            """
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            struct Key: Hashable {
                let bucket: Int
                let processName: String
            }
            var found: [Key: (sessions: Int, bytes: UInt64, unknown: Int)] = [:]
            for slice in chartSlices(from: from, to: to, aggregateStart: ranges.aggregateStart, aggregateEnd: ranges.aggregateEnd) {
                sqlite3_reset(statement)
                // Buckets count from the start of the period, not of the slice.
                sqlite3_bind_double(statement, 1, from.timeIntervalSince1970)
                sqlite3_bind_double(statement, 2, slice.end)
                sqlite3_bind_double(statement, 3, width)
                sqlite3_bind_int64(statement, 4, Int64(bucketCount - 1))
                sqlite3_bind_double(statement, 5, slice.start)
                sqlite3_bind_double(statement, 6, slice.aggregateStart)
                sqlite3_bind_double(statement, 7, slice.aggregateEnd)
                while sqlite3_step(statement) == SQLITE_ROW {
                    let key = Key(bucket: Int(sqlite3_column_int64(statement, 0)), processName: text(statement, 1) ?? "")
                    var total = found[key] ?? (0, 0, 0)
                    total.sessions += Int(sqlite3_column_int64(statement, 2))
                    total.bytes += UInt64(max(0, sqlite3_column_int64(statement, 3)))
                    total.unknown += Int(sqlite3_column_int64(statement, 4))
                    found[key] = total
                }
            }
            return found.map { key, total in
                AppTimelineTotal(
                    bucketIndex: key.bucket, processName: key.processName,
                    sessionCount: total.sessions, bytes: total.bytes,
                    observationsWithoutBytes: total.unknown
                )
            }.sorted { ($0.bucketIndex, $0.processName) < ($1.bucketIndex, $1.processName) }
        }
    }

    /// Replaces the stored locations with what the Hub supplied.
    /// Addresses seen but not yet placed, newest first.
    ///
    /// The queue already existed and nothing read it: 373 addresses were
    /// waiting on one Mac on 2026-09-13, including three countries the Hub had
    /// resolved within seconds of the visit (P3-115).
    public func pendingCountryAddresses(limit: Int = 100, now: Date = Date()) throws -> [String] {
        try lock.withLock {
            // Newest first, minus anything asked about recently and not
            // answered. Without the second clause this returns the same head of
            // the queue on every run: an address no service can place stays at
            // the top for as long as it keeps being contacted, and a daily
            // budget of 500 is spent re-asking about it.
            let statement = try prepare("""
            SELECT remote_address FROM pending_destination_country
            WHERE last_lookup_failed_at IS NULL OR last_lookup_failed_at < ?
            ORDER BY last_observed_at DESC LIMIT ?
            """)
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(
                statement, 1,
                now.addingTimeInterval(-Self.pendingCountryRetryInterval).timeIntervalSince1970
            )
            sqlite3_bind_int64(statement, 2, Int64(max(0, limit)))
            var addresses: [String] = []
            while sqlite3_step(statement) == SQLITE_ROW {
                if let value = text(statement, 0) { addresses.append(value) }
            }
            return addresses
        }
    }

    /// How long an address that could not be placed is left alone.
    ///
    /// Long enough that a permanently unknown destination costs one lookup a
    /// week instead of one a run; short enough that a service that was simply
    /// down, or a range that has since been registered, is tried again without
    /// anyone intervening.
    public static let pendingCountryRetryInterval: TimeInterval = 7 * 86_400

    /// Records that these addresses were asked about and not placed.
    ///
    /// Called with the addresses a lookup did not return, which includes the
    /// case of the whole run failing: a service that is down has still consumed
    /// the attempt, and retrying it immediately is what exhausted the budget.
    public func recordCountryLookupFailures(_ addresses: [String], now: Date = Date()) throws {
        guard !addresses.isEmpty else { return }
        try lock.withLock {
            let statement = try prepare("""
            UPDATE pending_destination_country
            SET last_lookup_failed_at = ?
            WHERE remote_address = ?
            """)
            defer { sqlite3_finalize(statement) }
            for address in addresses {
                sqlite3_reset(statement)
                sqlite3_clear_bindings(statement)
                sqlite3_bind_double(statement, 1, now.timeIntervalSince1970)
                bindText(statement, 2, address)
                guard sqlite3_step(statement) == SQLITE_DONE else {
                    throw ObservationStoreError.statement(lastMessage)
                }
            }
        }
    }

    /// Adds locations without discarding the ones already held.
    ///
    /// `replaceGeoLocations` is the daily wholesale swap from the Hub. This is
    /// for the few addresses looked up one at a time, which must not take the
    /// rest of the cache with them.
    ///
    /// `removing` are addresses the Hub can no longer place. Only what it
    /// supplied goes: a country worked out on this Mac has no coordinates and
    /// is not the Hub's to withdraw.
    public func addGeoLocations(
        _ entries: [GeoLocation], removing removed: [String] = [], receivedAt: Date = Date()
    ) throws {
        guard !entries.isEmpty || !removed.isEmpty else { return }
        try lock.withLock {
            try execute("BEGIN IMMEDIATE")
            do {
                let statement = try prepare("""
                INSERT OR REPLACE INTO geo_locations
                    (ip, latitude, longitude, country_code, city, received_at)
                VALUES (?,?,?,?,?,?)
                """)
                defer { sqlite3_finalize(statement) }
                for entry in entries {
                    sqlite3_reset(statement)
                    bindText(statement, 1, entry.ip)
                    bindOptionalDouble(statement, 2, entry.latitude)
                    bindOptionalDouble(statement, 3, entry.longitude)
                    bindOptionalText(statement, 4, entry.countryCode)
                    bindOptionalText(statement, 5, entry.city)
                    sqlite3_bind_double(statement, 6, receivedAt.timeIntervalSince1970)
                    guard sqlite3_step(statement) == SQLITE_DONE else {
                        throw ObservationStoreError.statement(lastMessage)
                    }
                }
                if !removed.isEmpty {
                    let deletion = try prepare(
                        "DELETE FROM geo_locations WHERE ip = ? AND latitude IS NOT NULL"
                    )
                    defer { sqlite3_finalize(deletion) }
                    for address in removed {
                        sqlite3_reset(deletion)
                        bindText(deletion, 1, address)
                        guard sqlite3_step(deletion) == SQLITE_DONE else {
                            throw ObservationStoreError.statement(lastMessage)
                        }
                        countryByAddressCache.removeValue(forKey: address)
                    }
                }
                for entry in entries {
                    countryByAddressCache.removeValue(forKey: entry.ip)
                    unresolvedCountryAddresses.remove(entry.ip)
                }
                try resolvePendingCountriesLocked()
                try execute("COMMIT")
            } catch {
                try? execute("ROLLBACK")
                throw error
            }
        }
    }

    public func replaceGeoLocations(_ entries: [GeoLocation], receivedAt: Date = Date()) throws {
        try lock.withLock {
            let countriesBefore = knownVisitedCountries
            let updatesBefore = pendingCountryUpdates
            try execute("BEGIN IMMEDIATE")
            do {
                // Only what the Hub supplied. A row with no coordinates came
                // from the country table on this Mac, and the Hub's cache has
                // nothing to say about it -- wiping those made every locally
                // answered country vanish once a day and be worked out again
                // the next time the address was seen. Measured 2026-09-18:
                // 593 answers had left 11 rows, the oldest of them five
                // seconds younger than the daily fetch (P3-117).
                //
                // A country-only row for an address the Hub does place is
                // replaced below, which is right: coordinates are more than a
                // country.
                try execute("DELETE FROM geo_locations WHERE latitude IS NOT NULL")
                let statement = try prepare("""
                INSERT OR REPLACE INTO geo_locations
                    (ip, latitude, longitude, country_code, city, received_at)
                VALUES (?,?,?,?,?,?)
                """)
                defer { sqlite3_finalize(statement) }
                for entry in entries {
                    sqlite3_reset(statement)
                    bindText(statement, 1, entry.ip)
                    bindOptionalDouble(statement, 2, entry.latitude)
                    bindOptionalDouble(statement, 3, entry.longitude)
                    bindOptionalText(statement, 4, entry.countryCode)
                    bindOptionalText(statement, 5, entry.city)
                    sqlite3_bind_double(statement, 6, receivedAt.timeIntervalSince1970)
                    guard sqlite3_step(statement) == SQLITE_DONE else {
                        throw ObservationStoreError.statement(lastMessage)
                    }
                }
                countryByAddressCache.removeAll(keepingCapacity: true)
                unresolvedCountryAddresses.removeAll(keepingCapacity: true)
                if try backfillCountryVisitsLocked(now: receivedAt) {
                    // Every retained observation was included in the one-time
                    // backfill, so resolving these rows again would double its
                    // connection count.
                    try execute("""
                    DELETE FROM pending_destination_country
                    WHERE EXISTS (
                        SELECT 1 FROM geo_locations g
                        WHERE g.ip = pending_destination_country.remote_address
                          AND g.country_code IS NOT NULL
                    )
                    """)
                } else {
                    try resolvePendingCountriesLocked()
                }
                try execute("COMMIT")
            } catch {
                try? execute("ROLLBACK")
                knownVisitedCountries = countriesBefore
                pendingCountryUpdates = updatesBefore
                throw error
            }
        }
    }

    /// Which of these have no position, so the globe cannot show them.
    public func addressesWithoutPosition(among addresses: [String]) throws -> [String] {
        guard !addresses.isEmpty else { return [] }
        return try lock.withLock {
            let statement = try prepare(
                "SELECT 1 FROM geo_locations WHERE ip = ? AND latitude IS NOT NULL"
            )
            defer { sqlite3_finalize(statement) }
            return addresses.filter { address in
                sqlite3_reset(statement)
                bindText(statement, 1, address)
                return sqlite3_step(statement) != SQLITE_ROW
            }
        }
    }

    public func geoLocationCount() throws -> Int {
        try lock.withLock { try scalar("SELECT COUNT(*) FROM geo_locations") ?? 0 }
    }

    /// All countries ever observed, independent of the normal retention window.
    public func countryVisitSummaries() throws -> [CountryVisitSummary] {
        try lock.withLock {
            let statement = try prepare("""
            SELECT country_code, first_observed_at, last_observed_at,
                   last_site_name, last_process_name, connection_count
            FROM country_visit_summary
            ORDER BY connection_count DESC, last_observed_at DESC
            """)
            defer { sqlite3_finalize(statement) }
            var rows: [CountryVisitSummary] = []
            while sqlite3_step(statement) == SQLITE_ROW {
                guard let code = text(statement, 0) else { continue }
                rows.append(CountryVisitSummary(
                    countryCode: code,
                    firstObservedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 1)),
                    lastObservedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 2)),
                    lastSiteName: text(statement, 3) ?? "",
                    lastProcessName: text(statement, 4) ?? "",
                    connectionCount: Int(sqlite3_column_int64(statement, 5))
                ))
            }
            return rows
        }
    }

    /// Persists the at-most-one-minute aggregate before a clean shutdown.
    public func flushCountryVisitSummary() throws {
        try lock.withLock {
            guard !pendingCountryUpdates.isEmpty else { return }
            let updatesBefore = pendingCountryUpdates
            let flushBefore = lastCountrySummaryFlush
            try execute("BEGIN IMMEDIATE")
            do {
                try flushCountryUpdatesLocked()
                try execute("COMMIT")
            } catch {
                try? execute("ROLLBACK")
                pendingCountryUpdates = updatesBefore
                lastCountrySummaryFlush = flushBefore
                throw error
            }
        }
    }

    /// Seeds the all-time country memory from retained chart history once.
    ///
    /// Completed hours come from `chart_hourly`; only the not-yet-folded tail
    /// is read from raw observations. This avoids scanning the same 14 days of
    /// raw rows twice on an established database.
    @discardableResult
    public func backfillCountryVisitsFromRetainedHistory() throws -> Bool {
        try lock.withLock {
            guard try scalar("SELECT COUNT(*) FROM geo_locations") ?? 0 > 0 else { return false }
            let countriesBefore = knownVisitedCountries
            try execute("BEGIN IMMEDIATE")
            do {
                let performed = try backfillCountryVisitsLocked(now: Date())
                try execute("COMMIT")
                return performed
            } catch {
                try? execute("ROLLBACK")
                knownVisitedCountries = countriesBefore
                throw error
            }
        }
    }

    /// Traffic per placeable destination for the selected period.
    ///
    /// Destinations with no known location are counted separately rather than
    /// dropped: a map that quietly omits half the traffic is worse than one
    /// that says how much it cannot place.
    public func destinationLocations(
        from: Date,
        to: Date
    ) throws -> (placed: [PlacedDestination], unplacedSessions: Int, unplacedBytes: UInt64) {
        try lock.withLock {
            let watermark = (try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0)
            let ranges = chartRanges(from: from, to: to, watermark: watermark)
            // Rolled-up hours keep the address, so they can still be placed
            // on the map. Without this half, a month on the globe showed only
            // the days still held as individual observations.
            let sql = """
            SELECT latitude, longitude, country_code, city,
                   SUM(sessions) AS sessions, SUM(total) AS total
            FROM (
                SELECT g.latitude, g.longitude, g.country_code, g.city,
                       SUM(c.session_count) AS sessions,
                       SUM(c.bytes) AS total
                FROM chart_hourly c
                JOIN geo_locations g ON g.ip = c.remote_address AND g.latitude IS NOT NULL
                WHERE c.hour_start >= ?3 AND c.hour_start < ?4
                GROUP BY g.latitude, g.longitude, g.country_code, g.city
                UNION ALL
                SELECT g.latitude, g.longitude, g.country_code, g.city,
                       COUNT(*) AS sessions,
                       COALESCE(SUM(COALESCE(o.bytes_in,0) + COALESCE(o.bytes_out,0)), 0) AS total
                FROM observations o
                JOIN geo_locations g ON g.ip = o.remote_address AND g.latitude IS NOT NULL
                -- Two named ranges rather than the period minus its
                -- middle: each end is then an index seek (P3-149).
                WHERE (o.last_observed_at >= ?1 AND o.last_observed_at < ?3)
                   OR (o.last_observed_at >= ?4 AND o.last_observed_at < ?2)
                GROUP BY g.latitude, g.longitude, g.country_code, g.city
                UNION ALL
                SELECT g.latitude, g.longitude, g.country_code, g.city,
                       SUM(r.session_count) AS sessions,
                       SUM(r.bytes_in + r.bytes_out) AS total
                FROM hourly_rollup r
                JOIN geo_locations g ON g.ip = r.remote_address AND g.latitude IS NOT NULL
                WHERE r.hour_start >= ?1 AND r.hour_start < ?2
                  AND r.hour_start NOT IN (SELECT hour_start FROM chart_hourly)
                GROUP BY g.latitude, g.longitude, g.country_code, g.city
            )
            GROUP BY latitude, longitude, country_code, city
            """
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            struct Key: Hashable {
                let latitude: Double
                let longitude: Double
                let countryCode: String?
                let city: String?
            }
            var found: [Key: (sessions: Int, bytes: UInt64)] = [:]
            for slice in chartSlices(from: from, to: to, aggregateStart: ranges.aggregateStart, aggregateEnd: ranges.aggregateEnd) {
                sqlite3_reset(statement)
                sqlite3_bind_double(statement, 1, slice.start)
                sqlite3_bind_double(statement, 2, slice.end)
                sqlite3_bind_double(statement, 3, slice.aggregateStart)
                sqlite3_bind_double(statement, 4, slice.aggregateEnd)
                while sqlite3_step(statement) == SQLITE_ROW {
                    let key = Key(
                        latitude: sqlite3_column_double(statement, 0), longitude: sqlite3_column_double(statement, 1),
                        countryCode: text(statement, 2), city: text(statement, 3)
                    )
                    var total = found[key] ?? (0, 0)
                    total.sessions += Int(sqlite3_column_int64(statement, 4))
                    total.bytes += UInt64(max(0, sqlite3_column_int64(statement, 5)))
                    found[key] = total
                }
            }
            let placed = found.map { key, total in
                PlacedDestination(
                    latitude: key.latitude, longitude: key.longitude,
                    countryCode: key.countryCode, city: key.city,
                    sessionCount: total.sessions, bytes: total.bytes
                )
            }.sorted {
                ($0.latitude, $0.longitude, $0.countryCode ?? "", $0.city ?? "")
                    < ($1.latitude, $1.longitude, $1.countryCode ?? "", $1.city ?? "")
            }

            let unplaced = try prepare("""
            SELECT SUM(sessions), SUM(total) FROM (
                SELECT COALESCE(SUM(c.session_count), 0) AS sessions,
                       COALESCE(SUM(c.bytes), 0) AS total
                FROM chart_hourly c
                WHERE c.hour_start >= ?3 AND c.hour_start < ?4
                  AND NOT EXISTS (
                      SELECT 1 FROM geo_locations g
                      WHERE g.ip = c.remote_address AND g.latitude IS NOT NULL
                  )
                UNION ALL
                SELECT COUNT(*) AS sessions,
                       COALESCE(SUM(COALESCE(bytes_in,0) + COALESCE(bytes_out,0)), 0) AS total
                FROM observations o
                -- Two named ranges rather than the period minus its
                -- middle: each end is then an index seek (P3-149).
                WHERE (o.last_observed_at >= ?1 AND o.last_observed_at < ?3)
                   OR (o.last_observed_at >= ?4 AND o.last_observed_at < ?2)
                  AND NOT EXISTS (
                      SELECT 1 FROM geo_locations g
                      WHERE g.ip = o.remote_address AND g.latitude IS NOT NULL
                  )
                UNION ALL
                SELECT COALESCE(SUM(r.session_count), 0) AS sessions,
                       COALESCE(SUM(r.bytes_in + r.bytes_out), 0) AS total
                FROM hourly_rollup r
                WHERE r.hour_start >= ?1 AND r.hour_start < ?2
                  AND r.hour_start NOT IN (SELECT hour_start FROM chart_hourly)
                  AND NOT EXISTS (
                      SELECT 1 FROM geo_locations g
                      WHERE g.ip = r.remote_address AND g.latitude IS NOT NULL
                  )
            )
            """)
            defer { sqlite3_finalize(unplaced) }
            sqlite3_bind_double(unplaced, 1, from.timeIntervalSince1970)
            sqlite3_bind_double(unplaced, 2, to.timeIntervalSince1970)
            sqlite3_bind_double(unplaced, 3, ranges.aggregateStart)
            sqlite3_bind_double(unplaced, 4, ranges.aggregateEnd)
            var sessions = 0
            var bytes: UInt64 = 0
            if sqlite3_step(unplaced) == SQLITE_ROW {
                sessions = Int(sqlite3_column_int64(unplaced, 0))
                bytes = UInt64(max(0, sqlite3_column_int64(unplaced, 1)))
            }
            return (placed, sessions, bytes)
        }
    }

    public func statistics() throws -> ObservationStoreStatistics {
        try lock.withLock {
            let size = (try? FileManager.default.attributesOfItem(atPath: fileURL.path)[.size])
                .flatMap { ($0 as? NSNumber)?.int64Value } ?? 0
            let oldestRaw = try scalarDouble("SELECT MIN(last_observed_at) FROM observations")
            let oldestRollup = try scalarDouble("SELECT MIN(hour_start) FROM hourly_rollup")
            let newest = try scalarDouble("SELECT MAX(last_observed_at) FROM observations")
            let oldest = [oldestRaw, oldestRollup].compactMap { $0 }.min()
            return ObservationStoreStatistics(
                rawCount: try scalar("SELECT COUNT(*) FROM observations") ?? 0,
                rolledUpCount: try scalar("SELECT COUNT(*) FROM hourly_rollup") ?? 0,
                oldestObservedAt: oldest.map { Date(timeIntervalSince1970: $0) },
                newestObservedAt: newest.map { Date(timeIntervalSince1970: $0) },
                monitoringStartedAt: try monitoringStartedAtLocked(),
                fileSizeBytes: size
            )
        }
    }

    // MARK: - This Mac's usual outbound traffic (P3-192, P3-193 phase 1)

    /// More pairs than this and the ones seen longest ago are forgotten first.
    public static let baselinePairCapacity = 50_000
    /// A completed hour is read this long after it ends, so the observations
    /// still on their way to the database are in it.
    public static let baselineSettleDelay: TimeInterval = 120
    private static let baselinePairDays: Double = 35

    /// Writes the completed hours not yet written, oldest first, at most
    /// `maxHours` per call.
    ///
    /// Idempotent: where it got to is kept in the same transaction as what it
    /// wrote, so a restart neither skips an hour nor counts one twice. The
    /// first run reaches back as far as the raw history goes, so a Mac starts
    /// with what it already has rather than from nothing.
    ///
    /// An observation belongs to the hour of its last sighting, as in the
    /// fifteen-minute windows: a flow's bytes arrive when it ends, so a long
    /// upload lands in the hour it finished.
    ///
    /// An hour with no monitoring and no observations is not written. A
    /// missing hour means "not watched", which is not the same as "quiet",
    /// and the summary must not average the two together.
    ///
    /// The lock is taken an hour at a time, so a first run reading back
    /// fourteen days does not hold up the collector writing the present.
    /// - Returns: How many hours were read.
    @discardableResult
    public func captureBaselineHours(now: Date = Date(), maxHours: Int = 24) throws -> Int {
        let settledEnd = Self.floorHour(now.timeIntervalSince1970 - Self.baselineSettleDelay)
        var read = 0
        while read < maxHours {
            let wrote = try lock.withLock { () -> Bool in
                let earliest = Self.floorHour(
                    now.timeIntervalSince1970 - Double(retention.rawDays) * 86_400
                )
                let hour = max(
                    earliest,
                    try scalarDouble("SELECT captured_through FROM baseline_state WHERE id = 1") ?? earliest
                )
                guard hour + 3600 <= settledEnd else { return false }
                try captureBaselineHourLocked(hour)
                return true
            }
            guard wrote else { break }
            read += 1
        }
        if read > 0 { try lock.withLock { try forgetBaselinePairsOverCapacityLocked() } }
        try captureAppHours(now: now, maxHours: maxHours)
        return read
    }

    /// What each application sent in the hours the baseline has read, with the
    /// hour the connections began in (P3-217). It keeps its own place, so a
    /// Mac whose baseline is older reads back over the history it still has.
    private func captureAppHours(now: Date, maxHours: Int) throws {
        for _ in 0..<maxHours {
            let wrote = try lock.withLock { () -> Bool in
                guard let through = try scalarDouble("SELECT captured_through FROM baseline_state WHERE id = 1") else {
                    return false
                }
                let earliest = Self.floorHour(now.timeIntervalSince1970 - Double(retention.rawDays) * 86_400)
                let hour = max(
                    earliest,
                    try scalarDouble("SELECT app_hours_through FROM baseline_state WHERE id = 1") ?? earliest
                )
                guard hour + 3_600 <= through else { return false }
                try captureAppHourLocked(hour)
                return true
            }
            guard wrote else { return }
        }
    }

    private func captureAppHourLocked(_ hour: Double) throws {
        let statement = try prepare("""
        SELECT remote_address, NULLIF(remote_hostname, ''), bundle_id, process_name,
               CAST(first_observed_at / 3600 AS INTEGER) * 3600.0, COALESCE(SUM(bytes_out), 0)
        FROM observations
        WHERE last_observed_at >= ? AND last_observed_at < ?
        GROUP BY 1, 2, 3, 4, 5
        """)
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_double(statement, 1, hour)
        sqlite3_bind_double(statement, 2, hour + 3_600)
        struct Key: Hashable { let application: String; let began: Double }
        struct Sums { var destinations: [String: UInt64] = [:]; var processes: [String: UInt64] = [:] }
        var sums: [Key: Sums] = [:]
        var external: [String: Bool] = [:]
        while sqlite3_step(statement) == SQLITE_ROW {
            let address = text(statement, 0) ?? ""
            let isExternal = external[address] ?? !NonPublicAddress.isExcludedFromOutboundAnomaly(address)
            external[address] = isExternal
            guard isExternal else { continue }
            let process = text(statement, 3) ?? ""
            let key = Key(
                application: OutboundBaselineKeys.application(bundleID: text(statement, 2), processName: process),
                began: min(hour, sqlite3_column_double(statement, 4))
            )
            let sent = UInt64(max(0, sqlite3_column_int64(statement, 5)))
            let destination = OutboundBaselineKeys.destination(hostname: text(statement, 1), address: address)
            sums[key, default: Sums()].destinations[destination, default: 0] &+= sent
            sums[key, default: Sums()].processes[process, default: 0] &+= sent
        }
        func top(_ values: [String: UInt64]) -> (key: String, value: UInt64) {
            values.max { ($0.value, $1.key) < ($1.value, $0.key) } ?? ("", 0)
        }
        try execute("BEGIN IMMEDIATE")
        do {
            let insert = try prepare("""
            INSERT OR REPLACE INTO baseline_app_hours
                (hour_start, application, began_hour, process_name, bytes_out, destination, destination_bytes_out)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(insert) }
            for (key, value) in sums {
                let destination = top(value.destinations)
                sqlite3_bind_double(insert, 1, hour)
                bindText(insert, 2, key.application)
                sqlite3_bind_double(insert, 3, key.began)
                bindText(insert, 4, top(value.processes).key)
                sqlite3_bind_int64(insert, 5, Int64(clamping: value.destinations.values.reduce(UInt64(0), &+)))
                bindText(insert, 6, destination.key)
                sqlite3_bind_int64(insert, 7, Int64(clamping: destination.value))
                guard sqlite3_step(insert) == SQLITE_DONE else { throw ObservationStoreError.statement(lastMessage) }
                sqlite3_reset(insert)
                sqlite3_clear_bindings(insert)
            }
            try execute("UPDATE baseline_state SET app_hours_through = \(hour + 3_600) WHERE id = 1")
            try execute("COMMIT")
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
        unusualHourCache = nil
    }

    private func captureBaselineHourLocked(_ hour: Double) throws {
        let end = hour + 3600
        let monitored = try monitoredSecondsLocked(from: hour, to: end)
        // Grouped by name as well as address: one CDN address serves many
        // names, and taking one of them would file every other site's
        // traffic under it -- the measurement scripts key each observation
        // by its own name.
        //
        // "Outside this network" is the fifteen-minute windows' rule, asked
        // once per address after grouping rather than of every row in SQL.
        // Asked of every row, reading back fourteen days of a real Mac's
        // history took up to 3.8 s for 24 hours; asked once per address, the
        // slowest single hour took 38 ms.
        let statement = try prepare("""
        SELECT remote_address, NULLIF(remote_hostname, ''), bundle_id, process_name,
               COUNT(*), COUNT(bytes_out), COUNT(NULLIF(remote_hostname, '')),
               COALESCE(SUM(bytes_out), 0)
        FROM observations
        WHERE last_observed_at >= ? AND last_observed_at < ?
        GROUP BY remote_address, NULLIF(remote_hostname, ''), bundle_id, process_name
        """)
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_double(statement, 1, hour)
        sqlite3_bind_double(statement, 2, end)
        struct PairKey: Hashable { let application: String; let destination: String }
        var pairs: [PairKey: UInt64] = [:]
        var observations = 0, withBytes = 0, named = 0
        var bytesOut: UInt64 = 0
        var external: [String: Bool] = [:]
        while sqlite3_step(statement) == SQLITE_ROW {
            let address = text(statement, 0) ?? ""
            let isExternal = external[address] ?? {
                let value = !NonPublicAddress.isExcludedFromOutboundAnomaly(address)
                external[address] = value
                return value
            }()
            guard isExternal else { continue }
            let key = PairKey(
                application: OutboundBaselineKeys.application(
                    bundleID: text(statement, 2), processName: text(statement, 3)
                ),
                destination: OutboundBaselineKeys.destination(
                    hostname: text(statement, 1), address: address
                )
            )
            let sent = UInt64(max(0, sqlite3_column_int64(statement, 7)))
            pairs[key, default: 0] &+= sent
            observations += Int(sqlite3_column_int64(statement, 4))
            withBytes += Int(sqlite3_column_int64(statement, 5))
            named += Int(sqlite3_column_int64(statement, 6))
            bytesOut &+= sent
        }

        try execute("BEGIN IMMEDIATE")
        do {
            if monitored > 0 || observations > 0 {
                try execute("""
                INSERT OR REPLACE INTO baseline_hours (
                    hour_start, monitored_seconds, bytes_out, observations,
                    observations_with_bytes, named_observations
                ) VALUES (\(hour), \(monitored), \(Int64(clamping: bytesOut)), \(observations),
                          \(withBytes), \(named))
                """)
                let day = (hour / 86_400).rounded(.down) * 86_400
                let pair = try prepare("""
                INSERT INTO baseline_pairs (application, destination, first_seen, last_seen)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(application, destination) DO UPDATE SET
                    first_seen = MIN(first_seen, excluded.first_seen),
                    last_seen = MAX(last_seen, excluded.last_seen)
                """)
                defer { sqlite3_finalize(pair) }
                let daily = try prepare("""
                INSERT INTO baseline_pair_days (day, application, destination, bytes_out)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(day, application, destination) DO UPDATE SET
                    bytes_out = bytes_out + excluded.bytes_out
                """)
                defer { sqlite3_finalize(daily) }
                for (key, sent) in pairs {
                    bindText(pair, 1, key.application)
                    bindText(pair, 2, key.destination)
                    sqlite3_bind_double(pair, 3, hour)
                    sqlite3_bind_double(pair, 4, hour)
                    guard sqlite3_step(pair) == SQLITE_DONE else {
                        throw ObservationStoreError.statement(lastMessage)
                    }
                    sqlite3_reset(pair)
                    sqlite3_clear_bindings(pair)
                    guard sent > 0 else { continue }
                    sqlite3_bind_double(daily, 1, day)
                    bindText(daily, 2, key.application)
                    bindText(daily, 3, key.destination)
                    sqlite3_bind_int64(daily, 4, Int64(clamping: sent))
                    guard sqlite3_step(daily) == SQLITE_DONE else {
                        throw ObservationStoreError.statement(lastMessage)
                    }
                    sqlite3_reset(daily)
                    sqlite3_clear_bindings(daily)
                }
            }
            try execute("UPDATE baseline_state SET captured_through = \(end) WHERE id = 1")
            try execute("COMMIT")
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    /// Covered seconds in the hour, with sleep taken out.
    ///
    /// Both lists are merged before they are measured, so two sessions or two
    /// sleeps that overlap cannot count the same minute twice. A session still
    /// open is covering the hour up to its end.
    private func monitoredSecondsLocked(from: Double, to: Double) throws -> Int {
        func intervals(_ table: String) throws -> [(Double, Double)] {
            let statement = try prepare("""
            SELECT started_at, COALESCE(ended_at, \(to)) FROM \(table)
            WHERE started_at < \(to) AND COALESCE(ended_at, \(to)) > \(from)
            ORDER BY started_at
            """)
            defer { sqlite3_finalize(statement) }
            var merged: [(Double, Double)] = []
            while sqlite3_step(statement) == SQLITE_ROW {
                let start = max(from, sqlite3_column_double(statement, 0))
                let end = min(to, sqlite3_column_double(statement, 1))
                guard end > start else { continue }
                if let last = merged.last, start <= last.1 {
                    merged[merged.count - 1].1 = max(last.1, end)
                } else {
                    merged.append((start, end))
                }
            }
            return merged
        }
        let covered = try intervals("coverage_sessions")
        guard !covered.isEmpty else { return 0 }
        let sleeps = try intervals("sleep_periods")
        var seconds = 0.0
        for (start, end) in covered {
            seconds += end - start
            for (sleepStart, sleepEnd) in sleeps {
                let overlap = min(end, sleepEnd) - max(start, sleepStart)
                if overlap > 0 { seconds -= overlap }
            }
        }
        return Int(min(max(0, seconds.rounded()), to - from))
    }

    private func forgetBaselinePairsOverCapacityLocked() throws {
        let excess = (try scalar("SELECT COUNT(*) FROM baseline_pairs") ?? 0) - Self.baselinePairCapacity
        guard excess > 0 else { return }
        try execute("""
        DELETE FROM baseline_pairs WHERE (application, destination) IN (
            SELECT application, destination FROM baseline_pairs ORDER BY last_seen LIMIT \(excess)
        )
        """)
    }

    /// Keeps the baseline within the retention the person chose, as the rest
    /// of the history is kept. A pair first seen before the cutoff is kept
    /// with its first sighting moved to the cutoff: that it existed then is
    /// within what may be kept; when it began is not.
    private func pruneBaselineLocked(cutoff: Double, now: Date) throws {
        dailyChangeCache = nil
        unusualHourCache = nil
        let pairDayCutoff = max(cutoff, now.timeIntervalSince1970 - Self.baselinePairDays * 86_400)
        try execute("DELETE FROM baseline_hours WHERE hour_start < \(cutoff)")
        try execute("DELETE FROM baseline_pair_days WHERE day < \(pairDayCutoff)")
        let appHourCutoff = max(cutoff, now.timeIntervalSince1970 - OutboundCandidateRules.appHourDays * 86_400)
        try execute("DELETE FROM baseline_app_hours WHERE hour_start < \(appHourCutoff)")
        try execute("DELETE FROM baseline_pairs WHERE last_seen < \(cutoff)")
        try execute("UPDATE baseline_pairs SET first_seen = \(cutoff) WHERE first_seen < \(cutoff)")
        let judgmentCutoff = max(
            cutoff,
            now.timeIntervalSince1970 - OutboundCandidateRules.listWindow - OutboundCandidateRules.judgmentRetention
        )
        try execute("DELETE FROM outbound_candidate_judgments WHERE candidate_at < \(judgmentCutoff)")
    }

    /// Deleting history deletes what was derived from it. A pair first seen
    /// before the cutoff goes whether or not it was also seen after: its
    /// memory is made of the deleted time too, and keeping it would keep part
    /// of what was asked to be deleted. `nil` deletes everything.
    private func deleteBaselineLocked(before cutoff: Double?) throws {
        dailyChangeCache = nil
        unusualHourCache = nil
        guard let cutoff else {
            try execute("DELETE FROM baseline_hours")
            try execute("DELETE FROM baseline_pair_days")
            try execute("DELETE FROM baseline_app_hours")
            try execute("DELETE FROM baseline_pairs")
            try execute("DELETE FROM outbound_candidate_judgments")
            // Nothing left to read back to, so the next hour starts afresh.
            try execute("""
            UPDATE baseline_state SET captured_through = \(Self.floorHour(Date().timeIntervalSince1970)),
                app_hours_through = \(Self.floorHour(Date().timeIntervalSince1970))
            WHERE id = 1
            """)
            return
        }
        try execute("DELETE FROM baseline_hours WHERE hour_start < \(cutoff)")
        try execute("DELETE FROM baseline_pair_days WHERE day < \(cutoff)")
        try execute("DELETE FROM baseline_app_hours WHERE hour_start < \(cutoff) OR began_hour < \(cutoff)")
        try execute("DELETE FROM baseline_pairs WHERE first_seen < \(cutoff)")
        // A judgment is about traffic in the deleted time, so it goes with it.
        try execute("DELETE FROM outbound_candidate_judgments WHERE candidate_at < \(cutoff)")
    }

    public func outboundBaselineSummary() throws -> OutboundBaselineSummary {
        try lock.withLock {
            let statement = try prepare("""
            SELECT hour_start, monitored_seconds, bytes_out, observations,
                   observations_with_bytes, named_observations
            FROM baseline_hours ORDER BY hour_start
            """)
            defer { sqlite3_finalize(statement) }
            var summary = OutboundBaselineSummary()
            var monitored = 0, observations = 0, withBytes = 0, named = 0
            var full: [UInt64] = []
            while sqlite3_step(statement) == SQLITE_ROW {
                if summary.since == nil {
                    summary.since = Date(timeIntervalSince1970: sqlite3_column_double(statement, 0))
                }
                let seconds = Int(sqlite3_column_int64(statement, 1))
                monitored += seconds
                observations += Int(sqlite3_column_int64(statement, 3))
                withBytes += Int(sqlite3_column_int64(statement, 4))
                named += Int(sqlite3_column_int64(statement, 5))
                summary.hoursRecorded += 1
                if seconds >= OutboundBaselineSummary.fullyMonitoredSeconds {
                    full.append(UInt64(max(0, sqlite3_column_int64(statement, 2))))
                }
            }
            full.sort()
            func percentile(_ p: Double) -> UInt64 {
                full.isEmpty ? 0 : full[min(full.count - 1, Int((p * Double(full.count)).rounded(.down)))]
            }
            summary.monitoredHours = Double(monitored) / 3600
            summary.fullyMonitoredHours = full.count
            summary.hourlyMedianBytesOut = percentile(0.5)
            summary.hourlyP99BytesOut = percentile(0.99)
            summary.largestHourBytesOut = full.last ?? 0
            summary.namedShare = observations == 0 ? nil : Double(named) / Double(observations)
            summary.bytesShare = observations == 0 ? nil : Double(withBytes) / Double(observations)
            summary.pairsKnown = try scalar("SELECT COUNT(*) FROM baseline_pairs") ?? 0
            return summary
        }
    }

    /// What is worth a look against this Mac's usual level (P3-192, P3-193
    /// phase 2). Read from the bounded baseline tables, never the raw history.
    public func outboundCandidates(now: Date = Date(), calendar: Calendar = .current) throws -> OutboundCandidateReport {
        try lock.withLock {
            var hours: [OutboundCandidateRules.Hour] = []
            let hourRows = try prepare("""
            SELECT hour_start, monitored_seconds, bytes_out, observations, observations_with_bytes
            FROM baseline_hours ORDER BY hour_start
            """)
            defer { sqlite3_finalize(hourRows) }
            while sqlite3_step(hourRows) == SQLITE_ROW {
                hours.append(OutboundCandidateRules.Hour(
                    start: sqlite3_column_double(hourRows, 0),
                    monitoredSeconds: Int(sqlite3_column_int64(hourRows, 1)),
                    bytesOut: UInt64(max(0, sqlite3_column_int64(hourRows, 2))),
                    observations: Int(sqlite3_column_int64(hourRows, 3)),
                    observationsWithBytes: Int(sqlite3_column_int64(hourRows, 4))
                ))
            }
            var days: [OutboundCandidateRules.PairDay] = []
            let dayRows = try prepare("SELECT day, application, destination, bytes_out FROM baseline_pair_days")
            defer { sqlite3_finalize(dayRows) }
            while sqlite3_step(dayRows) == SQLITE_ROW {
                days.append(OutboundCandidateRules.PairDay(
                    day: sqlite3_column_double(dayRows, 0),
                    pair: .init(
                        application: String(cString: sqlite3_column_text(dayRows, 1)),
                        destination: String(cString: sqlite3_column_text(dayRows, 2))
                    ),
                    bytesOut: UInt64(max(0, sqlite3_column_int64(dayRows, 3)))
                ))
            }
            var firstSeen: [OutboundCandidateRules.PairKey: Double] = [:]
            let pairRows = try prepare("SELECT application, destination, first_seen FROM baseline_pairs")
            defer { sqlite3_finalize(pairRows) }
            while sqlite3_step(pairRows) == SQLITE_ROW {
                firstSeen[.init(
                    application: String(cString: sqlite3_column_text(pairRows, 0)),
                    destination: String(cString: sqlite3_column_text(pairRows, 1))
                )] = sqlite3_column_double(pairRows, 2)
            }
            // Answered "expected" here or on the Hub: those days join their
            // pair's usual level (see OutboundCandidateRules.evaluate).
            var expected: Set<String> = []
            let expectedRows = try prepare(
                "SELECT candidate_id FROM outbound_candidate_judgments WHERE verdict = 'expected'"
            )
            defer { sqlite3_finalize(expectedRows) }
            while sqlite3_step(expectedRows) == SQLITE_ROW {
                if let id = text(expectedRows, 0) { expected.insert(id) }
            }
            return OutboundCandidateRules.evaluate(
                hours: hours, pairDays: days, firstSeen: firstSeen, now: now, expected: expected
            ).adding(
                unusualHours: try unusualHourSendsLocked(hours: hours, now: now, calendar: calendar), now: now
            )
        }
    }

    /// Read again only after an hour was added or history was deleted: it is
    /// up to 30 days of hours, and the list is asked for at every refresh.
    private func unusualHourSendsLocked(
        hours: [OutboundCandidateRules.Hour], now: Date, calendar: Calendar
    ) throws -> [OutboundCandidate] {
        let day = calendar.startOfDay(for: now)
        if let cached = unusualHourCache, cached.timeZone == calendar.timeZone, cached.day == day {
            return cached.found
        }
        let statement = try prepare("""
        SELECT hour_start, began_hour, application, process_name, bytes_out, destination, destination_bytes_out
        FROM baseline_app_hours
        """)
        defer { sqlite3_finalize(statement) }
        var rows: [OutboundCandidateRules.AppHour] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            rows.append(.init(
                start: sqlite3_column_double(statement, 0), began: sqlite3_column_double(statement, 1),
                application: text(statement, 2) ?? "", process: text(statement, 3) ?? "",
                bytesOut: UInt64(max(0, sqlite3_column_int64(statement, 4))),
                destination: text(statement, 5) ?? "",
                destinationBytesOut: UInt64(max(0, sqlite3_column_int64(statement, 6)))
            ))
        }
        let found = OutboundCandidateRules.unusualHourSends(
            appHours: rows, monitored: Dictionary(hours.map { ($0.start, $0.monitoredSeconds) }) { $1 },
            now: now, calendar: calendar
        )
        unusualHourCache = (calendar.timeZone, day, found)
        return found
    }

    /// Today's changes against this Mac's own past (P3-217). Reads the
    /// bounded baseline and the hourly chart history, never the raw rows.
    public func dailyChangeReview(now: Date = Date(), calendar: Calendar = .current) throws -> DailyChangeReview {
        // What it reads grows once an hour, when the hour is folded, and it
        // took about 200 ms on a copy of a month of real history (release
        // build, 2026-12-22). The Insights tab refreshes far more often.
        if let cached = lock.withLock({ dailyChangeCache }),
           cached.timeZone == calendar.timeZone,
           now >= cached.review.generatedAt,
           now.timeIntervalSince(cached.review.generatedAt) < Self.dailyChangeCacheSeconds,
           calendar.isDate(now, inSameDayAs: cached.review.generatedAt) {
            return cached.review
        }
        let report = try outboundCandidates(now: now, calendar: calendar)
        let review = try lock.withLock {
            let dayStart = calendar.startOfDay(for: now)
            let from = (calendar.date(byAdding: .day, value: -DailyChangeRules.comparisonDays, to: dayStart) ?? dayStart)
                .timeIntervalSince1970
            var monitored: [Double: Int] = [:]
            let hourRows = try prepare("SELECT hour_start, monitored_seconds FROM baseline_hours WHERE hour_start >= ?")
            defer { sqlite3_finalize(hourRows) }
            sqlite3_bind_double(hourRows, 1, from)
            while sqlite3_step(hourRows) == SQLITE_ROW {
                monitored[sqlite3_column_double(hourRows, 0)] = Int(sqlite3_column_int64(hourRows, 1))
            }
            // Local destinations are left out, as the outbound baseline leaves
            // them out. Classified once per address and excluded in SQL, so
            // SQLite adds up the rest: passing every address row to Swift took
            // ten times as long as the query (105,065 rows, 2026-12-22).
            let addressRows = try prepare(
                "SELECT DISTINCT remote_address FROM chart_hourly WHERE hour_start >= ?"
            )
            defer { sqlite3_finalize(addressRows) }
            sqlite3_bind_double(addressRows, 1, from)
            var local: [String] = []
            while sqlite3_step(addressRows) == SQLITE_ROW {
                let address = text(addressRows, 0) ?? ""
                if NonPublicAddress.isExcludedFromOutboundAnomaly(address) { local.append(address) }
            }
            let placeholders = Array(repeating: "?", count: local.count).joined(separator: ",")
            let appRows = try prepare("""
            SELECT hour_start, process_name, SUM(bytes), SUM(unknown_bytes)
            FROM chart_hourly
            WHERE hour_start >= ? AND process_name != ''\(local.isEmpty ? "" : " AND remote_address NOT IN (\(placeholders))")
            GROUP BY hour_start, process_name
            """)
            defer { sqlite3_finalize(appRows) }
            sqlite3_bind_double(appRows, 1, from)
            for (index, address) in local.enumerated() {
                sqlite3_bind_text(appRows, Int32(index + 2), address, -1, SQLITE_TRANSIENT)
            }
            var appHours: [DailyChangeRules.AppHour] = []
            while sqlite3_step(appRows) == SQLITE_ROW {
                guard let application = text(appRows, 1) else { continue }
                appHours.append(.init(
                    start: sqlite3_column_double(appRows, 0), application: application,
                    bytes: UInt64(max(0, sqlite3_column_int64(appRows, 2))),
                    unmeasured: Int(max(0, sqlite3_column_int64(appRows, 3)))
                ))
            }
            return DailyChangeRules.review(
                report: report, appHours: appHours, monitored: monitored, now: now, calendar: calendar
            )
        }
        lock.withLock { dailyChangeCache = (calendar.timeZone, review) }
        return review
    }

    static let dailyChangeCacheSeconds: TimeInterval = 300
    private var unusualHourCache: (timeZone: TimeZone, day: Date, found: [OutboundCandidate])?
    private var dailyChangeCache: (timeZone: TimeZone, review: DailyChangeReview)?

    // MARK: - Judging a candidate (P3-194 phase 1)

    public func outboundCandidateJudgments() throws -> [String: OutboundCandidateJudgment] {
        try lock.withLock {
            let statement = try prepare("""
            SELECT candidate_id, candidate_at, verdict, note, judged_at, answered_on
            FROM outbound_candidate_judgments
            """)
            defer { sqlite3_finalize(statement) }
            var result: [String: OutboundCandidateJudgment] = [:]
            while sqlite3_step(statement) == SQLITE_ROW {
                guard let id = text(statement, 0),
                      let verdict = text(statement, 2).flatMap(OutboundCandidateVerdict.init(rawValue:))
                else { continue }
                result[id] = OutboundCandidateJudgment(
                    candidateID: id,
                    candidateAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 1)),
                    verdict: verdict,
                    note: text(statement, 3) ?? "",
                    judgedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 4)),
                    answeredOnHub: text(statement, 5) == "hub"
                )
            }
            return result
        }
    }

    /// Takes in the answers the Hub's administrator gave (P3-194 stage 2).
    ///
    /// An answer is matched to a candidate by the hash this Mac sent for it,
    /// and replaces this Mac's answer only when it was given later: whoever
    /// answered last wins, on either side. A Hub answer of `nil` takes this
    /// Mac's older answer back. The note follows the Hub's only when this Mac
    /// shares notes (`takesNotes`); otherwise the Hub never had this Mac's
    /// note and sends none, so the note here is kept.
    ///
    /// The Hub's time is rounded up to the whole second before it is kept,
    /// because the time this Mac sends back is in whole seconds: kept as it
    /// is, it would read as older than the Hub's answer and the Hub would
    /// keep its own copy for good.
    ///
    /// Returns how many answers changed here.
    @discardableResult
    public func applyHubOutboundCandidateAnswers(
        _ answers: [OutboundCandidateHubAnswer], candidates: [OutboundCandidate], takesNotes: Bool
    ) throws -> Int {
        guard !answers.isEmpty else { return 0 }
        var byHash: [String: OutboundCandidate] = [:]
        for candidate in candidates {
            byHash[OutboundCandidateSharePayload.hashedID(candidate.id)] = candidate
        }
        let current = try outboundCandidateJudgments()
        var changed = 0
        try lock.withLock {
            try execute("BEGIN IMMEDIATE")
            do {
                for answer in answers {
                    guard let candidate = byHash[answer.candidateId] else { continue }
                    let at = Date(timeIntervalSince1970: answer.answeredAt.timeIntervalSince1970.rounded(.up))
                    let local = current[candidate.id]
                    if let local, local.judgedAt >= at { continue }
                    guard let verdict = answer.answer.flatMap(OutboundCandidateVerdict.init(rawValue:)) else {
                        guard local != nil else { continue }
                        let statement = try prepare("DELETE FROM outbound_candidate_judgments WHERE candidate_id = ?")
                        defer { sqlite3_finalize(statement) }
                        bindText(statement, 1, candidate.id)
                        guard sqlite3_step(statement) == SQLITE_DONE else {
                            throw ObservationStoreError.statement(lastMessage)
                        }
                        changed += 1
                        continue
                    }
                    let note = takesNotes
                        ? (answer.note ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        : (local?.note ?? "")
                    let statement = try prepare("""
                    INSERT OR REPLACE INTO outbound_candidate_judgments
                        (candidate_id, candidate_at, application, destination, verdict, note, judged_at, answered_on)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'hub')
                    """)
                    defer { sqlite3_finalize(statement) }
                    bindText(statement, 1, candidate.id)
                    sqlite3_bind_double(statement, 2, candidate.at.timeIntervalSince1970)
                    if let application = candidate.application { bindText(statement, 3, application) } else { sqlite3_bind_null(statement, 3) }
                    if let destination = candidate.destination { bindText(statement, 4, destination) } else { sqlite3_bind_null(statement, 4) }
                    bindText(statement, 5, verdict.rawValue)
                    bindText(statement, 6, String(note.prefix(Self.judgmentNoteLimit)))
                    sqlite3_bind_double(statement, 7, at.timeIntervalSince1970)
                    guard sqlite3_step(statement) == SQLITE_DONE else {
                        throw ObservationStoreError.statement(lastMessage)
                    }
                    changed += 1
                }
                try execute("COMMIT")
            } catch {
                try? execute("ROLLBACK")
                throw error
            }
        }
        return changed
    }

    /// Records the answer, replacing any earlier one. `nil` takes it back.
    public func setOutboundCandidateJudgment(
        _ candidate: OutboundCandidate, verdict: OutboundCandidateVerdict?, note: String = "",
        now: Date = Date()
    ) throws {
        try lock.withLock {
            guard let verdict else {
                let statement = try prepare("DELETE FROM outbound_candidate_judgments WHERE candidate_id = ?")
                defer { sqlite3_finalize(statement) }
                bindText(statement, 1, candidate.id)
                guard sqlite3_step(statement) == SQLITE_DONE else {
                    throw ObservationStoreError.statement(lastMessage)
                }
                return
            }
            let statement = try prepare("""
            INSERT OR REPLACE INTO outbound_candidate_judgments
                (candidate_id, candidate_at, application, destination, verdict, note, judged_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """)
            defer { sqlite3_finalize(statement) }
            bindText(statement, 1, candidate.id)
            sqlite3_bind_double(statement, 2, candidate.at.timeIntervalSince1970)
            if let application = candidate.application { bindText(statement, 3, application) } else { sqlite3_bind_null(statement, 3) }
            if let destination = candidate.destination { bindText(statement, 4, destination) } else { sqlite3_bind_null(statement, 4) }
            bindText(statement, 5, verdict.rawValue)
            bindText(statement, 6, String(note.prefix(Self.judgmentNoteLimit)))
            sqlite3_bind_double(statement, 7, now.timeIntervalSince1970)
            guard sqlite3_step(statement) == SQLITE_DONE else {
                throw ObservationStoreError.statement(lastMessage)
            }
        }
    }

    /// The newest answer given to any candidate of this app and destination,
    /// for a notice to mention. Never used to hold a notice back: an app the
    /// person trusts is exactly what a careful sender would use (P3-193).
    public func latestOutboundCandidateAnswer(
        application: String, destination: String
    ) throws -> OutboundCandidateJudgment? {
        try lock.withLock {
            let statement = try prepare("""
            SELECT candidate_id, candidate_at, verdict, judged_at FROM outbound_candidate_judgments
            WHERE application = ? AND destination = ?
            ORDER BY judged_at DESC LIMIT 1
            """)
            defer { sqlite3_finalize(statement) }
            bindText(statement, 1, application)
            bindText(statement, 2, destination)
            guard sqlite3_step(statement) == SQLITE_ROW, let id = text(statement, 0),
                  let verdict = text(statement, 2).flatMap(OutboundCandidateVerdict.init(rawValue:))
            else { return nil }
            // The note stays behind: this is read for a notification, which
            // can show on a locked screen.
            return OutboundCandidateJudgment(
                candidateID: id,
                candidateAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 1)),
                verdict: verdict,
                judgedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 3))
            )
        }
    }

    /// The apps and destinations that sent the most in a window, keyed as the
    /// baseline keys them, with that window's whole total beside them.
    public func outboundWindowPairs(
        windowStart: Date, windowLength: TimeInterval = 900, limit: Int = 10
    ) throws -> (pairs: [OutboundPair], windowBytesOut: UInt64) {
        try lock.withLock {
            let statement = try prepare("""
            SELECT remote_address, NULLIF(remote_hostname, ''), bundle_id, process_name,
                   COALESCE(SUM(bytes_out), 0)
            FROM observations
            WHERE last_observed_at >= ? AND last_observed_at < ?
            GROUP BY remote_address, NULLIF(remote_hostname, ''), bundle_id, process_name
            """)
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(statement, 1, windowStart.timeIntervalSince1970)
            sqlite3_bind_double(statement, 2, windowStart.timeIntervalSince1970 + windowLength)
            struct Key: Hashable { let application: String; let destination: String }
            var sums: [Key: UInt64] = [:]
            var total: UInt64 = 0
            while sqlite3_step(statement) == SQLITE_ROW {
                let address = text(statement, 0) ?? ""
                guard !NonPublicAddress.isExcludedFromOutboundAnomaly(address) else { continue }
                let sent = UInt64(max(0, sqlite3_column_int64(statement, 4)))
                let key = Key(
                    application: OutboundBaselineKeys.application(
                        bundleID: text(statement, 2), processName: text(statement, 3)
                    ),
                    destination: OutboundBaselineKeys.destination(hostname: text(statement, 1), address: address)
                )
                sums[key, default: 0] &+= sent
                total &+= sent
            }
            let pairs = sums.filter { $0.value > 0 }
                .map { OutboundPair(application: $0.key.application, destination: $0.key.destination, bytesOut: $0.value) }
                .sorted {
                    if $0.bytesOut != $1.bytesOut { return $0.bytesOut > $1.bytesOut }
                    return ($0.application, $0.destination) < ($1.application, $1.destination)
                }
            return (Array(pairs.prefix(max(1, limit))), total)
        }
    }

    public func removeAllOutboundCandidateJudgments() throws {
        try lock.withLock { try execute("DELETE FROM outbound_candidate_judgments") }
    }

    /// A note is a reminder, not a document.
    public static let judgmentNoteLimit = 500

    /// The connections behind a candidate, from the raw history.
    ///
    /// Read an hour at a time, as the baseline is written, so a week of a
    /// busy Mac does not hold the lock against the collector. Grouped and
    /// keyed exactly as the baseline groups them, so what is shown adds up to
    /// what was judged -- as far as the raw history still reaches.
    public func outboundCandidateEvidence(
        for candidate: OutboundCandidate, limit: Int = OutboundCandidateEvidence.flowLimit
    ) throws -> OutboundCandidateEvidence {
        var window = OutboundCandidateRules.evidenceWindow(for: candidate)
        // Not past what the baseline has read: the candidate was judged on
        // those hours, and the rest of today has not happened yet. Taking the
        // whole of today, a candidate listed at lunchtime read as 17%
        // monitored and "more may have been sent" (2026-11-28).
        if let through = try lock.withLock({
            try scalarDouble("SELECT captured_through FROM baseline_state WHERE id = 1")
        }), through > window.start.timeIntervalSince1970, through < window.end.timeIntervalSince1970 {
            window = DateInterval(start: window.start, end: Date(timeIntervalSince1970: through))
        }
        let start = window.start.timeIntervalSince1970
        let end = window.end.timeIntervalSince1970
        struct Key: Hashable { let application: String; let hostname: String?; let address: String }
        var flows: [Key: OutboundCandidateEvidence.Flow] = [:]
        var external: [String: Bool] = [:]
        var hour = start
        // Only the hours a send at an unusual hour was counted in, and only
        // the connections that also began in one.
        let unusual = candidate.unusualHours.map {
            (hours: Set($0.hours.map(\.timeIntervalSince1970)), began: Set($0.began.map(\.timeIntervalSince1970)))
        }
        // Asked for here rather than sorted out below: grouping every
        // application's rows took most of the time (0.7 s for a new pair's
        // week, 0.1 s this way). No index by application for it, because
        // that would be written to for every connection.
        let application = candidate.application.flatMap {
            $0 == OutboundBaselineKeys.unknownApplication ? nil : $0
        }
        // What Swift's `.whitespaces` takes off that SQLite's TRIM alone
        // would not.
        let blanks = "' ' || char(9, 160, 12288)"
        while hour < end {
            let next = min(end, hour + 3600)
            if let unusual, !unusual.hours.contains(hour) {
                hour = next
                continue
            }
            try lock.withLock {
                let statement = try prepare("""
                SELECT remote_address, NULLIF(remote_hostname, ''), bundle_id, process_name,
                       COUNT(*), COALESCE(SUM(bytes_out), 0),
                       MIN(first_observed_at), MAX(last_observed_at),
                       CAST(first_observed_at / 3600 AS INTEGER) * 3600.0,
                       GROUP_CONCAT(DISTINCT COALESCE(remote_hostname_source, 'unknown'))
                FROM observations
                WHERE last_observed_at >= ? AND last_observed_at < ?
                \(application == nil ? "" : "AND (TRIM(bundle_id, \(blanks)) = ?3 OR TRIM(process_name, \(blanks)) = ?3)")
                GROUP BY 1, 2, 3, 4, 9
                """)
                defer { sqlite3_finalize(statement) }
                sqlite3_bind_double(statement, 1, hour)
                sqlite3_bind_double(statement, 2, next)
                if let application { bindText(statement, 3, application) }
                while sqlite3_step(statement) == SQLITE_ROW {
                    let address = text(statement, 0) ?? ""
                    let isExternal = external[address] ?? {
                        let value = !NonPublicAddress.isExcludedFromOutboundAnomaly(address)
                        external[address] = value
                        return value
                    }()
                    guard isExternal else { continue }
                    let hostname = text(statement, 1)
                    let application = OutboundBaselineKeys.application(
                        bundleID: text(statement, 2), processName: text(statement, 3)
                    )
                    if let unusual {
                        // Every destination: the one named is only the largest.
                        guard application == candidate.application,
                              unusual.began.contains(sqlite3_column_double(statement, 8)) else { continue }
                    } else if let wanted = candidate.application, let destination = candidate.destination {
                        guard application == wanted,
                              OutboundBaselineKeys.destination(hostname: hostname, address: address) == destination
                        else { continue }
                    }
                    let sent = UInt64(max(0, sqlite3_column_int64(statement, 5)))
                    let connections = Int(sqlite3_column_int64(statement, 4))
                    let first = Date(timeIntervalSince1970: sqlite3_column_double(statement, 6))
                    let last = Date(timeIntervalSince1970: sqlite3_column_double(statement, 7))
                    let key = Key(application: application, hostname: hostname, address: address)
                    let sources = hostname == nil ? [] : Set((text(statement, 9) ?? "").split(separator: ",")
                        .map { HostnameSource(rawValue: String($0)) ?? .unknown })
                    if var flow = flows[key] {
                        flow.bytesOut &+= sent
                        flow.connections += connections
                        flow.firstAt = min(flow.firstAt, first)
                        flow.lastAt = max(flow.lastAt, last)
                        flow.hostnameSources.formUnion(sources)
                        flows[key] = flow
                    } else {
                        flows[key] = .init(
                            application: application, hostname: hostname, address: address,
                            bytesOut: sent, connections: connections, firstAt: first, lastAt: last,
                            hostnameSources: sources
                        )
                    }
                }
            }
            hour = next
        }
        return try lock.withLock {
            let statement = try prepare("""
            SELECT COALESCE(SUM(monitored_seconds), 0), COALESCE(SUM(observations), 0),
                   COALESCE(SUM(observations_with_bytes), 0)
            FROM baseline_hours WHERE hour_start >= ? AND hour_start < ?
            \(unusual.map { "AND hour_start IN (\($0.hours.map { String($0) }.joined(separator: ",")))" } ?? "")
            """)
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_double(statement, 1, start)
            sqlite3_bind_double(statement, 2, end)
            var monitored = 0, observations = 0, withBytes = 0
            if sqlite3_step(statement) == SQLITE_ROW {
                monitored = Int(sqlite3_column_int64(statement, 0))
                observations = Int(sqlite3_column_int64(statement, 1))
                withBytes = Int(sqlite3_column_int64(statement, 2))
            }
            let oldestRaw = try scalarDouble("SELECT MIN(last_observed_at) FROM observations")
            let sorted = flows.values.sorted { ($0.bytesOut, $1.id) > ($1.bytesOut, $0.id) }
            return OutboundCandidateEvidence(
                window: window,
                flows: Array(sorted.prefix(max(0, limit))),
                flowTotal: sorted.count,
                bytesOut: sorted.reduce(0) { $0 &+ $1.bytesOut },
                monitoredSeconds: min(monitored, Int(window.duration)),
                byteShare: observations == 0 ? nil : Double(withBytes) / Double(observations),
                rawHistoryIsPartial: oldestRaw.map { $0 > start } ?? true,
                rawHistoryFrom: oldestRaw.map(Date.init(timeIntervalSince1970:)),
                countedSeconds: unusual.map { Double($0.hours.count) * 3_600 }
            )
        }
    }

    /// Everything the page of one candidate shows (P3-218).
    public func outboundCandidateDetail(
        for candidate: OutboundCandidate, now: Date = Date(), calendar: Calendar = .current
    ) throws -> OutboundCandidateDetail {
        let evidence = try outboundCandidateEvidence(for: candidate)
        return try lock.withLock {
            let from = (now.timeIntervalSince1970 / 86_400).rounded(.down) * 86_400
                - Double(OutboundCandidateDetail.dayCount - 1) * 86_400
            var days: [OutboundCandidateDetail.Day] = []
            var hours: [OutboundCandidateDetail.HourOfDay] = []
            if candidate.kind == .unusualHour {
                var seen: Set<Double> = []
                let statement = try prepare(
                    "SELECT hour_start, began_hour FROM baseline_app_hours WHERE application = ?1"
                )
                defer { sqlite3_finalize(statement) }
                bindText(statement, 1, candidate.application ?? "")
                while sqlite3_step(statement) == SQLITE_ROW {
                    seen.insert(sqlite3_column_double(statement, 0))
                    seen.insert(sqlite3_column_double(statement, 1))
                }
                hours = OutboundCandidateDetail.hours(seen: seen, candidate: candidate, calendar: calendar)
            } else {
                var monitored: Set<Double> = [], whole: [Double: UInt64] = [:], sent: [Double: UInt64] = [:]
                let all = try prepare("""
                SELECT CAST(hour_start / 86400 AS INTEGER) * 86400.0, SUM(monitored_seconds), SUM(bytes_out)
                FROM baseline_hours WHERE hour_start >= ?1 GROUP BY 1
                """)
                defer { sqlite3_finalize(all) }
                sqlite3_bind_double(all, 1, from)
                while sqlite3_step(all) == SQLITE_ROW {
                    let day = sqlite3_column_double(all, 0)
                    guard sqlite3_column_int64(all, 1) > 0 else { continue }
                    monitored.insert(day)
                    whole[day] = UInt64(max(0, sqlite3_column_int64(all, 2)))
                }
                if candidate.kind == .machine {
                    sent = whole
                } else {
                    let pair = try prepare("""
                    SELECT day, bytes_out FROM baseline_pair_days
                    WHERE day >= ?1 AND application = ?2 AND destination = ?3
                    """)
                    defer { sqlite3_finalize(pair) }
                    sqlite3_bind_double(pair, 1, from)
                    bindText(pair, 2, candidate.application ?? "")
                    bindText(pair, 3, candidate.destination ?? "")
                    while sqlite3_step(pair) == SQLITE_ROW {
                        sent[sqlite3_column_double(pair, 0)] = UInt64(max(0, sqlite3_column_int64(pair, 1)))
                    }
                }
                days = OutboundCandidateDetail.days(
                    sent: sent, monitored: monitored, counted: OutboundCandidateRules.evidenceWindow(for: candidate), now: now
                )
            }

            // A send at unusual hours names only its largest destination, so
            // the application alone says it is the same question.
            let kind = OutboundCandidate.Kind.unusualHour.rawValue + "|%"
            let statement = try prepare(candidate.kind == .unusualHour ? """
            SELECT candidate_id, candidate_at, verdict, note FROM outbound_candidate_judgments
            WHERE application IS ?1 AND candidate_id LIKE ?2 AND candidate_id <> ?4
            ORDER BY candidate_at DESC, candidate_id
            """ : """
            SELECT candidate_id, candidate_at, verdict, note FROM outbound_candidate_judgments
            WHERE application IS ?1 AND destination IS ?3 AND candidate_id NOT LIKE ?2 AND candidate_id <> ?4
            ORDER BY candidate_at DESC, candidate_id
            """)
            defer { sqlite3_finalize(statement) }
            if let application = candidate.application { bindText(statement, 1, application) }
            bindText(statement, 2, kind)
            if candidate.kind != .unusualHour, let destination = candidate.destination { bindText(statement, 3, destination) }
            bindText(statement, 4, candidate.id)
            var answers: [OutboundCandidateDetail.Answer] = []
            while sqlite3_step(statement) == SQLITE_ROW {
                guard let id = text(statement, 0),
                      let verdict = text(statement, 2).flatMap(OutboundCandidateVerdict.init(rawValue:)) else { continue }
                answers.append(.init(
                    candidateID: id, candidateAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 1)),
                    verdict: verdict, note: text(statement, 3) ?? ""
                ))
            }
            return OutboundCandidateDetail(evidence: evidence, days: days, hours: hours, previousAnswers: answers)
        }
    }

    private static func floorHour(_ seconds: Double) -> Double {
        (seconds / 3600).rounded(.down) * 3600
    }

    // MARK: - Retention

    /// SQLite's own default, which this store runs with otherwise.
    private static let ordinaryCacheKiB = 2_000
    /// How much memory a fold may use while it runs.
    ///
    /// Flow ids are random, so deleting the oldest rows touches pages all over
    /// their index. When those pages do not fit in memory, SQLite writes them
    /// out and reads them back over and over inside one transaction. macOS
    /// recorded the agent for writing 2.1 GB in 14 seconds that way just after
    /// it started (2026-12-16).
    ///
    /// Measured on a copy of a real 489 MB history, folding eight days: a
    /// SQLite that keeps to its 2 MB default wrote 3.4 GB, and 0.33 GB with
    /// 128 MB. The one in macOS 27 keeps more than it is told to, and went
    /// from 278 MB of pages written to 164 MB.
    private static let maintenanceCacheKiB = 131_072

    /// Folds raw rows older than the raw window into hourly totals, then drops
    /// everything past the retention period.
    ///
    /// Returns the number of raw rows folded, so the caller can tell "nothing
    /// to do" from "did not run".
    @discardableResult
    public func compact(now: Date = Date()) throws -> Int {
        try lock.withLock {
            let rawCutoff = now.addingTimeInterval(-Double(retention.rawDays) * 86_400)
            let retentionCutoff = now.addingTimeInterval(-Double(retention.retentionDays) * 86_400)
            // `cache_size` is the most this connection may hold, not a
            // reservation, and it is given back as soon as the fold is done.
            try? execute("PRAGMA cache_size=-\(Self.maintenanceCacheKiB)")
            defer {
                try? execute("PRAGMA cache_size=-\(Self.ordinaryCacheKiB)")
                try? execute("PRAGMA shrink_memory")
            }
            try execute("BEGIN IMMEDIATE")
            do {
                let folded = try scalar(
                    "SELECT COUNT(*) FROM observations WHERE last_observed_at < ?",
                    bindDouble: rawCutoff.timeIntervalSince1970
                ) ?? 0
                // Summing into an existing row keeps repeated runs idempotent
                // in effect: an hour folded twice accumulates the right totals
                // because the raw rows are deleted in the same transaction.
                try execute("""
                INSERT INTO hourly_rollup (
                    hour_start, process_name, bundle_id, remote_address,
                    session_count, bytes_in, bytes_out
                )
                SELECT CAST(last_observed_at / 3600 AS INTEGER) * 3600.0,
                       process_name, bundle_id, remote_address,
                       COUNT(*), SUM(COALESCE(bytes_in, 0)), SUM(COALESCE(bytes_out, 0))
                FROM observations
                WHERE last_observed_at < \(rawCutoff.timeIntervalSince1970)
                GROUP BY 1, process_name, bundle_id, remote_address
                ON CONFLICT(hour_start, process_name, bundle_id, remote_address) DO UPDATE SET
                    session_count = session_count + excluded.session_count,
                    bytes_in = bytes_in + excluded.bytes_in,
                    bytes_out = bytes_out + excluded.bytes_out
                """)
                try execute(
                    "DELETE FROM observations WHERE last_observed_at < "
                    + "\(rawCutoff.timeIntervalSince1970)"
                )
                // Retention has to reach everything, not just this one table:
                // `chart_hourly` was never pruned here, and grew by a measured
                // 1.5 MB a day for as long as the agent ran.
                try deleteHistoryLocked(before: retentionCutoff.timeIntervalSince1970)
                try pruneBaselineLocked(cutoff: retentionCutoff.timeIntervalSince1970, now: now)
                try execute("COMMIT")
                return folded
            } catch {
                try? execute("ROLLBACK")
                throw error
            }
        }
    }

    /// How much of the file has to be free before rewriting it is worth doing.
    ///
    /// Deleting rows does not make the file smaller: SQLite keeps the pages on
    /// a free list and reuses them. On a real Mac that had reached 30% free --
    /// 93 MB of a 311.5 MB file -- and it had been that way for weeks, because
    /// nothing ever vacuumed. The user sees a file that does not shrink after
    /// their data has been deleted, which is the same complaint the Windows
    /// agent had at 13.3% (P3-158).
    ///
    /// Twenty percent, matching the Windows threshold, so the two behave the
    /// same on the same product.
    static let minimumFreeFractionToReclaim = 0.20

    /// Rewrites the database if enough of it is empty, and reports what it
    /// freed.
    ///
    /// Outside `compact`'s transaction, because `VACUUM` cannot run inside
    /// one. It is a separate call rather than a tail of `compact` so the
    /// caller decides when the file may be rewritten.
    ///
    /// Returns the bytes given back, or 0 when it decided not to run.
    @discardableResult
    public func reclaimFreeSpace() throws -> Int64 {
        try lock.withLock {
            let pageSize = try scalar("PRAGMA page_size") ?? 0
            let pageCount = try scalar("PRAGMA page_count") ?? 0
            let freeCount = try scalar("PRAGMA freelist_count") ?? 0
            guard pageSize > 0, pageCount > 0 else { return 0 }
            guard Double(freeCount) / Double(pageCount) >= Self.minimumFreeFractionToReclaim
            else { return 0 }

            // A vacuum writes a second copy of the database and swaps it in,
            // so the moment the file is about to shrink is the moment it needs
            // the most room. Refusing here leaves a file that is larger than
            // it needs to be, which is much better than filling the disk of a
            // Mac that is already short of space.
            let inUse = Int64(pageCount - freeCount) * Int64(pageSize)
            guard Self.hasRoomToRewrite(inUse, near: fileURL) else { return 0 }

            // Checkpointed on both sides, because in WAL mode the pages a
            // vacuum rewrites land in the -wal file and the database file is
            // untouched until a checkpoint moves them. Without this the file
            // is the same size afterwards and the work looks like it did
            // nothing -- which is what the first version of this measured.
            try? execute("PRAGMA wal_checkpoint(TRUNCATE)")
            let before = Self.fileSize(of: fileURL)
            try execute("VACUUM")
            try? execute("PRAGMA wal_checkpoint(TRUNCATE)")
            let after = Self.fileSize(of: fileURL)
            return max(0, before - after)
        }
    }

    private static func fileSize(of url: URL) -> Int64 {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attributes?[.size] as? NSNumber)?.int64Value ?? 0
    }

    /// Whether the volume can hold the copy a vacuum makes, with room left
    /// over. Unknown free space is treated as enough: the vacuum will fail on
    /// its own if it is not, and refusing on a value we could not read would
    /// stop this running at all on a volume that does not report it.
    private static func hasRoomToRewrite(_ inUse: Int64, near url: URL) -> Bool {
        guard let available = try? url.resourceValues(
            forKeys: [.volumeAvailableCapacityForImportantUsageKey]
        ).volumeAvailableCapacityForImportantUsage else { return true }
        return available > inUse + inUse / 10
    }

    /// Every table that carries observation history, in one place.
    ///
    /// `observations` and `hourly_rollup` used to be the whole list here, and
    /// `chart_hourly` was not on it. Measured on a real store: "delete history
    /// before this date" left 62,142 chart rows behind, 38,780 of them still
    /// carrying the destination host name, and the charts could redraw the
    /// exact hours the user had deleted. Anything derived from observations
    /// and bounded by time belongs in this function, so that the next table
    /// added to the schema is not silently left behind in the same way.
    private func deleteHistoryLocked(before seconds: Double) throws {
        try execute("DELETE FROM hourly_rollup WHERE hour_start < \(seconds)")
        try execute("DELETE FROM chart_hourly WHERE hour_start < \(seconds)")
        try execute("DELETE FROM traffic_hourly WHERE hour_start < \(seconds)")
        try execute("DELETE FROM outbound_traffic_windows WHERE window_start < \(seconds)")
        try execute(
            "DELETE FROM pending_destination_country WHERE last_observed_at < \(seconds)"
        )
        // A session that spans the cutoff is trimmed, not dropped: the part
        // after the cutoff is still a period this Mac was being watched, and
        // dropping it would report those minutes as unobserved.
        try execute(
            "DELETE FROM coverage_sessions WHERE ended_at IS NOT NULL AND ended_at < \(seconds)"
        )
        try execute(
            "UPDATE coverage_sessions SET started_at = \(seconds) WHERE started_at < \(seconds)"
        )
        try execute(
            "DELETE FROM sleep_periods WHERE ended_at IS NOT NULL AND ended_at < \(seconds)"
        )
        try execute(
            "UPDATE sleep_periods SET started_at = \(seconds) WHERE started_at < \(seconds)"
        )
    }

    /// The hour containing the cutoff is deleted whole, because part of it is
    /// data the user asked to remove. What survived of that hour is still
    /// theirs, so fold it again from the rows that remain -- otherwise the
    /// chart, which reads this table for every hour below the watermark, would
    /// show an empty hour where observations still exist.
    private func refoldBoundaryHourLocked(cutoff seconds: Double) throws {
        let boundaryHour = (seconds / 3600).rounded(.down) * 3600
        guard boundaryHour < seconds else { return }
        // At or above the watermark the hour has not been folded yet, and the
        // next fold would add its totals to whatever this wrote.
        let watermark = try scalarDouble("SELECT folded_through FROM chart_hourly_state") ?? 0
        guard boundaryHour < watermark else { return }
        try execute("""
        INSERT INTO chart_hourly (
            hour_start, process_name, remote_address, remote_hostname,
            session_count, bytes, unknown_bytes
        )
        SELECT \(boundaryHour), process_name, remote_address,
               COALESCE(NULLIF(remote_hostname, ''), ''),
               COUNT(*),
               SUM(COALESCE(bytes_in, 0) + COALESCE(bytes_out, 0)),
               SUM(CASE WHEN bytes_in IS NULL AND bytes_out IS NULL THEN 1 ELSE 0 END)
        FROM observations
        WHERE last_observed_at >= \(seconds)
          AND last_observed_at < \(boundaryHour + 3600)
        GROUP BY process_name, remote_address, 4
        """)
    }

    /// The country list is an all-time accumulator, so a cutoff cannot trim it:
    /// a row's first visit and its count come partly from hours that no longer
    /// exist. Rebuilding it from what remains is exact, and it is the only
    /// option that neither keeps a deleted fact nor invents a replacement.
    private func rebuildCountryVisitsLocked(now: Date) throws {
        try execute("DELETE FROM country_visit_summary")
        try execute(
            "UPDATE country_visit_state SET retained_history_backfilled_at = NULL WHERE id = 1"
        )
        pendingCountryUpdates.removeAll(keepingCapacity: true)
        knownVisitedCountries.removeAll()
        // Without geo data there is nothing to rebuild from; the flag stays
        // clear, so the next scheduled backfill does it once geo arrives.
        _ = try backfillCountryVisitsLocked(now: now)
    }

    /// The raw rows a deletion with this cutoff would remove.
    ///
    /// Exists so that "save a copy before deleting" can offer a copy of
    /// exactly what is about to go, rather than of whatever period a chart
    /// happened to be showing. `nil` means the whole store, which is what the
    /// delete-everything button removes.
    ///
    /// Raw rows only: hours already reduced to totals have no individual
    /// records left to write, and the caller has to say so rather than hand
    /// over a file that looks complete.
    public func observations(before cutoff: Date?, limit: Int = Int.max) throws
        -> [ConnectionObservation] {
        guard let cutoff else { return try observations(since: nil, limit: limit) }
        return try observations(since: nil, limit: limit)
            .filter { $0.lastObservedAt < cutoff }
    }

    /// "Delete history before this date", which the JSON Lines journal could
    /// not do -- it could only delete everything.
    @discardableResult
    public func removeObservations(before cutoff: Date) throws -> Int {
        try lock.withLock {
            // Deleted history must not linger in a cached list.
            dailyChangeCache = nil
            let seconds = cutoff.timeIntervalSince1970
            let removed = try scalar(
                "SELECT COUNT(*) FROM observations WHERE last_observed_at < ?",
                bindDouble: seconds
            ) ?? 0
            // One transaction: a deletion that stops half way through is the
            // failure this whole function exists to prevent.
            try execute("BEGIN IMMEDIATE")
            do {
                try execute("DELETE FROM observations WHERE last_observed_at < \(seconds)")
                try deleteHistoryLocked(before: seconds)
                try deleteBaselineLocked(before: seconds)
                try refoldBoundaryHourLocked(cutoff: seconds)
                try execute("COMMIT")
            } catch {
                try? execute("ROLLBACK")
                throw error
            }
            try rebuildCountryVisitsLocked(now: Date())
            return removed
        }
    }

    @discardableResult
    public func removeAll() throws -> Int {
        try lock.withLock {
            // Deleted history must not linger in a cached list.
            dailyChangeCache = nil
            let removed = try scalar("SELECT COUNT(*) FROM observations") ?? 0
            try execute("DELETE FROM observations")
            try execute("DELETE FROM hourly_rollup")
            try execute("DELETE FROM chart_hourly")
            try execute("DELETE FROM chart_hourly_state")
            try execute("DELETE FROM traffic_hourly")
            try execute("DELETE FROM outbound_traffic_windows")
            try deleteBaselineLocked(before: nil)
            try execute("DELETE FROM country_visit_summary")
            try execute("DELETE FROM pending_destination_country")
            try execute("DELETE FROM country_visit_state")
            knownVisitedCountries.removeAll()
            pendingCountryUpdates.removeAll()
            countryByAddressCache.removeAll()
            unresolvedCountryAddresses.removeAll()
            try execute("VACUUM")
            return removed
        }
    }

    // MARK: - Period-independent country history

    private func loadVisitedCountryCodes() throws -> Set<String> {
        let statement = try prepare("SELECT country_code FROM country_visit_summary")
        defer { sqlite3_finalize(statement) }
        var result: Set<String> = []
        while sqlite3_step(statement) == SQLITE_ROW {
            if let code = text(statement, 0) { result.insert(code) }
        }
        return result
    }

    private func recordCountryVisitsLocked(
        _ observations: [ConnectionObservation], now: Date
    ) throws {
        var byAddress: [String: CountryVisitAccumulator] = [:]
        for observation in observations {
            let item = CountryVisitAccumulator(
                firstObservedAt: observation.firstObservedAt,
                lastObservedAt: observation.lastObservedAt,
                lastSiteName: observation.remoteHostname ?? "",
                lastProcessName: observation.processName,
                connectionCount: 1
            )
            if var current = byAddress[observation.remoteAddress] {
                current.merge(item)
                byAddress[observation.remoteAddress] = current
            } else {
                byAddress[observation.remoteAddress] = item
            }
        }

        let countryCodes = try countryCodesForAddressesLocked(Array(byAddress.keys))
        var byCountry: [String: CountryVisitAccumulator] = [:]
        var unresolved: [String: CountryVisitAccumulator] = [:]
        for (address, item) in byAddress {
            guard let code = countryCodes[address] else {
                unresolved[address] = item
                continue
            }
            if var current = byCountry[code] {
                current.merge(item)
                byCountry[code] = current
            } else {
                byCountry[code] = item
            }
        }

        if !unresolved.isEmpty { try upsertPendingDestinationsLocked(unresolved) }

        var immediate: [String: CountryVisitAccumulator] = [:]
        for (code, item) in byCountry {
            if !knownVisitedCountries.contains(code) {
                immediate[code] = item
            } else if var current = pendingCountryUpdates[code] {
                current.merge(item)
                pendingCountryUpdates[code] = current
            } else {
                pendingCountryUpdates[code] = item
            }
        }
        if !immediate.isEmpty {
            try upsertCountryRowsLocked(immediate)
            knownVisitedCountries.formUnion(immediate.keys)
        }

        if now.timeIntervalSince(lastCountrySummaryFlush) >= countrySummaryFlushInterval {
            try flushCountryUpdatesLocked(now: now)
        }
    }

    private func countryCodesForAddressesLocked(_ addresses: [String]) throws -> [String: String] {
        if countryByAddressCache.count + unresolvedCountryAddresses.count > 4_096 {
            countryByAddressCache.removeAll(keepingCapacity: true)
            unresolvedCountryAddresses.removeAll(keepingCapacity: true)
        }
        var result: [String: String] = [:]
        var missing: [String] = []
        for address in Set(addresses) {
            if let code = countryByAddressCache[address] {
                result[address] = code
            } else if !unresolvedCountryAddresses.contains(address) {
                missing.append(address)
            }
        }

        for start in stride(from: 0, to: missing.count, by: 400) {
            let chunk = Array(missing[start..<min(start + 400, missing.count)])
            let placeholders = Array(repeating: "?", count: chunk.count).joined(separator: ",")
            let statement = try prepare("""
            SELECT ip, country_code FROM geo_locations
            WHERE country_code IS NOT NULL AND ip IN (\(placeholders))
            """)
            defer { sqlite3_finalize(statement) }
            for (index, address) in chunk.enumerated() {
                bindText(statement, Int32(index + 1), address)
            }
            var resolved: Set<String> = []
            while sqlite3_step(statement) == SQLITE_ROW {
                guard let address = text(statement, 0),
                      let rawCode = text(statement, 1) else { continue }
                let code = rawCode.uppercased()
                guard code.count == 2, code.allSatisfy({ $0.isASCII && $0.isLetter }) else { continue }
                resolved.insert(address)
                result[address] = code
                countryByAddressCache[address] = code
            }
            for address in chunk where !resolved.contains(address) {
                unresolvedCountryAddresses.insert(address)
            }
        }
        return result
    }

    private func upsertCountryRowsLocked(_ rows: [String: CountryVisitAccumulator]) throws {
        guard !rows.isEmpty else { return }
        let statement = try prepare("""
        INSERT INTO country_visit_summary (
            country_code, first_observed_at, last_observed_at,
            last_site_name, last_process_name, connection_count
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(country_code) DO UPDATE SET
            first_observed_at = min(first_observed_at, excluded.first_observed_at),
            last_site_name = CASE
                WHEN excluded.last_observed_at >= last_observed_at
                 AND excluded.last_site_name <> '' THEN excluded.last_site_name
                ELSE last_site_name END,
            last_process_name = CASE
                WHEN excluded.last_observed_at >= last_observed_at
                THEN excluded.last_process_name ELSE last_process_name END,
            last_observed_at = max(last_observed_at, excluded.last_observed_at),
            connection_count = connection_count + excluded.connection_count
        """)
        defer { sqlite3_finalize(statement) }
        for (code, item) in rows {
            sqlite3_reset(statement)
            sqlite3_clear_bindings(statement)
            bindText(statement, 1, code)
            sqlite3_bind_double(statement, 2, item.firstObservedAt.timeIntervalSince1970)
            sqlite3_bind_double(statement, 3, item.lastObservedAt.timeIntervalSince1970)
            bindText(statement, 4, item.lastSiteName)
            bindText(statement, 5, item.lastProcessName)
            sqlite3_bind_int64(statement, 6, Int64(item.connectionCount))
            guard sqlite3_step(statement) == SQLITE_DONE else {
                throw ObservationStoreError.statement(lastMessage)
            }
        }
    }

    private func flushCountryUpdatesLocked(now: Date = Date()) throws {
        if !pendingCountryUpdates.isEmpty {
            try upsertCountryRowsLocked(pendingCountryUpdates)
            pendingCountryUpdates.removeAll(keepingCapacity: true)
        }
        lastCountrySummaryFlush = now
        let cutoff = now.addingTimeInterval(-90 * 86_400).timeIntervalSince1970
        try execute("DELETE FROM pending_destination_country WHERE last_observed_at < \(cutoff)")
        try execute("""
        DELETE FROM pending_destination_country
        WHERE remote_address IN (
            SELECT remote_address FROM pending_destination_country
            ORDER BY last_observed_at DESC LIMIT -1 OFFSET 50000
        )
        """)
    }

    private func upsertPendingDestinationsLocked(
        _ rows: [String: CountryVisitAccumulator]
    ) throws {
        // The queue exists to hold addresses waiting for an answer. A private,
        // loopback, link-local or multicast address is not waiting for one: no
        // service outside this network can place it, so queuing it only spends
        // the day's lookup budget on a question with no answer. Measured on one
        // Mac 2026-09-13: 400 of 500 requests gone minutes after install, on
        // the LAN and on six `fe80::` addresses.
        let rows = rows.filter { !NonPublicAddress.isNonPublic($0.key) }
        guard !rows.isEmpty else { return }
        let statement = try prepare("""
        INSERT INTO pending_destination_country (
            remote_address, last_site_name, last_process_name,
            first_observed_at, last_observed_at, connection_count
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(remote_address) DO UPDATE SET
            first_observed_at = min(first_observed_at, excluded.first_observed_at),
            last_site_name = CASE
                WHEN excluded.last_observed_at >= last_observed_at
                 AND excluded.last_site_name <> '' THEN excluded.last_site_name
                ELSE last_site_name END,
            last_process_name = CASE
                WHEN excluded.last_observed_at >= last_observed_at
                THEN excluded.last_process_name ELSE last_process_name END,
            last_observed_at = max(last_observed_at, excluded.last_observed_at),
            connection_count = connection_count + excluded.connection_count
        """)
        defer { sqlite3_finalize(statement) }
        for (address, item) in rows {
            sqlite3_reset(statement)
            sqlite3_clear_bindings(statement)
            bindText(statement, 1, address)
            bindText(statement, 2, item.lastSiteName)
            bindText(statement, 3, item.lastProcessName)
            sqlite3_bind_double(statement, 4, item.firstObservedAt.timeIntervalSince1970)
            sqlite3_bind_double(statement, 5, item.lastObservedAt.timeIntervalSince1970)
            sqlite3_bind_int64(statement, 6, Int64(item.connectionCount))
            guard sqlite3_step(statement) == SQLITE_DONE else {
                throw ObservationStoreError.statement(lastMessage)
            }
        }
    }

    private func backfillCountryVisitsLocked(now: Date) throws -> Bool {
        guard (try scalar("""
            SELECT COUNT(*) FROM country_visit_state
            WHERE id = 1 AND retained_history_backfilled_at IS NOT NULL
            """) ?? 0) == 0 else { return false }
        guard (try scalar("SELECT COUNT(*) FROM geo_locations") ?? 0) > 0 else { return false }

        // `INSERT OR IGNORE` matters if collection starts while this utility
        // task is waiting for the store lock. A newly written country is more
        // current than the historical seed and must not have its count doubled.
        try execute("""
        WITH watermark AS (
            SELECT COALESCE((SELECT folded_through FROM chart_hourly_state WHERE id = 1), 0)
                   AS folded_through
        ), history AS (
            SELECT upper(g.country_code) AS country_code,
                   c.hour_start AS first_seen,
                   c.hour_start + 3599 AS last_seen,
                   c.remote_hostname AS site_name,
                   c.process_name AS process_name,
                   c.session_count AS connection_count
            FROM chart_hourly c
            JOIN geo_locations g ON g.ip = c.remote_address AND g.latitude IS NOT NULL
            CROSS JOIN watermark w
            WHERE g.country_code IS NOT NULL AND c.hour_start < w.folded_through
            UNION ALL
            SELECT upper(g.country_code), o.first_observed_at, o.last_observed_at,
                   COALESCE(o.remote_hostname, ''), o.process_name, 1
            FROM observations o
            JOIN geo_locations g ON g.ip = o.remote_address AND g.latitude IS NOT NULL
            CROSS JOIN watermark w
            WHERE g.country_code IS NOT NULL AND o.last_observed_at >= w.folded_through
        ), ranked AS (
            SELECT *, ROW_NUMBER() OVER (
                PARTITION BY country_code ORDER BY last_seen DESC
            ) AS recency
            FROM history
            WHERE length(country_code) = 2
        )
        INSERT OR IGNORE INTO country_visit_summary (
            country_code, first_observed_at, last_observed_at,
            last_site_name, last_process_name, connection_count
        )
        SELECT country_code, MIN(first_seen), MAX(last_seen),
               COALESCE(MAX(CASE WHEN recency = 1 THEN site_name END), ''),
               COALESCE(MAX(CASE WHEN recency = 1 THEN process_name END), ''),
               SUM(connection_count)
        FROM ranked
        GROUP BY country_code
        """)
        try execute("""
        INSERT INTO country_visit_state (id, retained_history_backfilled_at)
        VALUES (1, \(now.timeIntervalSince1970))
        ON CONFLICT(id) DO UPDATE SET
            retained_history_backfilled_at = excluded.retained_history_backfilled_at
        """)
        knownVisitedCountries = try loadVisitedCountryCodes()
        return true
    }

    private func resolvePendingCountriesLocked() throws {
        let statement = try prepare("""
        SELECT p.remote_address, p.last_site_name, p.last_process_name,
               p.first_observed_at, p.last_observed_at, p.connection_count,
               upper(g.country_code)
        FROM pending_destination_country p
        JOIN geo_locations g ON g.ip = p.remote_address
        WHERE g.country_code IS NOT NULL
        """)
        defer { sqlite3_finalize(statement) }
        var byCountry: [String: CountryVisitAccumulator] = [:]
        var resolvedAddresses: [String] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            guard let address = text(statement, 0), let code = text(statement, 6),
                  code.count == 2 else { continue }
            resolvedAddresses.append(address)
            let item = CountryVisitAccumulator(
                firstObservedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 3)),
                lastObservedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 4)),
                lastSiteName: text(statement, 1) ?? "",
                lastProcessName: text(statement, 2) ?? "",
                connectionCount: Int(sqlite3_column_int64(statement, 5))
            )
            if var current = byCountry[code] {
                current.merge(item)
                byCountry[code] = current
            } else {
                byCountry[code] = item
            }
        }
        try upsertCountryRowsLocked(byCountry)
        knownVisitedCountries.formUnion(byCountry.keys)
        guard !resolvedAddresses.isEmpty else { return }
        for start in stride(from: 0, to: resolvedAddresses.count, by: 400) {
            let chunk = Array(resolvedAddresses[start..<min(start + 400, resolvedAddresses.count)])
            let placeholders = Array(repeating: "?", count: chunk.count).joined(separator: ",")
            let deletion = try prepare(
                "DELETE FROM pending_destination_country WHERE remote_address IN (\(placeholders))"
            )
            for (index, address) in chunk.enumerated() {
                bindText(deletion, Int32(index + 1), address)
            }
            guard sqlite3_step(deletion) == SQLITE_DONE else {
                sqlite3_finalize(deletion)
                throw ObservationStoreError.statement(lastMessage)
            }
            sqlite3_finalize(deletion)
        }
    }

    // MARK: - SQLite plumbing

    private var lastMessage: String {
        handle.flatMap { sqlite3_errmsg($0) }.map { String(cString: $0) } ?? "unknown SQLite error"
    }

    private func insert(_ observations: [ConnectionObservation]) throws {
        let sql = """
        INSERT INTO observations (
            network_protocol, local_address, local_port, remote_address, remote_port,
            process_id, process_name, bundle_id, first_observed_at, last_observed_at,
            bytes_in, bytes_out, collector, confidence, remote_hostname, flow_id, flow_episode,
            remote_hostname_source
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(flow_id, flow_episode) WHERE flow_id IS NOT NULL DO UPDATE SET
            -- The local endpoint a flow was first recorded without, taken
            -- from a later report that has it; one already known is kept.
            -- Both columns decide on the old row, so they move together.
            local_address = CASE
                WHEN (observations.local_port = 0 OR observations.local_address IN ('0.0.0.0', '::', ''))
                     AND excluded.local_port <> 0 AND excluded.local_address NOT IN ('0.0.0.0', '::', '')
                THEN excluded.local_address ELSE observations.local_address END,
            local_port = CASE
                WHEN (observations.local_port = 0 OR observations.local_address IN ('0.0.0.0', '::', ''))
                     AND excluded.local_port <> 0 AND excluded.local_address NOT IN ('0.0.0.0', '::', '')
                THEN excluded.local_port ELSE observations.local_port END,
            process_name = excluded.process_name,
            bundle_id = coalesce(excluded.bundle_id, observations.bundle_id),
            first_observed_at = min(observations.first_observed_at, excluded.first_observed_at),
            last_observed_at = max(observations.last_observed_at, excluded.last_observed_at),
            bytes_in = coalesce(excluded.bytes_in, observations.bytes_in),
            bytes_out = coalesce(excluded.bytes_out, observations.bytes_out),
            collector = excluded.collector,
            confidence = excluded.confidence,
            remote_hostname = coalesce(excluded.remote_hostname, observations.remote_hostname),
            -- Goes with the name that is kept, as in `merging`.
            remote_hostname_source = CASE
                WHEN excluded.remote_hostname IS NULL THEN observations.remote_hostname_source
                WHEN excluded.remote_hostname IS observations.remote_hostname
                THEN coalesce(excluded.remote_hostname_source, observations.remote_hostname_source)
                ELSE excluded.remote_hostname_source END
        """
        let statement = try prepare(sql)
        defer { sqlite3_finalize(statement) }
        for observation in observations {
            sqlite3_reset(statement)
            sqlite3_clear_bindings(statement)
            bindText(statement, 1, observation.networkProtocol.rawValue)
            bindText(statement, 2, observation.localAddress)
            sqlite3_bind_int64(statement, 3, Int64(observation.localPort))
            bindText(statement, 4, observation.remoteAddress)
            sqlite3_bind_int64(statement, 5, Int64(observation.remotePort))
            sqlite3_bind_int64(statement, 6, Int64(observation.processID))
            bindText(statement, 7, observation.processName)
            bindOptionalText(statement, 8, observation.bundleID)
            sqlite3_bind_double(statement, 9, observation.firstObservedAt.timeIntervalSince1970)
            sqlite3_bind_double(statement, 10, observation.lastObservedAt.timeIntervalSince1970)
            bindOptionalInt(statement, 11, observation.bytesIn)
            bindOptionalInt(statement, 12, observation.bytesOut)
            bindText(statement, 13, observation.collector.rawValue)
            bindText(statement, 14, observation.confidence.rawValue)
            bindOptionalText(statement, 15, observation.remoteHostname)
            bindOptionalText(statement, 16, observation.flowID?.uuidString)
            if let episode = try flowEpisode(of: observation) {
                sqlite3_bind_double(statement, 17, episode)
            } else {
                sqlite3_bind_null(statement, 17)
            }
            bindOptionalText(statement, 18, observation.remoteHostnameSource?.rawValue)
            guard sqlite3_step(statement) == SQLITE_DONE else {
                throw ObservationStoreError.statement(lastMessage)
            }
        }
    }

    /// Which time the flow was open this report belongs to, as the row key.
    ///
    /// Normally the start the report carries: every report of one time a flow
    /// was open carries the start the extension recorded for it. A closing
    /// report the extension could not place -- it restarted while the flow was
    /// open, as it does on every update -- carries its own close time instead.
    /// It completes the latest time that flow opened and has not yet closed,
    /// as it did when the flow had a single row.
    private func flowEpisode(of observation: ConnectionObservation) throws -> Double? {
        guard let flowID = observation.flowID else { return nil }
        let start = observation.firstObservedAt.timeIntervalSince1970
        guard observation.startIsUnknown else { return start }
        // Two lookups, because each has its own index: the very start first,
        // then the latest open time.
        for sql in [Self.sameEpisodeSQL, Self.latestOpenEpisodeSQL] {
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            bindText(statement, 1, flowID.uuidString)
            sqlite3_bind_double(statement, 2, start)
            if sqlite3_step(statement) == SQLITE_ROW { return sqlite3_column_double(statement, 0) }
        }
        return start
    }

    static let sameEpisodeSQL = """
    SELECT flow_episode FROM observations WHERE flow_id = ?1 AND flow_episode = ?2
    """
    static let latestOpenEpisodeSQL = """
    SELECT flow_episode FROM observations
    WHERE flow_id = ?1 AND flow_episode < ?2 AND bytes_in IS NULL AND bytes_out IS NULL
    ORDER BY flow_episode DESC LIMIT 1
    """

    /// The same reports, with the name a flow was recorded under before the
    /// extension restarted.
    ///
    /// A name is only said in a connection's first message. When the extension
    /// restarts, as it does on every update, macOS hands it an open QUIC flow
    /// again as a new one, after that message: the flow got a second row
    /// showing an address instead of the name. On one Mac this was 88
    /// connections in two weeks (2026-12-29, P3-227).
    ///
    /// Nothing is guessed. It has to be the same flow id, program, destination
    /// and local port, still open in the records, within `nameCarryWindow`.
    /// A name the report has itself is kept.
    public func carryingNames(
        to observations: [ConnectionObservation]
    ) throws -> [ConnectionObservation] {
        guard observations.contains(where: { $0.flowID != nil && $0.remoteHostname == nil }) else {
            return observations
        }
        return try lock.withLock {
            let statement = try prepare(Self.openFlowNameSQL)
            defer { sqlite3_finalize(statement) }
            return observations.map { observation in
                guard let flowID = observation.flowID, observation.remoteHostname == nil else { return observation }
                sqlite3_reset(statement)
                bindText(statement, 1, flowID.uuidString)
                let start = observation.firstObservedAt.timeIntervalSince1970
                sqlite3_bind_double(statement, 2, start)
                sqlite3_bind_double(statement, 3, start - Self.nameCarryWindow)
                bindText(statement, 4, observation.networkProtocol.rawValue)
                bindText(statement, 5, observation.remoteAddress)
                sqlite3_bind_int64(statement, 6, Int64(observation.remotePort))
                sqlite3_bind_int64(statement, 7, Int64(observation.processID))
                sqlite3_bind_int64(statement, 8, Int64(observation.localPort))
                guard sqlite3_step(statement) == SQLITE_ROW, let name = text(statement, 0) else { return observation }
                return observation.named(name, source: text(statement, 1).flatMap(HostnameSource.init(rawValue:)))
            }
        }
    }

    static let nameCarryWindow: TimeInterval = 24 * 60 * 60
    /// Includes the row of this very time the flow was open, so its closing
    /// report carries the name to the Hub as well. The `+` keeps the planner
    /// on the index of open flows.
    static let openFlowNameSQL = """
    SELECT remote_hostname, remote_hostname_source FROM observations
    WHERE flow_id = ?1 AND bytes_in IS NULL AND bytes_out IS NULL
      AND +flow_episode <= ?2 AND +flow_episode >= ?3
      AND network_protocol = ?4 AND remote_address = ?5 AND remote_port = ?6 AND process_id = ?7
      AND (local_port = ?8 OR local_port = 0 OR ?8 = 0)
      AND remote_hostname <> ''
    ORDER BY +flow_episode DESC LIMIT 1
    """

    /// Country history counts connections, not opening/closing reports. Merge
    /// duplicate reports in this batch and exclude flows already present in
    /// SQLite before updating the period-independent country counters.
    private func newFlowObservationsForCountryHistory(
        _ observations: [ConnectionObservation]
    ) throws -> [ConnectionObservation] {
        var withoutFlowID: [ConnectionObservation] = []
        var byFlowID: [UUID: ConnectionObservation] = [:]
        for observation in observations {
            guard let flowID = observation.flowID else {
                withoutFlowID.append(observation)
                continue
            }
            byFlowID[flowID] = byFlowID[flowID].map { $0.merging(observation) } ?? observation
        }
        guard !byFlowID.isEmpty else { return withoutFlowID }
        let existing = try existingFlowIDs(byFlowID.mapValues { $0.firstObservedAt.timeIntervalSince1970 })
        withoutFlowID.append(contentsOf: byFlowID.compactMap { flowID, observation in
            existing.contains(flowID) ? nil : observation
        })
        return withoutFlowID
    }

    /// The flows, given with their starts, that the country counts already
    /// include: recorded with the same start, still open, or opened within
    /// `flowReuseWindow` before the newest of these. (Not the oldest: a flow
    /// closing after days would have days of records read for it.)
    ///
    /// The window stands in for "ever": macOS reuses a UDP socket's flow id,
    /// and a reused one is not another connection. On one Mac 105,854 were
    /// reused in two weeks, all but 885 of them within an hour. Looking for
    /// those few too would take an index by flow id, which costs a page
    /// written for nearly every connection.
    private func existingFlowIDs(_ starts: [UUID: Double]) throws -> Set<UUID> {
        guard let newest = starts.values.max() else { return [] }
        var result: Set<UUID> = []
        let recent = try prepare(Self.recentFlowIDsSQL)
        defer { sqlite3_finalize(recent) }
        sqlite3_bind_double(recent, 1, newest - Self.flowReuseWindow)
        var wanted: [String: UUID] = [:]
        for flowID in starts.keys { wanted[flowID.uuidString] = flowID }
        while sqlite3_step(recent) == SQLITE_ROW {
            if let value = text(recent, 0), let flowID = wanted[value] { result.insert(flowID) }
        }
        for sql in [Self.sameEpisodeSQL, Self.latestOpenEpisodeSQL] {
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            for (flowID, start) in starts where !result.contains(flowID) {
                sqlite3_reset(statement)
                bindText(statement, 1, flowID.uuidString)
                sqlite3_bind_double(statement, 2, start)
                if sqlite3_step(statement) == SQLITE_ROW { result.insert(flowID) }
            }
        }
        return result
    }

    static let flowReuseWindow: Double = 3600
    static let recentFlowIDsSQL = """
    SELECT flow_id FROM observations WHERE flow_id IS NOT NULL AND flow_episode >= ?1
    """

    private func importedLegacyCount(fingerprint: String) throws -> Int? {
        let statement = try prepare(
            "SELECT observation_count FROM legacy_imports WHERE fingerprint = ?"
        )
        defer { sqlite3_finalize(statement) }
        bindText(statement, 1, fingerprint)
        guard sqlite3_step(statement) == SQLITE_ROW else { return nil }
        return Int(sqlite3_column_int64(statement, 0))
    }

    private func execute(_ sql: String) throws {
        guard sqlite3_exec(handle, sql, nil, nil, nil) == SQLITE_OK else {
            throw ObservationStoreError.statement("\(lastMessage) — \(sql.prefix(120))")
        }
    }

    private func prepare(_ sql: String) throws -> OpaquePointer? {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &statement, nil) == SQLITE_OK else {
            throw ObservationStoreError.statement("\(lastMessage) — \(sql.prefix(120))")
        }
        return statement
    }

    /// Whether a column is already there.
    ///
    /// `user_version` says which migrations have run; it does not prove the
    /// schema matches. A database restored from elsewhere, or one whose
    /// version was set back, can hold a column a later migration is about to
    /// add -- and a plain `ALTER TABLE` then throws, `migrate()` fails, and
    /// the store will not open at all. Losing the whole history view because a
    /// column was already correct is the wrong trade.
    private func columnExists(table: String, column: String) throws -> Bool {
        let statement = try prepare("PRAGMA table_info(\(table))")
        defer { sqlite3_finalize(statement) }
        while sqlite3_step(statement) == SQLITE_ROW {
            if text(statement, 1) == column { return true }
        }
        return false
    }

    private func scalar(_ sql: String, bindDouble: Double? = nil) throws -> Int? {
        let statement = try prepare(sql)
        defer { sqlite3_finalize(statement) }
        if let bindDouble { sqlite3_bind_double(statement, 1, bindDouble) }
        guard sqlite3_step(statement) == SQLITE_ROW else { return nil }
        return Int(sqlite3_column_int64(statement, 0))
    }

    private func scalarDouble(_ sql: String) throws -> Double? {
        let statement = try prepare(sql)
        defer { sqlite3_finalize(statement) }
        guard sqlite3_step(statement) == SQLITE_ROW,
              sqlite3_column_type(statement, 0) != SQLITE_NULL else { return nil }
        return sqlite3_column_double(statement, 0)
    }

    private func bindText(_ statement: OpaquePointer?, _ index: Int32, _ value: String) {
        sqlite3_bind_text(statement, index, value, -1, SQLITE_TRANSIENT)
    }

    private func bindOptionalText(_ statement: OpaquePointer?, _ index: Int32, _ value: String?) {
        if let value {
            bindText(statement, index, value)
        } else {
            sqlite3_bind_null(statement, index)
        }
    }

    private func bindOptionalInt(_ statement: OpaquePointer?, _ index: Int32, _ value: UInt64?) {
        if let value {
            sqlite3_bind_int64(statement, index, Int64(clamping: value))
        } else {
            sqlite3_bind_null(statement, index)
        }
    }

    private func text(_ statement: OpaquePointer?, _ index: Int32) -> String? {
        sqlite3_column_text(statement, index).map { String(cString: $0) }
    }

    /// What `decodeObservation` reads, in its order. Named, not `*`: columns
    /// added by migrations need not be in the same order in every database.
    private static let observationColumns = """
    id, network_protocol, local_address, local_port, remote_address, remote_port, process_id, process_name, \
    bundle_id, first_observed_at, last_observed_at, bytes_in, bytes_out, collector, confidence, \
    remote_hostname, flow_id, remote_hostname_source
    """

    private func decodeObservation(_ statement: OpaquePointer?) -> ConnectionObservation {
        func optionalUInt(_ index: Int32) -> UInt64? {
            sqlite3_column_type(statement, index) == SQLITE_NULL
                ? nil
                : UInt64(max(0, sqlite3_column_int64(statement, index)))
        }
        return ConnectionObservation(
            networkProtocol: InternetProtocol(rawValue: text(statement, 1) ?? "tcp") ?? .tcp,
            localAddress: text(statement, 2) ?? "",
            localPort: UInt16(truncatingIfNeeded: sqlite3_column_int64(statement, 3)),
            remoteAddress: text(statement, 4) ?? "",
            remotePort: UInt16(truncatingIfNeeded: sqlite3_column_int64(statement, 5)),
            processID: Int32(truncatingIfNeeded: sqlite3_column_int64(statement, 6)),
            processName: text(statement, 7) ?? "",
            bundleID: text(statement, 8),
            firstObservedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 9)),
            lastObservedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 10)),
            bytesIn: optionalUInt(11),
            bytesOut: optionalUInt(12),
            collector: CollectorKind(rawValue: text(statement, 13) ?? "libproc") ?? .libproc,
            confidence: ObservationConfidence(rawValue: text(statement, 14) ?? "exact") ?? .exact,
            remoteHostname: text(statement, 15),
            remoteHostnameSource: text(statement, 17).flatMap(HostnameSource.init(rawValue:)),
            flowID: text(statement, 16).flatMap(UUID.init(uuidString:))
        )
    }
}
