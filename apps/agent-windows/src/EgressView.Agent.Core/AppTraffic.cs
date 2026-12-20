using System.Text.Json;

namespace EgressView.Agent.Core;

public enum AppTrafficMeasure { Bytes, Transfers }

/// Bytes each way, and how many sends and receives carried them. Windows
/// reports a transfer, not a packet: one can hold several packets.
public sealed record AppTrafficCounts(long BytesIn, long BytesOut, long Transfers);

/// One application over the half hour. The steps are the finished ones,
/// oldest first; the one still filling up is in the totals only, as it would
/// draw every line falling to zero at its end.
public sealed record AppTrafficSeries(string Application, AppTrafficCounts Total,
    IReadOnlyList<long> StepBytesIn, IReadOnlyList<long> StepBytesOut, IReadOnlyList<long> StepTransfers);

/// <param name="Since">When counting started, or null before the first event.</param>
/// <param name="FirstStepAt">When the first step of every series began.</param>
/// <param name="Unnamed">Traffic of processes whose name Windows no longer gave.</param>
/// <param name="Gaps">The steps in which nothing was counted. An older service does not say.</param>
public sealed record AppTrafficReport(DateTimeOffset At, DateTimeOffset? Since, DateTimeOffset FirstStepAt,
    IReadOnlyList<AppTrafficSeries> Applications, AppTrafficCounts Unnamed, IReadOnlyList<AppTrafficGap>? Gaps = null);

/// Steps of a series, the last one included, in which nobody was counting.
/// No traffic and nobody counting are different things, and only the first may
/// be drawn as a line at zero.
public sealed record AppTrafficGap(int First, int Last);

/// Traffic by application over the last half hour, in steps of five seconds,
/// for the chart above the connection log. It is not written to the database
/// and not sent to the Hub. A file keeps it from one run of the service to the
/// next, so that an update or a restart does not empty the chart.
public sealed class AppTrafficHistory
{
    public static readonly TimeSpan Window = TimeSpan.FromMinutes(30);
    public static readonly TimeSpan Step = TimeSpan.FromSeconds(5);
    public static readonly int StepCount = (int)(Window / Step);

    private sealed class Tally
    {
        public long BytesIn, BytesOut, Transfers;

        public void Add(long bytesIn, long bytesOut, long transfers)
        {
            BytesIn += bytesIn;
            BytesOut += bytesOut;
            Transfers += transfers;
        }

        public AppTrafficCounts Counts => new(BytesIn, BytesOut, Transfers);
    }

    private sealed class Filled(long index)
    {
        public readonly long Index = index;
        public readonly Dictionary<string, Tally> Applications = new(StringComparer.Ordinal);
        public readonly Tally Unnamed = new();
    }

    private readonly object gate = new();
    private readonly List<Filled> steps = [];
    private DateTimeOffset? since;

    /// Stretches without counting, and when the one going on now began. An
    /// event is the only sign of traffic, so no event does not tell the two apart.
    private readonly List<(long First, long Last)> gaps = [];
    private long? pausedAt;

    /// Called for every send and receive, so it does no more than add.
    public void Record(DateTimeOffset at, string? application, long bytesIn, long bytesOut)
    {
        var index = IndexOf(at);
        lock (gate)
        {
            var step = steps.Count > 0 && steps[^1].Index == index ? steps[^1] : StepAt(index);
            since ??= at;
            if (string.IsNullOrEmpty(application)) { step.Unnamed.Add(bytesIn, bytesOut, 1); return; }
            if (!step.Applications.TryGetValue(application, out var tally)) step.Applications[application] = tally = new Tally();
            tally.Add(bytesIn, bytesOut, 1);
        }
    }

    public void Clear()
    {
        lock (gate) Forget();
    }

    private void Forget()
    {
        steps.Clear();
        gaps.Clear();
        since = null;
    }

    /// Nothing is counted from here until Resume. The step it falls in was
    /// counted in part, and is drawn.
    public void Pause(DateTimeOffset at)
    {
        lock (gate) pausedAt ??= IndexOf(at);
    }

    public void Resume(DateTimeOffset at)
    {
        lock (gate)
        {
            if (pausedAt is not { } paused) return;
            pausedAt = null;
            var index = IndexOf(at);
            if (index - paused > 1) gaps.Add((paused + 1, index - 1));
            gaps.RemoveAll(gap => gap.Last <= index - StepCount);
        }
    }

    public const string FileName = "app-traffic.json";

    private sealed record SavedStep(long Index, Dictionary<string, long[]> Applications, long[] Unnamed);

    private sealed record Saved(DateTimeOffset Since, long PausedAt, List<long[]> Gaps, List<SavedStep> Steps);

    /// Written once, as the service stops: every few minutes would be a steady
    /// stream of writes for half an hour of figures. Says whether there was
    /// anything to keep.
    public bool Save(string path, DateTimeOffset now)
    {
        Saved saved;
        lock (gate)
        {
            var oldest = IndexOf(now) - StepCount + 1;
            var kept = steps.Where(step => step.Index >= oldest)
                .Select(step => new SavedStep(step.Index, step.Applications.ToDictionary(item => item.Key, item => Numbers(item.Value)), Numbers(step.Unnamed)))
                .ToList();
            if (since is not { } began || kept.Count == 0) return false;
            saved = new(began, pausedAt ?? IndexOf(now), [.. gaps.Select(gap => new[] { gap.First, gap.Last })], kept);
        }
        var aside = path + ".new";
        File.WriteAllText(aside, JsonSerializer.Serialize(saved));
        File.Move(aside, path, overwrite: true);
        return true;

        static long[] Numbers(Tally tally) => [tally.BytesIn, tally.BytesOut, tally.Transfers];
    }

