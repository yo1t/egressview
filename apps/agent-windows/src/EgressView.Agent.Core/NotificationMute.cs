using System.Text.Json;

namespace EgressView.Agent.Core;

/// What one mute covers: this kind of notice, about this application and this
/// destination (P3-216 C2-A). Never a whole application, never a whole kind.
///
/// <paramref name="Application"/> is null only for a device that tried a decoy
/// port of this PC: there the other end is the device, no application of this
/// PC took part, and <paramref name="Ports"/> says which decoys it may try.
public sealed record NotificationMuteSubject(string Kind, string? Application, string Destination, IReadOnlyList<int>? Ports = null)
{
    public const string Threat = "Threat";
    public const string OutboundAnomaly = "OutboundAnomaly";
    public const string DecoyPort = "DecoyPort";

    /// The name when there was one, because an address behind a name changes.
    public static NotificationMuteSubject? Of(ThreatFinding finding) =>
        Named(Threat, finding.Application, string.IsNullOrWhiteSpace(finding.RequestedName) ? finding.Address : finding.RequestedName);

    public static NotificationMuteSubject? Of(OutboundPair pair) => Named(OutboundAnomaly, pair.Application, pair.Destination);

    public static NotificationMuteSubject? Of(DecoyAttempt attempt) =>
        string.IsNullOrWhiteSpace(attempt.SourceAddress) || attempt.Ports.Count == 0 ? null
        : new(DecoyPort, null, attempt.SourceAddress.Trim(), [.. attempt.Ports.Distinct().Order()]);

    /// Null for traffic whose application is not known: "only this
    /// application" cannot be promised about it.
    private static NotificationMuteSubject? Named(string kind, string? application, string? destination)
    {
        var name = application?.Trim() ?? "";
        var place = WithoutAddress(destination?.Trim() ?? "").TrimEnd('.');
        return name.Length == 0 || place.Length == 0
            || name.Equals("Unknown", StringComparison.OrdinalIgnoreCase)
            || name.Equals(OutboundBaselineKeys.UnknownApplication, StringComparison.OrdinalIgnoreCase)
            ? null : new(kind, name, place);
    }

    /// An anomaly keeps "name (address)". The address behind a name changes,
    /// and a mute that kept it would hold back nothing the next time.
    internal static string WithoutAddress(string destination) =>
        destination.EndsWith(')') && destination.LastIndexOf(" (", StringComparison.Ordinal) is > 0 and var start
            && System.Net.IPAddress.TryParse(destination[(start + 2)..^1], out _) ? destination[..start] : destination;

    /// As a subject is made now: 0.1.224 kept the address with the name.
    internal NotificationMuteSubject Current => Kind == OutboundAnomaly ? Named(Kind, Application, Destination) ?? this : this;

    /// Whether a mute for this subject also covers `other`. For a decoy port,
    /// a device that goes on to try another service is news again.
    public bool Covers(NotificationMuteSubject other) =>
        Kind == other.Kind
        && string.Equals(Application, other.Application, StringComparison.OrdinalIgnoreCase)
        && string.Equals(Destination, other.Destination, StringComparison.OrdinalIgnoreCase)
        && (other.Ports ?? []).All((Ports ?? []).Contains);

    internal bool IsValid => Kind switch
    {
        Threat or OutboundAnomaly => Ports is null && Named(Kind, Application, Destination) is not null,
        DecoyPort => Application is null && !string.IsNullOrWhiteSpace(Destination) && Ports is { Count: > 0 },
        _ => false,
    };
}

public enum NotificationMuteState { Active, Expired, Removed }

/// One mute, and how many notices it has held back.
public sealed record NotificationMute(string Id, NotificationMuteSubject Subject, string Reason,
    DateTimeOffset MutedAt, DateTimeOffset ExpiresAt, DateTimeOffset? RemovedAt = null, int Held = 0, DateTimeOffset? LastHeldAt = null)
{
    public NotificationMuteState State(DateTimeOffset now) =>
        RemovedAt is not null ? NotificationMuteState.Removed
        // A clock that was set back must not make a mute outlast the longest
        // one that can be chosen.
        : now >= ExpiresAt || ExpiresAt - now > NotificationMutes.Longest + TimeSpan.FromHours(1) ? NotificationMuteState.Expired
        : NotificationMuteState.Active;

    internal DateTimeOffset EndedAt => RemovedAt is { } removed && removed < ExpiresAt ? removed : ExpiresAt;
}

