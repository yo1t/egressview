using EgressView.Agent.Core;

/// Holding back one kind of notice about one application and destination, for
/// a time (P3-216 C2-A).
internal static class NotificationMuteTests
{
    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException($"FAILED: {message}");
    }

    internal static void Run(string parent)
    {
        var directory = Path.Combine(parent, "mutes");
        var file = Path.Combine(directory, NotificationMutes.FileName);
        var now = new DateTimeOffset(2026, 12, 27, 9, 0, 0, TimeSpan.FromHours(9));
        ThreatFinding Match(string application, string? name, string address, string confidence = "high") =>
            new(name ?? address, address, name, application, 1, 1, 0, now, now, "domain", name ?? address, "test", null, confidence);
        var subject = NotificationMuteSubject.Of(Match("sync.exe", "files.example.com", "192.0.2.1"))!;

        // The narrow scope.
        var mutes = new NotificationMutes(directory);
        var made = mutes.Add(subject, 7, "  my own sync  ", now)!;
        Assert(made.Reason == "my own sync" && made.ExpiresAt == now.AddDays(7) && mutes.For(subject, now)?.Id == made.Id, "a mute covers what it was made for");
        Assert(mutes.For(NotificationMuteSubject.Of(Match("SYNC.EXE", "Files.Example.com.", "192.0.2.99")), now) is not null, "the name counts, not its case or the address behind it");
        Assert(mutes.For(NotificationMuteSubject.Of(Match("other.exe", "files.example.com", "192.0.2.1")), now) is null, "another application is told");
        Assert(mutes.For(NotificationMuteSubject.Of(Match("sync.exe", "example.com", "192.0.2.1")), now) is null, "another destination is told, a parent domain too");
        Assert(mutes.For(NotificationMuteSubject.Of(Match("sync.exe", null, "192.0.2.1")), now) is null, "a match without the name is told");
        Assert(mutes.For(NotificationMuteSubject.Of(new OutboundPair("sync.exe", "files.example.com", 1)), now) is null, "another kind of notice is told");
        Assert(NotificationMuteSubject.Of(Match("Unknown", "files.example.com", "192.0.2.1")) is null
            && NotificationMuteSubject.Of(Match(OutboundBaselineKeys.UnknownApplication, "files.example.com", "192.0.2.1")) is null
            && NotificationMuteSubject.Of(Match(" ", "files.example.com", "192.0.2.1")) is null, "an application nobody knows cannot be muted");
        Assert(mutes.Add(subject, 365, "", now) is null && mutes.Add(subject, 0, "", now) is null
            && mutes.Add(new("Monitoring", "sync.exe", "files.example.com"), 1, "", now) is null
            && mutes.Add(new(NotificationMuteSubject.Threat, null, "files.example.com"), 1, "", now) is null
            && mutes.Add(new(NotificationMuteSubject.Threat, "sync.exe", ""), 1, "", now) is null, "no mute without an end, for a whole application, for every application, or for the Agent's own trouble");

        // Time, across a restart.
        Assert(mutes.CountHeld(made, "192.0.2.1", now) && !mutes.CountHeld(made, "192.0.2.1", now.AddHours(1))
            && mutes.CountHeld(made, "192.0.2.2", now) && mutes.CountHeld(made, "192.0.2.1", now.AddHours(24)), "the same match counts once a day, another counts at once");
        var again = new NotificationMutes(directory);
        Assert(again.For(subject, now.AddDays(7).AddSeconds(-1)) is { Held: 3 } && again.For(subject, now.AddDays(7)) is null, "the end and the count survive a restart, and the notice comes back on time");
        Assert(again.List(now.AddDays(8)) is [{ Held: 3 } ended] && ended.State(now.AddDays(8)) == NotificationMuteState.Expired
            && again.List(now.AddDays(37)).Count == 0, "one that ended is listed for thirty days");
        Assert(again.For(subject, now.AddDays(-60)) is null, "a clock set back does not make a mute last longer");
        var renewed = again.Add(subject, 1, "", now.AddDays(1))!;
        Assert(renewed.Id == made.Id && renewed.Held == 3 && renewed.ExpiresAt == now.AddDays(2) && again.List(now.AddDays(1)).Count == 1, "muting the same thing again sets the time anew, shorter too");
        Assert(again.Remove(renewed.Id, now.AddDays(1)) && !again.Remove(renewed.Id, now.AddDays(1)) && again.For(subject, now.AddDays(1)) is null
            && new NotificationMutes(directory).List(now.AddDays(1)) is [{ RemovedAt: not null }], "removing it brings the notice back, after a restart too");

        // Damage and limits.
        File.WriteAllText(file, "{ not a list");
        Assert(new NotificationMutes(directory).List(now).Count == 0, "a damaged file mutes nothing");
        File.WriteAllText(file, $$"""[null,{"Id":"a"},{"Id":"b","Subject":{"Kind":"Threat","Application":"sync.exe","Destination":"files.example.com"},"Reason":"","MutedAt":"{{now:O}}","ExpiresAt":"{{now.AddYears(5):O}}"}]""");
        Assert(new NotificationMutes(directory).For(subject, now) is null, "a mute without a believable end is not one");
        File.Delete(file);
        var full = new NotificationMutes(directory);
        NotificationMuteSubject Numbered(int index) => new(NotificationMuteSubject.Threat, "sync.exe", $"host{index}.example.com");
        var first = full.Add(Numbered(0), 30, "", now)!;
        full.Remove(first.Id, now);
        for (var index = 1; index <= NotificationMutes.Capacity; index++) Assert(full.Add(Numbered(index), 30, "", now) is not null, "an ended mute does not take the place of an active one");
        Assert(full.Add(Numbered(99), 30, "", now) is null && full.Add(Numbered(5), 7, "", now) is not null
            && full.List(now).Count == NotificationMutes.Capacity, "past the limit a new one is refused, and none is dropped unseen");
        File.Delete(file);

        // Threats: the muted match is left out, the others are told.
        var threats = new NotificationMutes(directory);
        threats.Add(subject, 7, "", now);
        NotificationMute? MuteOf(ThreatFinding finding) => threats.For(NotificationMuteSubject.Of(finding), now);
        ThreatReport Report(params ThreatFinding[] findings) => new("available", 1, now, 1, findings);
        var since = now.AddMinutes(-5);
        var mutedMatch = Match("sync.exe", "files.example.com", "192.0.2.1");
        var both = Report(mutedMatch, Match("other.exe", "files.example.com", "192.0.2.1"), Match("sync.exe", "bad.example.net", "198.51.100.7"));
        var planner = new ThreatNotificationPlanner();
        Assert(planner.Plan(Report(mutedMatch), since, now, false, MuteOf) is null, "a muted match alone brings no notice");
        Assert(planner.Plan(both, since, now, false, MuteOf) is { Addresses.Count: 2, Kept.Count: 2, More: 0 } notice
            && notice.Kept.All(finding => finding != mutedMatch), "the same address reached by another application is still told");
        Assert(planner.Plan(both, since, now, false) is { Kept.Count: 3 }, "without mutes nothing changes");
        Assert(planner.Held(both, since, false, MuteOf) is [{ Finding: var held }] && held == mutedMatch, "what was held back is known, for the history");
        Assert(planner.Held(both, since, true, MuteOf).Count == 0
            && planner.Held(Report(mutedMatch with { Confidence = "low" }), since, false, MuteOf).Count == 0
            && planner.Held(both, now.AddMinutes(1), false, MuteOf).Count == 0, "only what would have been told counts as held back");

        // The usual order: told first, muted from that notice afterwards. The
        // address was told today, but the other application never was.
        var later = new NotificationMutes(Path.Combine(parent, "mutes-later"));
        NotificationMute? LaterMuteOf(ThreatFinding finding) => later.For(NotificationMuteSubject.Of(finding), now);
        var ordered = new ThreatNotificationPlanner();
        ordered.Accept(ordered.Plan(Report(mutedMatch), since, now, false, LaterMuteOf)!, now);
        var other = Match("other.exe", "files.example.com", "192.0.2.1");
        Assert(ordered.Plan(Report(other), since, now, false, LaterMuteOf) is null, "with nothing muted, an address is told once a day, whichever application");
        later.Add(subject, 7, "", now);
        Assert(ordered.Plan(Report(mutedMatch), since, now, false, LaterMuteOf) is null
            && ordered.Held(Report(mutedMatch), since, false, LaterMuteOf).Count == 0, "what was told today and then muted is neither told nor counted again today");
        var second = ordered.Plan(Report(other), since, now, false, LaterMuteOf);
        Assert(second is { Kept.Count: 1 } && second.Kept[0] == other, "after the mute, another application reaching the same address is told, though the muted one is gone from the report");
        Assert(ordered.Plan(Report(Match("sync.exe", "other.example.com", "192.0.2.1")), since, now, false, LaterMuteOf) is not null, "and so is the same application under another name there");
        ordered.Accept(second!, now);
        Assert(ordered.Plan(Report(mutedMatch, other), since, now, false, LaterMuteOf) is null, "but only once a day");
        Assert(ordered.Plan(Report(other), since, now.AddDays(1), false, LaterMuteOf) is not null, "and again the next day");

        // Anomalies: only when the rest would not have been unusual.
        const ulong MiB = 1024 * 1024;
        var upload = new OutboundPair("backup.exe", "store.example.com", 900 * MiB);
        var large = new NotificationMutes(directory);
        var backup = large.Add(NotificationMuteSubject.Of(upload)!, 7, "", now)!;
        OutboundAnomalyRecord Window(ulong total, ulong usual, OutboundAnomalyKind kind = OutboundAnomalyKind.LargeTransfer, params OutboundPair[] pairs) =>
            new(kind, now, total, 2, 2, new(usual, [], [], 2, pairs));
        Assert(large.Explaining(Window(950 * MiB, 10 * MiB, pairs: upload), now) is [{ } explained] && explained.Id == backup.Id, "an anomaly that is the muted upload is held back");
        Assert(large.Explaining(Window(1000 * MiB, 10 * MiB, pairs: upload), now).Count == 0, "with 100 MiB beside it, it is told");
        Assert(large.Explaining(Window(1000 * MiB, 40 * MiB, pairs: upload), now).Count == 1, "unless that is less than three times the usual");
        // Many applications took part, but a few sends made it up: two equal
        // uploads at once are not "spread over many destinations".
        const OutboundAnomalyKind Spread = OutboundAnomalyKind.DistributedTransfer;
        OutboundPair To(string place, ulong mib) => new("backup.exe", place, mib * MiB);
        OutboundPair[] two = [To("store.example.com (192.0.2.80)", 500), new("sync.exe", "files.example.net (198.51.100.7)", 480 * MiB)];
        Assert(Window(1000 * MiB, 10 * MiB, Spread, two) is { IsFewLarge: true, IsSpread: false }, "two uploads that sent nearly all of it are a few large transfers");
        Assert(large.Explaining(Window(1000 * MiB, 10 * MiB, Spread, two), now).Count == 0, "muting one of the two does not hide the other");
        var bothMuted = new NotificationMutes(Path.Combine(parent, "mutes-few"));
        foreach (var pair in two) bothMuted.Add(NotificationMuteSubject.Of(pair)!, 7, "", now);
        Assert(bothMuted.Explaining(Window(1000 * MiB, 10 * MiB, Spread, two), now).Count == 2, "with both muted it is held back");
        Assert(bothMuted.Explaining(Window(1180 * MiB, 10 * MiB, Spread, [.. two, To("elsewhere.example.com", 200)]), now).Count == 0, "another large send beside them is told");
        Assert(bothMuted.Explaining(Window(1100 * MiB, 10 * MiB, Spread, two), now).Count == 0, "and so are many small ones that add up to 100 MiB");
        Assert(Window(1000 * MiB, 10 * MiB, Spread, To("a.example", 300), To("b.example", 300), To("c.example", 200)) is { IsFewLarge: true }
            && Window(1000 * MiB, 10 * MiB, Spread, To("a.example", 300), To("b.example", 300), To("c.example", 199)) is { IsFewLarge: false, IsSpread: true }, "up to three, and at least 80% of it");
        var four = Window(1000 * MiB, 10 * MiB, Spread, [.. two.Select(pair => pair with { BytesOut = 250 * MiB }), To("c.example", 250), To("d.example", 250)]);
        Assert(four.IsSpread && bothMuted.Explaining(four, now).Count == 0
            && bothMuted.Explaining(Window(550 * MiB, 200 * MiB, Spread, [.. two.Select(pair => pair with { BytesOut = 100 * MiB }), To("c.example", 100), To("d.example", 100), To("e.example", 100)]), now).Count == 0,
            "one spread over four or more is always told, though part of it is muted");
        Assert(Window(1000 * MiB, 10 * MiB, Spread, To("a.example", 850), To("b.example", 90), To("c.example", 30), To("d.example", 20)) is { IsFewLarge: true }, "small ones beside them do not count");
        Assert(Window(1000 * MiB, 10 * MiB, Spread, To("a.example (192.0.2.1)", 225), To("a.example (192.0.2.2)", 225), To("a.example (192.0.2.3)", 225), To("A.example (192.0.2.4)", 225)) is { IsFewLarge: true }, "one name at several addresses is one destination");
        Assert(new OutboundAnomalyRecord(Spread, now, 950 * MiB, 9, 40, null) is { IsSpread: true, IsFewLarge: false }
            && Window(950 * MiB, 10 * MiB, Spread) is { IsSpread: true }
            && Window(950 * MiB, 10 * MiB, pairs: upload) is { IsSpread: false, IsFewLarge: false }, "what was not recorded stays spread, and a large transfer stays one");
        Assert(!System.Text.Json.JsonSerializer.Serialize(Window(1000 * MiB, 10 * MiB, Spread, two)).Contains("IsFewLarge"), "it is read from what was kept, never kept itself");
        Assert(large.Explaining(Window(950 * MiB, 10 * MiB, pairs: new OutboundPair("backup.exe", "elsewhere.example.com", 900 * MiB)), now).Count == 0
            && large.Explaining(new(OutboundAnomalyKind.LargeTransfer, now, 950 * MiB, 1, 1, null), now).Count == 0, "another destination, or one nobody recorded, is told");

        // As the service records it: the name with the address of the moment.
        Assert(large.Explaining(Window(950 * MiB, 10 * MiB, pairs: upload with { Destination = "store.example.com (192.0.2.80)" }), now).Count == 1
            && large.Explaining(Window(950 * MiB, 10 * MiB, pairs: upload with { Destination = "store.example.com (2001:db8::80)" }), now).Count == 1, "the same name at another address is still the muted one");
        Assert(large.Explaining(Window(950 * MiB, 10 * MiB, pairs: [upload with { Destination = "store.example.com (192.0.2.80)", BytesOut = 450 * MiB }, upload with { Destination = "store.example.com (192.0.2.81)", BytesOut = 450 * MiB }]), now).Count == 1, "at several addresses at once too");
        var recorded = new NotificationMutes(Path.Combine(parent, "mutes-recorded"));
        Assert(recorded.Add(NotificationMuteSubject.Of(upload with { Destination = "store.example.com (192.0.2.80)" })!, 7, "", now)!.Subject.Destination == "store.example.com"
            && NotificationMuteSubject.Of(upload with { Destination = "192.0.2.80" })!.Destination == "192.0.2.80", "a mute keeps the name alone, or the address where there is no name");
        var recordedFile = Path.Combine(parent, "mutes-recorded", NotificationMutes.FileName);
        File.WriteAllText(recordedFile, File.ReadAllText(recordedFile).Replace("store.example.com", "store.example.com (192.0.2.80)"));
        Assert(new NotificationMutes(Path.Combine(parent, "mutes-recorded")).For(NotificationMuteSubject.Of(upload), now) is not null, "one made by 0.1.224, with the address in it, covers the name from now on");

        // Decoy ports: this device, these services.
        var decoys = new NotificationMutes(directory);
        decoys.Add(NotificationMuteSubject.Of(new DecoyAttempt(now, "192.0.2.50", [23, 3389]))!, 1, "", now);
        NotificationMute? Decoy(string address, params int[] ports) => decoys.For(NotificationMuteSubject.Of(new DecoyAttempt(now, address, ports)), now);
        Assert(Decoy("192.0.2.50", 23) is not null && Decoy("192.0.2.50", 3389, 23) is not null && Decoy("192.0.2.50", 23, 5985) is null
            && Decoy("192.0.2.51", 23) is null, "a device that tries another service, or another device, is told");

        // Told first, muted afterwards, as with threats.
        var devices = new NotificationMutes(Path.Combine(parent, "mutes-devices"));
        DecoyAttempt Try(params int[] ports) => new(now.AddMinutes(-2), "192.0.2.50", ports);
        var notices = new DecoyNoticePlanner();
        notices.Settle(notices.Due([Try(23)], now, devices), now);
        Assert(notices.Due([Try(5985)], now, devices).Count == 0, "with nothing muted, a device is told once a day");
        var device = devices.Add(NotificationMuteSubject.Of(Try(23))!, 7, "", now)!;
        Assert(notices.Due([Try(23)], now, devices).Count == 0 && notices.Held([Try(23)], now, devices).Count == 0, "what was told today and then muted is neither told nor counted");
        Assert(notices.Due([Try(23), Try(23, 5985)], now, devices) is [{ Ports.Count: 2 }] , "after the mute, another service tried the same day is told");
        notices.Settle([Try(23, 5985)], now);
        notices = new DecoyNoticePlanner(notices.State);
        Assert(notices.Due([Try(23, 5985)], now, devices).Count == 0 && notices.Due([Try(3389)], now, devices).Count == 1, "once a day each, across a restart");
        var next = now.AddDays(1);
        var tomorrow = Try(23) with { At = next };
        Assert(notices.Due([tomorrow], next, devices).Count == 0 && notices.Held([tomorrow], next, devices) is [{ Mute.Id: var by }] && by == device.Id, "the next day the muted one is held back, and known");
        devices.Remove(device.Id, next);
        Assert(notices.Due([tomorrow], next, devices).Count == 1, "and told once the mute is gone");
        devices.ForgetEnded(next);
        devices.Add(NotificationMuteSubject.Of(Try(23))!, 1, "", next);
        devices.ForgetEnded(next);
        Assert(devices.List(next) is [{ RemovedAt: null }], "clearing the history forgets what ended and keeps what is active");
    }
}
