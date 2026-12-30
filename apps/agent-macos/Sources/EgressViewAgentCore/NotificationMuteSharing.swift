import Foundation

/// What this Mac knows about the mutes it shares with the Hub (P3-216 C2-S).
///
/// The rules and samples are in `protocol/agent-notification-mutes/v1`; the
/// Hub and the Windows Agent keep the same ones. This is kept inside
/// `NotificationMuteList`, so a mute and what the Hub was told about it are
/// always saved together. Times are whole milliseconds, as they travel.
public struct NotificationMuteSharing: Codable, Equatable, Sendable {
    public enum State: String, Codable, Sendable { case muted, removed }
    public enum Origin: String, Codable, Sendable { case agent, hub }

    /// A subject as it is sent.
    public struct Subject: Codable, Equatable, Sendable {
        public var kind: String
        public var application: String?
        public var destination: String?
        public var device: String?
        public var ports: [Int]?

        init(kind: String, application: String? = nil, destination: String? = nil, device: String? = nil, ports: [Int]? = nil) {
            self.kind = kind
            self.application = application
            self.destination = destination
            self.device = device
            self.ports = ports
        }

        init(_ subject: NotificationMuteSubject) {
            if subject.kind == .decoyPort {
                self.init(kind: "decoyPort", device: subject.destination, ports: subject.ports?.map(Int.init))
            } else {
                self.init(kind: subject.kind.rawValue, application: subject.application, destination: subject.destination)
            }
        }
    }

    /// What two subjects are compared by. Nil for what cannot be shared.
    public struct Key: Hashable, Sendable {
        let kind: String
        let names: [String]
        let ports: [Int]

        public init?(_ subject: Subject) {
            kind = subject.kind
            switch subject.kind {
            case "threat":
                let application = Self.folded(subject.application)
                var destination = Substring(Self.folded(subject.destination)).unicodeScalars
                while destination.last == "." { destination.removeLast() }
                guard !application.isEmpty, !destination.isEmpty,
                      application != "unknown", application != "(unknown)",
                      application.range(of: "^pid-[0-9]+$", options: .regularExpression) == nil
                else { return nil }
                names = [application, String(destination)]
                ports = []
            case "decoyPort":
                let device = Self.folded(subject.device)
                ports = Set(subject.ports ?? []).sorted()
                guard !device.isEmpty, let first = ports.first, let last = ports.last, first >= 1, last <= 65_535
                else { return nil }
                names = [device]
            default:
                return nil
            }
        }

        public init?(_ subject: NotificationMuteSubject) { self.init(Subject(subject)) }

        /// Only these four are trimmed and only ASCII letters are folded:
        /// Swift, .NET and JavaScript disagree on the rest, and a mismatch
        /// would leave one side muted.
        private static func folded(_ text: String?) -> String {
            var scalars = Substring((text ?? "").precomposedStringWithCanonicalMapping).unicodeScalars
            let blank: Set<Unicode.Scalar> = [" ", "\t", "\r", "\n"]
            while let first = scalars.first, blank.contains(first) { scalars.removeFirst() }
            while let last = scalars.last, blank.contains(last) { scalars.removeLast() }
            let clean = String(scalars)
            guard clean.utf16.count <= 255 else { return "" }
            var result = String.UnicodeScalarView()
            for scalar in clean.unicodeScalars {
                result.append(("A"..."Z").contains(scalar) ? Unicode.Scalar(UInt8(scalar.value) + 32) : scalar)
            }
            return String(result)
        }
    }

    /// The latest known about one subject, a removal included.
    public struct Entry: Codable, Equatable, Sendable {
        public internal(set) var subject: Subject
        public internal(set) var changeId: String
        public internal(set) var state: State
        public internal(set) var origin: Origin
        public internal(set) var changedAt: Int64
        public internal(set) var expiresAt: Int64?
        /// The Hub's number for it, or 0.
        public internal(set) var revision: Int64
        /// Whether the Hub has yet to settle this change.
        public internal(set) var isPending: Bool
        /// Why the Hub did not take it: it holds on this Mac alone.
        public internal(set) var rejection: String?

        /// A mute past its end, or a removal older than any mute could be.
        func isOver(at now: Int64) -> Bool {
            state == .muted ? (expiresAt ?? 0) <= now : now - changedAt >= longest
        }
    }

