using EgressView.Agent.Core;

/// A period can reach past the records this PC keeps: single records for 14
/// days, hourly sums as long as chosen. Then the numbers say since when, and
/// nothing is compared with a period that is not there.
internal static class RecordedFromTests
{
    internal static void Run(Action<bool, string> assert, string directory)
    {
        var now = new DateTimeOffset(2026, 12, 29, 12, 0, 0, TimeSpan.Zero);
        var started = now.AddDays(-23);
        using var store = new ObservationStore(Path.Combine(directory, "recorded-from.db"));
        store.SetRetentionDays(30);
        store.BeginCoverage([], started);
        store.WriteBatch([.. new[] { 20, 10, 5, 1 }.Select(days => new NetworkObservation(now.AddDays(-days), 5, "TCP", "10.0.0.1", 41000 + days, "203.0.113.9", 443,
            100, 100, ObservationLayer.Logical, null, "etw", "Browser"))]);

        // Before any cleanup nothing is gone except what was never watched.
        var month = store.ReadPeriodAnalysis(now.AddDays(-30), now);
        assert(month.ConnectionsRecordedFrom == started && month.BytesRecordedFrom == started, "a PC watched for 23 days says since when");

        while (store.PruneRetentionBatch(now).TotalDeleted > 0) { }
        store.MarkRetentionMaintenanceCompleted(now);
        month = store.ReadPeriodAnalysis(now.AddDays(-30), now);
        assert(month.Connections == 3 && month.ConnectionsRecordedFrom == now.AddDays(-14) && month.BytesRecordedFrom == started,
            "over a month the connections start 14 days ago, and the bytes when watching began");
        var before = store.ReadPeriodAnalysis(now.AddDays(-60), now.AddDays(-30));
        assert(before.ConnectionsRecordedFrom >= before.To && before.BytesRecordedFrom >= before.To && month.Comparable(before) is null,
            "a month nobody recorded is not a month without traffic");

        var week = store.ReadPeriodAnalysis(now.AddDays(-7), now);
        var weekBefore = store.ReadPeriodAnalysis(now.AddDays(-14), now.AddDays(-7));
        assert(week is { ConnectionsRecordedFrom: null, BytesRecordedFrom: null } && ReferenceEquals(week.Comparable(weekBefore), weekBefore),
            "a week and the week before are both whole, and compared");
        var tenDays = store.ReadPeriodAnalysis(now.AddDays(-10), now);
        assert(tenDays.ConnectionsRecordedFrom is null && tenDays.Comparable(store.ReadPeriodAnalysis(now.AddDays(-20), now.AddDays(-10))) is null,
            "ten days are whole, but half of the ten before is gone, so they are not compared");

        var partial = AiInsightContextBuilder.Build(month, before);
        var json = AiInsightContextBuilder.Preview(partial);
        assert(partial.Previous is null && partial.RecordedFrom is { Connections: not null, MeasuredBytes: not null } && json.Contains("\"recordedFrom\"")
               && !json.Contains("\"previous\"") && !json.Contains("previousConnections"), "the AI is told since when, and gets no zero to compare with");
        json = AiInsightContextBuilder.Preview(AiInsightContextBuilder.Build(week, weekBefore));
        assert(!json.Contains("recordedFrom") && json.Contains("\"previous\""), "a whole period goes as before");
        assert(AgentAiClient.DeveloperInstruction.Contains("`recordedFrom`"), "and what it means");
    }
}
