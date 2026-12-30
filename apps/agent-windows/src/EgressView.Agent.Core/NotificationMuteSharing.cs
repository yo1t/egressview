using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace EgressView.Agent.Core;

/// What a mute covers, as the Hub and both Agents write it
/// (`protocol/agent-notification-mutes/v1`, P3-216 C2-S).
public sealed partial record SharedMuteSubject(string Kind,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Application = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Destination = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Device = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<int>? Ports = null)
{
    public const string Threat = "threat";
    public const string DecoyPort = "decoyPort";
    /// UTF-16 code units, after cleaning. A name cut short could match another.
    private const int NameLimit = 255;

    /// Null for a kind only this product can mute.
    public static SharedMuteSubject? Of(NotificationMuteSubject subject) => subject.Kind switch
    {
        NotificationMuteSubject.Threat => new(Threat, subject.Application, subject.Destination),
        NotificationMuteSubject.DecoyPort => new(DecoyPort, Device: subject.Destination, Ports: subject.Ports),
        _ => null,
    };

    /// What this PC compares its own notices with.
    [JsonIgnore]
    public NotificationMuteSubject? Local => Key is null ? null : Kind == Threat
        ? new(NotificationMuteSubject.Threat, Clean(Application), Clean(Destination).TrimEnd('.'))
        : new(NotificationMuteSubject.DecoyPort, null, Clean(Device), [.. Ports!.Distinct().Order()]);

    /// What two subjects are compared by, or null for one that is not shared.
    /// ASCII letters only are lowercased: Swift, .NET and JavaScript disagree
    /// on the rest, and a mismatch would leave one side muted.
    [JsonIgnore]
    public string? Key
    {
        get
        {
            if (Kind == Threat)
            {
                var application = Fold(Clean(Application));
                var destination = Fold(Clean(Destination)).TrimEnd('.');
                return application.Length == 0 || destination.Length == 0 || application is "unknown" or "(unknown)" || OnlyNumber().IsMatch(application)
                    ? null : JsonSerializer.Serialize<string[]>([Threat, application, destination]);
            }
            if (Kind != DecoyPort) return null;
            var device = Fold(Clean(Device));
            var ports = (Ports ?? []).Distinct().Order().ToArray();
            return device.Length == 0 || ports.Length == 0 || ports.Any(port => port is < 1 or > 65535)
                ? null : JsonSerializer.Serialize<string[]>([DecoyPort, device, string.Join(',', ports)]);
        }
    }

    private static string Clean(string? value)
    {
        // Half a surrogate pair cannot be normalized: .NET refuses the text.
        if (value is null || !WellFormed(value)) return "";
        var text = value.Normalize(NormalizationForm.FormC).Trim(' ', '\t', '\r', '\n');
        return text.Length <= NameLimit ? text : "";
    }

    private static bool WellFormed(string value)
    {
        for (var index = 0; index < value.Length; index++)
        {
            if (!char.IsSurrogate(value[index])) continue;
            if (index + 1 >= value.Length || !char.IsSurrogatePair(value[index], value[index + 1])) return false;
            index++;
        }
        return true;
    }

    private static string Fold(string value) => string.Create(value.Length, value, static (span, from) =>
    {
        for (var index = 0; index < span.Length; index++)
            span[index] = char.IsAsciiLetterUpper(from[index]) ? (char)(from[index] | 0x20) : from[index];
    });

    [GeneratedRegex(@"^pid-[0-9]+\z")]
    private static partial Regex OnlyNumber();
}

/// One act of muting or taking back, on its way to the Hub.
public sealed record SharedMuteChange(string ChangeId, SharedMuteSubject Subject, string State,
    DateTimeOffset ChangedAt, DateTimeOffset? ExpiresAt, long BaseRevision);

/// What the Hub holds for one subject.
public sealed record SharedMuteEntry(string ChangeId, SharedMuteSubject Subject, string State,
    DateTimeOffset ChangedAt, DateTimeOffset? ExpiresAt, string Origin, long Revision);

/// The Hub's word on one change that was sent.
public sealed record SharedMuteResult(string ChangeId, string Result, string? Reason = null);

/// The Hub's answer. <paramref name="Results"/> is null when nothing was sent.
public sealed record SharedMuteAnswer(bool Sharing, long Version, DateTimeOffset HubTime,
    IReadOnlyList<SharedMuteEntry> Entries, IReadOnlyList<SharedMuteResult>? Results = null);