/// The mutes of this PC, kept in a small file beside the notification history.
///
/// A mute holds back the Windows notice and nothing else: detection, the
/// Threats tab and the history go on. It is only ever made by the person, for
/// a time; an answer of "expected" does not make one (P3-193, P3-194).
///
/// Whatever cannot be read is not a mute. A damaged file costs notices the
/// person did not want, never one they did.
public sealed class NotificationMutes(string directory)
{
    public const string FileName = "notification-mutes.json";
    public const int Capacity = 50;
    public static readonly IReadOnlyList<int> DayChoices = [1, 7, 30];
    public static readonly TimeSpan Longest = TimeSpan.FromDays(30);
    /// How long one that ended is still listed, with what it held back.
    public static readonly TimeSpan EndedKeptFor = TimeSpan.FromDays(30);
    private static readonly TimeSpan CountedAgainAfter = TimeSpan.FromDays(1);

    private readonly object gate = new();
    private readonly Dictionary<string, DateTimeOffset> counted = new(StringComparer.OrdinalIgnoreCase);
    private List<NotificationMute> mutes = Read(Path.Combine(directory, FileName));

    /// Active ones first, the soonest to end on top, then those that ended,
    /// the latest on top.
    public IReadOnlyList<NotificationMute> List(DateTimeOffset now)
    {
        lock (gate)
        {
            return [.. mutes.Where(mute => Listed(mute, now))
                .OrderBy(mute => mute.State(now) != NotificationMuteState.Active)
                .ThenBy(mute => mute.State(now) == NotificationMuteState.Active ? mute.ExpiresAt.UtcTicks : -mute.EndedAt.UtcTicks)];
        }
    }

    /// Null when the time is not one of the choices, when the subject names no
    /// application or destination, or when there are already as many active
    /// mutes as are kept. Muting the same thing again sets its time anew and
    /// keeps its count.
    public NotificationMute? Add(NotificationMuteSubject subject, int days, string? reason, DateTimeOffset now)
    {
        if (!DayChoices.Contains(days) || !subject.IsValid) return null;
        lock (gate)
        {
            var known = mutes.FirstOrDefault(mute => mute.State(now) == NotificationMuteState.Active && mute.Subject.Covers(subject) && subject.Covers(mute.Subject));
            if (known is null && mutes.Count(mute => mute.State(now) == NotificationMuteState.Active) >= Capacity) return null;
            var added = new NotificationMute(known?.Id ?? Guid.NewGuid().ToString("N"), subject, OutboundCandidateJudgment.Clip(reason),
                now, now.AddDays(days), null, known?.Held ?? 0, known?.LastHeldAt);
            // Active ones are never dropped to make room; the oldest ended are.
            mutes = [added, .. mutes.Where(mute => mute.Id != added.Id && Listed(mute, now))
                .OrderBy(mute => mute.State(now) != NotificationMuteState.Active).ThenByDescending(mute => mute.EndedAt).Take(Capacity - 1)];
            Save();
            return added;
        }
    }

    /// The notice comes back from the next match on.
    public bool Remove(string id, DateTimeOffset now)
    {
        lock (gate)
        {
            var index = mutes.FindIndex(mute => mute.Id == id && mute.State(now) == NotificationMuteState.Active);
            if (index < 0) return false;
            mutes[index] = mutes[index] with { RemovedAt = now };
            Save();
            return true;
        }
    }

    public NotificationMute? For(NotificationMuteSubject? subject, DateTimeOffset now)
    {
        if (subject is null) return null;
        lock (gate) return mutes.FirstOrDefault(mute => mute.State(now) == NotificationMuteState.Active && mute.Subject.Covers(subject));
    }