    static let longest: Int64 = 30 * 86_400_000
    static let toleratedSkew: Int64 = 60_000

    public internal(set) var isEnabled = false
    public internal(set) var entries: [Entry] = []
    /// Saved before a request is sent, so one given up on that arrives late is
    /// told from the one after it.
    var lastRequestNumber: Int64 = 0
    /// Set before the first request that shares: its answer may be lost.
    var hubMayHold = false
    /// Sharing was turned off and the Hub has not been told.
    public internal(set) var owesOff = false
    var hubKnowsSharing = false
    public internal(set) var appliedVersion: Int64?
    public internal(set) var settledAt: Date?

    public init() {}

    func entry(_ key: Key) -> Entry? { entries.first { Key($0.subject) == key } }

    mutating func set(_ entry: Entry?, for key: Key) {
        let index = entries.firstIndex { Key($0.subject) == key }
        switch (index, entry) {
        case let (index?, entry?): entries[index] = entry
        case let (index?, nil): entries.remove(at: index)
        case let (nil, entry?): entries.append(entry)
        case (nil, nil): break
        }
    }

    static func nextRequestNumber(after last: Int64, now: Int64) -> Int64 { max(last + 1, now) }

    // MARK: - What travels

    public struct Request: Encodable, Equatable, Sendable {
        public struct Change: Encodable, Equatable, Sendable {
            let changeId: String
            let subject: Subject
            let state: State
            let changedAt: Int64
            let expiresAt: Int64?
            let baseRevision: Int64

            private enum CodingKeys: CodingKey { case changeId, subject, state, changedAt, expiresAt, baseRevision }

            public func encode(to encoder: Encoder) throws {
                var values = encoder.container(keyedBy: CodingKeys.self)
                try values.encode(changeId, forKey: .changeId)
                try values.encode(subject, forKey: .subject)
                try values.encode(state, forKey: .state)
                try values.encode(MuteTime.text(changedAt), forKey: .changedAt)
                // The Hub wants the field, null included.
                try values.encode(expiresAt.map(MuteTime.text), forKey: .expiresAt)
                try values.encode(baseRevision, forKey: .baseRevision)
            }
        }

        public let requestNumber: Int64
        public let sharing: Bool
        let sentAt: Int64
        public let changes: [Change]

        private enum CodingKeys: CodingKey { case schemaVersion, requestNumber, sharing, sentAt, changes }