/// What this PC last knew of one subject.
/// <param name="Origin">"agent" for one made on this PC, "hub" for one made there.</param>
/// <param name="Revision">The Hub's number for it, or 0.</param>
/// <param name="Pending">Not settled with the Hub yet.</param>
/// <param name="Refused">Why the Hub did not take it: it stays on this PC alone.</param>
/// <param name="Unapplied">Held by the Hub, but there was no room for it here.</param>
public sealed record KnownMute(SharedMuteSubject Subject, string State, string Origin, string ChangeId, DateTimeOffset ChangedAt,
    DateTimeOffset? ExpiresAt, long Revision, bool Pending, string? Refused = null, bool Unapplied = false);

public enum SharedMuteAction { Keep, Resend, Mute, Unmute }

public sealed record SharedMuteOutcome(SharedMuteAction Action, bool Pending, long Revision,
    DateTimeOffset? ChangedAt = null, DateTimeOffset? ExpiresAt = null);

/// The rules both Agents take the Hub's answer in by, one subject at a time.
/// Tested against the shared samples.
public static class SharedMuteRules
{
    public const string Muted = "muted";
    public const string Removed = "removed";
    public const string FromAgent = "agent";
    public const string FromHub = "hub";
    private static readonly TimeSpan SkewTolerated = TimeSpan.FromSeconds(60);

    /// Only grows, and is saved before the request is sent.
    public static long NextRequestNumber(long last, DateTimeOffset now) => Math.Max(last + 1, now.ToUnixTimeMilliseconds());

    /// A mute past its end, or a removal older than any mute could be.
    public static bool IsOver(string state, DateTimeOffset changedAt, DateTimeOffset? expiresAt, DateTimeOffset now) =>
        state == Muted ? expiresAt is not { } end || end <= now : now - changedAt >= NotificationMutes.Longest;

    /// <param name="result">The Hub's word on a change of this subject, when
    /// this answers one.</param>
    /// <param name="entry">What the Hub holds, or null when it holds nothing.</param>
    public static SharedMuteOutcome Take(KnownMute? known, SharedMuteResult? result, SharedMuteEntry? entry,
        DateTimeOffset hubTime, DateTimeOffset receivedAt)
    {
        if (known is not null && IsOver(known.State, known.ChangedAt, known.ExpiresAt, receivedAt)) known = null;
        var revision = known?.Revision ?? 0;
        var pending = known?.Pending ?? false;
        if (known is not null && pending && result is not null)
        {
            if (result.ChangeId == known.ChangeId)
            {
                // Taken: what is here is what the Hub now has. Rejected: it
                // stays here only, and is not sent again.
                if (result.Result != "superseded") return new(SharedMuteAction.Keep, false, entry?.Revision ?? 0);
                pending = false;
            }
            // The one before it, also made here, was taken: the waiting change
            // was made knowing that one.
            else if (result.Result is "taken" or "alreadyTaken") revision = entry?.Revision ?? revision;
        }
        // Changed again since that was sent: the Hub decides once it has it.
        if (pending) return new(SharedMuteAction.Keep, true, revision);
        // The Hub lost something, as after a restore: tell it again.
        if (known is not null && revision > (entry?.Revision ?? 0))
            return entry is not null || known.Origin == FromAgent
                ? new(SharedMuteAction.Resend, true, 0) : new(SharedMuteAction.Unmute, false, 0);
        if (entry is null || (known is not null && entry.Revision == revision)) return new(SharedMuteAction.Keep, false, revision);
        var skew = receivedAt - hubTime;
        var shift = skew.Duration() > SkewTolerated ? skew : TimeSpan.Zero;
        var changedAt = Earlier(entry.ChangedAt + shift, receivedAt);
        if (entry.State != Muted || entry.ExpiresAt is not { } ends) return new(SharedMuteAction.Unmute, false, entry.Revision, changedAt);
        // It was made before it arrived, so it cannot have longer left than
        // was chosen, whatever a clock says.
        var length = ends - entry.ChangedAt;
        var expiresAt = Earlier(ends + shift, receivedAt + length);
        return new(expiresAt > receivedAt && length <= NotificationMutes.Longest ? SharedMuteAction.Mute : SharedMuteAction.Unmute,
            false, entry.Revision, changedAt, expiresAt);
    }

    private static DateTimeOffset Earlier(DateTimeOffset left, DateTimeOffset right) => left <= right ? left : right;
}

/// Where one mute stands with the Hub, for the list in Settings.
public enum MuteShare { NotSharing, Shared, OnlyThisPc, Refused }

