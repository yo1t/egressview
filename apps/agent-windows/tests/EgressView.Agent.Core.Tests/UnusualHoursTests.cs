using System.Text;
using EgressView.Agent.Core;

/// Much sent at an hour the app is not usually active (P3-217), after
/// OutboundUnusualHoursTests.swift on the Mac.
internal static class UnusualHoursTests
{
    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException($"FAILED: {message}");
    }

    internal static void Run(string directory)
    {
        var tokyo = TimeZoneInfo.FindSystemTimeZoneById(OperatingSystem.IsWindows() ? "Tokyo Standard Time" : "Asia/Tokyo");
        var dailyNow = new DateTimeOffset(2026, 12, 22, 15, 30, 0, TimeSpan.FromHours(9));
        double Hour(int daysAgo, int hourOfDay) => DailyChangeRules.DayStart(dailyNow, tokyo, daysAgo).AddHours(hourOfDay).ToUnixTimeSeconds();
        Dictionary<double, long> Watched(int days)
        {
            var result = new Dictionary<double, long>();
            for (var day = 1; day <= days; day++) for (var hourOfDay = 0; hourOfDay < 24; hourOfDay++) result[Hour(day, hourOfDay)] = 3_600;
            for (var hourOfDay = 0; hourOfDay < 15; hourOfDay++) result[Hour(0, hourOfDay)] = 3_600;
            return result;
        }
        var ready = new OutboundCandidateReport(OutboundCandidateState.Ready, 400, 1, [], 0);

        const ulong mebi = 1 << 20;
        OutboundAppHour Row(int daysAgo, int at, ulong bytes, string destination = "relay.example") => new(Hour(daysAgo, at), "sync.exe", bytes, destination, bytes);
        OutboundAppHour[] Habit(ulong bytes, int days = 10) => [.. Enumerable.Range(1, days).Select(daysAgo => Row(daysAgo, 9, bytes))];
        IReadOnlyList<OutboundCandidate> Find(OutboundAppHour[] habit, int watched, params OutboundAppHour[] today) =>
            OutboundUnusualHours.Find([.. habit, .. today], Watched(watched), dailyNow, tokyo);
        var night = Find(Habit(100 << 10), 14, Row(0, 9, 900 * mebi), Row(0, 2, 3 * mebi), Row(0, 4, 5 * mebi, "other.example"), Row(0, 6, 10));
        Assert(night is [{ Kind: OutboundCandidateKind.UnusualHour, BytesOut: 8 * mebi, UsualBytesOut: 100 << 10, Destination: "other.example" }]
               && night[0].At == DailyChangeRules.DayStart(dailyNow, tokyo) && night[0].At.Offset == TimeSpan.Zero
               && night[0].UnusualHours!.Select(hour => (double)hour.ToUnixTimeSeconds()).SequenceEqual([Hour(0, 2), Hour(0, 4)]),
            "one entry a local day, its unusual hours together, without the usual hour and the small one");
        Assert(Find(Habit(100 << 10), 14, Row(0, 2, mebi - 1)).Count == 0 && Find(Habit(10 * mebi), 14, Row(0, 2, 50 * mebi - 1)).Count == 0
               && Find(Habit(10 * mebi), 14, Row(0, 2, 50 * mebi)).Count == 1, "at least 1 MiB and five times the usual hour");
        var large = Row(0, 2, 90 * mebi);
        Assert(Find(Habit(1), 6, large).Count == 0 && Find(Habit(1, 2), 14, large).Count == 0 && Find([], 14, large).Count == 0,
            "too few monitored days, or an app seen on too few, is not judged");
        Assert(Find(Habit(1, 4), 14, large).Count == 0, "monitored days from before the first kept hour say nothing about who was active");
        var morning = Find(Habit(1), 14, Row(0, 2, 3 * mebi))[0];
        Assert(morning.Destination != night[0].Destination && morning.Id == night[0].Id && morning.Id == $"unusualHour|{morning.At.ToUnixTimeSeconds()}.0|sync.exe|",
            "another hour later in the day keeps the answer already given");

        // 2:00 in Tokyo is in the UTC day before.
        var at = morning.UnusualHours![0];
        var same = new OutboundCandidate(OutboundCandidateKind.NewPair, new(at.Year, at.Month, at.Day, 0, 0, 0, TimeSpan.Zero), "sync.exe", "relay.example", 4 * mebi, null);
        var pairs = ready with { Candidates = [same], Total = 61 };
        Assert(pairs.Adding([morning], dailyNow) == pairs, "the same app and destination on the same day is not asked about twice");
        var both = pairs.Adding(night, dailyNow);
        Assert(both is { Total: 62, UnusualHourTotal: 1 } && both.Candidates.Select(item => item.Kind).SequenceEqual([OutboundCandidateKind.UnusualHour, OutboundCandidateKind.NewPair]), "added newest first");
        var learning = ready with { State = OutboundCandidateState.Learning };
        Assert(learning.Adding(night, dailyNow) == learning, "nothing is added while learning");
        // A Hub refuses the whole list over a kind it does not know.
        var toHub = OutboundCandidateSharePayload.Build(both, new Dictionary<string, OutboundCandidateJudgment>(), true, true, 150, dailyNow);
        Assert((int)toHub["total"]! == 61 && toHub["entries"]!.AsArray() is [var only] && (string)only!["kind"]! == "newPair", "the new kind and its count stay out of the list for the Hub");
        var toAi = AiInsightCandidateList.From(both);
        Assert(toAi.Entries[0] is { Kind: "unusualHour", LocalHours.Count: 2 } && toAi.Entries[1].LocalHours is null, "an AI is told the hours with it");

        // What is asked about is not also in the list to look over.
        var seen = new List<DailyChangeRules.AppHour>();
        foreach (var name in new[] { "sync.exe", "tool.exe" })
        {
            for (var daysAgo = 1; daysAgo <= 10; daysAgo++) seen.Add(new(Hour(daysAgo, 9), name, 1));
            seen.Add(new(Hour(0, 2), name, 4 * mebi));
            seen.Add(new(Hour(0, 5), name, 7));
        }
        var listedToday = DailyChangeRules.Review(ready.Adding([morning], dailyNow), seen, Watched(14), dailyNow, tokyo);
        var topics = DailyChangeSection.From(listedToday);
        Assert(topics.Select(section => section.Topic).SequenceEqual([DailyChangeTopic.UnusualHourSend, DailyChangeTopic.UnusualHour])
               && topics[1].Applications is [{ Name: "tool.exe" }] && topics[0].Applications[0].Changes[0].CandidateId == morning.Id,
            "an app asked about for an unusual hour is not listed again below");
        Assert(DailyChangeSection.OtherUnusualHours(listedToday, topics[0].Applications[0].Changes[0]) is [{ Bytes: 7 }], "its other, small hour is still told");
        Assert(DailyChangeRules.Review(ready with { Candidates = [morning with { At = morning.At.AddDays(-1) }], Total = 1 }, [], new Dictionary<double, long>(), dailyNow, tokyo).Changes.Count == 0,
            "its day is the local one, so yesterday's is over at midnight");

        // From the store: the amount on the list is the amount of the connections behind it.
        var unusualPath = Path.Combine(directory, "unusual-hours.db");
        var hourNow = DailyChangeRules.DayStart(DateTimeOffset.UtcNow, tokyo).AddHours(3).AddMinutes(30);
        DateTimeOffset When(int daysAgo, int hour, int minute = 1) => DailyChangeRules.DayStart(hourNow, tokyo, daysAgo).AddHours(hour).AddMinutes(minute);
        static NetworkObservation Out(DateTimeOffset at, string address, long bytes, string host) =>
                new(at, 700, "TCP", "10.0.0.5", 50_000, address, 443, bytes, 0, ObservationLayer.Logical, null, "etw", "sync.exe", host);
        OutboundCandidate Stored(ObservationStore store) => store.ReadOutboundCandidates(hourNow, tokyo).Candidates.Single(item => item.Kind == OutboundCandidateKind.UnusualHour);
        using (var store = new ObservationStore(unusualPath))
        {
            store.WriteBatch([.. Enumerable.Range(1, 12).Select(daysAgo => Out(When(daysAgo, 9), "203.0.113.7", 1_000, "a.relay.example")),
                Out(When(0, 2), "203.0.113.7", 3 << 20, "a.relay.example"), Out(When(0, 2, 5), "203.0.113.8", 2 << 20, "b.other.example"),
                Out(When(0, 2, 6), "192.168.1.20", 90 << 20, "nas.local")]);
            store.CaptureBaselineHours(hourNow, maxHours: 1000);
            // The PC was on all along; the fixture only has its traffic.
            var on = new StringBuilder("BEGIN; DELETE FROM baseline_hours;");
            for (var hour = When(13, 0, 0); hour.AddHours(1) <= hourNow; hour = hour.AddHours(1)) on.Append($"INSERT INTO baseline_hours VALUES('{hour.ToUniversalTime():O}',3600,0,1,1,1);");
            store.ExecuteForTesting(on.Append("COMMIT;").ToString());
        }
        using (var store = new ObservationStore(unusualPath))
        {
            var item = Stored(store);
            Assert(item is { Application: "sync.exe", BytesOut: 5 << 20, Destination: "relay.example" }, "every destination outside this network is added up, the largest one named");
            var detail = store.ReadOutboundCandidateDetail(item, hourNow, tokyo);
            Assert(detail.Evidence.BytesOut == item.BytesOut && detail.Evidence.Flows.Select(flow => flow.Address).SequenceEqual(["203.0.113.7", "203.0.113.8"])
                   && detail.Evidence.MonitoredShare == 1 && detail.Evidence.Start == When(0, 2, 0) && detail.Evidence.End == When(0, 3, 0), "the connections add up to it, over its hours alone");
            Assert(detail.Days.Count == 0 && detail.Hours.Count == 24 && detail.Hours.Where(hour => hour.IsCounted).Select(hour => hour.Hour).SequenceEqual([2])
                   && detail.Hours[2].DaysSeen == 0 && detail.Hours[9].DaysSeen == 12, "its page has the hours of the day the app is active");
            store.SetOutboundCandidateJudgment(item, OutboundCandidateVerdict.Expected, "nightly", hourNow);
            var before = item with { At = item.At.AddDays(-1) };
            Assert(store.ReadOutboundCandidateDetail(before, hourNow, tokyo).EarlierAnswers is [{ Note: "nightly" }]
                   && store.ReadOutboundCandidateDetail(new OutboundCandidate(OutboundCandidateKind.NewPair, item.At, "sync.exe", "relay.example", 1, null), hourNow, tokyo).EarlierAnswers.Count == 0,
                "an answer about unusual hours is an earlier answer to those alone");
            // An update must not make everyone wait two weeks: the history is there.
            store.ExecuteForTesting("DROP TABLE baseline_app_hours; DROP TABLE baseline_app_hours_state; ALTER TABLE flows DROP COLUMN hostname_source; UPDATE schema_version SET version=37;");
        }
        using (var store = new ObservationStore(unusualPath))
        {
            Assert(store.SchemaVersion == 39 && store.ReadOutboundCandidates(hourNow, tokyo).UnusualHourTotal == 0, "an earlier version's database gains the table, empty");
            Assert(store.CaptureBaselineHours(hourNow, maxHours: 1000) == 0 && Stored(store).BytesOut == 5 << 20, "and the next capture reads the history it still has");
            store.DeleteLocalHistory(null, hourNow);
            Assert(store.ReadOutboundCandidates(hourNow, tokyo).UnusualHourTotal == 0 && store.ReadOutboundCandidateDetail(Moved(), hourNow, tokyo).Hours.All(hour => hour.DaysSeen == 0),
                "deleting the history deletes what was made of it");
            OutboundCandidate Moved() => new(OutboundCandidateKind.UnusualHour, When(0, 0, 0), "sync.exe", null, 1, 1) { UnusualHours = [When(0, 2, 0)] };
        }
    }
}
