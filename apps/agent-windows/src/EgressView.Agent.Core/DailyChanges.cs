namespace EgressView.Agent.Core;

public enum DailyChangeKind
{
    /// From <see cref="OutboundCandidateKind"/>; the same rules, unchanged.
    NewPair,
    AboveUsual,
    Machine,
    /// An application seen at an hour of the day it was not seen at on any
    /// monitored day of the comparison period.
    UnusualHour,
    /// From the candidates too: much sent at such an hour. Last, because the
    /// number goes between the service and the window.
    UnusualHourSend,
}

/// One row of "What was different today" (P3-217). The same as
/// `DailyChanges.swift` on the Mac.
/// <param name="Bytes">Sent for the candidate kinds; all bytes in that hour for an unusual hour.</param>
/// <param name="PeriodStart">The time the value is for. A candidate's day is the UTC day its rule counts in, so it is shown as a span.</param>
/// <param name="ComparedDays">For an unusual hour: how many monitored days the hour was compared over.</param>
/// <param name="CandidateId">The candidate this came from, to find its answer.</param>
/// <param name="UnmeasuredConnections">For an unusual hour: connections with no byte count, which <paramref name="Bytes"/> leaves out. 0 bytes with some of these is "not measured", not "nothing".</param>
public sealed record DailyChange(
    DailyChangeKind Kind,
    string? Application,
    string? Destination,
    ulong Bytes,
    ulong? UsualBytes,
    DateTimeOffset PeriodStart,
    DateTimeOffset PeriodEnd,
    int? ComparedDays,
    string? CandidateId,
    long UnmeasuredConnections = 0)
{
    public string Id => CandidateId ?? $"{Kind}|{PeriodStart.ToUnixTimeSeconds()}|{Application}";

    /// For <see cref="DailyChangeKind.UnusualHourSend"/>: the hours it was sent in.
    public IReadOnlyList<DateTimeOffset>? UnusualHours { get; init; }
}

/// <param name="HoursReady">False until enough days of an hour were monitored to call any hour unusual.</param>
/// <param name="MonitoredShare">Share of today's complete hours that were monitored; null before the first complete hour, which is not 0%.</param>
/// <param name="Changes">Candidates first, newest first, then the unusual hours of at least <see cref="DailyChangeRules.UnusualHourMainBytes"/>, largest first.</param>
/// <param name="SmallerUnusualHours">Every other unusual hour, largest first. Kept in full: a program that checks in with a few bytes at an odd hour can matter too.</param>
public sealed record DailyChangeReview(
    OutboundCandidateState CandidateState,
    double MonitoredHours,
    bool HoursReady,
    double? MonitoredShare,
    DateTimeOffset DayStart,
    DateTimeOffset GeneratedAt,
    IReadOnlyList<DailyChange> Changes,
    IReadOnlyList<DailyChange> SmallerUnusualHours);

public enum DailyChangeTopic
{
    /// <see cref="DailyChangeKind.AboveUsual"/> and <see cref="DailyChangeKind.Machine"/>: both compare an amount with its usual.
    AboveUsual,
    UnusualHourSend,
    NewPair,
    UnusualHour,
}

/// One application's changes of one kind.
/// <param name="Name">Null for this PC as a whole.</param>
/// <param name="Changes">Unusual hours in time order; the candidate kinds as the review has them.</param>
public sealed record DailyChangeApplication(string? Name, IReadOnlyList<DailyChange> Changes)
{
    /// Only for unusual hours, which never overlap. Candidates can count the
    /// same bytes (an application's day and the PC's), so their amounts are
    /// not added up.
    public ulong TotalBytes => Changes.Aggregate(0UL, (sum, change) => sum > ulong.MaxValue - change.Bytes ? ulong.MaxValue : sum + change.Bytes);
    public long UnmeasuredConnections => Changes.Sum(change => change.UnmeasuredConnections);

    /// Hours that follow each other as one span: 2:00-5:00, not three entries.
    public IReadOnlyList<(DateTimeOffset Start, DateTimeOffset End)> Spans => Join(Changes.Select(change => (change.PeriodStart, change.PeriodEnd)));

    /// Whole hours by their starts.
    public static IReadOnlyList<(DateTimeOffset Start, DateTimeOffset End)> SpansOf(IEnumerable<DateTimeOffset> hours) => Join(hours.Select(hour => (hour, hour.AddHours(1))));

    private static List<(DateTimeOffset Start, DateTimeOffset End)> Join(IEnumerable<(DateTimeOffset Start, DateTimeOffset End)> periods)
    {
        var spans = new List<(DateTimeOffset Start, DateTimeOffset End)>();
        foreach (var (start, end) in periods.OrderBy(period => period.Start))
        {
            if (spans.Count > 0 && start <= spans[^1].End) spans[^1] = (spans[^1].Start, end > spans[^1].End ? end : spans[^1].End);
            else spans.Add((start, end));
        }
        return spans;
    }
}

