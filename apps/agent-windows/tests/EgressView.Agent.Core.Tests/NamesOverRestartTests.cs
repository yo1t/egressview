using EgressView.Agent.Core;

/// A connection that stays open while the agent restarts keeps its name
/// (P3-227).
internal static class NamesOverRestartTests
{
    private const string Local = "192.168.1.5", Remote = "203.0.113.20";
    private static int databases;

    public static void Run(Action<bool, string> assert, string directory)
    {
        FindsTheNameItHad(assert, directory);
        GivesItOnlyWhileItIsOpen(assert);
    }

    private static NetworkObservation Seen(DateTimeOffset at, string? name, string? source, int port = 50_000, string? process = "Slack", string instance = "session:a:pid:7:generation:0", int pid = 7) =>
        new(at, pid, "TCP", Local, port, Remote, 443, 100, 200, ObservationLayer.Logical, null, "etw", process, name, instance, source);

    private static void FindsTheNameItHad(Action<bool, string> assert, string directory)
    {
        var now = DateTimeOffset.UtcNow;
        var open = new StartupFlow("TCP", Local, 50_000, Remote, 443, 7, "Slack", "session:b:pid:7:generation:0");

        StartupFlow After(Action<ObservationStore> before, StartupFlow? flow = null, bool fromConnections = true, double stoppedMinutesAgo = 0.5)
        {
            using var store = new ObservationStore(Path.Combine(directory, $"names-over-restart-{++databases}.db"));
            var id = store.BeginCoverage([], now.AddHours(-5));
            before(store);
            store.EndCoverage(id, now.AddMinutes(-stoppedMinutesAgo));
            return store.WithNamesFromBefore([flow ?? open], now, fromConnections)[0];
        }
        void Named(ObservationStore store) => store.WriteBatch([Seen(now.AddMinutes(-20), "wss.example.com", HostnameSources.Connection)]);

        assert(After(Named) is { Hostname: "wss.example.com", HostnameSource: "connection" }, "the same connection has its name again, and how it was learned");
        assert(After(Named, fromConnections: false).Hostname is null, "not one read from a connection, when that is off");
        assert(After(store => store.WriteBatch([Seen(now.AddMinutes(-20), "dns.example.com", HostnameSources.DnsSeveral)]), fromConnections: false) is { Hostname: "dns.example.com", HostnameSource: "dns-several" }, "one from DNS does not depend on it");
        assert(After(Named, stoppedMinutesAgo: 10).Hostname is null, "after a longer stop it may be another connection");
        foreach (var other in new[] { open with { LocalPort = 50_001 }, open with { RemoteAddress = "203.0.113.21" }, open with { RemotePort = 8443 }, open with { LocalAddress = "192.168.1.6" },
                     open with { ProcessId = 70 }, open with { ProcessName = "Other" }, open with { ProcessName = null }, open with { Protocol = "UDP" } })
            assert(After(Named, other).Hostname is null, $"another connection has none: {other}");
        assert(After(store => store.WriteBatch([Seen(now.AddMinutes(-20), "a.example.com", "dns", instance: "pid:7:start:100")]), open with { ProcessInstanceId = "pid:7:start:200" }).Hostname is null, "nor another process given the same number");
        assert(After(store => store.WriteBatch([Seen(now.AddMinutes(-20), "a.example.com", "dns", instance: "pid:7:start:100")]), open with { ProcessInstanceId = "pid:7:start:100" }).Hostname == "a.example.com", "the same process has");
        assert(After(store => { Named(store); store.RecordConnectionEnds([new ConnectionEnd(Local, 50_000, Remote, 443, now.AddMinutes(-10), now.AddHours(-1))]); }).Hostname is null, "one that ended is not the one open now");
        assert(After(store =>
        {
            // An older row stays open when the newest is the one closed.
            store.WriteBatch([Seen(now.AddHours(-1), "old.example.com", HostnameSources.Connection, instance: "session:older:pid:7:generation:0")]);
            Named(store);
            store.RecordConnectionEnds([new ConnectionEnd(Local, 50_000, Remote, 443, now.AddMinutes(-10), now.AddHours(-2))]);
        }).Hostname is null, "nor is a row before the one that ended");
        assert(After(store => store.WriteBatch([Seen(now.AddMinutes(-20), "a.example.com", "dns", instance: "session:older:pid:7:generation:0"), Seen(now.AddMinutes(-5), null, null)])).Hostname is null, "a name from before a time without names stays there");
        assert(After(store => store.WriteBatch([Seen(now.AddHours(-3), "a.example.com", "dns")])).Hostname is null, "nor one silent for hours");

        // Over two restarts, with nothing sent between them.
        using var kept = new ObservationStore(Path.Combine(directory, "names-over-restarts.db"));
        var first = kept.BeginCoverage([], now.AddHours(-1));
        Named(kept);
        kept.EndCoverage(first, now.AddMinutes(-4));
        var again = kept.WithNamesFromBefore([open], now.AddMinutes(-3), true);
        var second = kept.BeginCoverage(again, now.AddMinutes(-3));
        assert(kept.ReadRecentFlows(100).Count(flow => flow is { RemoteHostname: "wss.example.com", HostnameSource: "connection" }) == 2, "the new row shows it at once");
        kept.EndCoverage(second, now.AddMinutes(-1));
        assert(kept.WithNamesFromBefore([open with { ProcessInstanceId = "session:c:pid:7:generation:0" }], now, true)[0].Hostname == "wss.example.com", "and it lasts over the next one");
    }

