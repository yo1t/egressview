using System.Collections.Concurrent;
using System.Diagnostics;

namespace EgressView.Agent.Core;

/// Resolves a PID to a process name, and remembers the answer.
///
/// The uncached form loses the name the moment the process exits, and it
/// loses it for every later observation of the same flow -- not just the last
/// one. Half of this machine's flows arrived without a name for that reason,
/// and an observation without a name is dropped before delivery because the
/// Hub requires one. The Agent exists to replace the Hub's guessing with the
/// real name, so a flow that arrives nameless puts the Hub back to guessing.
///
/// Caching a PID is only safe with something that distinguishes one use of
/// that number from the next. Windows reuses PIDs, so an entry carries the
/// process start time and is refused for observations that predate it.
public sealed class ProcessNameResolver
{
    /// How long a name outlives the process it belongs to.
    ///
    /// Long enough to cover the events still in flight through the channel
    /// when a short-lived process exits, short enough that a PID handed to a
    /// different process later is unlikely to be answered from this entry. A
    /// wrong name is worse than no name: no name is visibly missing, while a
    /// wrong one is indistinguishable from a correct one.
    private static readonly TimeSpan DefaultRetention = TimeSpan.FromMinutes(2);

    /// Bounded so a machine that churns through PIDs cannot grow this without
    /// limit. Eviction drops the least recently confirmed entries.
    private const int MaxEntries = 8192;

    private readonly ConcurrentDictionary<int, Entry> cache = new();
    private readonly ConcurrentDictionary<int, byte> processesPresentAtStartup;
    private readonly ConcurrentDictionary<int, DateTimeOffset> startEventsWithoutName = new();
    private readonly TimeSpan retention;
    private readonly Func<int, LiveProcess?> probe;
    private readonly Func<DateTimeOffset> clock;
    private readonly string sessionId = Guid.NewGuid().ToString("N");
    private readonly ConcurrentDictionary<int, long> generations = new();
    /// When the newest owner of each PID started, from its start event.
    private readonly ConcurrentDictionary<int, DateTimeOffset> latestStarts = new();

    /// How long after a process ended its name still answers. Covers events
    /// timed just after the exit; past it, the PID may have been handed on by
    /// a start event that never arrived.
    private static readonly TimeSpan AfterExit = TimeSpan.FromSeconds(10);

    /// Do not ask Windows for the same process on every packet.
    ///
    /// Process.GetProcessById and Process.StartTime both cross into the OS. A
    /// busy connection can produce tens of thousands of ETW callbacks per
    /// second; doing those calls for every callback made event time advance at
    /// one tenth of wall time while the ETW buffers overflowed. Process start
    /// events update the cache immediately, and this interval is only the
    /// fallback for a lifecycle event that was missed.
    internal static readonly TimeSpan LiveProbeInterval = TimeSpan.FromSeconds(1);

    private long cacheHits, liveLookups, expired, pidReuseRejected, observedStarts, neverSeen;
    private long neverSeenAtStartup, neverSeenAfterStartup, invalidProcessId;
    private long neverSeenAfterStartProbeMiss, neverSeenWithoutStartEvent;

    public ProcessNameResolver() : this(DefaultRetention, ProbeLiveProcess, SnapshotProcessIds()) { }

    /// The probe is injectable so the reuse and expiry rules can be tested
    /// without waiting for real processes to start and exit.
    public ProcessNameResolver(TimeSpan retention, Func<int, LiveProcess?> probe,
        IEnumerable<int>? startupProcessIds = null, Func<DateTimeOffset>? clock = null)
    {
        this.retention = retention;
        this.probe = probe;
        this.clock = clock ?? (() => DateTimeOffset.UtcNow);
        processesPresentAtStartup = new ConcurrentDictionary<int, byte>(
            (startupProcessIds ?? []).Where(pid => pid > 0).Select(pid => new KeyValuePair<int, byte>(pid, 0)));
    }

    /// A process as it exists right now. StartedAt is absent when the process
    /// is visible but its start time is not readable.
    public readonly record struct LiveProcess(string Name, DateTimeOffset? StartedAt);

    /// Name and immutable owner of a PID at the time of an observation.
    /// The session/generation form is deliberately not durable across a
    /// collector restart when Windows refuses the process start time.
    public readonly record struct ResolvedProcess(string? Name, string InstanceId);

    private sealed record Entry(string Name, DateTimeOffset? StartedAt, DateTimeOffset LastSeenAlive,
        long Generation, DateTimeOffset? EndedAt = null);