/// The changes of one kind, one entry per application, so the reason is said
/// once and an application with several hours is one line. The same as
/// `DailyChangeSection` on the Mac.
/// <param name="Smaller">Unusual hours only: the applications whose hours add up to less than <see cref="DailyChangeRules.UnusualHourMainBytes"/>. Shown on request, never dropped.</param>
public sealed record DailyChangeSection(
    DailyChangeTopic Topic,
    IReadOnlyList<DailyChangeApplication> Applications,
    IReadOnlyList<DailyChangeApplication> Smaller)
{
    /// Every change once, except the unusual hours of an application that is
    /// already asked about for one: those are <see cref="OtherUnusualHours"/>.
    /// Kinds with nothing in them are left out.
    /// Not a property of the review, which is sent between processes as it is.
    public static IReadOnlyList<DailyChangeSection> From(DailyChangeReview review)
    {
        var sections = new List<DailyChangeSection>();
        // The smaller ones are null from a service older than this window, for
        // the moment an update has replaced one and not the other.
        var asked = review.Changes.Where(change => change.Kind == DailyChangeKind.UnusualHourSend).Select(change => change.Application).ToHashSet();
        var byTopic = review.Changes.Concat(review.SmallerUnusualHours ?? [])
            .Where(change => change.Kind != DailyChangeKind.UnusualHour || !asked.Contains(change.Application)).ToLookup(change => change.Kind switch
        {
            DailyChangeKind.NewPair => DailyChangeTopic.NewPair,
            DailyChangeKind.UnusualHourSend => DailyChangeTopic.UnusualHourSend,
            DailyChangeKind.UnusualHour => DailyChangeTopic.UnusualHour,
            _ => DailyChangeTopic.AboveUsual,
        });
        foreach (var topic in Enum.GetValues<DailyChangeTopic>())
        {
            var applications = byTopic[topic].GroupBy(change => change.Application, StringComparer.Ordinal)
                .Select(group => new DailyChangeApplication(group.Key, [.. group])).ToList();
            if (applications.Count == 0) continue;
            if (topic != DailyChangeTopic.UnusualHour)
            {
                sections.Add(new(topic, applications, []));
                continue;
            }
            applications = [.. applications
                .Select(application => application with { Changes = [.. application.Changes.OrderBy(change => change.PeriodStart)] })
                .OrderByDescending(application => application.TotalBytes).ThenBy(application => application.Name, StringComparer.Ordinal)];
            sections.Add(new(topic,
                [.. applications.Where(application => application.TotalBytes >= DailyChangeRules.UnusualHourMainBytes)],
                [.. applications.Where(application => application.TotalBytes < DailyChangeRules.UnusualHourMainBytes)]));
        }
        return sections;
    }

    /// The application's other unusual hours today, in time order: too little
    /// sent in them to ask about, but not dropped.
    public static IReadOnlyList<DailyChange> OtherUnusualHours(DailyChangeReview review, DailyChange change) =>
        change.UnusualHours is not { } sent ? [] : [.. review.Changes.Concat(review.SmallerUnusualHours ?? [])
            .Where(other => other.Kind == DailyChangeKind.UnusualHour && other.Application == change.Application && !sent.Contains(other.PeriodStart))
            .OrderBy(other => other.PeriodStart)];
}

/// The same rules and numbers as `DailyChangeRules` on the Mac. Nothing here
/// is a verdict: a new pair is often an update, an unusual hour often a late
/// night. The list says what changed and what it was compared with.
public static class DailyChangeRules
{
    /// One application in one hour, destinations outside this network only.
    /// <param name="Unmeasured">Connections with no byte count, which <paramref name="Bytes"/> leaves out.</param>
    public sealed record AppHour(double Start, string Application, ulong Bytes, long Unmeasured = 0);

    /// Two weeks, so a weekly habit is in it at least twice.
    public const int ComparisonDays = 14;
    /// An hour is compared only once it was monitored on this many days.
    public const int MinimumMonitoredDays = 7;
    /// Half an hour of monitoring makes a day count for that hour.
    public const long MonitoredSecondsForHour = 1_800;
    /// An application seen on fewer days has no habit to differ from.
    public const int MinimumApplicationDays = 3;
    /// Unusual hours of at least this many bytes are listed at once; the rest
    /// open on request. The list used to keep the newest 30 whatever their
    /// size: on one PC that left out 421 MiB and 318 MiB on a day when most
    /// of the 73 found were under 100 KiB (2026-12-20).
    public const ulong UnusualHourMainBytes = 1UL << 20;

    public static DateTimeOffset DayStart(DateTimeOffset now, TimeZoneInfo zone, int daysBack = 0)
    {
        var date = TimeZoneInfo.ConvertTime(now, zone).Date.AddDays(-daysBack);
        return new DateTimeOffset(date, zone.GetUtcOffset(date));
    }

