using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using EgressView.Agent.Core;

/// Keeping the mutes of this PC and the Hub the same (P3-216 C2-S), against
/// the samples both products share and a Hub that answers by them.
internal static class NotificationMuteSharingTests
{
    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException($"FAILED: {message}");
    }

    internal static async Task RunAsync(string parent, string samples)
    {
        Subjects(JsonNode.Parse(File.ReadAllText(Path.Combine(samples, "subjects-golden.json")))!);
        Merging(JsonNode.Parse(File.ReadAllText(Path.Combine(samples, "merge-golden.json")))!);
        Shapes(JsonNode.Parse(File.ReadAllText(Path.Combine(samples, "golden.json")))!);
        Pipe();
        await RoundAsync(Path.Combine(parent, "mute-sharing"));
        await FailuresAsync(Path.Combine(parent, "mute-sharing-failures"));
        await RandomAsync(Path.Combine(parent, "mute-sharing-random"));
    }

    private static void Subjects(JsonNode samples)
    {
        // As text: half a surrogate pair cannot be carried by a JsonNode.
        static SharedMuteSubject Read(JsonNode node) => new((string)node["kind"]!, Text(node["application"]), Text(node["destination"]), Text(node["device"]),
            node["ports"]?.AsArray().Select(port => (int)port!).ToArray());
        static string? Text(JsonNode? node)
        {
            if (node is null) return null;
            try { return (string)node!; }
            catch (InvalidOperationException) { return "curl\ud800"; }
        }
        foreach (var item in samples["compared"]!.AsArray())
        {
            var (left, right) = (Read(item!["left"]!), Read(item["right"]!));
            Assert(left.Key is not null && right.Key is not null && left.Key == right.Key == (bool)item["same"]!, $"subjects: {item["name"]}");
            Assert(SharedMuteSubject.Of(right.Local!)?.Key == right.Key, $"kept here, it is still the same subject: {item["name"]}");
        }
        foreach (var item in samples["notShared"]!.AsArray())
            Assert(Read(item!["subject"]!) is { Key: null, Local: null }, $"not shared: {item["name"]}");
        Assert(SharedMuteSubject.Of(new(NotificationMuteSubject.OutboundAnomaly, "sync.exe", "files.example.com")) is null, "an anomaly is muted on this PC only");
    }

    private static DateTimeOffset? At(JsonNode? node) => node is null ? null : DateTimeOffset.Parse((string)node!, System.Globalization.CultureInfo.InvariantCulture);

    private static void Merging(JsonNode samples)
    {
        foreach (var item in samples["numbers"]!.AsArray())
            Assert(SharedMuteRules.NextRequestNumber((long)item!["lastUsed"]!, DateTimeOffset.FromUnixTimeMilliseconds((long)item["now"]!)) == (long)item["next"]!, $"number: {item["name"]}");
        foreach (var item in samples["agent"]!.AsArray())
        {
            var subject = new SharedMuteSubject(SharedMuteSubject.Threat, "curl", "blocked.example.net");
            var known = item!["known"] is { } k ? new KnownMute(subject, (string)k["state"]!, (string)k["origin"]!, (string)k["changeId"]!, At(k["changedAt"])!.Value,
                At(k["expiresAt"]), (long)k["revision"]!, (bool)k["pending"]!) : null;
            var result = item["result"].Deserialize<SharedMuteResult>(Web);
            var entry = item["entry"].Deserialize<SharedMuteEntry>(Web);
            var outcome = SharedMuteRules.Take(known, result, entry, At(item["hubTime"])!.Value, At(item["receivedAt"])!.Value);
            var then = item["then"]!;
            Assert(outcome.Action.ToString().Equals((string)then["action"]!, StringComparison.OrdinalIgnoreCase) && outcome.Pending == (bool)then["pending"]!
                && outcome.Revision == (long)then["revision"]! && outcome.ChangedAt == At(then["changedAt"]) && outcome.ExpiresAt == At(then["expiresAt"]),
                $"agent: {item["name"]}: {outcome}");
        }
        // The Hub these tests talk to is held to the same samples, or what it
        // proves would be about something else.
        foreach (var item in samples["requests"]!.AsArray())
            Assert(MuteHub.Admit((long)item!["last"]!, (long)item["requestNumber"]!) == (int)item["status"]!, $"request: {item["name"]}");
        foreach (var item in samples["hub"]!.AsArray())
        {
            var held = item!["held"] is { } h ? new SharedMuteEntry((string)h["changeId"]!, new(SharedMuteSubject.Threat), (string)h["state"]!, At(h["changedAt"])!.Value,
                At(h["expiresAt"]), (string)h["origin"]!, (long)h["revision"]!) : null;
            var (result, taken) = MuteHub.Decide(held, item["change"].Deserialize<SharedMuteChange>(Web)!, At(item["sentAt"])!.Value, At(item["receivedAt"])!.Value, (int)item["othersMuted"]!);
            Assert(result.Result == (string)item["result"]! && result.Reason == (string?)item["reason"]
                && taken?.State == (string?)item["entry"]?["state"] && taken?.ChangedAt == At(item["entry"]?["changedAt"]) && taken?.ExpiresAt == At(item["entry"]?["expiresAt"]),
                $"hub: {item["name"]}");
        }
    }

    private static void Shapes(JsonNode samples)
    {
        foreach (var name in new[] { "request", "requestOff" })
        {
            var sample = samples[name]!;
            var written = JsonSerializer.SerializeToNode(NotificationMuteSharer.Payload((long)sample["requestNumber"]!, (bool)sample["sharing"]!,
                At(sample["sentAt"])!.Value, sample["changes"].Deserialize<SharedMuteChange[]>(Web)!), Web);
            Assert(JsonNode.DeepEquals(written, sample), $"{name} is written as the shared sample has it");
        }
        var answer = NotificationMuteSharer.Parse(samples["response"]!.ToJsonString())!;
        Assert(answer is { Sharing: true, Version: 5, Entries.Count: 3, Results.Count: 2 } && answer.Entries[2] is { Origin: "hub", Revision: 2 }
            && answer.Entries[1].Subject.Ports!.SequenceEqual([23, 3389]), "the Hub's answer is read");
        Assert(NotificationMuteSharer.Parse(samples["responseOff"]!.ToJsonString()) is { Sharing: false, Entries.Count: 0 }, "and the one that ends sharing");
        Assert(NotificationMuteSharer.Parse("""{"sharing":true}""") is null, "one without entries is not an answer: it would end every mute from the Hub");
    }

    /// What the service sends on under the Agent's name is checked first.
    private static void Pipe()
    {
        IReadOnlyList<SharedMuteChange>? passed = null;
        string Ask(object changes) => IpcProtocol.Handle(JsonSerializer.Serialize(new { v = 1, op = "exchange-notification-mutes", changes }),
            () => "", _ => [], exchangeMutes: given => { passed = given; return new("synced", new(true, 1, DateTimeOffset.UnixEpoch, []), DateTimeOffset.UnixEpoch); });
        var good = new SharedMuteChange(Guid.NewGuid().ToString("D"), new(SharedMuteSubject.Threat, "sync.exe", "files.example.com"), "muted",
            DateTimeOffset.UnixEpoch, DateTimeOffset.UnixEpoch.AddDays(1), 0);
        using (var answered = JsonDocument.Parse(Ask(new[] { good })))
            Assert(passed is [{ } only] && only.Subject.Key == good.Subject.Key && only.ExpiresAt == good.ExpiresAt
                && answered.RootElement.GetProperty("data").Deserialize<NotificationMuteExchange>() is { Status: "synced", Answer: { Sharing: true, Entries: not null } },
                "a change goes through the pipe and the answer comes back");
        foreach (var bad in new object[]
        {
            new[] { good with { ChangeId = "1" } }, new[] { good with { State = "gone" } }, new[] { good with { ExpiresAt = null } }, new[] { good with { BaseRevision = -1 } },
            new[] { good with { Subject = new("outboundAnomaly", "sync.exe", "files.example.com") } }, Enumerable.Repeat(good, 101).ToArray(), "text",
        })
        {
            passed = null;
            Assert(Ask(bad).Contains("\"rejected\"") && passed is null, "what is not a change is not passed on");
        }
    }

    private static NotificationMuteSubject Threat(string application, string destination) => new(NotificationMuteSubject.Threat, application, destination);

    /// One PC with its Hub, both with a clock that is set by hand.
    private sealed class Pair
    {
        internal readonly Clock Clock = new();
        internal readonly MuteHub Hub;
        internal readonly string Directory;
        internal NotificationMutes Mutes = null!;
        internal NotificationMuteSync Sync = null!;
        internal NotificationMuteSharer Sharer = null!;
        internal Uri Address = new("https://hub.example");

        internal Pair(string directory)
        {
            Directory = directory;
            Hub = new(Clock);
            Restart();
        }

        internal void Restart()
        {
            Mutes = new(Directory);
            Sync = new(Mutes, Directory);
            Mutes.Changed += () => Sync.Noticed(Now);
            Sharer = new(Directory, () => new(Address, Guid.Empty, "token", DateTimeOffset.UnixEpoch), new HttpClient(Hub), new PcClock(Clock));
        }

        internal DateTimeOffset Now => Clock.Now + Clock.Skew;

        internal async Task<string> ExchangeAsync()
        {
            var changes = Sync.Changes(Now);
            var reply = await Sharer.ExchangeAsync(changes, default);
            if (reply.Answer is { } answer) Sync.TakeIn(answer, changes, reply.ReceivedAt!.Value);
            return reply.Status;
        }

        internal bool Muted(NotificationMuteSubject subject) => Mutes.For(subject, Now) is not null;
        internal void Unmute(NotificationMuteSubject subject) => Mutes.Remove(Mutes.For(subject, Now)!.Id, Now);
    }

    private static async Task RoundAsync(string directory)
    {
        var pair = new Pair(directory);
        var (mine, theirs) = (Threat("sync.exe", "files.example.com"), Threat("chat.exe", "Talk.example.com"));
        pair.Mutes.Add(mine, 7, "why", pair.Now);
        pair.Mutes.Add(new(NotificationMuteSubject.OutboundAnomaly, "backup.exe", "store.example.com"), 7, "", pair.Now);
        Assert(await pair.ExchangeAsync() == "off" && pair.Hub.Requests == 0 && !pair.Sync.HasChanges, "nothing is sent until the person turns it on");

        pair.Sharer.SetEnabled(true);
        pair.Sync.SetOn(true, pair.Now);
        Assert(await pair.ExchangeAsync() == "synced" && pair.Hub.State(mine) == "muted" && pair.Hub.Entries.Count == 1 && !pair.Sync.HasChanges,
            "turned on, what is muted here is muted there, except what only this PC can mute");
        Assert(!pair.Hub.Bodies.Any(body => body.Contains("why")), "the reason stays on this PC");
        Assert(pair.Hub.Tokens.All(token => token == "token"), "every request carries the Agent's token");
        var list = pair.Mutes.List(pair.Now);
        Assert(pair.Sync.Share(list.Single(mute => mute.Subject == mine)) == MuteShare.Shared
            && pair.Sync.Share(list.Single(mute => mute.Subject.Kind == NotificationMuteSubject.OutboundAnomaly)) == MuteShare.OnlyThisPc, "the list can say which is which");

        pair.Clock.Now += TimeSpan.FromHours(1);
        pair.Hub.Mute(theirs, 7);
        await pair.ExchangeAsync();
        Assert(pair.Hub.LastMethod == "GET" && pair.Muted(theirs) && pair.Mutes.For(theirs, pair.Now) is { FromHub: true } && !pair.Sync.HasChanges,
            "one made on the Hub holds the notice back here too, and is not sent back");
        pair.Restart();
        Assert(pair.Muted(theirs) && !pair.Sync.HasChanges && pair.Sync.On, "after a restart too");

        pair.Clock.Now += TimeSpan.FromMinutes(1);
        pair.Unmute(theirs);
        Assert(pair.Sync.HasChanges, "taking back one from the Hub is a change of this PC");
        await pair.ExchangeAsync();
        Assert(pair.Hub.State(theirs) == "removed", "and is taken back there");
        pair.Hub.Unmute(mine);
        await pair.ExchangeAsync();
        Assert(!pair.Muted(mine) && pair.Mutes.List(pair.Now).Single(mute => mute.Subject == mine) is { EndedOnHub: true, Reason: "why" } && !pair.Sync.HasChanges,
            "taken back on the Hub, the notice comes back here");

        // Killed between the button and the send: worked out again from the mutes.
        pair.Clock.Now += TimeSpan.FromMinutes(1);
        new NotificationMutes(directory).Add(mine, 1, "", pair.Now);
        pair.Restart();
        await pair.ExchangeAsync();
        Assert(pair.Hub.State(mine) == "muted", "a change the sharing did not hear of is still sent");

        pair.Hub.Mute(theirs, 1);
        await pair.ExchangeAsync();
        Assert(pair.Muted(theirs), "muted again on the Hub");
        pair.Sharer.SetEnabled(false);
        pair.Sync.SetOn(false, pair.Now);
        Assert(!pair.Muted(theirs) && pair.Muted(mine) && pair.Sharer.State is { OffOwed: true, Status: "removing" },
            "turned off, what came from the Hub goes and its notices come back; what was muted here stays");
        pair.Hub.Down = true;
        await pair.Sharer.RunAsync(default);
        Assert(pair.Sharer.State is { OffOwed: true, Status: "failed" }, "a Hub that cannot be reached has not been told");
        pair.Hub.Down = false;
        // Turned on again before that: what was taken back meanwhile must not
        // come back from what the Hub still holds.
        pair.Unmute(mine);
        pair.Sharer.SetEnabled(true);
        pair.Sync.SetOn(true, pair.Now);
        await pair.ExchangeAsync();
        Assert(!pair.Muted(mine) && !pair.Muted(theirs) && pair.Hub.Entries.Count == 0 && pair.Hub.Sharing && pair.Sharer.State is { OffOwed: false, Status: "synced" },
            "turned on again, the Hub is first told to forget");
        pair.Sharer.SetEnabled(false);
        await pair.Sharer.RunAsync(default);
        Assert(!pair.Hub.Sharing && pair.Sharer.State is { OffOwed: false, HubMayHold: false, Status: "removed" }
            && NotificationMuteSharingState.Read(directory) is { Enabled: false, LastRequestNumber: > 0 }, "turned off, the Hub forgets, and the number is kept");
    }

    private static async Task FailuresAsync(string directory)
    {
        var pair = new Pair(directory);
        var mine = Threat("sync.exe", "files.example.com");
        pair.Mutes.Add(mine, 7, "", pair.Now);
        pair.Sharer.SetEnabled(true);
        pair.Sync.SetOn(true, pair.Now);
        pair.Hub.Takes = false;
        Assert(await pair.ExchangeAsync() == "hub-too-old" && pair.Hub.Entries.Count == 0 && pair.Hub.LastMethod == "GET", "a Hub that does not say it takes them is not sent them");
        pair.Hub.Takes = true;
        pair.Hub.Down = true;
        Assert(await pair.ExchangeAsync() == "failed" && pair.Sync.HasChanges && pair.Muted(mine), "a Hub that cannot be reached costs nothing here");
        pair.Hub.Down = false;
        pair.Address = new("http://hub.example");
        var before = pair.Hub.Requests;
        Assert(await pair.ExchangeAsync() == "insecure-url" && pair.Hub.Requests == before, "nothing goes to a Hub that is not HTTPS");
        pair.Address = new("https://hub.example");

        // The saved number was lost and the clock is behind: the Hub says so.
        pair.Hub.LastNumber = pair.Now.AddDays(2).ToUnixTimeMilliseconds();
        Assert(await pair.ExchangeAsync() == "synced" && pair.Hub.State(mine) == "muted" && pair.Sharer.State.LastRequestNumber > pair.Now.AddDays(2).ToUnixTimeMilliseconds(),
            "a number that is too low is raised and the request sent again");

        pair.Hub.Full = true;
        var refused = Threat("other.exe", "other.example.com");
        pair.Mutes.Add(refused, 7, "", pair.Now);
        await pair.ExchangeAsync();
        Assert(pair.Muted(refused) && !pair.Sync.HasChanges && pair.Sync.Share(pair.Mutes.For(refused, pair.Now)!) == MuteShare.Refused, "one the Hub refuses stays here, and is not sent for ever");
        pair.Hub.Full = false;

        // Fifty of this PC's own leave room for fifty from the Hub.
        for (var index = 0; index < NotificationMutes.Capacity - 2; index++) Assert(pair.Mutes.Add(Threat("many.exe", $"host{index}.example.com"), 30, "", pair.Now) is not null, "room for fifty");
        Assert(pair.Mutes.Add(Threat("many.exe", "more.example.com"), 30, "", pair.Now) is null, "and no more");
        var theirs = Threat("chat.exe", "talk.example.com");
        pair.Hub.Mute(theirs, 7);
        await pair.ExchangeAsync();
        Assert(pair.Muted(theirs) && pair.Muted(mine), "a full list here still takes one from the Hub, and drops none");
        pair.Restart();
        Assert(pair.Mutes.List(pair.Now).Count(mute => mute.State(pair.Now) == NotificationMuteState.Active) == NotificationMutes.Capacity + 1, "all are there after a restart");

        // Enrolled with another Hub, which holds nothing.
        pair.Hub.Forget();
        await pair.ExchangeAsync();
        await pair.ExchangeAsync();
        Assert(!pair.Muted(theirs) && pair.Hub.State(mine) == "muted" && pair.Hub.State(theirs) is null, "a Hub that knows nothing is told what was muted here, and only that");
    }

    /// Random changes on both sides, lost requests and answers, requests that
    /// arrive after the next, clocks that move, and a Hub that is restored.
    private static async Task RandomAsync(string directory)
    {
        var subject = Threat("curl", "blocked.example.net");
        for (var run = 0; run < 240; run++)
        {
            var random = new Random(run);
            var mode = run % 3; // 0: this PC only, 1: both, 2: both and restores
            var pair = new Pair(Path.Combine(directory, run.ToString(System.Globalization.CultureInfo.InvariantCulture)));
            pair.Clock.Skew = TimeSpan.FromSeconds(random.Next(-2, 3) * 40);
            pair.Sharer.SetEnabled(true);
            pair.Sync.SetOn(true, pair.Now);
            bool? last = null;
            void Press()
            {
                if (pair.Muted(subject)) { pair.Unmute(subject); last = false; }
                else { pair.Mutes.Add(subject, NotificationMutes.DayChoices[random.Next(3)], "", pair.Now); last = true; }
            }
            Dictionary<string, SharedMuteEntry>? backup = null;
            for (var step = random.Next(3, 12); step > 0; step--)
            {
                pair.Clock.Now += TimeSpan.FromSeconds(random.Next(1, 40));
                if (random.NextDouble() < 0.2) pair.Clock.Skew += TimeSpan.FromSeconds(random.Next(-1, 2) * 30);
                var act = random.NextDouble();
                if (act < 0.4) Press();
                else if (act < 0.55 && mode > 0) { if (pair.Hub.State(subject) == "muted") pair.Hub.Unmute(subject); else pair.Hub.Mute(subject, 7); }
                else if (act < 0.62 && mode == 2) { if (backup is null) backup = new(pair.Hub.Entries); else { pair.Hub.Entries.Clear(); foreach (var item in backup) pair.Hub.Entries[item.Key] = item.Value; } }
                else if (act < 0.66) pair.Restart();
                else
                {
                    pair.Hub.Next = (MuteHub.Fate)random.Next(5);
                    var changes = pair.Sync.Changes(pair.Now);
                    var reply = await pair.Sharer.ExchangeAsync(changes, default);
                    if (random.NextDouble() < 0.3)
                    {
                        pair.Clock.Now += TimeSpan.FromSeconds(random.Next(1, 5));
                        if (random.Next(2) == 0) pair.Clock.Skew -= TimeSpan.FromSeconds(30);
                        Press();
                    }
                    if (reply.Answer is { } answer) pair.Sync.TakeIn(answer, changes, reply.ReceivedAt!.Value);
                }
            }
            for (var round = 0; round < 4; round++) { pair.Clock.Now += TimeSpan.FromSeconds(1); await pair.ExchangeAsync(); }
            pair.Hub.DeliverLate();
            await pair.ExchangeAsync();
            Assert(!pair.Sync.HasChanges && pair.Muted(subject) == (pair.Hub.State(subject) == "muted"), $"random run {run}: both sides end the same");
            if (mode == 0 && last is { } pressed) Assert(pair.Muted(subject) == pressed, $"random run {run}: the last thing the person did stands");
        }
    }

    internal sealed class Clock
    {
        internal DateTimeOffset Now = new(2026, 12, 30, 9, 0, 0, TimeSpan.Zero);
        internal TimeSpan Skew;
    }

    private sealed class PcClock(Clock clock) : TimeProvider { public override DateTimeOffset GetUtcNow() => clock.Now + clock.Skew; }

    /// Decides as the Hub does; its rules are checked against `merge-golden.json`.
    internal sealed class MuteHub(Clock clock) : HttpMessageHandler
    {
        internal enum Fate { Answered, AnsweredToo, RequestLost, AnswerLost, Late }

        internal readonly Dictionary<string, SharedMuteEntry> Entries = new(StringComparer.Ordinal);
        internal readonly List<string> Bodies = [];
        internal readonly List<string?> Tokens = [];
        internal bool Takes = true, Down, Full, Sharing;
        internal long LastNumber;
        internal int Requests;
        internal string LastMethod = "";
        internal Fate Next;
        private string? late;
        private long revision;

        internal static int Admit(long last, long number) => number is < 1 or > 1L << 52 ? 400 : number > last ? 200 : 409;

        internal static (SharedMuteResult Result, SharedMuteEntry? Taken) Decide(SharedMuteEntry? held, SharedMuteChange change, DateTimeOffset sentAt, DateTimeOffset receivedAt, int othersMuted)
        {
            (SharedMuteResult, SharedMuteEntry?) Say(string result, string? reason = null) => (new(change.ChangeId, result, reason), null);
            if (change.Subject.Key is null) return Say("rejected", "invalidSubject");
            if (held?.ChangeId == change.ChangeId) return Say("alreadyTaken");
            var skew = receivedAt - sentAt;
            var shift = skew.Duration() > TimeSpan.FromSeconds(60) ? skew : TimeSpan.Zero;
            static DateTimeOffset Earlier(DateTimeOffset left, DateTimeOffset right) => left < right ? left : right;
            var at = Earlier(change.ChangedAt + shift, receivedAt);
            DateTimeOffset? ends = change.ExpiresAt is { } chosen ? Earlier(chosen + shift, receivedAt + (chosen - change.ChangedAt)) : null;
            if (change.State == "muted")
            {
                if (ends <= receivedAt) return Say("rejected", "expired");
                if (change.ExpiresAt - change.ChangedAt > TimeSpan.FromDays(30)) return Say("rejected", "tooLong");
                if (held?.State != "muted" && othersMuted >= 50) return Say("rejected", "full");
            }
            if (held is not null)
            {
                if (change.BaseRevision != held.Revision && held.Origin != "agent"
                    && (at < held.ChangedAt || at == held.ChangedAt && !(change.State == "removed" && held.State == "muted"))) return Say("superseded");
                if (held.ChangedAt > at) at = held.ChangedAt;
            }
            return (new(change.ChangeId, "taken"), new(change.ChangeId, change.Subject, change.State, at, ends, "agent", 0));
        }

        private static string Key(NotificationMuteSubject subject) => SharedMuteSubject.Of(subject)!.Key!;
        private long NextRevision() => revision = Math.Max(revision + 1, clock.Now.ToUnixTimeMilliseconds());
        internal string? State(NotificationMuteSubject subject) => Entries.GetValueOrDefault(Key(subject))?.State;
        internal void Mute(NotificationMuteSubject subject, int days) => Entries[Key(subject)] =
            new(Guid.NewGuid().ToString("D"), SharedMuteSubject.Of(subject)!, "muted", clock.Now, clock.Now.AddDays(days), "hub", NextRevision());
        internal void Unmute(NotificationMuteSubject subject) => Entries[Key(subject)] =
            new(Guid.NewGuid().ToString("D"), SharedMuteSubject.Of(subject)!, "removed", clock.Now, null, "hub", NextRevision());
        internal void Forget() { Entries.Clear(); Sharing = false; LastNumber = 0; }
        internal void DeliverLate() { if (late is { } body) { late = null; Take(body); } }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests++;
            LastMethod = request.Method.Method;
            Tokens.Add(request.Headers.Authorization?.Parameter);
            if (Down) throw new HttpRequestException("no Hub");
            if (request.RequestUri!.AbsolutePath == "/api/agent/capabilities")
                return Reply(200, Takes ? """{"notificationMutes":true,"maxNotificationMuteChanges":100}""" : """{"schemaVersions":[1]}""");
            if (request.RequestUri.AbsolutePath != "/api/agent/notification-mutes") return Reply(404, "{}");
            var fate = Next;
            Next = Fate.Answered;
            if (fate == Fate.RequestLost) throw new HttpRequestException("lost on the way");
            if (request.Method == HttpMethod.Get) return Reply(200, Answer(null));
            var body = await request.Content!.ReadAsStringAsync(cancellationToken);
            Bodies.Add(body);
            if (fate == Fate.Late) { late = body; throw new HttpRequestException("given up on"); }
            var (status, answer) = Take(body);
            DeliverLate();
            return fate == Fate.AnswerLost ? throw new HttpRequestException("the answer was lost") : Reply(status, answer);
        }

        private (int Status, string Body) Take(string body)
        {
            var sent = JsonNode.Parse(body)!;
            var number = (long)sent["requestNumber"]!;
            if (Admit(LastNumber, number) is not 200 and var refused) return (refused, $$"""{"error":"x","stale":true,"lastRequestNumber":{{LastNumber}}}""");
            LastNumber = number;
            Sharing = (bool)sent["sharing"]!;
            if (!Sharing) { Entries.Clear(); return (200, Answer([])); }
            var results = new List<SharedMuteResult>();
            foreach (var change in sent["changes"].Deserialize<SharedMuteChange[]>(Web)!)
            {
                var key = change.Subject.Key ?? "";
                var others = Full ? 50 : Entries.Count(item => item.Key != key && item.Value is { State: "muted", Origin: "agent" });
                var (result, taken) = Decide(Entries.GetValueOrDefault(key), change, At(sent["sentAt"])!.Value, clock.Now, others);
                if (taken is not null) Entries[key] = taken with { Revision = NextRevision() };
                results.Add(result);
            }
            return (200, Answer(results));
        }

        private string Answer(IReadOnlyList<SharedMuteResult>? results) =>
            JsonSerializer.Serialize(new SharedMuteAnswer(Sharing, revision, clock.Now, Sharing ? [.. Entries.Values] : [], results), Web);

        private static HttpResponseMessage Reply(int status, string body) =>
            new((HttpStatusCode)status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }
}
