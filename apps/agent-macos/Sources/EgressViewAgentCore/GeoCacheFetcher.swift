import Foundation

public enum GeoCacheFetchError: Error, Equatable {
    case insecureURL
    case httpStatus(Int)
    case malformedPayload
    case unsupportedSchemaVersion(Int)
    case transport(String)
}

public enum GeoCacheFetchResult: Equatable, Sendable {
    /// The Hub's cache changed and these are the current locations.
    /// `cursor` is where to continue from with `fetchChanges`; a Hub from
    /// before that existed sends none.
    case updated(entries: [GeoLocation], etag: String?, cursor: String?)
    /// The Hub replied that nothing has changed since the stored tag.
    case unchanged(cursor: String?)
}

/// What moved in the Hub's locations since this agent last asked.
public enum GeoChangesResult: Equatable, Sendable {
    /// `removed` are addresses the Hub can no longer place.
    case changed(entries: [GeoLocation], removed: [String], cursor: String)
    /// The Hub cannot continue from that cursor -- it restarted, or too much
    /// has moved since. The whole list has to be fetched once.
    case startOver
}

public protocol GeoCacheTransport: Sendable {
    func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionGeoCacheTransport: GeoCacheTransport {
    private let session: URLSession

    public init(timeout: TimeInterval = 120) {
        session = makeAgentEphemeralSession(timeout: timeout)
    }

    public func fetch(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse else {
            throw GeoCacheFetchError.transport("not an HTTP response")
        }
        return (data, response)
    }
}

/// Fetches destination locations from the Hub the agent is enrolled with.
///
/// The request carries no destinations. The whole cache comes back and the
/// matching happens locally, so the Hub never learns which addresses this agent
/// is interested in -- which for someone who has turned delivery off is exactly
/// what they chose not to send.
public struct GeoCacheFetcher: Sendable {
    public static let supportedSchemaVersions = [1]
    static let cursorHeader = "X-EgressView-Geo-Cursor"

    private let hubURL: URL
    private let token: String
    private let userAgent: String
    private let transport: any GeoCacheTransport

    public init(
        hubURL: URL,
        token: String,
        userAgent: String,
        transport: any GeoCacheTransport = URLSessionGeoCacheTransport()
    ) {
        self.hubURL = hubURL
        self.token = token
        self.userAgent = userAgent
        self.transport = transport
    }

    public func fetch(knownETag: String?) async throws -> GeoCacheFetchResult {
        var request = try makeRequest(path: "api/agent/geo-cache")
        if let knownETag {
            request.setValue(knownETag, forHTTPHeaderField: "If-None-Match")
        }
        let (data, response) = try await send(request)
        let cursor = response.value(forHTTPHeaderField: Self.cursorHeader)
        if response.statusCode == 304 { return .unchanged(cursor: cursor) }
        guard response.statusCode == 200 else {
            throw GeoCacheFetchError.httpStatus(response.statusCode)
        }
        return .updated(
            entries: try Self.decode(data),
            etag: response.value(forHTTPHeaderField: "ETag"),
            cursor: cursor
        )
    }

    /// Asks only for what moved since `cursor`.
    ///
    /// The whole list is built at most every few minutes on the Hub and runs
    /// to megabytes, so waiting for it is why a place reached for the first
    /// time took minutes to appear. Like `fetch`, this names no address: the
    /// cursor says how far this agent has read, not what it is looking for.
    public func fetchChanges(since cursor: String) async throws -> GeoChangesResult {
        let request = try makeRequest(
            path: "api/agent/geo-changes", query: [URLQueryItem(name: "since", value: cursor)]
        )
        let (data, response) = try await send(request)
        // A Hub that went back to an older version has no such address, and
        // one that does not recognise the cursor says 400. Both still answer
        // the whole list.
        if response.statusCode == 404 || response.statusCode == 400 { return .startOver }
        guard response.statusCode == 200 else {
            throw GeoCacheFetchError.httpStatus(response.statusCode)
        }
        let (root, entries) = try Self.decodeRoot(data)
        guard root["reset"] as? Bool == false, let next = root["cursor"] as? String, !next.isEmpty else {
            return .startOver
        }
        return .changed(
            entries: entries, removed: root["removed"] as? [String] ?? [], cursor: next
        )
    }

