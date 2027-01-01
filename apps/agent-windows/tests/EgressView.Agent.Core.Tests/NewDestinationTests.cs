using EgressView.Agent.Core;
using EgressView.Agent.Core.Tests;
using EgressView.Agent.Service;

/// A country reached for the first time appears soon, without sending out an
/// address the Hub was about to answer (P3-115).
internal static class NewDestinationTests
{
    private const string Far = "8.8.4.4", Other = "9.9.9.9";
    private static int databases;

    private sealed class Pc : IDisposable
    {
        public DateTimeOffset Now = DateTimeOffset.UtcNow;
        public readonly ObservationStore Store;
        public readonly NewDestinations Destinations;
        public readonly List<string> Asked = [];
        public readonly HashSet<string> HubKnows = [];
        public bool Hub = true, Changes;
        public GeoLookupSource Source = GeoLookupSource.HubThenThirdParty;
        public string? Table;
        private int port = 50_000;

        public Pc(string directory)
        {
            Store = new ObservationStore(Path.Combine(directory, $"new-destination-{++databases}.db"));
            Destinations = new(Store, () => Now)
            {
                CountryTable = _ => Table is null ? null : _ => Table,
                Source = () => Source,
                HasHub = () => Hub,
                HubSendsChanges = () => Changes,
                AskHub = _ =>
                {
                    Asked.Add("hub");
                    Store.ReplaceGeoLocations([.. HubKnows.Select(ip => new GeoLocation(ip, 64.1, -21.9, "IS", "Reykjavik"))], null, Now);
                    return Task.CompletedTask;
                },
                AskThirdParty = (addresses, _) => { Asked.AddRange(addresses); return Task.CompletedTask; },
            };
        }

        public bool Reach(string address, ObservationLayer layer = ObservationLayer.Logical)
        {
            NetworkObservation[] batch = [new(Now, 7, "TCP", "192.168.1.5", ++port, address, 443, 10, 10, layer, null, "etw", "browser")];
            Store.WriteBatch(batch);
            return Destinations.Note(batch);
        }

        /// Lets time pass, doing what falls due on the way.
        public async Task Pass(TimeSpan time)
        {
            var until = Now + time;
            while (Destinations.UntilNext() is { } next && Now + next <= until)
            {
                Now += next;
                await Destinations.StepAsync(CancellationToken.None);
            }
            Now = until;
        }

        public string Log => string.Join(",", Asked);
        public bool Located(string ip) => Store.ReadUnplaced([ip]).All(item => item.Located);
        public void Dispose() => Store.Dispose();
    }

    /// From what the collector hands over to the country being held, through
    /// the service's own parts. Lookups are off, so it asks nobody.
    private static async Task InTheService(Action<bool, string> assert, string directory)
    {
        var root = Directory.CreateDirectory(Path.Combine(directory, "new-destination-service")).FullName;
        string In(string name) => Path.Combine(root, name);
        GeoLite2Updater.Install(MaxMindFixture.CountryDatabase((ulong)DateTimeOffset.UtcNow.AddDays(-1).ToUnixTimeSeconds()), In("country.mmdb"));
        File.WriteAllText(In("country-table.enabled"), "on");
        File.WriteAllText(In("geo-lookup-source.txt"), GeoLookupSource.CacheOnly.ToWire());
        using var store = new ObservationStore(In("agent.db"));
        using var stop = new CancellationTokenSource();
        await using var pipeline = new ObservationPipeline(store);
        using var enrichment = new EnrichmentController(store, new WindowsCredentialStore(), In("feeds.enabled"), new MaxMindCredentialStore(),
            new AbuseChKeyStore(), In("country.mmdb"), In("country-table.enabled"), In("geo-lookup-source.txt"));
        pipeline.Written = enrichment.NoteDestinations;
        var running = enrichment.RunNewDestinationsAsync(stop.Token);
        pipeline.TrySubmit(new(DateTimeOffset.UtcNow, 7, "TCP", "192.168.1.5", 50_000, "1.2.3.4", 443, 10, 10, ObservationLayer.Logical, null, "etw", "browser"));
        var waited = System.Diagnostics.Stopwatch.StartNew();
        while (store.ReadLocalCountryCount() == 0 && waited.Elapsed < TimeSpan.FromSeconds(20)) await Task.Delay(50);
        assert(store.ReadUnplaced(["1.2.3.4"]) is [{ HasCountry: true }], "the service places a destination as it is written, without waiting for the sweep");
        stop.Cancel();
        await running;
    }

