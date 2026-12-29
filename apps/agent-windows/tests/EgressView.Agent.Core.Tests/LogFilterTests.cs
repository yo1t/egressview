using System.Text.Json;
using EgressView.Agent.Core;

/// The log's filters look through the whole period, not the rows loaded.
internal static class LogFilterTests
{
    internal static void Run(Action<bool, string> assert, string directory)
    {
        using var store = new ObservationStore(Path.Combine(directory, "log-filters.db"));
        var now = DateTimeOffset.UtcNow;
        string[] addresses = ["203.0.113.9", "198.51.100.7", "192.168.1.20", "127.0.0.1", "100.64.0.8", "2001:db8::9"];
        store.SaveGeoLocations([new("203.0.113.9", 0, 0, "JP", null), new("198.51.100.7", 0, 0, "US", null)]);
        var random = new Random(212);
        var all = new List<NetworkObservation>();
        for (var i = 0; i < 1500; i++)
            all.Add(new(now.AddMinutes(-random.Next(1, 9 * 24 * 60)).AddSeconds(-i / 100.0), 5, i % 3 == 0 ? "UDP" : "TCP", "10.0.0.5", 10_000 + i, addresses[i % 6], i % 5 == 0 ? 8443 : i % 7 == 0 ? 53 : 443,
                i % 4 == 0 ? null : 100, i % 4 == 0 ? null : 50, ObservationLayer.Logical, null, "etw",
                i % 2 == 0 ? "Browser" : "Sync", i % 6 == 1 ? "files.example.org" : null, "one"));
        // The newest rows are all of one kind, as when one application is busy.
        for (var i = 0; i < 600; i++)
            all.Add(new(now.AddSeconds(-i / 20.0), 6, "TCP", "10.0.0.5", 30_000 + i, "203.0.113.9", 443, 1, 1, ObservationLayer.Logical, null, "etw", "Busy", null, "two"));
        store.WriteBatch(all.OrderBy(row => row.ObservedAt).ToArray(), true);

        LogFilters[] asked =
        [
            new(Destination: "198.51"), new(Destination: "FILES.example"), new(Destination: "%"), new(Destination: "_"), new(Destination: "absent"),
            new(Port: "53"), new(Port: "44"), new(Country: "JP"), new(Country: "US"), new(Country: "LAN"), new(Country: "loopback"), new(Country: "CGNAT"), new(Country: "unknown"), new(Country: "FR"),
            new(Protocol: "UDP"), new(Volume: "measured"), new(Volume: "unmeasured"), new(Collector: "etw"),
            new(Destination: "2001", Port: "443", Country: "unknown", Protocol: "TCP", Volume: "measured", Collector: "etw"),
        ];
        foreach (var asEvents in new[] { false, true })
            foreach (var application in new[] { "", "sync" })
                foreach (var days in new[] { 1, 7, 30 })
                    foreach (var filters in asked)
                    {
                        var from = now.AddDays(-days);
                        var plain = all.Where(row => row.ObservedAt >= from && (application.Length == 0 || row.ProcessName == "Sync")
                                && filters.Matches(new RecentFlow(row.ObservedAt, row.ObservedAt, row.Protocol, row.LocalAddress, row.LocalPort, row.RemoteAddress, row.RemotePort, row.ProcessId, row.ProcessName,
                                    row.BytesSent, row.BytesReceived, row.Layer, null, row.Source, row.RemoteHostname, row.RemoteAddress switch { "203.0.113.9" => "JP", "198.51.100.7" => "US", _ => null })))
                            .OrderByDescending(row => row.ObservedAt).Take(500).Select(row => row.LocalPort).ToArray();
                        var read = store.ReadLogSnapshot(500, asEvents, new(application, from, Filters: filters)).Rows;
                        assert(read.Select(row => row.LocalPort).SequenceEqual(plain), $"{filters} {application} {days} days, events {asEvents}: {read.Count} of {plain.Length}");
                    }
        assert(store.ReadLogSnapshot(500, false).Rows.All(row => row.ProcessName == "Busy")
            && store.ReadLogSnapshot(50, false, new("", now.AddDays(-30), Filters: new(Port: "53"))).Rows.Count == 50, "what the newest rows do not hold is found, a page at the most");
        assert(store.ReadLogCountries(now.AddDays(-30)).SequenceEqual(["CGNAT", "JP", "LAN", "US", "loopback"]) && store.ReadLogCountries(now.AddMinutes(-0.6)).SequenceEqual(["JP"]),
            "the filter offers every country and network of the period");

        store.BeginCoverage([new("TCP", "10.0.0.5", 40_000, "198.51.100.7", 443, 7, "Early", "three")], now.AddDays(-20));
        assert(store.ReadLogSnapshot(50, false, new("", now.AddDays(-30), Filters: new(Collector: "snapshot"))).Rows is [{ ProcessName: "Early" }]
            && store.ReadLogSnapshot(50, false, new("", now.AddDays(-10), Filters: new(Collector: "snapshot"))).Rows.Count == 0, "how it was collected, twenty days back");

        IEnumerable<int> Ports(string typed) => new[] { false, true }.SelectMany(asEvents => store.ReadLogSnapshot(500, asEvents, new("Sync", now.AddDays(-30), Filters: new(Port: typed))).Rows).Select(row => row.RemotePort).Distinct().Order();
        assert(Ports("44").SequenceEqual([443]) && Ports("84").SequenceEqual([8443]) && !Ports("43").Any() && !Ports("%3").Any(), "a port is matched from its beginning");

        LogSelection? selection = null;
        string Ask(object request) => IpcProtocol.Handle(JsonSerializer.Serialize(request), () => "{}", _ => [],
            logSnapshot: (limit, asEvents, value) => { selection = value; return store.ReadLogSnapshot(limit, asEvents, value); }, logCountries: store.ReadLogCountries);
        assert(Ask(new { v = 1, op = "log-snapshot", limit = 50, minutes = 60, filters = new LogFilters(Country: "JP") }).Contains("203.0.113.9") && selection is { Application: "", Filters.Country: "JP" }, "the window's filters reach the store");
        assert(Ask(new { v = 1, op = "log-snapshot", limit = 50, filters = new LogFilters(Country: "JP") }).Contains("invalid-range"), "not without a period");
        assert(Ask(new { v = 1, op = "log-snapshot", limit = 50, minutes = 60, filters = new { Port = (string?)null } }).Contains("invalid-filters")
            && Ask(new { v = 1, op = "log-snapshot", limit = 50, minutes = 60, filters = 5 }).Contains("invalid-filters"), "nor without words to look for");
        assert(Ask(new { v = 1, op = "log-countries", minutes = 43200 }).Contains("\"loopback\"") && Ask(new { v = 1, op = "log-countries" }).Contains("invalid-range"), "and the countries are asked for by period");
    }
}