    private func makeRequest(path: String, query: [URLQueryItem] = []) throws -> URLRequest {
        var url = hubURL.appendingPathComponent(path)
        guard url.scheme == "https" || url.host == "localhost" || url.host == "127.0.0.1" else {
            throw GeoCacheFetchError.insecureURL
        }
        if !query.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            parts.queryItems = query
            url = parts.url ?? url
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("gzip", forHTTPHeaderField: "Accept-Encoding")
        request.httpShouldHandleCookies = false
        return request
    }

    private func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.fetch(request)
        } catch let error as GeoCacheFetchError {
            throw error
        } catch {
            throw GeoCacheFetchError.transport(error.localizedDescription)
        }
    }

    /// Entries arrive positionally: `[ip, lat, lon, countryCode, city]`.
    ///
    /// A malformed entry is skipped rather than failing the whole fetch. One bad
    /// row should not cost the user every location the Hub knows.
    static func decode(_ data: Data) throws -> [GeoLocation] {
        try decodeRoot(data).entries
    }

    private static func decodeRoot(
        _ data: Data
    ) throws -> (root: [String: Any], entries: [GeoLocation]) {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw GeoCacheFetchError.malformedPayload
        }
        guard let schemaVersion = root["schemaVersion"] as? Int else {
            throw GeoCacheFetchError.malformedPayload
        }
        guard supportedSchemaVersions.contains(schemaVersion) else {
            throw GeoCacheFetchError.unsupportedSchemaVersion(schemaVersion)
        }
        guard let entries = root["entries"] as? [[Any]] else {
            throw GeoCacheFetchError.malformedPayload
        }

        return (root, entries.compactMap { entry in
            guard entry.count >= 3,
                  let ip = entry[0] as? String, !ip.isEmpty,
                  let latitude = (entry[1] as? NSNumber)?.doubleValue,
                  let longitude = (entry[2] as? NSNumber)?.doubleValue,
                  latitude >= -90, latitude <= 90,
                  longitude >= -180, longitude <= 180
            else {
                return nil
            }
            return GeoLocation(
                ip: ip,
                latitude: latitude,
                longitude: longitude,
                countryCode: entry.count > 3 ? entry[3] as? String : nil,
                city: entry.count > 4 ? entry[4] as? String : nil
            )
        })
    }
}

/// How soon to ask the Hub again about addresses nothing can name yet.
///
/// Asking for what moved is a few hundred bytes, so it can be asked often --
/// but only while an answer is likely. Measured on a production Hub on
/// 2027-01-01, half of new destinations were placed within 5 seconds of the
/// Hub first seeing them and 99% within 25. An address still unplaced minutes
/// later is one the Hub cannot place, and must not keep this Mac asking.
public struct GeoOnDemandPace: Sendable {
    public static let freshInterval: TimeInterval = 15
    public static let freshFor: TimeInterval = 120

    private var firstPending: [String: Date] = [:]

    public init() {}

    /// Takes what is pending now, and says whether any of it is new enough to
    /// be worth the short gap.
    public mutating func hasFresh(pending: [String], now: Date) -> Bool {
        var next: [String: Date] = [:]
        for address in pending { next[address] = firstPending[address] ?? now }
        firstPending = next
        return next.values.contains { now.timeIntervalSince($0) < Self.freshFor }
    }
}

/// Destinations whose country was worked out on this Mac and whose position is
/// still to come from the Hub.
///
/// The country table answers a new address at once, which takes it out of the
/// queue of addresses nothing can name -- and that queue was the only reason
/// to ask the Hub. Measured 2027-01-02 on a Mac with the table: of 79
/// destinations reached since the daily fetch, the Hub could place all 79 and
/// the globe showed none of them (P3-115).
///
/// Nothing is lost when one leaves here unanswered: the next ask brings
/// everything that moved, whichever destination caused it.
public struct GeoPositionWait: Sendable {
    private var since: [String: Date] = [:]

    public init() {}

    public var addresses: [String] { Array(since.keys) }

    public mutating func add(_ addresses: [String], now: Date) {
        for address in addresses where since[address] == nil { since[address] = now }
    }

    /// Whether an answer is still likely for any of them. Those the Hub has
    /// had long enough to place are dropped.
    public mutating func isWaiting(now: Date) -> Bool {
        since = since.filter { now.timeIntervalSince($0.value) < GeoOnDemandPace.freshFor }
        return !since.isEmpty
    }

    /// Keeps only the ones that still have no position.
    public mutating func keep(_ unplaced: [String]) {
        let unplaced = Set(unplaced)
        since = since.filter { unplaced.contains($0.key) }
    }
}