    /// <param name="monitored">Monitored seconds by UTC hour start, from the baseline.</param>
    /// <param name="appHours">The comparison period and today, from the chart history.</param>
    public static DailyChangeReview Review(
        OutboundCandidateReport report, IReadOnlyList<AppHour> appHours, IReadOnlyDictionary<double, long> monitored,
        DateTimeOffset now, TimeZoneInfo zone)
    {
        var dayStart = DayStart(now, zone);
        var today = (double)dayStart.ToUnixTimeSeconds();
        var current = now.ToUnixTimeMilliseconds() / 1000d;
        var from = (double)DayStart(now, zone, ComparisonDays).ToUnixTimeSeconds();
        DateTimeOffset Local(double seconds) => TimeZoneInfo.ConvertTime(DateTimeOffset.FromUnixTimeMilliseconds((long)(seconds * 1000)), zone);
        DateTimeOffset At(double seconds) => DateTimeOffset.FromUnixTimeMilliseconds((long)(seconds * 1000));

        // Candidates whose day overlaps today, as the candidate list shows them.
        var candidates = report.Candidates
            // The day of an unusual hour is the local one; the others' is the UTC one.
            .Where(candidate => candidate.At.ToUnixTimeSeconds() < current && (candidate.Kind == OutboundCandidateKind.UnusualHour
                ? candidate.At.ToUnixTimeSeconds() >= today : candidate.At.ToUnixTimeSeconds() + 86_400 > today))
            .Select(candidate => new DailyChange(Kind(candidate.Kind), candidate.Application, candidate.Destination,
                candidate.BytesOut, candidate.UsualBytesOut, candidate.At,
                At(Math.Min(candidate.At.ToUnixTimeSeconds() + 86_400, current)), null, candidate.Id) { UnusualHours = candidate.UnusualHours })
            .OrderByDescending(change => change.PeriodStart).ThenByDescending(change => change.Id, StringComparer.Ordinal)
            .ToList();

        // Which hours of the day were watched on enough past days.
        var watchedDays = new Dictionary<int, HashSet<DateTime>>();
        foreach (var (hour, seconds) in monitored)
        {
            if (hour < from || hour >= today || seconds < MonitoredSecondsForHour) continue;
            var local = Local(hour);
            if (!watchedDays.TryGetValue(local.Hour, out var days)) watchedDays[local.Hour] = days = [];
            days.Add(local.Date);
        }
        var hoursReady = watchedDays.Values.Any(days => days.Count >= MinimumMonitoredDays);

        var seenAt = new HashSet<(int, string)>();
        var seenOn = new Dictionary<string, HashSet<DateTime>>(StringComparer.Ordinal);
        var todayByHour = new Dictionary<double, Dictionary<string, (ulong Bytes, long Unmeasured)>>();
        foreach (var row in appHours)
        {
            if (row.Start < from || row.Start >= current) continue;
            if (row.Start >= today)
            {
                if (!todayByHour.TryGetValue(row.Start, out var applications)) todayByHour[row.Start] = applications = new(StringComparer.Ordinal);
                var held = applications.GetValueOrDefault(row.Application);
                applications[row.Application] = (held.Bytes + row.Bytes, held.Unmeasured + row.Unmeasured);
                continue;
            }
            var local = Local(row.Start);
            seenAt.Add((local.Hour, row.Application));
            if (!seenOn.TryGetValue(row.Application, out var days)) seenOn[row.Application] = days = [];
            days.Add(local.Date);
        }
        var unusual = new List<DailyChange>();
        foreach (var (start, applications) in todayByHour)
        {
            var hourOfDay = Local(start).Hour;
            var days = watchedDays.GetValueOrDefault(hourOfDay)?.Count ?? 0;
            if (days < MinimumMonitoredDays) continue;
            foreach (var (application, amount) in applications)
            {
                if ((seenOn.GetValueOrDefault(application)?.Count ?? 0) < MinimumApplicationDays || seenAt.Contains((hourOfDay, application))) continue;
                unusual.Add(new DailyChange(DailyChangeKind.UnusualHour, application, null, amount.Bytes, null,
                    At(start), At(Math.Min(start + 3_600, current)), days, null, amount.Unmeasured));
            }
        }
        // Largest first; the newer one first when they are the same size.
        unusual = [.. unusual.OrderByDescending(change => change.Bytes).ThenByDescending(change => change.PeriodStart).ThenByDescending(change => change.Application, StringComparer.Ordinal)];

        // Complete hours only: the current one has not been captured yet, and
        // counting it would show monitoring falling every time an hour began.
        var completeHours = (int)((current - today) / 3_600);
        long watched = 0;
        for (var index = 0; index < completeHours; index++)
            watched += Math.Min(3_600, monitored.GetValueOrDefault(today + index * 3_600d));
        double? share = completeHours == 0 ? null : (double)watched / (completeHours * 3_600L);

        return new DailyChangeReview(report.State, report.MonitoredHours, hoursReady, share, dayStart, now,
            [.. candidates, .. unusual.Where(change => change.Bytes >= UnusualHourMainBytes)],
            [.. unusual.Where(change => change.Bytes < UnusualHourMainBytes)]);
    }

    private static DailyChangeKind Kind(OutboundCandidateKind kind) => kind switch
    {
        OutboundCandidateKind.NewPair => DailyChangeKind.NewPair,
        OutboundCandidateKind.AboveUsual => DailyChangeKind.AboveUsual,
        OutboundCandidateKind.UnusualHour => DailyChangeKind.UnusualHourSend,
        _ => DailyChangeKind.Machine,
    };
}
