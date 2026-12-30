import Foundation

/// What one mute covers: this kind of notice, about this application and this
/// destination (P3-216 C2-A). Never a whole application, never a whole kind.
public struct NotificationMuteSubject: Codable, Equatable, Sendable {
    /// The notices that can be muted. The Agent's own trouble is not among
    /// them, so a mute can never hide that monitoring stopped.
    public enum Kind: String, Codable, Sendable {
        case threat, outboundAnomaly, decoyPort
    }

    public let kind: Kind
    /// Nil only for a device that tried a decoy port of this Mac: there the
    /// other end is the device, and no application of this Mac took part.
    public let application: String?
    public let destination: String
    /// The decoy ports the device may go on trying unannounced.
    public let ports: [UInt16]?

    /// Nil for traffic whose application is not known: "only this
    /// application" cannot be promised about it.
    public init?(kind: Kind, application: String, destination: String) {
        let name = application.trimmingCharacters(in: .whitespacesAndNewlines)
        var place = destination.trimmingCharacters(in: .whitespacesAndNewlines)
        while place.hasSuffix(".") { place.removeLast() }
        guard kind != .decoyPort, !name.isEmpty, !place.isEmpty,
              name.caseInsensitiveCompare("unknown") != .orderedSame,
              name.caseInsensitiveCompare(OutboundBaselineKeys.unknownApplication) != .orderedSame
        else { return nil }
        self.kind = kind
        self.application = name
        self.destination = place
        ports = nil
    }

    /// The name when there was one, because an address behind a name changes.
    public init?(threatFrom application: String, hostname: String?, address: String) {
        let name = hostname?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.init(kind: .threat, application: application, destination: name.isEmpty ? address : name)
    }

    public init?(_ finding: ThreatFinding) {
        self.init(
            threatFrom: finding.candidate.processName,
            hostname: finding.candidate.hostname, address: finding.candidate.address
        )
    }

    public init?(_ pair: OutboundPair) {
        self.init(kind: .outboundAnomaly, application: pair.application, destination: pair.destination)
    }

    public init?(decoyDevice: String, ports: [UInt16]) {
        let device = decoyDevice.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !device.isEmpty, !ports.isEmpty else { return nil }
        kind = .decoyPort
        application = nil
        destination = device
        self.ports = Set(ports).sorted()
    }

    public init?(_ attempt: DecoyAttempt) {
        self.init(decoyDevice: attempt.sourceAddress, ports: attempt.ports)
    }

    /// Nil when it would not stay the same thing here: muting something else
    /// than the Hub meant is worse than not muting.
    init?(_ shared: NotificationMuteSharing.Subject) {
        switch shared.kind {
        case "threat":
            self.init(kind: .threat, application: shared.application ?? "", destination: shared.destination ?? "")
        case "decoyPort":
            self.init(decoyDevice: shared.device ?? "", ports: (shared.ports ?? []).compactMap(UInt16.init(exactly:)))
        default:
            return nil
        }
        guard let key = NotificationMuteSharing.Key(shared), key == NotificationMuteSharing.Key(self) else { return nil }
    }

    /// Whether a mute for this subject also covers `other`. For a decoy port,
    /// a device that goes on to try another one is news again.
    public func covers(_ other: NotificationMuteSubject) -> Bool {
        kind == other.kind
            && Self.same(application ?? "", other.application ?? "")
            && Self.same(destination, other.destination)
            && Set(other.ports ?? []).isSubset(of: ports ?? [])
    }

    static func same(_ left: String, _ right: String) -> Bool {
        left.caseInsensitiveCompare(right) == .orderedSame
    }

    /// What was read back is held to the rules of what can be made.
    var isValid: Bool {
        if kind == .decoyPort {
            return application == nil && Self(decoyDevice: destination, ports: ports ?? []) == self
        }
        return ports == nil && Self(kind: kind, application: application ?? "", destination: destination) == self
    }
}

/// One mute, and how many notices it has held back.
public struct NotificationMute: Codable, Equatable, Identifiable, Sendable {
    public enum State: Sendable { case active, expired, removed }

    public let id: String
    public let subject: NotificationMuteSubject
    public let note: String
    public let mutedAt: Date
    public let expiresAt: Date
    public internal(set) var removedAt: Date?
    public internal(set) var held: Int
    public internal(set) var lastHeldAt: Date?
    /// Optional because older versions saved neither.
    var fromHub: Bool?
    var endedByHub: Bool?

