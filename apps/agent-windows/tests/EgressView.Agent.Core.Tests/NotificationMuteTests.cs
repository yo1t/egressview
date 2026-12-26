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
        Assert(large.Explaining(Window(950 * MiB, 10 * MiB, OutboundAnomalyKind.DistributedTransfer, upload), now).Count == 0, "one spread over many destinations is always told");
        Assert(large.Explaining(Window(950 * MiB, 10 * MiB, pairs: new OutboundPair("backup.exe", "elsewhere.example.com", 900 * MiB)), now).Count == 0
            && large.Explaining(new(OutboundAnomalyKind.LargeTransfer, now, 950 * MiB, 1, 1, null), now).Count == 0, "another destination, or one nobody recorded, is told");

        // Decoy ports: this device, these services.
        var decoys = new NotificationMutes(directory);
        decoys.Add(NotificationMuteSubject.Of(new DecoyAttempt(now, "192.0.2.50", [23, 3389]))!, 1, "", now);
        NotificationMute? Decoy(string address, params int[] ports) => decoys.For(NotificationMuteSubject.Of(new DecoyAttempt(now, address, ports)), now);
        Assert(Decoy("192.0.2.50", 23) is not null && Decoy("192.0.2.50", 3389, 23) is not null && Decoy("192.0.2.50", 23, 5985) is null
            && Decoy("192.0.2.51", 23) is null, "a device that tries another service, or another device, is told");
    }
}
