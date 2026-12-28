using System.Net.NetworkInformation;
using EgressView.Agent.Core;

/// P3-225: what reaches this PC from the internet. 8.8.x.x and 2600: stand for
/// senders outside; the documentation ranges are reserved and would not count.
internal static class InternetArrivalsTests
{
    internal static void Run(Action<bool, string> assert)
    {
        var start = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000 / 120 * 120);
        const string own = "9.9.9.50";
        var counter = new InternetArrivalCounter();
        for (var repeat = 0; repeat < 3; repeat++) counter.Record("8.8.8.1", 40001, own, 3389, start.AddSeconds(118.5 + repeat));
        counter.Record("8.8.8.1", 40002, own, 445, start.AddSeconds(122));
        counter.Record("8.8.8.2", 40001, own, 445, start.AddSeconds(123));
        counter.Record("192.168.1.9", 40001, own, 445, start.AddSeconds(200));
        counter.Record("100.64.1.9", 40001, own, 445, start.AddSeconds(200));
        counter.Record("8.8.8.3", 443, own, 50123, start.AddSeconds(200));
        counter.Record("8.8.8.3", 443, own, 0, start.AddSeconds(200));
        var (arrivals, local) = counter.LastHour(start.AddSeconds(240));
        assert(arrivals is { Requests: 3, Sources: 2, IsAtLeast: false, DecoyRequests: 1 } && arrivals.DecoyPorts is [{ Port: 3389, Requests: 1 }]
               && arrivals.OtherPorts is [{ Port: 445, Requests: 2 }] && arrivals.LastAt == start.AddSeconds(123) && local == own,
            "requests from the internet count once each, across the end of a window; the LAN, shared addresses and ports of this PC's own connections do not");
        assert(counter.LastHour(start.AddSeconds(3500)).Arrivals.Requests == 3
               && counter.LastHour(start.AddSeconds(3900)) is { Arrivals: { Requests: 0, Sources: 0, LastAt: null }, LocalAddress: null },
            "a request is forgotten after about an hour, with the address it came to");

        assert(!InternetArrivalCounter.IsFromInternet("2600:1:2:3aa::9", "2600:1:2:3bb::5") && InternetArrivalCounter.IsFromInternet("2600:1:2:4aa::9", "2600:1:2:3bb::5")
               && InternetArrivalCounter.IsFromInternet("::ffff:8.8.8.1", own) && !InternetArrivalCounter.IsFromInternet("fe80::1%4", "fe80::2")
               && !InternetArrivalCounter.IsFromInternet(own, own) && !InternetArrivalCounter.IsFromInternet("", own) && !InternetArrivalCounter.IsFromInternet("8.8.8.1", null),
            "a sender in the same IPv6 /56 is a device in the same home, not the internet");

        var flood = new InternetArrivalCounter();
        for (var index = 0; index < InternetArrivalCounter.MaxRequestsPerBucket + 10; index++)
            flood.Record($"8.{index >> 8}.{index & 255}.1", 40000, own, 23, start);
        assert(flood.LastHour(start).Arrivals is { Requests: InternetArrivalCounter.MaxRequestsPerBucket, Sources: InternetArrivalCounter.MaxSourcesPerBucket, IsAtLeast: true },
            "a flood is held to the limits and says the numbers are the least there were");
        flood.Enabled = false;
        flood.Record("8.8.8.1", 40000, own, 23, start);
        assert(flood.LastHour(start).Arrivals.Requests == 0, "turned off, it forgets and does not count");

        assert(InternetReach.IsDirect([new("192.168.1.5", true), new(own, true)])
               && !InternetReach.IsDirect([new("192.168.1.5", true), new("100.64.0.5", true), new("169.254.1.1", true), new("2600:1:2:3bb::5", true), new(own, false)]),
            "only a public IPv4 address on this PC's own line is direct; IPv6, shared addresses and a VPN are not");
        assert(InternetReach.CanBeDirect(NetworkInterfaceType.Ethernet, "Intel(R) Ethernet Controller") && InternetReach.CanBeDirect(NetworkInterfaceType.Wireless80211, "Wi-Fi 7")
               && !InternetReach.CanBeDirect(NetworkInterfaceType.Ppp, "Office") && !InternetReach.CanBeDirect(NetworkInterfaceType.Ethernet, "TAP-Windows Adapter V9")
               && !InternetReach.CanBeDirect(NetworkInterfaceType.Ethernet, "Hyper-V Virtual Ethernet Adapter") && !InternetReach.CanBeDirect(NetworkInterfaceType.Wireless80211, "Microsoft Wi-Fi Direct Virtual Adapter"),
            "a virtual or dial-up adapter is not taken for this PC's own line");

        var here = InternetReach.Status([new(own, true)], arrivals, own);
        assert(!System.Text.Json.JsonSerializer.Serialize(here).Contains("8.8.8", StringComparison.Ordinal), "what the window is told names no sender");
        var left = InternetReach.Status([new("192.168.1.5", true)], arrivals, own);
        assert(here is { Direct: true, HasArrivals: true, Network: "9.9.9" } && left is { Direct: false, HasSomethingToSay: true, Network: null }
               && !InternetReach.Status([new("192.168.1.5", true)], new(0, 0, false, [], [], null), null).HasSomethingToSay,
            "a request that came on the network before this one names no network, and an ordinary network has nothing to say");
        var notices = new InternetArrivalNotices();
        assert(notices.Due(here) == "9.9.9" && notices.Due(left) is null && notices.Due(here with { Arrivals = null }) is null && notices.Due(null) is null,
            "a notice is due for requests on the present network only");
        notices.Settle("9.9.9");
        for (var index = 0; index < InternetArrivalNotices.Capacity - 1; index++) notices.Settle($"9.9.{index + 100}");
        assert(new InternetArrivalNotices(notices.State).Due(here) is null, "each network is told once, also after a restart");
        notices.Settle("1.1.1");
        assert(notices.Due(here) == "9.9.9" && new InternetArrivalNotices("{broken").Due(here) == "9.9.9", "the oldest of more than fifty networks is forgotten");
    }
}