        public func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: CodingKeys.self)
            try values.encode(1, forKey: .schemaVersion)
            try values.encode(requestNumber, forKey: .requestNumber)
            try values.encode(sharing, forKey: .sharing)
            try values.encode(MuteTime.text(sentAt), forKey: .sentAt)
            try values.encode(changes, forKey: .changes)
        }
    }

    public struct Answer: Decodable, Equatable, Sendable {
        struct Result: Decodable, Equatable, Sendable {
            let changeId: String
            let result: String
            let reason: String?
        }

        struct Entry: Decodable, Equatable, Sendable {
            let changeId: String
            let subject: Subject
            let state: State
            let changedAt: Int64
            let expiresAt: Int64?
            let origin: Origin
            let revision: Int64

            private enum CodingKeys: CodingKey { case changeId, subject, state, changedAt, expiresAt, origin, revision }

            init(from decoder: Decoder) throws {
                let values = try decoder.container(keyedBy: CodingKeys.self)
                changeId = try values.decode(String.self, forKey: .changeId)
                subject = try values.decode(Subject.self, forKey: .subject)
                state = try values.decode(State.self, forKey: .state)
                changedAt = try MuteTime.milliseconds(values.decode(String.self, forKey: .changedAt), decoder)
                expiresAt = try values.decodeIfPresent(String.self, forKey: .expiresAt).map { try MuteTime.milliseconds($0, decoder) }
                origin = try values.decode(Origin.self, forKey: .origin)
                revision = try values.decode(Int64.self, forKey: .revision)
            }
        }

        let sharing: Bool
        let version: Int64
        let hubTime: Int64
        let results: [Result]
        let entries: [Entry]

        private enum CodingKeys: CodingKey { case sharing, version, hubTime, results, entries }

        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            sharing = try values.decode(Bool.self, forKey: .sharing)
            version = try values.decode(Int64.self, forKey: .version)
            hubTime = try MuteTime.milliseconds(values.decode(String.self, forKey: .hubTime), decoder)
            results = try values.decodeIfPresent([Result].self, forKey: .results) ?? []
            entries = try values.decode([Entry].self, forKey: .entries)
        }
    }

    // MARK: - Taking in the Hub's answer for one subject

    enum Action: String, Sendable { case keep, mute, unmute, resend }

    struct Outcome: Equatable, Sendable {
        var action: Action
        var isPending: Bool
        var revision: Int64
        var changedAt: Int64?
        var expiresAt: Int64?
    }

    /// `result` is the Hub's word on the change that was sent for this
    /// subject, which may not be the one waiting here now.
    static func take(
        _ known: Entry?, result: Answer.Result?, entry: Answer.Entry?, hubTime: Int64, receivedAt: Int64
    ) -> Outcome {
        // What is over is let go first: neither compared nor sent again.
        let known = known.flatMap { $0.isOver(at: receivedAt) ? nil : $0 }
        var revision = known?.revision ?? 0
        var pending = known?.isPending ?? false
        if let known, let result, pending {
            if result.changeId == known.changeId {
                // Taken: what is here is what the Hub now has. Rejected: it
                // stays here only, and is not sent again.
                if result.result != "superseded" {
                    return Outcome(action: .keep, isPending: false, revision: entry?.revision ?? 0)
                }
                pending = false
            } else if result.result != "superseded", result.result != "rejected" {
                // The one before it, also made here, was taken: the waiting
                // change was made knowing that one.
                revision = entry?.revision ?? revision
            }
        }
        // Changed again since that was sent: the Hub decides once it has it.
        if pending { return Outcome(action: .keep, isPending: true, revision: revision) }
        if let known, revision > (entry?.revision ?? 0) {
            // The Hub lost something, as after a restore: tell it again.
            return entry != nil || known.origin == .agent
                ? Outcome(action: .resend, isPending: true, revision: 0)
                : Outcome(action: .unmute, isPending: false, revision: 0)
        }
        guard let entry, known == nil || entry.revision != revision else {
            return Outcome(action: .keep, isPending: false, revision: revision)
        }
        let skew = receivedAt - hubTime
        let shift = abs(skew) > toleratedSkew ? skew : 0
        let changedAt = min(entry.changedAt + shift, receivedAt)
        var expiresAt: Int64?
        var mutes = false
        if entry.state == .muted, let end = entry.expiresAt {
            let length = end - entry.changedAt
            // Never longer left than was chosen, whatever a clock says.
            let ends = min(end + shift, receivedAt + length)
            expiresAt = ends
            mutes = ends > receivedAt && length <= longest
        }
        return Outcome(
            action: mutes ? .mute : .unmute, isPending: false, revision: entry.revision,
            changedAt: changedAt, expiresAt: expiresAt
        )
    }
}

/// Times as they travel: UTC with exactly three decimals, as JavaScript writes
/// them.
enum MuteTime {
    static func milliseconds(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1_000).rounded()) }
    static func date(_ milliseconds: Int64) -> Date { Date(timeIntervalSince1970: Double(milliseconds) / 1_000) }

    /// When a mute ends, counted from its start, so that rounding never makes
    /// it longer than was chosen.
    static func end(of mute: NotificationMute) -> Int64 {
        milliseconds(mute.mutedAt) + Int64((mute.expiresAt.timeIntervalSince(mute.mutedAt) * 1_000).rounded())
    }

    static func text(_ milliseconds: Int64) -> String {
        let rest = ((milliseconds % 1_000) + 1_000) % 1_000
        let whole = Date(timeIntervalSince1970: Double((milliseconds - rest) / 1_000))
        return String(ISO8601DateFormatter().string(from: whole).dropLast()) + String(format: ".%03dZ", Int(rest))
    }

    static func milliseconds(_ text: String, _ decoder: Decoder) throws -> Int64 {
        let precise = ISO8601DateFormatter()
        precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = precise.date(from: text) ?? ISO8601DateFormatter().date(from: text) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "not an ISO 8601 time"))
        }
        return milliseconds(date)
    }
}

