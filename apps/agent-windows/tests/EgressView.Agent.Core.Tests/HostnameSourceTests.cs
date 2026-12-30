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
        SumsForACandidate(assert, directory);
    }

    /// A row of a candidate's connections says every way its name was learned.
    private static void SumsForACandidate(Action<bool, string> assert, string directory)
    {
        assert(HostnameSources.Together("dns", "connection") == "connection,dns" && HostnameSources.Together("connection,dns", "dns") == "connection,dns"
            && HostnameSources.Together(null, "dns") == "dns" && HostnameSources.Together("dns", null) == "dns" && HostnameSources.Together(null, null) is null, "each once, surest first");
        using var store = new ObservationStore(Path.Combine(directory, "hostname-source-candidate.db"));
        var now = DateTimeOffset.UtcNow;
        var hour = new DateTimeOffset(now.Year, now.Month, now.Day, now.Hour, 0, 0, TimeSpan.Zero).AddHours(-3);
        var coverage = store.BeginCoverage([], hour);
        store.EndCoverage(coverage, hour.AddHours(2));
        NetworkObservation Sent(int minute, int port, string address, string? name, string? source) =>
            Observed(hour.AddMinutes(minute), name, source) with { LocalPort = port, RemoteAddress = address };
        store.WriteBatch([
            Sent(1, 1, Address, "a.example.com", HostnameSources.Connection), Sent(2, 2, Address, "a.example.com", HostnameSources.Dns),
            Sent(3, 3, "203.0.113.10", "b.example.com", HostnameSources.DnsSeveral), Sent(4, 4, "203.0.113.10", null, null),
            Sent(5, 5, "203.0.113.11", "c.example.com", null),
            Sent(4, 14, "203.0.113.14", null, HostnameSources.Hidden), Sent(5, 15, "203.0.113.14", null, null),
            // Named only after its first second, by the connection itself.
            Sent(6, 6, "203.0.113.12", null, null), Sent(7, 6, "203.0.113.12", "d.example.com", HostnameSources.Connection),
            // The name changed: what is known is about the later one.
            Sent(8, 7, "203.0.113.13", "e.example.com", HostnameSources.Dns), Sent(9, 7, "203.0.113.13", "f.example.com", HostnameSources.Connection),
        ]);
        store.CaptureBaselineHours(now, maxHours: 100);
        var day = new DateTimeOffset(now.UtcDateTime.Date, TimeSpan.Zero);
        var evidence = store.ReadOutboundCandidateEvidence(new OutboundCandidate(OutboundCandidateKind.NewPair, day, "App", "example.com", 0, null));
        string? Of(string address, string name) => evidence.Flows.Single(flow => flow.Address == address && flow.Hostname == name).HostnameSource;
        assert(Of(Address, "a.example.com") == "connection,dns", "two connections, two ways");
        assert(evidence.Flows.Where(flow => flow.Address == "203.0.113.10").Sum(flow => flow.Connections) == 2
            && evidence.Flows.Any(flow => flow.Address == "203.0.113.10" && HostnameSources.Split(flow.HostnameSource).Contains("same-address")), "a name lent to a connection without one is a guess");
        assert(Of("203.0.113.11", "c.example.com") == "unknown", "an old name has no source");
        assert(Of("203.0.113.12", "d.example.com") == "connection", "the first second is the same connection's");
        assert(Of("203.0.113.13", "e.example.com") == "unknown" && Of("203.0.113.13", "f.example.com") == "connection", "a source is not lent to another name");
        var address = store.ReadOutboundCandidateEvidence(new OutboundCandidate(OutboundCandidateKind.NewPair, day, "App", "203.0.113.14", 0, null));
        assert(address.Flows.Single() is { Hostname: null, HostnameSource: "hidden", Connections: 2 }, "an address some connections hid behind says so");
        assert(evidence.BytesOut == 900 && evidence.Flows.Sum(flow => flow.Connections) == 9, "and nothing is counted twice");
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
        assert(After(0, null, HostnameSources.Hidden) == (null, "hidden") && After(0, null, null) == (null, "hidden"), "except that it was hidden, which stays");
        assert(After(1, "one.example", HostnameSources.Dns) == ("one.example", "dns"), "looked up");
        assert(After(2, null, null) == ("one.example", "dns"), "an observation without a name takes nothing away");
        assert(After(2, null, HostnameSources.Hidden) == ("one.example", "dns"), "nor does one that hid its destination");
        assert(After(3, "two.example", HostnameSources.Connection) == ("two.example", "connection"), "the connection's own word");
        assert(After(4, "two.example", HostnameSources.DnsSeveral) == ("two.example", "connection"), "which stands while the name is the same");
        assert(After(5, "one.example", HostnameSources.Dns) == ("one.example", "dns"), "and goes with it when the name changes");

        var from = At.AddHours(-1);
        assert(store.ReadHistoryForExport(null, 100, 0).Single().HostnameSource == "dns", "the export reads the same rows");
        assert(store.ReadRecentObservations(50).All(row => row.HostnameSource is null && row.RemoteHostname is null), "a single observation is shown without either");
        var events = store.ReadObservationsSince(0, 100);
        assert(events.Rows.Count == 9 && events.Cursor > 0 && events.Rows.All(row => row.HostnameSource is null), "and the stream still knows where it is");

        var known = store.ReadRecentFlows(50).Single();
        var unnamed = known with { RemoteHostname = null, HostnameSource = null };
        var hidden = unnamed with { HostnameSource = HostnameSources.Hidden };
        assert(ObservationFold.Apply([hidden], [unnamed], 50).Single().HostnameSource == "hidden" && ObservationFold.Apply([unnamed], [hidden], 50).Single().HostnameSource == "hidden", "a row on the screen stays marked as hidden");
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