    public long CacheHits => Interlocked.Read(ref cacheHits);
    public long LiveLookups => Interlocked.Read(ref liveLookups);
    public long Expired => Interlocked.Read(ref expired);
    public long PidReuseRejected => Interlocked.Read(ref pidReuseRejected);
    /// Names learned from process start events rather than by querying.
    public long ObservedStarts => Interlocked.Read(ref observedStarts);
    /// Observations for a PID this resolver never saw alive and never
    /// received a start event for. Nothing can name these: the process was
    /// already running when collection began, or its start was missed.
    public long NeverSeen => Interlocked.Read(ref neverSeen);
    /// Nameless observations whose PID existed when this resolver started.
    /// These identify the startup-snapshot gap without exposing the PID.
    public long NeverSeenAtStartup => Interlocked.Read(ref neverSeenAtStartup);
    /// Nameless observations whose PID was absent at startup. These point to
    /// a missed lifecycle event or a process that exited before probing.
    public long NeverSeenAfterStartup => Interlocked.Read(ref neverSeenAfterStartup);
    /// Nameless post-startup observations for a PID whose start event arrived,
    /// but whose process had already disappeared when it was queried.
    public long NeverSeenAfterStartProbeMiss => Interlocked.Read(ref neverSeenAfterStartProbeMiss);
    /// Nameless post-startup observations with no lifecycle start observed.
    public long NeverSeenWithoutStartEvent => Interlocked.Read(ref neverSeenWithoutStartEvent);
    /// Observations carrying PID zero or another unusable process identifier.
    public long InvalidProcessId => Interlocked.Read(ref invalidProcessId);
    public int Cached => cache.Count;

    public bool TryGetUnresolvedStart(int processId, out DateTimeOffset startedAt) =>
        startEventsWithoutName.TryGetValue(processId, out startedAt);

    /// <param name="observedAt">
    /// When the observation happened, not when it is being processed. Events
    /// reach here through a channel, so wall-clock time would judge staleness
    /// against the wrong moment.
    /// </param>
    public string? Resolve(int processId, DateTimeOffset observedAt) =>
        ResolveIdentity(processId, observedAt).Name;

    public ResolvedProcess ResolveIdentity(int processId, DateTimeOffset observedAt)
    {
        if (processId <= 0)
        {
            Interlocked.Increment(ref invalidProcessId);
            return new(null, FallbackInstance(processId));
        }

        // The lifecycle provider is the primary PID-reuse guard. Between its
        // events, reuse the in-memory answer for a bounded interval instead of
        // turning every network packet into two synchronous process queries.
        // The observation-time retention check remains here so a synthetic or
        // delayed event far beyond the process lifetime cannot extend a name.
        cache.TryGetValue(processId, out var cached);
        if (cached is not null && BelongsTo(processId, cached, observedAt) &&
            observedAt - cached.LastSeenAlive <= retention &&
            clock() - cached.LastSeenAlive < LiveProbeInterval)
        {
            Interlocked.Increment(ref cacheHits);
            return Identity(processId, cached);
        }

        var live = SafeProbe(processId);
        if (live is { } running)
        {
            Interlocked.Increment(ref liveLookups);
            var name = Sanitize(running.Name);
            if (name is null) return new(null, FallbackInstance(processId));
            // Remember the current owner for subsequent packets even when this
            // particular event predates it. If the PID was reused while an ETW
            // backlog was draining, the cached previous owner still answers
            // this old event; the new owner answers the next current one.
            //
            // Windows refuses the start time of many processes. The start
            // event gave it too, and using it keeps one process one identity
            // after the first answer is confirmed.
            var runningSince = running.StartedAt ?? KnownStart(processId);
            Remember(processId, new Entry(name, runningSince, ConfirmedAt(observedAt), Generation(processId)));
            if (runningSince is { } currentStart && observedAt < currentStart)
            {
                if (cached is not null && BelongsTo(processId, cached, observedAt))
                {
                    Interlocked.Increment(ref cacheHits);
                    return Identity(processId, cached);
                }
                Interlocked.Increment(ref pidReuseRejected);
                return new(null, FallbackInstance(processId));
            }
            return new(name, Instance(processId, runningSince));
        }

        // The process is gone. Its name is still the right answer for the
        // events it produced while it was alive.
        if (cached is null)
        {
            // Never seen alive and no start event for it. Distinguishing this
            // from an expired entry is what separates "started before we did"
            // from "we forgot", and those need different fixes.
            Interlocked.Increment(ref neverSeen);
            if (processesPresentAtStartup.ContainsKey(processId))
                Interlocked.Increment(ref neverSeenAtStartup);
            else
            {
                Interlocked.Increment(ref neverSeenAfterStartup);
                if (startEventsWithoutName.ContainsKey(processId))
                    Interlocked.Increment(ref neverSeenAfterStartProbeMiss);
                else
                    Interlocked.Increment(ref neverSeenWithoutStartEvent);
            }
            return new(null, FallbackInstance(processId));
        }

        if (!BelongsTo(processId, cached, observedAt))
        {
            // Another process held the PID then: one before the process we
            // cached, or one that started after it and could not be named.
            // The cached name used to answer for the second kind, so for up
            // to two minutes a short-lived process lent its name to whatever
            // was given its PID next.
            Interlocked.Increment(ref pidReuseRejected);
            return new(null, FallbackInstance(processId));
        }

        if (observedAt - cached.LastSeenAlive > retention)
        {
            Interlocked.Increment(ref expired);
            cache.TryRemove(processId, out _);
            return new(null, FallbackInstance(processId));
        }

        Interlocked.Increment(ref cacheHits);
        return Identity(processId, cached);
    }

