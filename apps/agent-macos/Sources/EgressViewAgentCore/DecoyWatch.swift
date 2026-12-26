import Foundation

/// The services a decoy port stands for, in the order a person reads them.
public enum DecoyService: String, CaseIterable, Codable, Sendable {
    case telnet
    case remoteDesktop
    case windowsRemoteManagement

    public var ports: [UInt16] {
        switch self {
        case .telnet: return [23, 2323]
        case .remoteDesktop: return [3389]
        case .windowsRemoteManagement: return [5985, 5986]
        }
    }

    public init?(port: UInt16) {
        guard let match = Self.allCases.first(where: { $0.ports.contains(port) }) else { return nil }
        self = match
    }
}

/// One LAN device that tried a decoy port of this Mac, as kept on this Mac.
public struct DecoyAttempt: Codable, Equatable, Sendable, Identifiable {
    /// The start of the two-minute window it was counted in.
    public let at: Date
    public let sourceAddress: String
    public let ports: [UInt16]

    public var id: String { "\(sourceAddress)|\(at.timeIntervalSince1970)" }

    public init(at: Date, sourceAddress: String, ports: [UInt16]) {
        self.at = at
        self.sourceAddress = sourceAddress
        self.ports = ports
    }

    /// Nil for a summary that is not about a decoy port. A summary carries its
    /// ten lowest ports, so a scan of many ports names only the decoys among
    /// those; a scan is reported as a scan by the Hub either way.
    public init?(_ summary: InboundProbeSummary) {
        guard summary.networkProtocol == .tcp else { return nil }
        let ports = summary.samplePorts.filter(InboundProbeCounter.decoyPorts.contains)
        guard !ports.isEmpty else { return nil }
        self.init(at: summary.windowStart, sourceAddress: summary.sourceAddress, ports: ports)
    }
}

/// What this Mac remembers about its decoy ports without a Hub: the newest
/// attempts, and which devices a notification was already shown for.
public struct DecoyAttemptLog: Codable, Equatable, Sendable {
    /// Enough for the Network status tile to count a busy month. It was 20,
    /// which made a count over 30 days come out lower than what happened.
    /// About 100 bytes each, so the whole log stays near 50 KB.
    public static let capacity = 500
    public static let keptFor: TimeInterval = 30 * 86_400
    /// One notice per device per day, as on the Hub (src/decoy-ports.js).
    public static let repeatAfter: TimeInterval = 86_400
    /// An attempt nobody was told about is announced within this long. After
    /// it the notice would be news about yesterday.
    public static let announceWithin: TimeInterval = 3_600

    /// Newest first.
    public private(set) var attempts: [DecoyAttempt] = []
    private var settled: [String: Date] = [:]
    /// Which ports the person was told about, by device, for as long as the
    /// device is settled. Optional for logs written before 0.5.182.
    private var toldPorts: [String: Set<UInt16>]?
    /// The attempts the person has looked at. Optional because a log written
    /// before 0.5.155 has none, and must still be read.
    private var seen: Set<String>?

    public init() {}

    /// Returns whether anything was added.
    @discardableResult
    public mutating func record(_ summaries: [InboundProbeSummary], now: Date) -> Bool {
        let new = summaries.compactMap(DecoyAttempt.init).filter { attempt in
            !attempts.contains { $0.id == attempt.id }
        }
        guard !new.isEmpty else { return false }
        attempts = Array((new + attempts)
            .filter { now.timeIntervalSince($0.at) < Self.keptFor }
            .sorted { $0.at > $1.at }
            .prefix(Self.capacity))
        return true
    }

    /// The attempts that fall inside a period, newest first.
    public func attempts(from start: Date, to end: Date) -> [DecoyAttempt] {
        attempts.filter { $0.at >= start && $0.at <= end }
    }

    /// Whether older attempts in a period may have been dropped to keep the
    /// log at its capacity, so a count from it is a lower bound.
    public func mayHaveDropped(from start: Date) -> Bool {
        attempts.count >= Self.capacity && (attempts.last?.at ?? .distantPast) > start
    }

    /// The attempts nobody has looked at yet, newest first.
    public var unseen: [DecoyAttempt] {
        attempts.filter { seen?.contains($0.id) != true }
    }

    /// Only what was on the screen is passed here, so one that arrived while
    /// the person was reading stays unseen. Returns whether anything changed.
    @discardableResult
    public mutating func markSeen(_ shown: [DecoyAttempt]) -> Bool {
        let before = unseen.count
        let kept = Set(attempts.map(\.id))
        seen = (seen ?? []).union(shown.map(\.id)).intersection(kept)
        return unseen.count != before
    }

