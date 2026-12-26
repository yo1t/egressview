using System.Text.Json;

namespace EgressView.Agent.Core;

/// A service some decoy ports stand for. `Key` names its text in the UI.
public sealed record DecoyService(string Key, IReadOnlyList<int> Ports)
{
    /// In the order a person reads them; the same as the Mac Agent.
    public static readonly IReadOnlyList<DecoyService> All =
    [
        new("DecoyServiceTelnet", [23, 2323]),
        new("DecoyServiceRemoteDesktop", [3389]),
        new("DecoyServiceWindowsRemoteManagement", [5985, 5986]),
    ];

    public static DecoyService? For(int port) => All.FirstOrDefault(service => service.Ports.Contains(port));
}

/// One LAN device that tried a decoy port of this PC, as kept on this PC.
/// `At` is the start of the two-minute window it was counted in.
public sealed record DecoyAttempt(DateTimeOffset At, string SourceAddress, IReadOnlyList<int> Ports)
{
    /// Null for a summary that is not about a decoy port. A summary carries
    /// its ten lowest ports, so a scan of many ports names only the decoys
    /// among those; a scan is reported as a scan by the Hub either way.
    public static DecoyAttempt? From(InboundProbeSummary summary)
    {
        if (summary.NetworkProtocol != "tcp") return null;
        int[] ports = [.. summary.SamplePorts.Where(InboundProbeCounter.DecoyPorts.Contains)];
        return ports.Length == 0 ? null : new(summary.WindowStart, summary.SourceAddress, ports);
    }
}

/// The newest attempts, kept by the service in a small file beside the
/// database, so the window can show them with no Hub.
public sealed class DecoyAttemptLog(string directory)
{
    public const string FileName = "decoy-attempts.json";
    // Enough for the Network status card to count a busy month. It was 20,
    // which made a count over 30 days come out lower than what happened.
    public const int Capacity = 500;
    public static readonly TimeSpan KeptFor = TimeSpan.FromDays(30);

    private readonly object gate = new();
    private List<DecoyAttempt> attempts = Read(Path.Combine(directory, FileName));

    /// The attempts that fall inside a period, newest first.
    public static IReadOnlyList<DecoyAttempt> InPeriod(IReadOnlyList<DecoyAttempt> attempts, DateTimeOffset from, DateTimeOffset to) =>
        [.. attempts.Where(attempt => attempt.At >= from && attempt.At <= to)];

    /// Whether older attempts in a period may have been dropped to keep the
    /// list at its capacity, so a count from it is a lower bound.
    public static bool MayHaveDropped(IReadOnlyList<DecoyAttempt> attempts, DateTimeOffset from) =>
        attempts.Count >= Capacity && attempts.Min(attempt => attempt.At) > from;

    /// Newest first.
    public IReadOnlyList<DecoyAttempt> Recent(DateTimeOffset now)
    {
        lock (gate) return [.. attempts.Where(attempt => now - attempt.At < KeptFor)];
    }

    public bool Record(IEnumerable<InboundProbeSummary> summaries, DateTimeOffset now)
    {
        lock (gate)
        {
            var added = summaries.Select(DecoyAttempt.From).OfType<DecoyAttempt>()
                .Where(attempt => !attempts.Any(known => known.At == attempt.At && known.SourceAddress == attempt.SourceAddress))
                .ToList();
            if (added.Count == 0) return false;
            attempts = [.. added.Concat(attempts).Where(attempt => now - attempt.At < KeptFor)
                .OrderByDescending(attempt => attempt.At).Take(Capacity)];
            // A disk that refuses the file costs the list its memory across a
            // restart, not the collection.
            try
            {
                var target = Path.Combine(directory, FileName);
                var aside = target + ".new";
                File.WriteAllText(aside, JsonSerializer.Serialize(attempts));
                File.Move(aside, target, overwrite: true);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { }
            return true;
        }
    }

    private static List<DecoyAttempt> Read(string path)
    {
        try
        {
            return [.. (JsonSerializer.Deserialize<List<DecoyAttempt>>(File.ReadAllText(path)) ?? [])
                .Where(attempt => attempt is { SourceAddress: not null, Ports: not null })];
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException) { return []; }
    }
}

/// Decides which attempts to tell the person about: one notice per device per
/// day, as on the Hub (src/decoy-ports.js) and the Mac.
public sealed class DecoyNoticePlanner
{
    public static readonly TimeSpan RepeatAfter = TimeSpan.FromDays(1);
    /// After this the notice would be news about earlier in the day.
    public static readonly TimeSpan AnnounceWithin = TimeSpan.FromHours(1);

    private readonly Dictionary<string, DateTimeOffset> settled;

    /// `state` is what State returned before the window last closed.
    public DecoyNoticePlanner(string? state = null)
    {
        try { settled = state is null ? [] : JsonSerializer.Deserialize<Dictionary<string, DateTimeOffset>>(state) ?? []; }
        catch (JsonException) { settled = []; }
    }

    public string State => JsonSerializer.Serialize(settled);