/// Where a country comes from when the cache does not have the address.
///
/// The cache is fetched from the Hub once a day, so a destination reached for
/// the first time is not in it: measured 2026-09-13, three countries visited
/// at 15:47 were resolved by the Hub within seconds and still absent from the
/// Mac's map, because the next scheduled fetch was eight hours away. The
/// moment worth seeing -- a country reached for the first time -- was the one
/// the map could not show (P3-115).
public enum GeoLookupSource: String, CaseIterable, Sendable {
    /// Only what the last fetch brought. Nothing is asked for.
    case cacheOnly
    /// Ask the Hub again, off-schedule. It has usually resolved the address
    /// already -- it enriches what the agents send it -- and asking it sends
    /// nothing outside the network the Hub is on.
    case hub
    /// The Hub first, then a third party for what the Hub does not know.
    ///
    /// **This is the only path that sends a watched address out of the
    /// network.** It stays off unless someone chooses it.
    case hubThenThirdParty

    public var usesHub: Bool { self != .cacheOnly }
    public var usesThirdParty: Bool { self == .hubThenThirdParty }
}

/// When the agent last fetched locations, and the tag it holds.
public struct GeoCachePreferences: @unchecked Sendable {
    public static let etagKey = "geoCacheETag"
    public static let cursorKey = "geoCacheCursor"
    public static let lastFetchKey = "geoCacheLastFetchedAt"
    public static let thirdPartyLookupKey = "geoThirdPartyLookupEnabled"
    public static let lookupSourceKey = "geoLookupSource"
    public static let lastOnDemandKey = "geoCacheLastOnDemandAt"
    public static let localTableEnabledKey = "geoLocalCountryTableEnabled"
    public static let localTableFetchedKey = "geoLocalCountryTableFetchedAt"
    public static let localTableAttemptedKey = "geoLocalCountryTableAttemptedAt"
    public static let thirdPartySpentDayKey = "geoThirdPartySpentDay"
    public static let thirdPartySpentKey = "geoThirdPartySpentCount"

    /// The least time between off-schedule fetches of the whole cache.
    ///
    /// A few megabytes when the tag has moved and a 304 when it has not. Once
    /// the Hub has said where to continue from, `GeoOnDemandPace` applies to
    /// new addresses instead. A minute is
    /// short enough that a country appears while the person is still looking
    /// at the map, and long enough that a burst of new destinations is one
    /// request rather than hundreds.
    public static let onDemandInterval: TimeInterval = 60