    /// Made on the Hub: over here once sharing is turned off.
    public var isFromHub: Bool { fromHub == true }
    public var isEndedOnHub: Bool { endedByHub == true }

    public func state(at now: Date) -> State {
        if removedAt != nil { return .removed }
        // A clock that was set back must not make a mute outlast the longest
        // one that can be chosen.
        if now >= expiresAt || expiresAt.timeIntervalSince(now) > NotificationMuteList.longest + 3_600 {
            return .expired
        }
        return .active
    }

    public var endedAt: Date { min(removedAt ?? expiresAt, expiresAt) }
}

/// The mutes of this Mac, and those shared with the Hub.
///
/// A mute holds back the macOS notice and nothing else: detection, the Threats
/// tab and the history go on. It is only ever made by the person, for a time;
/// an answer of "expected" does not make one (P3-193, P3-194).
///
/// Whatever cannot be read is not a mute. Damage costs notices the person did
/// not want, never one they did.
public struct NotificationMuteList: Equatable, Sendable {
    /// Active ones made here. As many again can come from the Hub.
    public static let capacity = 50
    static let kept = 2 * capacity
    public static let dayChoices = [1, 7, 30]
    public static let longest: TimeInterval = 30 * 86_400
    /// How long one that ended is still listed, with what it held back.
    public static let endedKeptFor: TimeInterval = 30 * 86_400
    public static let countedAgainAfter: TimeInterval = 86_400
    static let countedCapacity = 500

    public private(set) var mutes: [NotificationMute] = []
    private var counted: [String: Date] = [:]
    public internal(set) var sharing = NotificationMuteSharing()

    public init() {}

    public func active(at now: Date) -> [NotificationMute] {
        mutes.filter { $0.state(at: now) == .active }.sorted { $0.expiresAt < $1.expiresAt }
    }

    /// Those that ended in the last thirty days, the latest first.
    public func ended(at now: Date) -> [NotificationMute] {
        mutes.filter { $0.state(at: now) != .active && now.timeIntervalSince($0.endedAt) < Self.endedKeptFor }
            .sorted { $0.endedAt > $1.endedAt }
    }

    /// Nil when the time is not one of the choices, or when there are already
    /// as many active mutes as are kept. Muting the same thing again sets its
    /// time anew and keeps its count.
    public mutating func add(
        _ subject: NotificationMuteSubject, days: Int, note: String = "", now: Date
    ) -> NotificationMute? {
        guard Self.dayChoices.contains(days), subject.isValid else { return nil }
        let running = active(at: now)
        let known = running.first { $0.subject.covers(subject) && subject.covers($0.subject) }
        guard known.map({ !$0.isFromHub }) == true || running.filter({ !$0.isFromHub }).count < Self.capacity
        else { return nil }
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let added = NotificationMute(
            id: known?.id ?? UUID().uuidString, subject: subject,
            note: String(trimmed.prefix(ObservationStore.judgmentNoteLimit)),
            mutedAt: now, expiresAt: now.addingTimeInterval(TimeInterval(days) * 86_400),
            removedAt: nil, held: known?.held ?? 0, lastHeldAt: known?.lastHeldAt
        )
        keep(added, now: now)
        return added
    }

    /// Active ones are never dropped to make room; the oldest ended are.
    private mutating func keep(_ added: NotificationMute, now: Date) {
        let others = active(at: now).filter { $0.id != added.id } + ended(at: now)
        mutes = [added] + others.prefix(Self.kept - 1)
    }

    /// Makes one here what the Hub says. The person's note and the count stay.
    mutating func takeIn(
        _ shared: NotificationMuteSharing.Subject, key: NotificationMuteSharing.Key,
        from start: Int64, until end: Int64, isFromHub: Bool, now: Date
    ) -> Bool {
        guard let subject = NotificationMuteSubject(shared) else { return false }
        let running = active(at: now)
        let known = running.first { NotificationMuteSharing.Key($0.subject) == key }
        guard known?.isFromHub == isFromHub || running.filter({ $0.isFromHub == isFromHub }).count < Self.capacity
        else { return false }
        keep(NotificationMute(
            id: known?.id ?? UUID().uuidString, subject: subject, note: known?.note ?? "",
            mutedAt: MuteTime.date(start), expiresAt: MuteTime.date(end), removedAt: nil,
            held: known?.held ?? 0, lastHeldAt: known?.lastHeldAt, fromHub: isFromHub ? true : nil
        ), now: now)
        return true
    }