/// Keeps the mutes of this PC and what the Hub holds for it the same, while
/// the person has that turned on (P3-216 C2-S). Lives beside the mutes, in the
/// window's process; the requests go out through the service, which has the
/// Agent's token (<see cref="NotificationMuteSharer"/>).
///
/// What to send is worked out from the mutes themselves, not from the buttons
/// pressed: a change made just before the window was killed is still sent.
public sealed class NotificationMuteSync
{
    public const string FileName = "notification-mute-sync.json";
    private sealed record Saved(bool On, List<KnownMute>? Known);

    private readonly object gate = new();
    private readonly NotificationMutes mutes;
    private readonly string directory;
    private readonly Dictionary<string, KnownMute> known = new(StringComparer.Ordinal);
    private bool on;

    public NotificationMuteSync(NotificationMutes mutes, string directory)
    {
        this.mutes = mutes;
        this.directory = directory;
        try
        {
            var saved = JsonSerializer.Deserialize<Saved>(File.ReadAllText(Path.Combine(directory, FileName)));
            on = saved?.On == true;
            foreach (var item in saved?.Known ?? [])
                if (item?.Subject?.Key is { } key && !string.IsNullOrEmpty(item.ChangeId)) known[key] = item;
        }
        // Nothing known is safe: every mute here is sent again.
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException) { }
    }

    public bool On { get { lock (gate) return on; } }

    /// Turned off, what came from the Hub goes and its notices come back.
    public void SetOn(bool value, DateTimeOffset now)
    {
        lock (gate)
        {
            if (on == value) return;
            on = value;
            known.Clear();
            if (!value) mutes.ForgetFromHub();
            Reconcile(now);
            Save();
        }
    }

    /// Whether anything here is waiting for the Hub.
    public bool HasChanges { get { lock (gate) return on && known.Values.Any(item => item.Pending); } }

    /// The mutes were changed here.
    public void Noticed(DateTimeOffset now) { lock (gate) if (Reconcile(now)) Save(); }

    public IReadOnlyList<SharedMuteChange> Changes(DateTimeOffset now)
    {
        lock (gate)
        {
            if (!on) return [];
            if (Reconcile(now)) Save();
            return [.. known.Values.Where(item => item.Pending).OrderBy(item => item.ChangedAt).Take(NotificationMuteSharer.MaximumChanges)
                .Select(item => new SharedMuteChange(item.ChangeId, item.Subject, item.State, item.ChangedAt, item.ExpiresAt, item.Revision))];
        }
    }

    /// <param name="sent">What this answers, or none for one that was only asked for.</param>
    public void TakeIn(SharedMuteAnswer answer, IReadOnlyList<SharedMuteChange> sent, DateTimeOffset receivedAt)
    {
        lock (gate)
        {
            // Turned off while it was on its way.
            if (!on) return;
            Reconcile(receivedAt);
            if (!answer.Sharing)
            {
                foreach (var (key, item) in known.ToArray())
                    if (item.Origin == SharedMuteRules.FromHub) { mutes.EndFromHub(key, receivedAt, receivedAt); known.Remove(key); }
                    else known[key] = item with { Pending = true, Revision = 0, Refused = null };
                Save();
                return;
            }
            var entries = new Dictionary<string, SharedMuteEntry>(StringComparer.Ordinal);
            foreach (var entry in answer.Entries) if (entry.Subject.Key is { } key) entries[key] = entry;
            var results = new Dictionary<string, SharedMuteResult>(StringComparer.Ordinal);
            foreach (var change in sent)
                if (change.Subject.Key is { } key && answer.Results?.FirstOrDefault(result => result.ChangeId == change.ChangeId) is { } result) results[key] = result;
            foreach (var key in known.Keys.Union(entries.Keys).ToArray())
            {
                var item = known.GetValueOrDefault(key);
                // There may be room for it by now.
                if (item is { Unapplied: true, Pending: false } && entries.ContainsKey(key)) item = item with { Revision = 0 };
                var entry = entries.GetValueOrDefault(key);
                var result = results.GetValueOrDefault(key);
                var outcome = SharedMuteRules.Take(item, result, entry, answer.HubTime, receivedAt);
                switch (outcome.Action)
                {
                    case SharedMuteAction.Keep when item is not null:
                        var refused = item.Pending && !outcome.Pending && result is { Result: "rejected" } ? result.Reason ?? "rejected" : item.Refused;
                        known[key] = item with { Pending = outcome.Pending, Revision = outcome.Revision, Refused = refused };
                        break;
                    case SharedMuteAction.Resend:
                        known[key] = item! with { Pending = true, Revision = 0, Refused = null };
                        break;
                    case SharedMuteAction.Mute:
                        var applied = mutes.TakeFromHub(key, entry!.Subject.Local!, entry.Origin == SharedMuteRules.FromHub,
                            outcome.ChangedAt!.Value, outcome.ExpiresAt!.Value, receivedAt);
                        known[key] = new(entry.Subject, SharedMuteRules.Muted, entry.Origin, entry.ChangeId, outcome.ChangedAt.Value, outcome.ExpiresAt,
                            outcome.Revision, false, Unapplied: !applied);
                        break;
                    case SharedMuteAction.Unmute:
                        mutes.EndFromHub(key, outcome.ChangedAt ?? receivedAt, receivedAt);
                        if (entry is null) known.Remove(key);
                        else known[key] = new(entry.Subject, SharedMuteRules.Removed, entry.Origin, entry.ChangeId, outcome.ChangedAt!.Value, null, outcome.Revision, false);
                        break;
                }
            }
            Save();
        }
    }

    public MuteShare Share(NotificationMute mute)
    {
        lock (gate)
        {
            if (!on) return MuteShare.NotSharing;
            if (SharedMuteSubject.Of(mute.Subject)?.Key is not { } key) return MuteShare.OnlyThisPc;
            return known.GetValueOrDefault(key)?.Refused is null ? MuteShare.Shared : MuteShare.Refused;
        }
    }

    /// Held by the Hub, but not here for want of room.
    public int NoRoomFor(DateTimeOffset now) { lock (gate) return on ? known.Values.Count(item => item.Unapplied && item.ExpiresAt > now) : 0; }

    /// Whether muting this would also mute it on the Hub.
    public bool WouldShare(NotificationMuteSubject subject) => On && SharedMuteSubject.Of(subject)?.Key is not null;

    /// Compares the mutes with what was last known of them. True when
    /// something is to be saved.
    private bool Reconcile(DateTimeOffset now)
    {
        var changed = false;
        foreach (var (key, item) in known.ToArray())
            if (SharedMuteRules.IsOver(item.State, item.ChangedAt, item.ExpiresAt, now)
                // The clock was set far back: not a mute here either.
                || item.ExpiresAt - now > NotificationMutes.Longest + TimeSpan.FromHours(1)) { known.Remove(key); changed = true; }
        if (!on) return changed;
        var all = mutes.List(now).Select(mute => (Mute: mute, Subject: SharedMuteSubject.Of(mute.Subject))).Where(item => item.Subject?.Key is not null)
            .GroupBy(item => item.Subject!.Key!, StringComparer.Ordinal).ToDictionary(group => group.Key, group => group.ToArray(), StringComparer.Ordinal);
        var active = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (key, group) in all)
        {
            var newest = group.Where(item => item.Mute.State(now) == NotificationMuteState.Active).OrderByDescending(item => item.Mute.MutedAt).FirstOrDefault();
            if (newest.Mute is not { } mute) continue;
            active.Add(key);
            var before = known.GetValueOrDefault(key);
            if (before is { State: SharedMuteRules.Muted } && before.ChangedAt == mute.MutedAt && before.ExpiresAt == mute.ExpiresAt) continue;
            known[key] = Changed(newest.Subject!, SharedMuteRules.Muted, mute.MutedAt, mute.ExpiresAt, before);
            changed = true;
        }
        foreach (var (key, item) in known.ToArray())
        {
            if (item.State != SharedMuteRules.Muted || item.Unapplied || active.Contains(key)) continue;
            var at = all.GetValueOrDefault(key)?.Max(row => row.Mute.RemovedAt);
            known[key] = Changed(item.Subject, SharedMuteRules.Removed, at is { } removed && removed >= item.ChangedAt ? removed : now, null, item);
            changed = true;
        }
        return changed;
    }

    private static KnownMute Changed(SharedMuteSubject subject, string state, DateTimeOffset at, DateTimeOffset? expiresAt, KnownMute? before) =>
        new(subject, state, SharedMuteRules.FromAgent, Guid.NewGuid().ToString("D"), at, expiresAt, before?.Revision ?? 0, true);

    private void Save()
    {
        try
        {
            Directory.CreateDirectory(directory);
            var target = Path.Combine(directory, FileName);
            File.WriteAllText(target + ".new", JsonSerializer.Serialize(new Saved(on, [.. known.Values])));
            File.Move(target + ".new", target, overwrite: true);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { }
    }
}