    /// The attempts to tell the person about now, newest first, without the
    /// ones a mute covers.
    public func due(now: Date, mutes: NotificationMuteList = NotificationMuteList()) -> [DecoyAttempt] {
        news(now: now, mutes: mutes).filter { mutes.mute(for: NotificationMuteSubject($0), at: now) == nil }
    }

    /// The attempts the person would have been told about, had they not muted
    /// them.
    public func held(now: Date, mutes: NotificationMuteList) -> [(attempt: DecoyAttempt, mute: NotificationMute)] {
        news(now: now, mutes: mutes).compactMap { attempt in
            mutes.mute(for: NotificationMuteSubject(attempt), at: now).map { (attempt, $0) }
        }
    }

    /// A device is told once a day. But a notice is muted after it was read,
    /// so by then its device was told: from there on, a port that was not in
    /// the notice is news again.
    private func news(now: Date, mutes: NotificationMuteList) -> [DecoyAttempt] {
        attempts.filter { attempt in
            guard now.timeIntervalSince(attempt.at) < Self.announceWithin else { return false }
            guard let last = settled[attempt.sourceAddress],
                  now.timeIntervalSince(last) < Self.repeatAfter else { return true }
            guard let told = toldPorts?[attempt.sourceAddress], !told.isSuperset(of: attempt.ports) else { return false }
            return told.contains { port in
                mutes.mute(for: NotificationMuteSubject(decoyDevice: attempt.sourceAddress, ports: [port]), at: now) != nil
            }
        }
    }

    /// Called once the person was told, here or by the Hub. A notice the daily
    /// limit refused is not settled, so it is tried again.
    public mutating func settle(_ told: [DecoyAttempt], now: Date) {
        settled = settled.filter { now.timeIntervalSince($0.value) < Self.repeatAfter }
        var ports = (toldPorts ?? [:]).filter { settled[$0.key] != nil }
        for attempt in told {
            settled[attempt.sourceAddress] = now
            ports[attempt.sourceAddress, default: []].formUnion(attempt.ports)
        }
        toldPorts = ports
    }
}

public extension Array where Element == DecoyAttempt {
    var deviceCount: Int { Set(map(\.sourceAddress)).count }
}

public extension Array where Element == InboundProbeSummary {
    /// What is left for the Hub when the decoy ports are not watched. A device
    /// trying many ports is still reported, without naming the decoys among
    /// them: the Hub would report those as attempts on a decoy port.
    var withoutDecoyPorts: [InboundProbeSummary] {
        filter { !$0.isDecoyOnly }.map { summary in
            InboundProbeSummary(
                windowStart: summary.windowStart, windowSeconds: summary.windowSeconds,
                localAddress: summary.localAddress, sourceAddress: summary.sourceAddress,
                networkProtocol: summary.networkProtocol, distinctPorts: summary.distinctPorts,
                packets: summary.packets,
                samplePorts: summary.networkProtocol == .tcp
                    ? summary.samplePorts.filter { !InboundProbeCounter.decoyPorts.contains($0) } : summary.samplePorts
            )
        }
        // One that tried the five decoy ports and nothing else.
        .filter { !$0.samplePorts.isEmpty }
    }
}

/// Whether the decoy ports are being watched, from what was measured rather
/// than from what was asked for. `watching` says the watch works; it does not
/// say the network is safe.
public enum DecoyWatchState: Equatable, Sendable {
    /// The packet filter is running, so an attempt would be seen.
    case watching
    /// The person does not want the decoy ports watched.
    case switchedOff
    /// Not known yet: the extension has not answered.
    case checking
    /// The person has not turned header counting on, so nothing is watched.
    case countingOff
    /// Network monitoring itself is not running.
    case monitoringOff
    /// Turned on, and yet macOS is not running the packet filter.
    case notRunning

    /// `packetFilterRunning` is the extension's own answer, nil until there is
    /// one. An extension from before it could say is never called working.
    public static func evaluate(
        isEnabled: Bool = true, monitoringActive: Bool, countingEnabled: Bool, packetFilterRunning: Bool?
    ) -> DecoyWatchState {
        guard isEnabled else { return .switchedOff }
        guard monitoringActive else { return .monitoringOff }
        guard countingEnabled else { return .countingOff }
        guard let packetFilterRunning else { return .checking }
        return packetFilterRunning ? .watching : .notRunning
    }
}
