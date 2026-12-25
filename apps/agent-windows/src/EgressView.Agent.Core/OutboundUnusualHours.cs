namespace EgressView.Agent.Core;

/// What one application sent in one hour, outside this network.
/// <param name="Destination">The one that was sent the most, and how much.</param>
public sealed record OutboundAppHour(double Start, string Application, ulong BytesOut, string Destination, ulong DestinationBytesOut);

/// Much sent at an hour the application is not usually active (P3-217). The
/// same rules and numbers as `OutboundUnusualHours.swift` on the Mac.
///
/// An unusual hour alone is too common to ask about: 384 on one Mac in 15
/// days, nearly all of them small. With an amount far above the application's
/// own usual hour it was a handful, few enough to answer.
///
/// The Mac also keeps the hour a connection began in, because there its bytes
/// are only written when it ends. Here they are written as they are sent,
/// about once a second, so the hour of the row is the hour of the sending.
public static class OutboundUnusualHours
{
    public const ulong MinimumBytes = 1 << 20;
    public const ulong Factor = 5;
    /// Days of <see cref="OutboundAppHour"/> to keep: the list window, and
    /// before its first day the days that day is compared with.
    public const int KeptDays = 30;

    /// One candidate per application and local day, its hours put together.
    /// An hour counts when the application was not seen at that hour of the
    /// day on any of the 14 days before, and it sent at least 1 MiB and five
    /// times the 90th percentile of its hours in those days.
    /// <param name="monitored">Monitored seconds by hour start.</param>
    public static IReadOnlyList<OutboundCandidate> Find(
        IReadOnlyList<OutboundAppHour> appHours, IReadOnlyDictionary<double, long> monitored, DateTimeOffset now, TimeZoneInfo zone)
    {
        // Before the first kept hour nothing says who was active, so a
        // monitored day from then would read as "not seen".
        if (appHours.Count == 0) return [];
        var recordedFrom = appHours.Min(row => row.Start);
        var known = new Dictionary<double, (int Hour, DateTime Day)>();
        (int Hour, DateTime Day) Local(double start)
        {
            if (known.TryGetValue(start, out var held)) return held;
            var local = TimeZoneInfo.ConvertTime(DateTimeOffset.FromUnixTimeSeconds((long)start), zone);
            return known[start] = (local.Hour, local.Date);
        }

        var watchedDays = new HashSet<DateTime>[24];
        for (var hour = 0; hour < 24; hour++) watchedDays[hour] = [];
        foreach (var (hour, seconds) in monitored)
            if (hour >= recordedFrom && seconds >= DailyChangeRules.MonitoredSecondsForHour) watchedDays[Local(hour).Hour].Add(Local(hour).Day);

        var oldest = TimeZoneInfo.ConvertTime(now.AddSeconds(-OutboundCandidateRules.ListWindow), zone).DateTime;
        var found = new List<OutboundCandidate>();
        foreach (var application in appHours.GroupBy(row => row.Application, StringComparer.Ordinal))
        {
            var days = application.GroupBy(row => Local(row.Start).Day).ToDictionary(group => group.Key, group => group.ToList());
            foreach (var (day, today) in days)
            {
                if (day < oldest) continue;
                var from = day.AddDays(-DailyChangeRules.ComparisonDays);
                var before = days.Where(item => item.Key >= from && item.Key < day).ToList();
                if (before.Count < DailyChangeRules.MinimumApplicationDays) continue;
                var seenAt = before.SelectMany(item => item.Value).Select(row => Local(row.Start).Hour).ToHashSet();
                var usual = before.SelectMany(item => item.Value).Select(row => row.BytesOut).Order().ToList();
                var yardstick = usual[(int)(0.9 * (usual.Count - 1))];
                if (yardstick > ulong.MaxValue / Factor) continue;
                var counted = today.Where(row => row.BytesOut >= MinimumBytes && row.BytesOut >= yardstick * Factor
                    && !seenAt.Contains(Local(row.Start).Hour)
                    && watchedDays[Local(row.Start).Hour].Count(watched => watched >= from && watched < day) >= DailyChangeRules.MinimumMonitoredDays)
                    .OrderBy(row => row.Start).ToList();
                if (counted.Count == 0) continue;
                var destination = counted.GroupBy(row => row.Destination, StringComparer.Ordinal)
                    .Select(group => (Name: group.Key, Bytes: Sum(group.Select(row => row.DestinationBytesOut))))
                    .OrderByDescending(item => item.Bytes).ThenBy(item => item.Name, StringComparer.Ordinal).First().Name;
                found.Add(new(OutboundCandidateKind.UnusualHour, new DateTimeOffset(day, zone.GetUtcOffset(day)).ToUniversalTime(),
                    application.Key, destination, Sum(counted.Select(row => row.BytesOut)), yardstick)
                {
                    UnusualHours = [.. counted.Select(row => DateTimeOffset.FromUnixTimeSeconds((long)row.Start))],
                });
            }
        }
        return found;
    }

    /// The list with the sends at unusual hours, newest first. Left alone
    /// while learning. An application and destination already listed for a day
    /// that overlaps is not asked about twice.
    public static OutboundCandidateReport Adding(this OutboundCandidateReport report, IReadOnlyList<OutboundCandidate> unusual, DateTimeOffset now)
    {
        if (report.State == OutboundCandidateState.Learning) return report;
        var cutoff = now.AddSeconds(-OutboundCandidateRules.ListWindow);
        var added = Newest(unusual.Where(item => item.At >= cutoff && !report.Candidates.Any(listed =>
            listed.Application == item.Application && listed.Destination == item.Destination
            && item.UnusualHours!.Any(hour => hour >= listed.At && hour < listed.At.AddDays(1))))).ToList();
        if (added.Count == 0) return report;
        return report with
        {
            // Beside the others' own limit, so these push none of them out.
            Candidates = [.. Newest(report.Candidates.Concat(added.Take(OutboundCandidateRules.ListLimit)))],
            Total = report.Total + added.Count,
            UnusualHourTotal = added.Count,
        };

        static IEnumerable<OutboundCandidate> Newest(IEnumerable<OutboundCandidate> candidates) =>
            candidates.OrderByDescending(item => item.At).ThenByDescending(item => item.Id, StringComparer.Ordinal);
    }

    /// The list for the Hub, which takes only the kinds it knows and refuses
    /// the whole list over one it does not.
    public static OutboundCandidateReport WithoutUnusualHours(this OutboundCandidateReport report) => report with
    {
        Candidates = [.. report.Candidates.Where(candidate => candidate.Kind != OutboundCandidateKind.UnusualHour)],
        Total = report.Total - report.UnusualHourTotal,
        UnusualHourTotal = 0,
    };

    private static ulong Sum(IEnumerable<ulong> values) => values.Aggregate(0UL, (sum, value) => sum > ulong.MaxValue - value ? ulong.MaxValue : sum + value);
}