    public static async Task Run(Action<bool, string> assert, string directory)
    {
        using (var pc = new Pc(directory) { Table = "IS" })
        {
            assert(pc.Reach(Far) && pc.Destinations.UntilNext() == TimeSpan.Zero, "a destination not seen before is looked at now");
            assert(pc.Destinations.IsWaiting(Far), "and from the start the sweep leaves it to the Hub");
            await pc.Pass(TimeSpan.Zero);
            assert(pc.Store.ReadUnplaced([Far]) is [{ HasCountry: true, Located: false }] && pc.Log == "", "the table on this PC gives the country at once, asking nobody");
            pc.HubKnows.Add(Far);
            await pc.Pass(TimeSpan.FromSeconds(19));
            assert(pc.Log == "", "the Hub is given time to hear of it");
            await pc.Pass(TimeSpan.FromSeconds(1));
            assert(pc.Log == "hub" && pc.Located(Far), "then it places it for the globe");
            assert(pc.Destinations.UntilNext() is null && !pc.Destinations.IsWaiting(Far), "and there is nothing left to do");
            assert(!pc.Reach(Far) && pc.Destinations.UntilNext() is null, "the next connection there asks nothing");
        }

        using (var pc = new Pc(directory))
        {
            pc.Reach(Far);
            await pc.Pass(TimeSpan.FromMinutes(4));
            assert(pc.Log == "hub,hub,hub,hub", "the Hub's answer can be five minutes old, so it is asked again each minute");
            pc.HubKnows.Add(Far);
            await pc.Pass(TimeSpan.FromMinutes(10));
            assert(pc.Log == "hub,hub,hub,hub,hub" && pc.Located(Far), "an address the Hub places late never goes to the third party");
        }

        using (var pc = new Pc(directory) { Changes = true })
        {
            pc.Reach(Far);
            await pc.Pass(TimeSpan.FromSeconds(34));
            assert(pc.Log == "hub", "a Hub that sends only what moved");
            pc.HubKnows.Add(Far);
            await pc.Pass(TimeSpan.FromSeconds(1));
            assert(pc.Log == "hub,hub" && pc.Located(Far), "is asked again after seconds, not a minute");
        }

        using (var pc = new Pc(directory) { Changes = true })
        {
            pc.Reach(Far);
            await pc.Pass(TimeSpan.FromMinutes(2));
            var soon = pc.Asked.Count;
            await pc.Pass(TimeSpan.FromMinutes(3));
            assert(soon == 7 && pc.Asked.Count is 10 && !pc.Asked.Contains(Far), "and after two minutes each minute again");
            await pc.Pass(TimeSpan.FromMinutes(30));
            assert(pc.Asked[^1] == Far && pc.Asked.Count(item => item == Far) == 1, "the third party still waits for the whole of the Hub's time");
        }

        using (var pc = new Pc(directory))
        {
            pc.Reach(Far);
            await pc.Pass(TimeSpan.FromMinutes(5));
            assert(!pc.Asked.Contains(Far) && pc.Destinations.IsWaiting(Far), "within the Hub's time nothing leaves the network");
            await pc.Pass(TimeSpan.FromMinutes(30));
            assert(pc.Asked.Count(item => item == Far) == 1 && pc.Asked[^1] == Far && pc.Asked.Count == 8, "after it the third party is asked, once, and the Hub no more");
        }

        using (var pc = new Pc(directory) { Source = GeoLookupSource.Hub })
        {
            pc.Reach(Far);
            await pc.Pass(TimeSpan.FromMinutes(30));
            assert(pc.Asked.Count == 7 && pc.Asked.All(item => item == "hub"), "without the third party chosen it is never asked");
        }

        using (var pc = new Pc(directory) { Source = GeoLookupSource.CacheOnly, Table = "IS" })
        {
            pc.Reach(Far);
            await pc.Pass(TimeSpan.FromMinutes(30));
            assert(pc.Log == "" && pc.Store.ReadUnplaced([Far]) is [{ HasCountry: true }], "with lookups off only the table on this PC answers");
        }

        using (var pc = new Pc(directory) { Hub = false })
        {
            pc.Reach(Far);
            await pc.Pass(TimeSpan.Zero);
            assert(pc.Log == Far, "without a Hub there is none to wait for");
        }

        using (var pc = new Pc(directory))
        {
            pc.Store.SaveGeoLocations([new GeoLocation(Other, 47.6, -122.3, "US", null)]);
            pc.Reach("192.168.1.1"); pc.Reach(Other); pc.Reach("203.0.113.9", ObservationLayer.VpnTransport);
            await pc.Pass(TimeSpan.FromMinutes(30));
            assert(pc.Log == "", "an address on this network, one already placed and a VPN's own transport ask nothing");
            pc.Store.RecordGeoLookupMisses([Far], pc.Now);
            pc.Reach(Far);
            await pc.Pass(TimeSpan.FromMinutes(30));
            assert(pc.Log == "", "nor one that could not be placed this week");
        }

        using (var pc = new Pc(directory))
        {
            for (var host = 1; host <= 30; host++) { pc.Reach($"8.8.1.{host}"); await pc.Pass(TimeSpan.FromSeconds(4)); }
            assert(pc.Log is "hub,hub", "a run of new destinations is one question a minute");
        }

        await InTheService(assert, directory);

        // Only what changed is written, and the result is the same as before.
        using (var store = new ObservationStore(Path.Combine(directory, "geo-difference.db")))
        {
            GeoLocation At(string ip, string? city = "Here", double latitude = 1.25) => new(ip, latitude, -2.1, "IS", city);
            var now = DateTimeOffset.UtcNow;
            store.ReplaceGeoLocations([At("1.0.0.1"), At("1.0.0.2"), At("1.0.0.3", null), At("1.0.0.4")], "a", now);
            store.ExecuteForTesting("CREATE TABLE touched(what TEXT);" +
                "CREATE TRIGGER t1 AFTER INSERT ON geo_locations BEGIN INSERT INTO touched VALUES('+'||NEW.ip); END;" +
                "CREATE TRIGGER t2 AFTER UPDATE ON geo_locations BEGIN INSERT INTO touched VALUES('='||NEW.ip); END;" +
                "CREATE TRIGGER t3 AFTER DELETE ON geo_locations BEGIN INSERT INTO touched VALUES('-'||OLD.ip); END;");
            store.ReplaceGeoLocations([At("1.0.0.1"), At("1.0.0.2", "There"), At("1.0.0.3", null), At("1.0.0.5")], "b", now);
            store.ExecuteForTesting("CREATE TABLE expected(what TEXT); INSERT INTO expected VALUES('=1.0.0.2'),('+1.0.0.5'),('-1.0.0.4');" +
                "CREATE TABLE same(n INTEGER CHECK(n=0)); INSERT INTO same SELECT COUNT(*) FROM (SELECT what FROM touched EXCEPT SELECT what FROM expected);" +
                "INSERT INTO same SELECT COUNT(*) FROM (SELECT what FROM expected EXCEPT SELECT what FROM touched);");
            assert(store.ReadGeoCacheState() is { ETag: "b", LocationCount: 4 }, "the Hub's list is still exactly what is held");
        }
    }
}