/// Where a mute holds, for its card to say. Nil while nothing is shared.
public enum NotificationMuteReach: Equatable, Sendable {
    case hubToo, madeOnHub, waiting, onlyHere
}

extension NotificationMuteList {
    // MARK: - Turning it on and off

    public mutating func startSharing(now: Date) {
        guard !sharing.isEnabled else { return }
        sharing.isEnabled = true
        sharing.hubKnowsSharing = false
        sharing.entries = []
        noteChangesForHub(now: now)
    }

    /// What came from the Hub is over here, so those notices come back.
    public mutating func stopSharing(now: Date) {
        guard sharing.isEnabled else { return }
        for mute in active(at: now) where mute.isFromHub { remove(id: mute.id, now: now) }
        sharing.isEnabled = false
        sharing.entries = []
        sharing.owesOff = sharing.hubMayHold
        sharing.appliedVersion = nil
        sharing.settledAt = nil
    }

    /// How many would be over on each side if sharing were turned off now.
    public func overWhenSharingStops(at now: Date) -> (here: Int, onHub: Int) {
        let onHub = sharing.entries.filter {
            $0.origin == .agent && $0.state == .muted && $0.revision > 0 && !$0.isOver(at: MuteTime.milliseconds(now))
        }
        return (active(at: now).filter(\.isFromHub).count, onHub.count)
    }

    /// How many the Hub would be told about.
    public func shareable(at now: Date) -> Int {
        active(at: now).filter { NotificationMuteSharing.Key($0.subject) != nil }.count
    }

    public func reach(of mute: NotificationMute) -> NotificationMuteReach? {
        guard sharing.isEnabled else { return nil }
        if mute.isFromHub { return .madeOnHub }
        guard let key = NotificationMuteSharing.Key(mute.subject) else { return .onlyHere }
        guard let entry = sharing.entry(key), !entry.isPending else { return .waiting }
        return entry.rejection == nil ? .hubToo : .onlyHere
    }

    // MARK: - Sending

    /// Compares the mutes with what the Hub knows and notes every difference
    /// as a change to send. Nothing has to be reported when it happens, so
    /// nothing can be forgotten.
    public mutating func noteChangesForHub(now: Date) {
        guard sharing.isEnabled else { return }
        let time = MuteTime.milliseconds(now)
        sharing.entries.removeAll { $0.isOver(at: time) }
        var here: [NotificationMuteSharing.Key: NotificationMute] = [:]
        for mute in mutes where mute.removedAt == nil && MuteTime.end(of: mute) > time {
            guard let key = NotificationMuteSharing.Key(mute.subject) else { continue }
            if let other = here[key], other.expiresAt >= mute.expiresAt { continue }
            here[key] = mute
        }
        func change(_ subject: NotificationMuteSharing.Subject, _ state: NotificationMuteSharing.State, at: Int64, until: Int64?, after known: NotificationMuteSharing.Entry?) -> NotificationMuteSharing.Entry {
            NotificationMuteSharing.Entry(
                subject: subject, changeId: UUID().uuidString.lowercased(), state: state, origin: .agent,
                changedAt: at, expiresAt: until, revision: known?.revision ?? 0, isPending: true, rejection: nil
            )
        }
        for (key, mute) in here.sorted(by: { $0.value.mutedAt < $1.value.mutedAt }) {
            let start = MuteTime.milliseconds(mute.mutedAt), end = MuteTime.end(of: mute), known = sharing.entry(key)
            if let known, known.state == .muted, known.changedAt == start, known.expiresAt == end { continue }
            sharing.set(change(.init(mute.subject), .muted, at: start, until: end, after: known), for: key)
        }
        for known in sharing.entries where known.state == .muted {
            guard let key = NotificationMuteSharing.Key(known.subject), here[key] == nil else { continue }
            sharing.set(change(known.subject, .removed, at: time, until: nil, after: known), for: key)
        }
    }