    /// What a mute covers is left out (P3-216 C2-A). A notice is muted after
    /// it was read, so by then its device was told: from there on, that device
    /// is news again for a port that was not itself told.
    public IReadOnlyList<DecoyAttempt> Due(IReadOnlyList<DecoyAttempt> attempts, DateTimeOffset now, NotificationMutes? mutes = null) =>
        [.. attempts.Where(attempt => now - attempt.At < AnnounceWithin
            && mutes?.For(NotificationMuteSubject.Of(attempt), now) is null
            && (!Told(attempt.SourceAddress, now)
                || (mutes?.AnyAbout(NotificationMuteSubject.DecoyPort, attempt.SourceAddress, now) == true
                    && attempt.Ports.Any(port => !Told(PortKey(attempt.SourceAddress, port), now)))))];

    /// The attempts that would have been told, had they not been muted.
    public IReadOnlyList<(DecoyAttempt Attempt, NotificationMute Mute)> Held(IReadOnlyList<DecoyAttempt> attempts, DateTimeOffset now, NotificationMutes mutes) =>
        [.. attempts.Where(attempt => now - attempt.At < AnnounceWithin && !Told(attempt.SourceAddress, now))
            .Select(attempt => (Attempt: attempt, Mute: mutes.For(NotificationMuteSubject.Of(attempt), now)))
            .Where(item => item.Mute is not null).Select(item => (item.Attempt, item.Mute!))];

    private bool Told(string key, DateTimeOffset now) => settled.TryGetValue(key, out var last) && now - last < RepeatAfter;

    private static string PortKey(string address, int port) => $"{address}|{port}";

    /// Called once the person was told, here or by the Hub. A refused notice
    /// is not settled, so it is tried again.
    public void Settle(IReadOnlyList<DecoyAttempt> told, DateTimeOffset now)
    {
        foreach (var old in settled.Where(item => now - item.Value >= RepeatAfter).Select(item => item.Key).ToArray()) settled.Remove(old);
        foreach (var attempt in told)
        {
            settled[attempt.SourceAddress] = now;
            foreach (var port in attempt.Ports) settled[PortKey(attempt.SourceAddress, port)] = now;
        }
    }
}

/// Which attempts the person has looked at. An attempt is news until then,
/// however long ago it was and whether or not a notice was shown: the notice
/// names no device.
public sealed class DecoySeenAttempts
{
    private HashSet<string> seen;

    /// `state` is what State returned before the window last closed.
    public DecoySeenAttempts(string? state = null)
    {
        try { seen = string.IsNullOrEmpty(state) ? [] : JsonSerializer.Deserialize<HashSet<string>>(state) ?? []; }
        catch (JsonException) { seen = []; }
    }

    public string State => JsonSerializer.Serialize(seen);

    public IReadOnlyList<DecoyAttempt> Unseen(IReadOnlyList<DecoyAttempt> attempts) =>
        [.. attempts.Where(attempt => !seen.Contains(Key(attempt)))];

    /// `shown` is only what was on the screen, so an attempt that arrived while
    /// the person was reading stays unseen. `kept` is what the service still
    /// has; the rest is forgotten, which bounds what is stored.
    public void MarkSeen(IReadOnlyList<DecoyAttempt> shown, IReadOnlyList<DecoyAttempt> kept)
    {
        seen.UnionWith(shown.Select(Key));
        seen.IntersectWith(kept.Concat(shown).Select(Key));
    }

    public static int Devices(IReadOnlyList<DecoyAttempt> attempts) => attempts.Select(attempt => attempt.SourceAddress).Distinct().Count();

    private static string Key(DecoyAttempt attempt) =>
        string.Create(System.Globalization.CultureInfo.InvariantCulture, $"{attempt.At.ToUnixTimeSeconds()}|{attempt.SourceAddress}");
}

/// Whether the decoy ports are being watched, from what was measured rather
/// than from what was asked for. "watching" says the watch works; it does not
/// say the network is safe.
public static class DecoyWatch
{
    public const string Watching = "watching";
    /// The person does not want the decoy ports watched.
    public const string SwitchedOff = "switched-off";
    public const string MonitoringOff = "monitoring-off";
    /// Monitoring runs, and Windows would not give the events the attempts
    /// are seen in.
    public const string NotRunning = "not-running";

    /// What is left for the Hub when the decoy ports are not watched. A device
    /// trying many ports is still reported, without naming the decoys among
    /// them: the Hub would report those as attempts on a decoy port.
    public static IReadOnlyList<InboundProbeSummary> WithoutDecoyPorts(IEnumerable<InboundProbeSummary> summaries) =>
        [.. summaries.Where(summary => !summary.IsDecoyOnly).Select(summary => summary.NetworkProtocol != "tcp" ? summary
            : summary with { SamplePorts = [.. summary.SamplePorts.Where(port => !InboundProbeCounter.DecoyPorts.Contains(port))] })
            .Where(summary => summary.SamplePorts.Count > 0)];

    public static string Evaluate(bool monitoringEnabled, bool etwSessionActive, string? tcpipSourceError, bool switchedOn = true) =>
        !switchedOn ? SwitchedOff
        : !monitoringEnabled ? MonitoringOff
        : etwSessionActive && string.IsNullOrEmpty(tcpipSourceError) ? Watching : NotRunning;
}
