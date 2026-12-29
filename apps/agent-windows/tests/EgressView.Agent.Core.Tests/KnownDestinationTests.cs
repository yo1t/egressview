using System.Text;
using EgressView.Agent.Core;

/// A known destination whose name was not learned is not a new one (P3-227).
internal static class KnownDestinationTests
{
    private const string App = "Slack", Address = "203.0.113.20";
    private const long MiB = 1 << 20;
    private static int databases;

    public static void Run(Action<bool, string> assert, string directory)
    {
        var today = new DateTimeOffset(DateTimeOffset.UtcNow.UtcDateTime.Date, TimeSpan.Zero);
        var now = today.AddHours(12);
        string Day(int ago) => today.AddDays(-ago).ToString("O");
        string Pair(string destination, int firstDaysAgo, string app = App) => $"INSERT INTO baseline_pairs VALUES('{app}','{destination}','{Day(firstDaysAgo)}','{Day(0)}');";
        string Sent(string destination, int daysAgo, long bytes, string app = App) => $"INSERT INTO baseline_pair_days VALUES('{Day(daysAgo)}','{app}','{destination}',{bytes});";
        string Chart(string? name, int daysAgo, string address = Address, string app = App) =>
            $"INSERT INTO chart_hourly_destination VALUES('{Day(daysAgo)}','{app}','{address}','logical',{(name is null ? "NULL" : $"'{name}'")},1,1,60,40,0);";
        string Usual(string destination, int days = 8, long bytes = 3 * MiB) =>
            Pair(destination, 19) + string.Concat(Enumerable.Range(0, days).Select(day => Sent(destination, 19 - day, bytes)));
        // Learned after a week; the address first came two days ago.
        string New(string address = Address, long bytes = 2 * MiB, string app = App) => Pair(address, 2, app) + Sent(address, 2, bytes, app);

        ObservationStore Store(string rows)
        {
            var store = new ObservationStore(Path.Combine(directory, $"known-destination-{++databases}.db"));
            var seed = new StringBuilder("BEGIN;");
            for (var hour = 0; hour < 20 * 24; hour++) seed.Append($"INSERT INTO baseline_hours VALUES('{today.AddDays(-20).AddHours(hour):O}',3600,0,10,10,10);");
            store.ExecuteForTesting(seed.Append(rows).Append("COMMIT;").ToString());
            return store;
        }
        string Listed(string rows, Action<ObservationStore>? also = null)
        {
            using var store = Store(rows);
            also?.Invoke(store);
            return string.Join(",", store.ReadOutboundCandidates(now).Candidates.Where(item => item.Kind == OutboundCandidateKind.NewPair).Select(item => item.Destination).Order());
        }
        Action<ObservationStore> Connection(string name, string? source, int port = 50_000) => store => store.WriteBatch([new NetworkObservation(
            now.AddDays(-3), 7, "TCP", "192.168.1.5", port, Address, 443, 100, 200, ObservationLayer.Logical, null, "etw", App, name, $"session:a:pid:7:generation:{port}", source)]);

        assert(Listed(Usual("example.com") + New()) == Address, "an address nothing is known about is new");
        assert(Listed(Usual("example.com") + New() + Chart("a.example.com", 5)) == "", "not one the application used by a known name");
        assert(Listed(Usual("example.com") + New() + Chart("a.example.com", 1)) == "", "nor when the name came later");
        assert(Listed(Usual("example.com") + New() + Chart("a.example.com", 5) + Chart("b.example.com", 4) + Chart(null, 3)) == "", "two hosts of one destination are one name");
        assert(Listed(Usual("example.com") + New() + Chart("a.example.com", 5, "203.0.113.21")) == Address, "a neighbouring address says nothing");
        assert(Listed(Usual("example.com") + New() + Chart("a.example.com", 5, app: "Other")) == Address, "nor does another application");
        assert(Listed(Usual("example.com") + Usual("example.net") + New() + Chart("a.example.com", 5) + Chart("a.example.net", 4)) == Address, "with two destinations there it cannot be told which");
        assert(Listed(Pair("example.com", 2) + New() + Chart("a.example.com", 2)) == Address, "a name no older than the address is not known before it");
        assert(Listed(New() + Chart("a.example.com", 5)) == Address, "a name the baseline does not hold is not known");
        assert(Listed(Usual("example.com") + New("2001:db8::20") + Chart("a.example.com", 5, "2001:DB8::20")) == "", "IPv6 too, however it was written");

        assert(Listed(Usual("example.com") + New(), Connection("a.example.com", HostnameSources.Connection)) == "", "a connection's name counts as well");
        assert(Listed(Usual("example.com") + New(), Connection("a.example.com", null)) == "", "also one from before the source was kept");
        assert(Listed(Usual("example.com") + New(), Connection("a.example.com", HostnameSources.DnsSeveral)) == Address, "not a name that was one of several");
        assert(Listed(Usual("example.com") + New() + Chart("a.example.com", 3), Connection("a.example.com", HostnameSources.DnsSeveral)) == Address, "and the chart, which cannot say so, does not make it sure");
        assert(Listed(Usual("example.com") + New(), store => { Connection("a.example.com", HostnameSources.DnsSeveral)(store); Connection("a.example.com", HostnameSources.Dns, 50_001)(store); }) == "",
            "unless another connection was sure of it");

        // Nothing large may leave the list by this.
        assert(Listed(Usual("example.com") + New(bytes: 14 * MiB) + Chart("a.example.com", 5)) == "", "under five times the usual day is usual");
        assert(Listed(Usual("example.com") + New(bytes: 15 * MiB) + Chart("a.example.com", 5)) == Address, "a send far above the usual day stays listed");
        assert(Listed(Usual("example.com") + New(bytes: 8 * MiB) + New("203.0.113.21", 8 * MiB) + Chart("a.example.com", 5) + Chart("a.example.com", 5, "203.0.113.21")) == $"{Address},203.0.113.21",
            "also when it was spread over addresses");
        assert(Listed(Usual("example.com") + Sent("example.com", 2, 9 * MiB) + New(bytes: 7 * MiB) + Chart("a.example.com", 5)) == Address, "or only stands out with what went by name");
        assert(Listed(Usual("example.com", days: 2) + New(bytes: 12 * MiB) + Chart("a.example.com", 5)) == Address, "a large send with too few days to compare stays listed");
        assert(Listed(Usual("example.com", days: 2) + New(bytes: 5 * MiB) + Chart("a.example.com", 5)) == "", "a small one does not need them");
        assert(Listed(Pair("example.com", 3) + Sent("example.com", 3, 1000) + New() + Chart("a.example.com", 3)) == Address, "a destination that is new itself keeps its address listed");

        // Remembered, but not past the history it came from.
        using (var store = Store(Usual("example.com") + New() + Chart("a.example.com", 5)))
        {
            assert(store.ReadOutboundCandidates(now).Total == 0 && store.ReadOutboundCandidates(now).Total == 0, "the same when asked again");
            var day = store.ReadDailyChanges(today.AddDays(-2).AddHours(12), TimeZoneInfo.Utc);
            assert(day.Changes.All(change => change.Destination != Address), "and not among the day's changes");
            store.DeleteLocalHistory(null, DateTimeOffset.UtcNow);
            store.ExecuteForTesting("BEGIN;" + string.Concat(Enumerable.Range(0, 20 * 24).Select(hour => $"INSERT INTO baseline_hours VALUES('{today.AddDays(-20).AddHours(hour):O}',3600,0,10,10,10);")) + Usual("example.com") + New() + "COMMIT;");
            assert(store.ReadOutboundCandidates(now).Total == 1, "a deleted name is not remembered");
        }
    }
}