    /// Same cadence as the update check: the Hub's cache moves by a handful of
    /// rows a day.
    public static let fetchInterval: TimeInterval = 24 * 60 * 60

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        // Looking addresses up with a third party is off unless the user turns
        // it on. A tool that watches outbound traffic must not quietly send the
        // very destinations it is watching to someone else.
        defaults.register(defaults: [Self.thirdPartyLookupKey: false])
    }

    public var etag: String? {
        get { defaults.string(forKey: Self.etagKey) }
        nonmutating set { defaults.set(newValue, forKey: Self.etagKey) }
    }

    /// How far this agent has read the Hub's changes. Absent until a Hub that
    /// offers them has sent the whole list once.
    public var cursor: String? {
        get { defaults.string(forKey: Self.cursorKey) }
        nonmutating set { defaults.set(newValue, forKey: Self.cursorKey) }
    }

    public var lastFetchedAt: Date? {
        get { defaults.object(forKey: Self.lastFetchKey) as? Date }
        nonmutating set { defaults.set(newValue, forKey: Self.lastFetchKey) }
    }

    public var thirdPartyLookupEnabled: Bool {
        get { defaults.bool(forKey: Self.thirdPartyLookupKey) }
        nonmutating set { defaults.set(newValue, forKey: Self.thirdPartyLookupKey) }
    }

    /// Where to look when the cache does not have an address.
    ///
    /// Reads the old boolean when no choice has been stored, so someone who
    /// had turned third-party lookups on keeps them on rather than having the
    /// setting silently revert.
    public var lookupSource: GeoLookupSource {
        get {
            if let raw = defaults.string(forKey: Self.lookupSourceKey),
               let source = GeoLookupSource(rawValue: raw) {
                return source
            }
            return thirdPartyLookupEnabled ? .hubThenThirdParty : .hub
        }
        nonmutating set {
            defaults.set(newValue.rawValue, forKey: Self.lookupSourceKey)
            // Kept in step so the older key cannot disagree with the newer one.
            defaults.set(newValue.usesThirdParty, forKey: Self.thirdPartyLookupKey)
        }
    }

    /// How many third-party lookups have been spent today, and on which day.
    ///
    /// The free tier is a thousand requests a day with no bulk endpoint, so
    /// one request is one address and the count is real money. The agent keeps
    /// its own tally rather than discovering the limit as a wall of failures.
    public func thirdPartySpent(on day: String) -> Int {
        guard defaults.string(forKey: Self.thirdPartySpentDayKey) == day else { return 0 }
        return defaults.integer(forKey: Self.thirdPartySpentKey)
    }

    public func recordThirdPartySpend(_ count: Int, on day: String) {
        let total = thirdPartySpent(on: day) + max(0, count)
        defaults.set(day, forKey: Self.thirdPartySpentDayKey)
        defaults.set(total, forKey: Self.thirdPartySpentKey)
    }

    /// What is left of today's allowance, never more than one run's worth.
    public func thirdPartyBudget(on day: String, limit: Int, perRun: Int) -> Int {
        max(0, min(perRun, limit - thirdPartySpent(on: day)))
    }

    /// The day a spend belongs to, in the Mac's own time zone -- the tally is
    /// only ever compared against itself.
    public static func day(for date: Date, calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(
            format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0
        )
    }

    /// Whether to consult the country table kept on this Mac.
    ///
    /// Off until someone turns it on, because it only works once they have put
    /// their own MaxMind account in: the licence is between them and MaxMind,
    /// not between MaxMind and us (P3-117).
    public var localTableEnabled: Bool {
        get { defaults.bool(forKey: Self.localTableEnabledKey) }
        nonmutating set { defaults.set(newValue, forKey: Self.localTableEnabledKey) }
    }

    /// When the table was last downloaded. The licence requires moving to a
    /// new build promptly, so the agent checks weekly rather than waiting to
    /// be asked.
    public static let localTableFetchInterval: TimeInterval = 7 * 24 * 60 * 60

    public var localTableFetchedAt: Date? {
        get { defaults.object(forKey: Self.localTableFetchedKey) as? Date }
        nonmutating set { defaults.set(newValue, forKey: Self.localTableFetchedKey) }
    }

    /// When an automatic attempt failed. Only the automatic path is held
    /// back by it; the button in Settings always tries.
    public var localTableAttemptedAt: Date? {
        get { defaults.object(forKey: Self.localTableAttemptedKey) as? Date }
        nonmutating set { defaults.set(newValue, forKey: Self.localTableAttemptedKey) }
    }

    /// How long to wait after a failed attempt before trying again.
    ///
    /// Only a success moves the weekly clock, so without this a wrong licence
    /// key would have the agent asking MaxMind every hour, for as long as it
    /// stayed wrong. An hourly knock on someone else's door, forever, because
    /// of a typo.
    public static let localTableRetryInterval: TimeInterval = 6 * 60 * 60

    public func shouldFetchLocalTable(now: Date) -> Bool {
        guard localTableEnabled else { return false }
        if let attempted = localTableAttemptedAt, attempted <= now,
           now.timeIntervalSince(attempted) < Self.localTableRetryInterval {
            return false
        }
        guard let last = localTableFetchedAt, last <= now else { return true }
        return now.timeIntervalSince(last) >= Self.localTableFetchInterval
    }

    public var lastOnDemandAt: Date? {
        get { defaults.object(forKey: Self.lastOnDemandKey) as? Date }
        nonmutating set { defaults.set(newValue, forKey: Self.lastOnDemandKey) }
    }

    /// May the agent ask the Hub again, outside the daily schedule?
    ///
    /// Asking needs a reason -- an address nobody can name -- and a gap since
    /// the last ask. Without the gap, a page that opens fifty new destinations
    /// would ask fifty times for the same answer.
    public func shouldFetchOnDemand(
        now: Date, hasHub: Bool, hasUnknownAddresses: Bool,
        interval: TimeInterval = Self.onDemandInterval
    ) -> Bool {
        guard hasHub, hasUnknownAddresses, lookupSource.usesHub else { return false }
        guard let last = lastOnDemandAt, last <= now else { return true }
        return now.timeIntervalSince(last) >= interval
    }

    public func shouldFetch(now: Date, hasHub: Bool) -> Bool {
        guard hasHub else { return false }
        guard let last = lastFetchedAt, last <= now else { return true }
        return now.timeIntervalSince(last) >= Self.fetchInterval
    }
}