    /// The Hub took it back.
    mutating func end(_ key: NotificationMuteSharing.Key, now: Date) -> Bool {
        var found = false
        for index in mutes.indices
        where mutes[index].state(at: now) == .active && NotificationMuteSharing.Key(mutes[index].subject) == key {
            mutes[index].removedAt = now
            mutes[index].endedByHub = true
            found = true
        }
        return found
    }

    /// The notice comes back from the next match on.
    @discardableResult
    public mutating func remove(id: String, now: Date) -> Bool {
        guard let index = mutes.firstIndex(where: { $0.id == id && $0.state(at: now) == .active })
        else { return false }
        mutes[index].removedAt = now
        return true
    }

    public func mute(for subject: NotificationMuteSubject?, at now: Date) -> NotificationMute? {
        guard let subject else { return nil }
        return mutes.first { $0.state(at: now) == .active && $0.subject.covers(subject) }
    }

    /// Whether a notice held back now would count. The same match is met again
    /// at every scan; `about` tells it apart, and it counts once a day, as
    /// often as the notice itself would have come.
    public func isNewlyHeld(_ mute: NotificationMute, about: String, now: Date) -> Bool {
        guard mutes.contains(where: { $0.id == mute.id }) else { return false }
        guard let last = counted[Self.key(mute, about)] else { return true }
        return abs(now.timeIntervalSince(last)) >= Self.countedAgainAfter
    }

    private static func key(_ mute: NotificationMute, _ about: String) -> String {
        "\(mute.id) \(about.lowercased())"
    }

    /// Counts a notice that was held back, and says whether it was news.
    public mutating func countHeld(_ mute: NotificationMute, about: String, now: Date) -> Bool {
        counted = counted.filter { abs(now.timeIntervalSince($0.value)) < Self.countedAgainAfter }
        guard isNewlyHeld(mute, about: about, now: now), counted.count < Self.countedCapacity,
              let index = mutes.firstIndex(where: { $0.id == mute.id }) else { return false }
        counted[Self.key(mute, about)] = now
        mutes[index].held += 1
        mutes[index].lastHeldAt = now
        return true
    }

    /// The mutes that account for an anomaly, or none if it is to be told.
    ///
    /// An anomaly is about everything this Mac sent in fifteen minutes, so one
    /// muted upload must not hide another. It is held back only when the rest,
    /// without what the muted pairs sent, would not have been unusual: below
    /// both the fixed floor and three times the usual level. The detector's
    /// own threshold is never lower than that. One spread over many
    /// destinations is always told, and so is one kept before the pairs were.
    public func explaining(_ record: OutboundAnomalyRecord, at now: Date) -> [NotificationMute] {
        guard record.canBeMuted, let breakdown = record.breakdown,
              let pairs = breakdown.pairs else { return [] }
        var rest = record.bytesOut
        var found: [NotificationMute] = []
        for pair in pairs {
            guard let mute = mute(for: NotificationMuteSubject(pair), at: now) else { continue }
            rest -= min(rest, pair.bytesOut)
            if !found.contains(where: { $0.id == mute.id }) { found.append(mute) }
        }
        let settings = OutboundAnomalyDetector.Configuration()
        let unusual = max(
            Double(settings.absoluteBytesFloor), Double(breakdown.usualBytesOut) * settings.medianMultiplier
        )
        return Double(rest) < unusual ? found : []
    }
}

extension NotificationMuteList: Codable {
    private enum CodingKeys: String, CodingKey { case mutes, counted, sharing }

    /// One that cannot be read is left out; the others are kept.
    private struct Readable: Decodable {
        let mute: NotificationMute?
        init(from decoder: Decoder) throws { mute = try? NotificationMute(from: decoder) }
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        var known: Set<String> = []
        mutes = Array(try values.decode([Readable].self, forKey: .mutes).compactMap(\.mute).filter { mute in
            let length = mute.expiresAt.timeIntervalSince(mute.mutedAt)
            // Times from the Hub are whole milliseconds, which a Double rounds.
            return mute.subject.isValid && length > 0 && length <= Self.longest + 0.001 && mute.held >= 0
                && known.insert(mute.id).inserted
        }.prefix(Self.kept))
        counted = (try? values.decode([String: Date].self, forKey: .counted)) ?? [:]
        sharing = (try? values.decode(NotificationMuteSharing.self, forKey: .sharing)) ?? NotificationMuteSharing()
    }
}