    /// Record a process the moment it starts, before any of its traffic is
    /// seen.
    ///
    /// Querying at event time cannot help a process that is already gone by
    /// the time its first event is processed, and those are exactly the
    /// short-lived processes worth naming. Learning the name from the process
    /// start event removes the race instead of narrowing it.
    ///
    /// The image name arrives as a path; it is reduced to the bare name so it
    /// matches what Process.ProcessName produces. Two spellings of the same
    /// program would split its traffic in the Hub's per-application view.
    ///
    /// An exit event gives the same, and when the process ended.
    public string? Observe(int processId, string? imageName, DateTimeOffset startedAt, DateTimeOffset? endedAt = null)
    {
        if (processId <= 0) return null;
        processesPresentAtStartup.TryRemove(processId, out _);
        var name = Sanitize(BareName(imageName));
        if (name is null) return null;
        // The exit event of a process whose PID is already someone else's.
        // It names its own traffic still waiting, not the new owner.
        if (KnownStart(processId) > startedAt) return name;
        startEventsWithoutName.TryRemove(processId, out _);
        Interlocked.Increment(ref observedStarts);
        // The kernel keeps 14 characters of the name. A query gives it whole,
        // and the two spellings would count as two applications.
        if (cache.TryGetValue(processId, out var known) && known.Generation == Generation(processId)
            && (known.StartedAt is null || known.StartedAt == startedAt)
            && known.Name.StartsWith(name, StringComparison.OrdinalIgnoreCase)) name = known.Name;
        Remember(processId, new Entry(name, startedAt, ConfirmedAt(startedAt), Generation(processId), endedAt));
        return name;
    }

    /// The identity of a process that has just ended, which is not the PID's
    /// current owner when the exit event arrives after the PID was handed on.
    public ResolvedProcess IdentityOfStopped(int processId, DateTimeOffset startedAt, DateTimeOffset endedAt) =>
        KnownStart(processId) > startedAt ? new(null, Instance(processId, startedAt)) : ResolveIdentity(processId, endedAt);

    /// Marks a lifecycle boundary before a newly assigned PID can publish
    /// DNS or network events. Even without a readable start time, the new
    /// owner receives a new session-local identity.
    public void BeginProcessInstance(int processId)
    {
        if (processId <= 0) return;
        generations.AddOrUpdate(processId, 1, (_, value) => value + 1);
    }

    /// Learn the name of a process that has just started.
    ///
    /// <paramref name="programName"/> is the name the start event carried
    /// (KernelProcessStart). Without it the process is queried, which is a
    /// race: the event is handed over up to a second after it happened, and a
    /// short-lived process may already be gone.
    public void Learn(int processId, DateTimeOffset startedAt, string? programName = null)
    {
        if (processId <= 0) return;
        BeginProcessInstance(processId);
        latestStarts[processId] = startedAt;
        // Seeing a start proves this use of the PID is not the process that
        // was present in the initial snapshot, even if it exits before the
        // live-process query completes.
        processesPresentAtStartup.TryRemove(processId, out _);
        if (Sanitize(programName) is { } given)
        {
            startEventsWithoutName.TryRemove(processId, out _);
            Interlocked.Increment(ref observedStarts);
            Remember(processId, new Entry(given, startedAt, ConfirmedAt(startedAt), Generation(processId)));
            return;
        }
        if (SafeProbe(processId) is not { } running)
        {
            startEventsWithoutName[processId] = startedAt;
            return;
        }
        var name = Sanitize(running.Name);
        if (name is null)
        {
            startEventsWithoutName[processId] = startedAt;
            return;
        }
        startEventsWithoutName.TryRemove(processId, out _);
        Interlocked.Increment(ref observedStarts);
        Remember(processId, new Entry(name, running.StartedAt ?? startedAt, ConfirmedAt(startedAt), Generation(processId)));
    }