    /// The next request, or nil when nothing is owed. To be saved before it is
    /// sent: its number must never be used twice.
    public mutating func nextRequest(now: Date, maximumChanges: Int) -> NotificationMuteSharing.Request? {
        noteChangesForHub(now: now)
        let time = MuteTime.milliseconds(now)
        let off = sharing.owesOff
        let waiting = off ? [] : sharing.entries.filter(\.isPending).prefix(max(1, maximumChanges))
        guard off || (sharing.isEnabled && (!waiting.isEmpty || !sharing.hubKnowsSharing)) else { return nil }
        sharing.lastRequestNumber = NotificationMuteSharing.nextRequestNumber(after: sharing.lastRequestNumber, now: time)
        if !off { sharing.hubMayHold = true }
        return NotificationMuteSharing.Request(
            requestNumber: sharing.lastRequestNumber, sharing: !off, sentAt: time,
            changes: waiting.map {
                .init(
                    changeId: $0.changeId, subject: $0.subject, state: $0.state, changedAt: $0.changedAt,
                    expiresAt: $0.expiresAt, baseRevision: $0.revision
                )
            }
        )
    }

    // MARK: - Taking in answers

    /// The Hub had taken a later request than the one just sent.
    public mutating func requestWasStale(lastTaken: Int64) {
        sharing.lastRequestNumber = max(sharing.lastRequestNumber, lastTaken)
    }

    /// The Hub holds nothing of this Mac's any more.
    public mutating func offWasTaken() {
        sharing.owesOff = false
        sharing.hubMayHold = false
        sharing.hubKnowsSharing = false
    }

    /// `request` is nil for an answer to a question, which settles nothing.
    /// Returns whether a mute started or ended here.
    @discardableResult
    public mutating func settle(
        _ answer: NotificationMuteSharing.Answer, to request: NotificationMuteSharing.Request?, receivedAt now: Date
    ) -> Bool {
        typealias Key = NotificationMuteSharing.Key
        // Turned off, or off and on again, while it was on its way.
        guard sharing.isEnabled, !sharing.owesOff else { return false }
        let time = MuteTime.milliseconds(now)
        let results = Dictionary(answer.results.map { ($0.changeId, $0) }, uniquingKeysWith: { first, _ in first })
        var sent: [Key: NotificationMuteSharing.Answer.Result] = [:]
        for change in request?.changes ?? [] {
            if let key = Key(change.subject) { sent[key] = results[change.changeId] }
        }
        var onHub: [Key: NotificationMuteSharing.Answer.Entry] = [:]
        for entry in answer.entries { if let key = Key(entry.subject) { onHub[key] = entry } }

        var changed = false
        for key in Set(sharing.entries.compactMap { Key($0.subject) }).union(onHub.keys) {
            let known = sharing.entry(key).flatMap { $0.isOver(at: time) ? nil : $0 }
            let entry = onHub[key]
            let outcome = NotificationMuteSharing.take(
                known, result: sent[key], entry: entry, hubTime: answer.hubTime, receivedAt: time
            )
            switch outcome.action {
            case .keep, .resend:
                guard var kept = known else { sharing.set(nil, for: key); continue }
                if let result = sent[key], result.changeId == kept.changeId, kept.isPending, result.result == "rejected" {
                    kept.rejection = result.reason ?? "rejected"
                }
                kept.isPending = outcome.isPending
                kept.revision = outcome.revision
                sharing.set(kept, for: key)
            case .mute:
                guard let entry, let start = outcome.changedAt, let end = outcome.expiresAt,
                      takeIn(entry.subject, key: key, from: start, until: end, isFromHub: entry.origin == .hub, now: now)
                else { continue } // Not one this Mac can hold: the notice comes.
                changed = true
                sharing.set(Self.taken(entry, outcome, .muted), for: key)
            case .unmute:
                if end(key, now: now) { changed = true }
                sharing.set(entry.map { Self.taken($0, outcome, .removed) }, for: key)
            }
        }
        sharing.hubKnowsSharing = answer.sharing
        sharing.appliedVersion = answer.version
        sharing.settledAt = now
        return changed
    }

    private static func taken(
        _ entry: NotificationMuteSharing.Answer.Entry, _ outcome: NotificationMuteSharing.Outcome,
        _ state: NotificationMuteSharing.State
    ) -> NotificationMuteSharing.Entry {
        NotificationMuteSharing.Entry(
            subject: entry.subject, changeId: entry.changeId, state: state, origin: entry.origin,
            changedAt: outcome.changedAt ?? entry.changedAt, expiresAt: state == .muted ? outcome.expiresAt : nil,
            revision: outcome.revision, isPending: false, rejection: nil
        )
    }
}