    /// Takes the file away as it reads it. It then exists only while the
    /// service is not running, and deleting the history has only memory to
    /// clear. Everything since it was saved is a gap, once Resume is called.
    public bool Restore(string path, DateTimeOffset now)
    {
        // Left by a service that was killed while it was writing.
        try { File.Delete(path + ".new"); }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { }
        Saved? saved;
        try
        {
            var text = File.ReadAllText(path);
            File.Delete(path);
            saved = JsonSerializer.Deserialize<Saved>(text);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException) { return false; }
        var current = IndexOf(now);
        if (saved is not { Steps: not null, Gaps: not null } || saved.PausedAt > current) return false;
        var kept = saved.Steps
            .Where(step => step is { Applications: not null } && step.Index > current - StepCount && step.Index <= current)
            .DistinctBy(step => step.Index).OrderBy(step => step.Index).ToList();
        if (kept.Count == 0 || kept.Exists(step => !IsTally(step.Unnamed) || step.Applications.Values.Any(numbers => !IsTally(numbers)))) return false;
        lock (gate)
        {
            if (steps.Count > 0) return false;
            foreach (var step in kept)
            {
                var filled = new Filled(step.Index);
                filled.Unnamed.Add(step.Unnamed[0], step.Unnamed[1], step.Unnamed[2]);
                foreach (var (application, numbers) in step.Applications)
                {
                    var tally = new Tally();
                    tally.Add(numbers[0], numbers[1], numbers[2]);
                    filled.Applications[application] = tally;
                }
                steps.Add(filled);
            }
            gaps.AddRange(saved.Gaps.Where(gap => gap is { Length: 2 }).Select(gap => (gap[0], gap[1])));
            since = saved.Since;
            pausedAt = saved.PausedAt;
            return true;
        }

        static bool IsTally(long[]? numbers) => numbers is { Length: 3 };
    }

    /// Positions in a series. What lies before counting began is the first.
    private List<AppTrafficGap> GapsFrom(long first, long current)
    {
        var all = new List<(long First, long Last)>(gaps);
        if (since is { } began) all.Insert(0, (first, Math.Min(IndexOf(began), steps.Count > 0 ? steps[0].Index : long.MaxValue) - 1));
        if (pausedAt is { } paused) all.Add((paused + 1, current));
        return [.. all.Select(gap => new AppTrafficGap((int)Math.Max(gap.First - first, 0), (int)Math.Min(gap.Last - first, StepCount - 2)))
            .Where(gap => gap.First <= gap.Last)];
    }

    /// <param name="keep">Added at the end when it is not among the leading
    /// ones, also with nothing left to show: a row somebody picked must not go
    /// away under them.</param>
    public AppTrafficReport Read(AppTrafficMeasure measure, DateTimeOffset now, int limit = 10, string? keep = null)
    {
        var current = IndexOf(now);
        var first = current - StepCount + 1;
        lock (gate)
        {
            var kept = steps.Where(step => step.Index >= first && step.Index <= current).ToArray();
            var totals = new Dictionary<string, Tally>(StringComparer.Ordinal);
            var unnamed = new Tally();
            foreach (var step in kept)
            {
                unnamed.Add(step.Unnamed.BytesIn, step.Unnamed.BytesOut, step.Unnamed.Transfers);
                foreach (var (application, tally) in step.Applications)
                {
                    if (!totals.TryGetValue(application, out var total)) totals[application] = total = new Tally();
                    total.Add(tally.BytesIn, tally.BytesOut, tally.Transfers);
                }
            }
            var leading = totals
                .OrderByDescending(item => measure == AppTrafficMeasure.Bytes ? item.Value.BytesIn + item.Value.BytesOut : item.Value.Transfers)
                .ThenBy(item => item.Key, StringComparer.Ordinal)
                .Take(limit).ToList();
            if (!string.IsNullOrEmpty(keep) && leading.TrueForAll(item => item.Key != keep))
                leading.Add(new(keep, totals.TryGetValue(keep, out var chosen) ? chosen : new Tally()));
            var series = new List<AppTrafficSeries>();
            foreach (var (application, total) in leading)
            {
                var (bytesIn, bytesOut, transfers) = (new long[StepCount - 1], new long[StepCount - 1], new long[StepCount - 1]);
                foreach (var step in kept)
                {
                    var position = step.Index - first;
                    if (position >= bytesIn.Length || !step.Applications.TryGetValue(application, out var tally)) continue;
                    (bytesIn[position], bytesOut[position], transfers[position]) = (tally.BytesIn, tally.BytesOut, tally.Transfers);
                }
                series.Add(new(application, total.Counts, bytesIn, bytesOut, transfers));
            }
            return new(now, since, new DateTimeOffset(first * Step.Ticks, TimeSpan.Zero), series, unnamed.Counts,
                GapsFrom(first, current));
        }
    }

    private Filled StepAt(long index)
    {
        // Something from well before the newest step means the clock was set
        // back: what is kept then says nothing about the time now shown. A
        // little before is a name that became known a few seconds late.
        if (steps.Count > 0 && steps[^1].Index - index >= StepCount / 10) Forget();
        var position = steps.Count;
        while (position > 0 && steps[position - 1].Index > index) position--;
        if (position > 0 && steps[position - 1].Index == index) return steps[position - 1];
        var step = new Filled(index);
        steps.Insert(position, step);
        var oldest = steps[^1].Index - StepCount + 1;
        steps.RemoveAll(item => item.Index < oldest);
        return step;
    }

    private static long IndexOf(DateTimeOffset at) => at.UtcTicks / Step.Ticks;
}