    private static void GivesItOnlyWhileItIsOpen(Action<bool, string> assert)
    {
        var now = DateTimeOffset.UtcNow;
        HandshakeNameTable Table(string source)
        {
            var table = new HandshakeNameTable();
            table.Carry([new StartupFlow("TCP", Local, 50_000, Remote, 443, 7, "Slack") { Hostname = "wss.example.com", HostnameSource = source }]);
            return table;
        }
        var read = Table(HostnameSources.Connection);
        assert(read.Name(Seen(now, null, null)) is { RemoteHostname: "wss.example.com", HostnameSource: "connection" }, "what it sends next has the name");
        assert(read.Name(Seen(now, "guess.example.com", "dns")).RemoteHostname == "wss.example.com", "which it said itself, so before one from DNS");
        assert(Table(HostnameSources.Dns).Name(Seen(now, "newer.example.com", "dns")).RemoteHostname == "newer.example.com", "one from DNS gives way to a newer one");
        assert(read.Name(Seen(now, null, null, port: 50_001)).RemoteHostname is null && read.Name(Seen(now, null, null, pid: 8)).RemoteHostname is null, "another connection has not");

        foreach (var reversed in new[] { false, true })
        {
            var table = Table(HostnameSources.Connection);
            if (reversed) table.EndCarried(Remote, 443, Local, 50_000, now); else table.EndCarried(Local, 50_000, Remote, 443, now);
            assert(table.Name(Seen(now.AddSeconds(-1), null, null)).RemoteHostname == "wss.example.com", "what was sent before the end still has it");
            assert(table.Name(Seen(now.AddSeconds(1), null, null)).RemoteHostname is null, "the next connection with the same ports has not");
        }
        read.Add(new HandshakeName("TCP", Local, 50_000, Remote, now.AddSeconds(5), "next.example.com"));
        assert(read.Name(Seen(now.AddSeconds(6), null, null)).RemoteHostname == "next.example.com", "a name read now goes first");
        read = Table(HostnameSources.Connection);
        read.Clear();
        assert(read.Name(Seen(now, null, null)).RemoteHostname is null, "turning names off forgets it");
        read = Table(HostnameSources.Connection);
        read.ForgetCarried();
        assert(read.Name(Seen(now, null, null)).RemoteHostname is null, "and so does stopping");
    }
}
