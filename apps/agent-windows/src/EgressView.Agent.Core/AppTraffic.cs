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
public sealed record AppTrafficReport(DateTimeOffset At, DateTimeOffset? Since, DateTimeOffset FirstStepAt,
    IReadOnlyList<AppTrafficSeries> Applications, AppTrafficCounts Unnamed);

/// Traffic by application over the last half hour, in steps of five seconds,
/// for the chart above the connection log. In memory only: it is not written
/// to the database and not sent to the Hub.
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
        lock (gate) { steps.Clear(); since = null; }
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
            return new(now, since, new DateTimeOffset(first * Step.Ticks, TimeSpan.Zero), series, unnamed.Counts);
        }
    }

    private Filled StepAt(long index)
    {
        // Something from well before the newest step means the clock was set
        // back: what is kept then says nothing about the time now shown. A
        // little before is a name that became known a few seconds late.
        if (steps.Count > 0 && steps[^1].Index - index >= StepCount / 10) { steps.Clear(); since = null; }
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
