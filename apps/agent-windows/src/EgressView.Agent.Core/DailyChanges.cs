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
            .Where(candidate => candidate.At.ToUnixTimeSeconds() + 86_400 > today && candidate.At.ToUnixTimeSeconds() < current)
            .Select(candidate => new DailyChange(Kind(candidate.Kind), candidate.Application, candidate.Destination,
                candidate.BytesOut, candidate.UsualBytesOut, candidate.At,
                At(Math.Min(candidate.At.ToUnixTimeSeconds() + 86_400, current)), null, candidate.Id))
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
        _ => DailyChangeKind.Machine,
    };
}
