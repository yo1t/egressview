import Foundation

/// Decides which threat matches are worth a notice, and which a mute holds
/// back (P3-216 C2-A).
public struct ThreatNotificationPlanner: Sendable {
    public static let repeatAfter: TimeInterval = 86_400

    public struct Notice: Equatable, Sendable {
        public let addresses: Set<String>
        /// Every match at those addresses, newest first.
        public let findings: [ThreatFinding]
    }

    private struct Told: Sendable {
        var at: Date
        var findings: [ThreatFinding]
    }

    private var seen: [String: Told] = [:]

    public init() {}

    /// High confidence only (P3-19).
    ///
    /// URLhaus lists where malware was served from, so a match on github.com
    /// or s3.amazonaws.com says a file sat there -- not that the destination is
    /// hostile. Notifying on those means telling someone their normal use of
    /// Google Drive is a threat, every day, until they stop reading the
    /// notifications. The low-confidence matches are still recorded and still
    /// shown in the Threats tab; they just do not interrupt anyone.
    ///
    /// A mute leaves out the match it covers, not its address: another
    /// application reaching the same place is told.
    public func notice(
        _ report: ThreatReport, since: Date, now: Date, mutes: NotificationMuteList = NotificationMuteList()
    ) -> Notice? {
        let open = ThreatReport(
            findings: report.findings.filter { mutes.mute(for: NotificationMuteSubject($0), at: now) == nil },
            availability: report.availability
        )
        let notifiable = open.highConfidenceAddresses
        let addresses = Set(open.findings.filter {
            notifiable.contains($0.candidate.address) && isNews($0, since: since, now: now, mutes: mutes)
        }.map(\.candidate.address))
        guard !addresses.isEmpty else { return nil }
        // Newest first, as the Threats tab would show them the moment the
        // notice arrived.
        return Notice(addresses: addresses, findings: open.findings
            .filter { addresses.contains($0.candidate.address) }
            .sorted { $0.candidate.lastObservedAt > $1.candidate.lastObservedAt })
    }

    /// The matches that would have been told, had they not been muted.
    public func held(
        _ report: ThreatReport, since: Date, now: Date, mutes: NotificationMuteList
    ) -> [(finding: ThreatFinding, mute: NotificationMute)] {
        report.findings.compactMap { finding in
            guard finding.confidence == .high, isNews(finding, since: since, now: now, mutes: mutes),
                  let mute = mutes.mute(for: NotificationMuteSubject(finding), at: now) else { return nil }
            return (finding, mute)
        }
    }

    /// Called once the notice was accepted. One the daily limit refused is not
    /// remembered, so it is tried again.
    public mutating func told(_ notice: Notice, now: Date) {
        seen = seen.filter { now.timeIntervalSince($0.value.at) < Self.repeatAfter }
        for address in notice.addresses {
            var findings = seen[address]?.findings ?? []
            for finding in notice.findings where finding.candidate.address == address {
                if !findings.contains(where: { Self.sameMatch($0, finding) }) { findings.append(finding) }
            }
            seen[address] = Told(at: now, findings: findings)
        }
    }

    /// An address is told once a day, whichever application reached it. But a
    /// notice is muted after it was read, so by then its address was told: from
    /// there on, that address is news again for whatever was not itself told.
    private func isNews(
        _ finding: ThreatFinding, since: Date, now: Date, mutes: NotificationMuteList
    ) -> Bool {
        guard finding.candidate.lastObservedAt >= since else { return false }
        guard let last = seen[finding.candidate.address],
              now.timeIntervalSince(last.at) < Self.repeatAfter else { return true }
        return last.findings.contains { mutes.mute(for: NotificationMuteSubject($0), at: now) != nil }
            && !last.findings.contains { Self.sameMatch($0, finding) }
    }

    private static func sameMatch(_ left: ThreatFinding, _ right: ThreatFinding) -> Bool {
        NotificationMuteSubject.same(left.candidate.processName, right.candidate.processName)
            && NotificationMuteSubject.same(left.candidate.hostname ?? "", right.candidate.hostname ?? "")
    }
}