    internal static string? BareName(string? imageName)
    {
        if (string.IsNullOrWhiteSpace(imageName)) return null;
        var trimmed = imageName.Trim();
        var separator = trimmed.LastIndexOfAny(['\\', '/']);
        if (separator >= 0) trimmed = trimmed[(separator + 1)..];
        var dot = trimmed.LastIndexOf('.');
        if (dot > 0) trimmed = trimmed[..dot];
        return trimmed.Length == 0 ? null : trimmed;
    }

    private void Remember(int processId, Entry entry)
    {
        cache.AddOrUpdate(processId, entry, (_, existing) =>
        {
            // A different start time on the same PID means the number was
            // handed to a new process; the old name must not survive it.
            if (existing.StartedAt is { } previous && entry.StartedAt is { } current && previous != current)
            {
                Interlocked.Increment(ref pidReuseRejected);
                return entry;
            }
            return entry with { LastSeenAlive = Later(entry.LastSeenAlive, existing.LastSeenAlive) };
        });

        if (cache.Count > MaxEntries) Evict();
    }

    private void Evict()
    {
        foreach (var stale in cache.OrderBy(pair => pair.Value.LastSeenAlive).Take(cache.Count - (MaxEntries / 2)))
            cache.TryRemove(stale.Key, out _);
    }

    private LiveProcess? SafeProbe(int processId)
    {
        try { return probe(processId); }
        catch (Exception) { return null; }
    }

    private static LiveProcess? ProbeLiveProcess(int processId)
    {
        try
        {
            using var process = Process.GetProcessById(processId);
            DateTimeOffset? startedAt = null;
            // StartTime is denied for some processes even when the name is
            // readable. Losing it costs the reuse guard for that PID, not the
            // name, so it is not treated as a failure.
            try { startedAt = process.StartTime.ToUniversalTime(); } catch (Exception) { }
            return new LiveProcess(process.ProcessName, startedAt);
        }
        catch (Exception) { return null; }
    }

    private static IEnumerable<int> SnapshotProcessIds()
    {
        try
        {
            return Process.GetProcesses().Select(process =>
            {
                try { return process.Id; }
                finally { process.Dispose(); }
            }).ToArray();
        }
        catch (Exception) { return []; }
    }

    private static string? Sanitize(string? name) =>
        string.IsNullOrWhiteSpace(name) || name.Length > 256 || name.Any(char.IsControl) ? null : name;

    private static DateTimeOffset Later(DateTimeOffset a, DateTimeOffset b) => a > b ? a : b;

    /// Whether the cached process held the PID at that time: not before it
    /// started, not well after it ended, and not after another one started.
    private bool BelongsTo(int processId, Entry entry, DateTimeOffset observedAt) =>
        (entry.StartedAt is not { } startedAt || observedAt >= startedAt)
        && (entry.EndedAt is not { } endedAt || observedAt <= endedAt + AfterExit)
        && (entry.Generation == Generation(processId) || KnownStart(processId) is not { } next || observedAt < next);

    private long Generation(int processId) => generations.GetOrAdd(processId, 0);

    private DateTimeOffset? KnownStart(int processId) =>
        latestStarts.TryGetValue(processId, out var startedAt) ? startedAt : null;

    private ResolvedProcess Identity(int processId, Entry entry) =>
        new(entry.Name, Instance(processId, entry.StartedAt));

    private string Instance(int processId, DateTimeOffset? startedAt) => startedAt is { } value
        ? $"pid:{processId}:start:{value.ToUniversalTime().UtcTicks}"
        : FallbackInstance(processId);

    private string FallbackInstance(int processId) =>
        $"session:{sessionId}:pid:{processId}:generation:{Generation(processId)}";

    /// An observation timestamped in the past still confirms the process was
    /// alive now, so the later of the two is what the retention window runs
    /// from.
    private DateTimeOffset ConfirmedAt(DateTimeOffset observedAt) =>
        Later(observedAt, clock());
}
