using System.Net;
using System.Text;
using System.Text.Json;
using EgressView.Agent.Core;

/// The Hub's locations arrive as the few rows that moved, and as the whole
/// list only when those cannot be told apart (P3-115).
internal static class HubLocationTests
{
    /// A Hub that answers as src/geo-change-log.js does, with its list built
    /// when told to, so it can be out of date the way a real one is.
    private sealed class Hub : HttpMessageHandler
    {
        private readonly Dictionary<string, object?[]> places = [];
        private readonly List<(string Ip, bool Gone)> moves = [];
        private (string Json, string ETag, string Cursor) list;
        private string epoch = "00000000000000a1";
        public readonly List<string> Requests = [];
        public bool Old, RefusesCursors;
        public HttpStatusCode? Failing;

        public void Place(string ip, string city = "Zagreb")
        {
            places[ip] = [ip, 45.8, 15.9, "HR", city];
            moves.Add((ip, false));
        }
        public void Forget(string ip) { places.Remove(ip); moves.Add((ip, true)); }
        public void Restart() { epoch = "00000000000000b2"; moves.Clear(); Build(); }
        public void Build()
        {
            var json = JsonSerializer.Serialize(new { schemaVersion = 1, entries = places.Values });
            list = (json, $"W/\"geo-{Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(json)))[..32]}\"", Cursor);
        }
        private string Cursor => $"{epoch}.{moves.Count}";
        public string Log { get { var log = string.Join(" ", Requests); Requests.Clear(); return log; } }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.Headers.Authorization?.Parameter is not { Length: > 0 }) return Answer(HttpStatusCode.Unauthorized);
            var path = request.RequestUri!.PathAndQuery;
            if (path == "/api/agent/geo-cache")
            {
                var same = request.Headers.TryGetValues("If-None-Match", out var tags) && tags.Single() == list.ETag;
                Requests.Add(same ? "same" : "all");
                if (Failing is { } code) return Answer(code);
                var response = new HttpResponseMessage(same ? HttpStatusCode.NotModified : HttpStatusCode.OK) { Content = new StringContent(same ? "" : list.Json) };
                response.Headers.TryAddWithoutValidation("ETag", list.ETag);
                if (!Old) response.Headers.Add("X-EgressView-Geo-Cursor", list.Cursor);
                return Task.FromResult(response);
            }
            // The one thing a question may say is how far this PC has read.
            const string asked = "/api/agent/geo-changes?since=";
            if (!path.StartsWith(asked, StringComparison.Ordinal) || Old) return Answer(HttpStatusCode.NotFound);
            Requests.Add("moved");
            if (Failing is { } failure) return Answer(failure);
            var parts = path[asked.Length..].Split('.');
            if (RefusesCursors || parts[0] != epoch)
                return Json(new { schemaVersion = 1, reset = true, cursor = (string?)null, entries = Array.Empty<object>(), removed = Array.Empty<string>() });
            var moved = moves.Skip(int.Parse(parts[1])).Select(move => move.Ip).Distinct().ToList();
            return Json(new { schemaVersion = 1, reset = false, cursor = (string?)Cursor, entries = moved.Where(places.ContainsKey).Select(ip => places[ip]),
                removed = moved.Where(ip => !places.ContainsKey(ip)) });
        }

        private static Task<HttpResponseMessage> Answer(HttpStatusCode code) => Task.FromResult(new HttpResponseMessage(code) { Content = new StringContent("{}") });
        private static Task<HttpResponseMessage> Json(object body) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(JsonSerializer.Serialize(body)) });
    }

    public static async Task Run(Action<bool, string> assert, string directory)
    {
        var credential = new AgentCredential(new Uri("https://hub.example/"), Guid.NewGuid(), $"egva_{new string('a', 64)}", DateTimeOffset.UtcNow);
        var hub = new Hub();
        using var http = new HttpClient(hub);
        using var store = new ObservationStore(Path.Combine(directory, "hub-locations.db"));
        var now = DateTimeOffset.UtcNow;
        HubLocations Start() => new(store, new GeoCacheClient(http), () => now);
        bool Held(string ip) => store.ReadUnplaced([ip]).All(item => item.Located);
        var locations = Start();

        hub.Place("1.0.0.1"); hub.Place("1.0.0.2"); hub.Build(); hub.Place("1.0.0.3");
        assert(!locations.CanAskForChanges, "nothing has been read yet to continue from");
        await locations.FetchChangedAsync(credential);
        assert(hub.Log == "all moved" && Held("1.0.0.1") && Held("1.0.0.3"), "the list, and at once what the Hub placed after building it");
        var listed = store.ReadGeoCacheState();
        assert(listed.ETag is null, "what is held is then no longer the list its tag names");

        now = now.AddHours(1);
        await locations.FetchChangedAsync(credential);
        assert(hub.Log == "moved" && store.ReadGeoCacheState() == listed, "when nothing moved nothing is written");
        hub.Place("1.0.0.4"); hub.Place("1.0.0.2", "Split"); hub.Forget("1.0.0.1");
        store.SaveGeoLocations([new GeoLocation("1.0.0.9", 1, 1, "US", null)]);
        hub.Place("1.0.0.9"); hub.Forget("1.0.0.9");
        store.SaveLocalCountries([("1.0.0.1", "HR")]);
        await locations.FetchChangedAsync(credential);
        assert(hub.Log == "moved" && Held("1.0.0.4") && store.ReadUnplaced(["1.0.0.1"]) is [{ Located: false, HasCountry: true }],
            "a new place arrives and a withdrawn one goes, its country from this PC's table staying");
        assert(Held("1.0.0.9") && store.ReadLookedUpLocationCount() == 1, "one this PC looked up itself is not the Hub's to withdraw");
        assert(store.ReadGeoCacheState().FetchedAt == listed.FetchedAt, "a few rows do not put off the daily list");

        hub.Build();
        await locations.FetchAllAsync(credential);
        assert(hub.Log == "all moved" && store.ReadGeoCacheState() is { ETag: not null, LocationCount: 4 }, "the daily list is exactly what the changes had made");
        await locations.FetchAllAsync(credential);
        assert(hub.Log == "same moved" && locations.CanAskForChanges, "an unchanged list costs a 304 and still says where to continue");

        hub.Restart(); hub.Place("1.0.0.5");
        await locations.FetchChangedAsync(credential);
        assert(hub.Log == "moved same moved" && Held("1.0.0.5"), "after the Hub restarts the list is taken once and the changes go on");
        hub.RefusesCursors = true;
        await locations.FetchChangedAsync(credential);
        assert(hub.Log == "moved all moved" && !locations.CanAskForChanges, "a Hub that refuses its own cursor is not asked for the list in a loop");
        hub.RefusesCursors = false;

        await locations.FetchChangedAsync(credential);
        _ = hub.Log;
        hub.Failing = HttpStatusCode.ServiceUnavailable;
        var failed = false;
        try { await locations.FetchChangedAsync(credential); } catch (HttpRequestException) { failed = true; }
        assert(failed && hub.Log == "moved" && locations.CanAskForChanges && Held("1.0.0.5"), "a Hub that is away keeps its place, and the list is not asked for instead");
        hub.Failing = null;

        hub.Old = true;
        await locations.FetchChangedAsync(credential);
        assert(hub.Log is "all" or "same" && !locations.CanAskForChanges, "a Hub from before this is asked for the list");
        locations = Start();
        await locations.FetchChangedAsync(credential);
        assert(hub.Log is "same" && !locations.CanAskForChanges, "and nothing else, as before");
    }
}