    /// Whether anything of this kind about this destination is muted.
    public bool AnyAbout(string kind, string destination, DateTimeOffset now)
    {
        lock (gate) return mutes.Any(mute => mute.State(now) == NotificationMuteState.Active && mute.Subject.Kind == kind
            && string.Equals(mute.Subject.Destination, destination, StringComparison.OrdinalIgnoreCase));
    }

    /// With the notification history: what ended is history too. What is
    /// active stays, because it still decides something.
    public void ForgetEnded(DateTimeOffset now)
    {
        lock (gate) if (mutes.RemoveAll(mute => mute.State(now) != NotificationMuteState.Active) > 0) Save();
    }

    /// Counts a notice that was held back, and says whether it was news. The
    /// same match is met again at every scan; `about` tells it apart, and it
    /// counts once a day, as often as the notice itself would have come.
    public bool CountHeld(NotificationMute mute, string about, DateTimeOffset now)
    {
        lock (gate)
        {
            foreach (var old in counted.Where(item => now - item.Value >= CountedAgainAfter).Select(item => item.Key).ToArray()) counted.Remove(old);
            var index = mutes.FindIndex(item => item.Id == mute.Id);
            if (index < 0 || !counted.TryAdd(mute.Id + " " + about, now)) return false;
            mutes[index] = mutes[index] with { Held = mutes[index].Held + 1, LastHeldAt = now };
            Save();
            return true;
        }
    }

    /// The mutes that account for an anomaly, or none if it is to be told.
    ///
    /// An anomaly is about everything this PC sent in fifteen minutes, so one
    /// muted upload must not hide another. It is held back only when the rest,
    /// without what the muted pairs sent, would not have been unusual: below
    /// both the fixed floor and three times the usual level. The detector's own
    /// threshold is never lower than that. One spread over many destinations is
    /// always told; a few large transfers at once are not that.
    public IReadOnlyList<NotificationMute> Explaining(OutboundAnomalyRecord record, DateTimeOffset now)
    {
        if (record.IsSpread || record.Breakdown is not { Pairs: { } pairs } breakdown) return [];
        var muted = pairs.Select(pair => (pair.BytesOut, Mute: For(NotificationMuteSubject.Of(pair), now)))
            .Where(item => item.Mute is not null).ToArray();
        if (muted.Length == 0) return [];
        var rest = record.BytesOut;
        foreach (var (bytes, _) in muted) rest -= Math.Min(rest, bytes);
        var settings = new OutboundAnomalyDetector.Configuration();
        return rest < Math.Max((double)settings.AbsoluteBytesFloor, breakdown.UsualBytesOut * settings.MedianMultiplier)
            ? [.. muted.Select(item => item.Mute!).DistinctBy(mute => mute.Id)] : [];
    }

    private static bool Listed(NotificationMute mute, DateTimeOffset now) =>
        mute.State(now) == NotificationMuteState.Active || now - mute.EndedAt < EndedKeptFor;

    private void Save()
    {
        // A disk that refuses the file costs the mutes their memory across a
        // restart. The notices then come back, which is the safe side.
        try
        {
            Directory.CreateDirectory(directory);
            var target = Path.Combine(directory, FileName);
            var aside = target + ".new";
            File.WriteAllText(aside, JsonSerializer.Serialize(mutes));
            File.Move(aside, target, overwrite: true);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { }
    }

    private static List<NotificationMute> Read(string path)
    {
        try
        {
            return [.. (JsonSerializer.Deserialize<List<NotificationMute?>>(File.ReadAllText(path)) ?? []).OfType<NotificationMute>()
                .Where(mute => !string.IsNullOrEmpty(mute.Id) && mute.Subject is { IsValid: true } && mute.Reason is not null
                    && mute.ExpiresAt > mute.MutedAt && mute.ExpiresAt - mute.MutedAt <= Longest)
                .Select(mute => mute with { Subject = mute.Subject.Current }).DistinctBy(mute => mute.Id).Take(Capacity)];
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException) { return []; }
    }
}
