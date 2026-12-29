using System.Text.Json;
using EgressView.Agent.Core;

/// How a destination's name was learned, from where it is read to where it is
/// shown (P3-227).
internal static class HostnameSourceTests
{
    private static readonly DateTimeOffset At = DateTimeOffset.UtcNow.AddMinutes(-30);
    private const string Address = "203.0.113.9";

    internal static void Run(Action<bool, string> assert, string directory)
    {
        SaysWhenAnAddressHasSeveralNames(assert);
        GoesWithTheName(assert, directory);
        StaysOnThisPc(assert, directory);
        LeavesOldNamesUnknown(assert, directory);
    }

    private static void SaysWhenAnAddressHasSeveralNames(Action<bool, string> assert)
    {
        var names = new DnsNameCache(TimeSpan.FromMinutes(10));
        string? Source(string process, DateTimeOffset at) => names.Resolve(process, Address, at, out var source) is null ? null : source;
        names.Observe("app", "one.example", Address, At);
        names.Observe("app", "one.example", Address, At.AddMinutes(1));
        assert(Source("app", At.AddMinutes(2)) == HostnameSources.Dns, "one name, asked for twice, is one name");
        names.Observe("other", "two.example", Address, At.AddMinutes(1));
        assert(Source("app", At.AddMinutes(2)) == HostnameSources.Dns, "what another application looked up says nothing about this one");
        names.Observe("app", "two.example", Address, At.AddMinutes(3));
        assert(Source("app", At.AddMinutes(4)) == HostnameSources.DnsSeveral, "two names led to the address");
        names.Observe("app", "two.example", Address, At.AddMinutes(9));
        assert(Source("app", At.AddMinutes(10)) == HostnameSources.DnsSeveral && Source("app", At.AddMinutes(12)) == HostnameSources.Dns, "until the other one is ten minutes old");
        assert(Source("app", At.AddMinutes(30)) is null, "no name, no source");
    }

    private static void GoesWithTheName(Action<bool, string> assert, string directory)
    {
        using var store = new ObservationStore(Path.Combine(directory, "hostname-source.db"));
        (string?, string?) After(int second, string? name, string? source)
        {
            store.WriteBatch([Observed(At.AddSeconds(second), name, source)]);
            var flow = store.ReadRecentFlows(50).Single();
            return (flow.RemoteHostname, flow.HostnameSource);
        }
        assert(After(0, null, HostnameSources.Dns) == (null, null), "without a name there is no source");
        assert(After(1, "one.example", HostnameSources.Dns) == ("one.example", "dns"), "looked up");
        assert(After(2, null, null) == ("one.example", "dns"), "an observation without a name takes nothing away");
        assert(After(3, "two.example", HostnameSources.Connection) == ("two.example", "connection"), "the connection's own word");
        assert(After(4, "two.example", HostnameSources.DnsSeveral) == ("two.example", "connection"), "which stands while the name is the same");
        assert(After(5, "one.example", HostnameSources.Dns) == ("one.example", "dns"), "and goes with it when the name changes");

        var from = At.AddHours(-1);
        assert(store.ReadHistoryForExport(null, 100, 0).Single().HostnameSource == "dns", "the export reads the same rows");
        assert(store.ReadRecentObservations(50).All(row => row.HostnameSource is null && row.RemoteHostname is null), "a single observation is shown without either");
        var events = store.ReadObservationsSince(0, 100);
        assert(events.Rows.Count == 6 && events.Cursor > 0 && events.Rows.All(row => row.HostnameSource is null), "and the stream still knows where it is");

        var known = store.ReadRecentFlows(50).Single();
        var unnamed = known with { RemoteHostname = null, HostnameSource = null };
        var named = known with { RemoteHostname = "three.example", HostnameSource = HostnameSources.Connection };
        assert(ObservationFold.Apply([unnamed], [named], 50).Single().HostnameSource == "connection"
            && ObservationFold.Apply([known], [named], 50).Single().HostnameSource == "dns", "added to a row on the screen, it is the source of the name shown");

        var coalescer = new ObservationCoalescer();
        var second = ObservationCoalescer.Truncate(At);
        var summed = coalescer.Add(Observed(second, "one.example", HostnameSources.Dns)).Concat(coalescer.Add(Observed(second.AddMilliseconds(5), "one.example", HostnameSources.Dns)))
            .Concat(coalescer.Drain()).Single();
        assert(summed.HostnameSource == HostnameSources.Dns, "summing a second keeps it");
        var read = JsonSerializer.Deserialize<RecentFlow>(JsonSerializer.Serialize(known, JsonSerializerOptions.Web), JsonSerializerOptions.Web);
        assert(read == known && JsonSerializer.Deserialize<RecentFlow>(JsonSerializer.Serialize(known, JsonSerializerOptions.Web).Replace(",\"hostnameSource\":\"dns\"", ""), JsonSerializerOptions.Web)!.HostnameSource is null,
            "the window reads it, and does without from an older service");
    }

    /// It is for the person at this PC. Neither the Hub nor a file has it.
    private static void StaysOnThisPc(Action<bool, string> assert, string directory)
    {
        using var store = new ObservationStore(Path.Combine(directory, "hostname-source-sent.db"));
        store.DeliveryEnabled = true;
        store.WriteBatch([Observed(At, "one.example", HostnameSources.DnsSeveral)], true);
        var batch = store.PrepareDeliveryBatch(At.AddSeconds(5), 10)!;
        assert(batch.Observations.Single().RemoteHostname == "one.example" && !JsonSerializer.Serialize(batch).Contains("several"), "the Hub gets the name as before, and nothing more");
        assert(!ObservationCsv.Export(store.ReadHistoryForExport(null, 100, 0)).Contains("several"), "an exported file has the columns it had");
    }

    private static void LeavesOldNamesUnknown(Action<bool, string> assert, string directory)
    {
        var path = Path.Combine(directory, "hostname-source-v38.db");
        using (var store = new ObservationStore(path))
        {
            store.WriteBatch([Observed(At, "one.example", HostnameSources.Dns), Observed(At, "two.example", HostnameSources.Dns) with { LocalPort = 50001 }]);
            store.ExecuteForTesting("ALTER TABLE flows DROP COLUMN hostname_source; UPDATE schema_version SET version=38;");
        }
        using (var store = new ObservationStore(path))
        {
            var kept = store.ReadRecentFlows(50);
            assert(store.SchemaVersion == 39 && kept.Count == 2 && kept.All(row => row is { RemoteHostname: not null, HostnameSource: null, BytesSent: 100 }), "names kept before this have no source, and are all still there");
            store.WriteBatch([Observed(At.AddMinutes(1), "one.example", HostnameSources.Dns)]);
            assert(store.ReadRecentFlows(50).Single(row => row.LocalPort == 50000).HostnameSource == "dns", "a conversation that goes on has one");
        }
        using (var again = new ObservationStore(path)) assert(again.ReadRecentFlows(50).Count == 2, "and it opens again");
    }

    private static NetworkObservation Observed(DateTimeOffset at, string? name, string? source) =>
        new(at, 5, "TCP", "10.0.0.5", 50000, Address, 443, 100, 100, ObservationLayer.Logical, null, "etw", "App", name, "app-1", source);
}
