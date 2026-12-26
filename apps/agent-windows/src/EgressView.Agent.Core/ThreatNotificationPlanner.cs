namespace EgressView.Agent.Core;

/// One notice's worth of new threat matches: how many destinations, and the
/// matches kept for the history.
public sealed record ThreatNotice(IReadOnlySet<string> Addresses, IReadOnlyList<ThreatFinding> Kept, int More)
{
    /// Every match the notice was about, the ones past the limit too.
    internal IReadOnlyList<ThreatFinding> Told { get; init; } = [];
}

/// Decides when a threat match is worth interrupting someone for.
///
/// Ported from the Mac Agent's notification coordinator so the two platforms
/// agree about what reaches a person (P3-180):
///
/// - High confidence only (P3-19). URLhaus lists where malware was served
///   from, so a match on a file-sharing host says a file sat there, not that
///   the destination is hostile. Low-confidence matches stay in the Threats
///   tab; they do not interrupt anyone.
/// - Seen since the last scan, so opening the Agent does not replay the week.
/// - One notice per destination per day, remembered only once it was shown:
///   a notice the daily limit refused is tried again at the next scan.
/// - Not while delivery to the Hub is healthy. The Hub matches the same
///   destinations and notifies about them, and hearing it twice teaches
///   people to ignore both.
public sealed class ThreatNotificationPlanner
{
    /// Matches kept with one notice; the rest are counted.
    public const int DetailLimit = 10;
    public static readonly TimeSpan RepeatAfter = TimeSpan.FromDays(1);

    /// The addresses told, when, and the matches told about each.
    private readonly Dictionary<string, (DateTimeOffset At, IReadOnlyList<ThreatFinding> Told)> seen = new(StringComparer.OrdinalIgnoreCase);

    /// `muteOf` is the mute that covers a match, if there is one (P3-216
    /// C2-A). It leaves out that match, not its address: another application
    /// reaching the same place is told.
    public ThreatNotice? Plan(ThreatReport report, DateTimeOffset since, DateTimeOffset now, bool hubDeliveryHealthy,
        Func<ThreatFinding, NotificationMute?>? muteOf = null)
    {
        foreach (var stale in seen.Where(item => now - item.Value.At >= RepeatAfter).Select(item => item.Key).ToArray())
            seen.Remove(stale);
        if (hubDeliveryHealthy || report.Availability != "available") return null;
        var findings = muteOf is null ? report.Findings : [.. report.Findings.Where(finding => muteOf(finding) is null)];
        var addresses = findings
            .Where(finding => IsNews(finding, since, muteOf))
            .Select(finding => finding.Address)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (addresses.Count == 0) return null;
        // Newest first, as the Threats tab would show them the moment the
        // notice arrived.
        var matched = findings.Where(finding => addresses.Contains(finding.Address))
            .OrderByDescending(finding => finding.LastSeen).ToArray();
        var kept = matched.Take(DetailLimit).ToArray();
        return new(addresses, kept, matched.Length - kept.Length) { Told = matched };
    }

    /// The matches that would have been told, had they not been muted.
    public IReadOnlyList<(ThreatFinding Finding, NotificationMute Mute)> Held(ThreatReport report, DateTimeOffset since,
        bool hubDeliveryHealthy, Func<ThreatFinding, NotificationMute?> muteOf) =>
        hubDeliveryHealthy || report.Availability != "available" ? []
        : [.. report.Findings.Where(finding => IsNews(finding, since, muteOf))
            .Select(finding => (Finding: finding, Mute: muteOf(finding))).Where(item => item.Mute is not null)
            .Select(item => (item.Finding, item.Mute!))];

    /// An address is told once a day, whichever application reached it. But a
    /// notice is muted after it was read, so by then its address was told: from
    /// there on, that address is news again for whatever was not itself told.
    private bool IsNews(ThreatFinding finding, DateTimeOffset since, Func<ThreatFinding, NotificationMute?>? muteOf)
    {
        if (finding.Confidence != "high" || finding.LastSeen < since) return false;
        if (!seen.TryGetValue(finding.Address, out var last)) return true;
        return muteOf is not null && last.Told.Any(told => muteOf(told) is not null) && !last.Told.Any(told => SameMatch(told, finding));
    }

    private static bool SameMatch(ThreatFinding left, ThreatFinding right) =>
        string.Equals(left.Application, right.Application, StringComparison.OrdinalIgnoreCase)
        && string.Equals(left.RequestedName, right.RequestedName, StringComparison.OrdinalIgnoreCase);

    /// Called once the notice was shown, so a refused one is tried again.
    public void Accept(ThreatNotice notice, DateTimeOffset now)
    {
        foreach (var address in notice.Addresses)
        {
            List<ThreatFinding> told = seen.TryGetValue(address, out var last) ? [.. last.Told] : [];
            foreach (var match in notice.Told.Where(match => string.Equals(match.Address, address, StringComparison.OrdinalIgnoreCase)))
                if (!told.Any(known => SameMatch(known, match))) told.Add(match);
            seen[address] = (now, told);
        }
    }

    /// Whether delivery to the Hub is working well enough that the Hub, not
    /// this PC, is the one to say so. The same line the outage notice draws.
    public static bool HubDeliveryHealthy(DeliveryNotificationSample sample) =>
        sample.Active && !DeliveryNotificationTracker.IsFailure(sample.State) &&
        (sample.OldestPendingAt is not { } oldest || sample.ObservedAt - oldest < DeliveryNotificationTracker.OutageGrace);
}
