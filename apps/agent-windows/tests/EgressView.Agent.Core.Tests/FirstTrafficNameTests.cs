using EgressView.Agent.Core;

/// The first traffic of a process belongs to it, though the clock events are
/// stamped by runs a little behind the one that dated its start.
internal static class FirstTrafficNameTests
{
    public static void Run(Action<bool, string> assert)
    {
        const long frequency = 10_000_000;
        const int pid = 7100;
        var wall = new DateTimeOffset(2026, 12, 29, 12, 0, 0, TimeSpan.Zero);
        long counter = 1_000_000;
        foreach (var behind in new[] { 40, 900, 0, -40 })
        {
            var clock = new EventClockDrift(() => wall, () => counter, frequency);
            clock.Anchor();
            wall += TimeSpan.FromHours(2);
            counter += (long)((TimeSpan.FromHours(2) - TimeSpan.FromMilliseconds(behind)).TotalSeconds * frequency);
            // As ETW stamps something that happened now, by the wall clock.
            DateTimeOffset Stamped(DateTimeOffset at) => at - TimeSpan.FromMilliseconds(behind);

            var started = wall;
            foreach (var readable in new[] { true, false })
            {
                var names = new ProcessNameResolver(TimeSpan.FromMinutes(2),
                    _ => new("aws", readable ? started : null), clock: () => wall);
                var dns = new DnsNameCache();
                names.Learn(pid, started, "aws");
                var asked = Stamped(started.AddMilliseconds(5));
                dns.Observe(names.ResolveIdentity(pid, clock.CorrectExactly(asked)).InstanceId, "upload.example.com", "203.0.113.7", asked);
                var first = Stamped(started.AddMilliseconds(10));
                var later = Stamped(started.AddSeconds(2));
                var owner = names.ResolveIdentity(pid, clock.CorrectExactly(first));
                assert(owner.Name == "aws", $"traffic 10 ms after the start is the process's own, {behind} ms behind");
                assert(owner == names.ResolveIdentity(pid, clock.CorrectExactly(later)), "and has the identity of what follows, so one connection is one row");
                assert(dns.Resolve(owner.InstanceId, "203.0.113.7", later) == "upload.example.com", "with the name it looked up first");
                assert(clock.Correct(first) == first, "the time recorded is not moved by less than a second");
            }

            // The PID was another's a moment before, and is not given a margin.
            {
                ProcessNameResolver.LiveProcess? holder = null;
                var names = new ProcessNameResolver(TimeSpan.FromMinutes(2), _ => holder, clock: () => wall);
                names.Learn(pid, started, "git");
                names.Observe(pid, "git.exe", started, started.AddSeconds(1));
                var next = started.AddMilliseconds(1_030);
                names.Learn(pid, next, "aws");
                string? NameAt(DateTimeOffset at) => names.ResolveIdentity(pid, clock.CorrectExactly(Stamped(at))).Name;
                assert(NameAt(next.AddMilliseconds(5)) == "aws", "the new owner's first traffic is its own");
                assert(NameAt(started.AddMilliseconds(995)) != "aws", "the last of the previous owner's traffic does not take the new name");
            }
        }
    }
}
