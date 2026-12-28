using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;

namespace EgressView.Agent.Core;

public sealed record InternetPortCount(int Port, int Requests);

/// How many TCP connection requests from the internet this PC turned away in
/// the last hour (P3-225). Counts and port numbers, and no sender's address.
///
/// Only what Windows reports as turned away (InboundProbeCounter), so no
/// count never means that nothing came: a request that was accepted is a
/// connection, and other firewalls and Windows versions were not measured.
/// <param name="IsAtLeast">More came than is kept, so both numbers are the least there were.</param>
/// <param name="DecoyPorts">Every decoy port that was tried; the other ports are the ones tried most.</param>
public sealed record InternetArrivals(int Requests, int Sources, bool IsAtLeast,
    IReadOnlyList<InternetPortCount> DecoyPorts, IReadOnlyList<InternetPortCount> OtherPorts, DateTimeOffset? LastAt)
{
    public int DecoyRequests => DecoyPorts.Sum(entry => entry.Requests);
}

/// What the window is told. `Arrivals` is null while nothing is counted, which
/// is not the same as none. `Network` is the network the newest request came
/// in on, and null once this PC has left it.
public sealed record InternetStatus(bool Direct, InternetArrivals? Arrivals, string? Network)
{
    public bool HasArrivals => Arrivals is { Requests: > 0 };
    /// Nothing on an ordinary network.
    public bool HasSomethingToSay => Direct || HasArrivals;
}

/// Keeps the last hour of requests from the internet, in memory only.
///
/// TCP only: a UDP datagram from the internet cannot be told from an answer to
/// one this PC sent. A PC directly on the internet is tried without pause by
/// whoever scans it, so everything here has a limit. The same rules and limits
/// as the Mac's InternetArrivalCounter.
public sealed class InternetArrivalCounter
{
    public const int BucketSeconds = InboundProbeCounter.WindowSeconds;
    public const int KeptBuckets = 30;
    public const int MaxRequestsPerBucket = 4096;
    public const int MaxSourcesPerBucket = 1024;
    const int ShownOtherPorts = 5;

    sealed class Bucket
    {
        /// A request nobody answers is repeated; by sender and both ports it
        /// is the same one.
        public readonly HashSet<(string Source, int SourcePort, int LocalPort)> Seen = [];
        public readonly HashSet<string> Sources = [];
        public readonly Dictionary<int, int> Ports = [];
        public int Requests;
        public bool IsFull;
    }

    private readonly object gate = new();
    private readonly Dictionary<long, Bucket> buckets = [];
    private (DateTimeOffset At, string LocalAddress)? last;
    private bool enabled = true;

    /// Turned off, nothing is counted and what was is forgotten.
    public bool Enabled
    {
        get { lock (gate) return enabled; }
        set { lock (gate) { enabled = value; if (!value) { buckets.Clear(); last = null; } } }
    }

    /// Whether the sender is on the internet, as seen from this PC.
    ///
    /// Devices in one home talk to each other from public IPv6 addresses, so
    /// an address that shares this PC's /56 is taken for the same site: that is
    /// the most a home line is usually given.
    public static bool IsFromInternet(string? source, string? local)
    {
        if (Parse(source) is not { } from || Parse(local) is not { } own || from.Equals(own) || PrivateAddress.IsPrivateOrReserved(from)) return false;
        return from.AddressFamily == AddressFamily.InterNetwork || own.AddressFamily != from.AddressFamily
            || !from.GetAddressBytes().AsSpan(0, 7).SequenceEqual(own.GetAddressBytes().AsSpan(0, 7));
    }

    public void Record(string? sourceAddress, int sourcePort, string? localAddress, int localPort, DateTimeOffset at)
    {
        // The ephemeral range is where late segments of this PC's own
        // connections land, as in InboundProbeCounter.
        if (localPort is <= 0 or >= InboundProbeCounter.EphemeralFloor || !IsFromInternet(sourceAddress, localAddress)) return;
        var source = Parse(sourceAddress)!.ToString();
        var number = at.ToUnixTimeSeconds() / BucketSeconds;
        lock (gate)
        {
            if (!enabled) return;
            var request = (source, sourcePort, localPort);
            if (!buckets.TryGetValue(number, out var bucket))
            {
                Forget(number);
                buckets[number] = bucket = new();
            }
            if (sourcePort > 0 && (bucket.Seen.Contains(request) || (buckets.TryGetValue(number - 1, out var before) && before.Seen.Contains(request)))) return;
            if (last is null || at >= last.Value.At) last = (at, localAddress!);
            if (bucket.Requests >= MaxRequestsPerBucket) { bucket.IsFull = true; return; }
            bucket.Requests++;
            bucket.Seen.Add(request);
            bucket.Ports[localPort] = bucket.Ports.GetValueOrDefault(localPort) + 1;
            if (bucket.Sources.Count < MaxSourcesPerBucket || bucket.Sources.Contains(source)) bucket.Sources.Add(source);
            else bucket.IsFull = true;
        }
    }

    /// The hour up to `now`, and which of this PC's addresses the newest
    /// request was sent to.
    public (InternetArrivals Arrivals, string? LocalAddress) LastHour(DateTimeOffset now)
    {
        lock (gate)
        {
            Forget(now.ToUnixTimeSeconds() / BucketSeconds);
            var sources = new HashSet<string>();
            var ports = new Dictionary<int, int>();
            foreach (var bucket in buckets.Values)
            {
                sources.UnionWith(bucket.Sources);
                foreach (var (port, count) in bucket.Ports) ports[port] = ports.GetValueOrDefault(port) + count;
            }
            InternetPortCount[] ranked = [.. ports.Select(entry => new InternetPortCount(entry.Key, entry.Value))
                .OrderByDescending(entry => entry.Requests).ThenBy(entry => entry.Port)];
            var newest = buckets.Count == 0 ? null : last;
            return (new(ports.Values.Sum(), sources.Count, buckets.Values.Any(bucket => bucket.IsFull),
                [.. ranked.Where(entry => InboundProbeCounter.DecoyPorts.Contains(entry.Port))],
                [.. ranked.Where(entry => !InboundProbeCounter.DecoyPorts.Contains(entry.Port)).Take(ShownOtherPorts)], newest?.At), newest?.LocalAddress);
        }
    }

    private void Forget(long current)
    {
        foreach (var number in buckets.Keys.Where(number => number <= current - KeptBuckets).ToArray()) buckets.Remove(number);
    }

    internal static IPAddress? Parse(string? value)
    {
        if (!IPAddress.TryParse(value, out var address)) return null;
        if (address.IsIPv4MappedToIPv6) return address.MapToIPv4();
        return address.AddressFamily == AddressFamily.InterNetworkV6 && address.ScopeId != 0 ? new IPAddress(address.GetAddressBytes()) : address;
    }
}

/// What this PC's own addresses say about its place on the internet. Nobody
/// outside is asked.
public static class InternetReach
{
    /// `CanBeDirect` says the adapter is the PC's own line rather than a VPN's.
    public sealed record LocalAddress(string Address, bool CanBeDirect);

    /// Not for IPv6: behind a home router every device has a public one.
    public static bool IsDirect(IEnumerable<LocalAddress> addresses) => addresses.Any(item => item.CanBeDirect
        && InternetArrivalCounter.Parse(item.Address) is { AddressFamily: AddressFamily.InterNetwork } address && !PrivateAddress.IsPrivateOrReserved(address));

    /// Windows gives PPPoE and its built-in VPNs the same adapter type, and a
    /// VPN's address belongs to the far end, so neither is called direct. A PC
    /// that dials PPPoE itself is still told when requests arrive.
    internal static bool CanBeDirect(NetworkInterfaceType type, string description) =>
        type is NetworkInterfaceType.Ethernet or NetworkInterfaceType.GigabitEthernet or NetworkInterfaceType.FastEthernetT or NetworkInterfaceType.FastEthernetFx
            or NetworkInterfaceType.Wireless80211 or NetworkInterfaceType.Wwanpp or NetworkInterfaceType.Wwanpp2
        && !new[] { "virtual", "Tailscale", "WireGuard", "VPN", "TAP-", "Wintun" }.Any(word => description.Contains(word, StringComparison.OrdinalIgnoreCase));

    /// The network an address of this PC is on, for telling the person once on
    /// each. Null for what is not an address.
    public static string? Network(string? value)
    {
        if (InternetArrivalCounter.Parse(value) is not { } address) return null;
        var bytes = address.GetAddressBytes();
        return address.AddressFamily == AddressFamily.InterNetwork ? $"{bytes[0]}.{bytes[1]}.{bytes[2]}" : Convert.ToHexStringLower(bytes, 0, 8);
    }

    /// The addresses of the adapters that are up, loopback left out.
    public static IReadOnlyList<LocalAddress> LocalAddresses()
    {
        var found = new List<LocalAddress>();
        try
        {
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up || nic.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                try
                {
                    var direct = CanBeDirect(nic.NetworkInterfaceType, nic.Description);
                    found.AddRange(nic.GetIPProperties().UnicastAddresses.Select(item => new LocalAddress(item.Address.ToString(), direct)));
                }
                // An adapter that goes away while it is read.
                catch (NetworkInformationException) { }
            }
        }
        catch (NetworkInformationException) { }
        return found;
    }

    public static InternetStatus Status(IReadOnlyList<LocalAddress> addresses, InternetArrivals? arrivals, string? lastLocalAddress)
    {
        var network = Network(lastLocalAddress);
        return new(IsDirect(addresses), arrivals, network is not null && addresses.Any(item => Network(item.Address) == network) ? network : null);
    }
}

/// The networks the person was already told about. One notice on each: a PC
/// directly on the internet is tried all day.
public sealed class InternetArrivalNotices
{
    public const int Capacity = 50;
    /// Newest last.
    private List<string> told;

    /// `state` is what State returned before the window last closed.
    public InternetArrivalNotices(string? state = null)
    {
        try { told = string.IsNullOrEmpty(state) ? [] : JsonSerializer.Deserialize<List<string>>(state) ?? []; }
        catch (JsonException) { told = []; }
    }

    public string State => JsonSerializer.Serialize(told);

    /// The network to tell about now, or null.
    public string? Due(InternetStatus? status) => status is { HasArrivals: true, Network: { } network } && !told.Contains(network) ? network : null;

    public void Settle(string network) => told = [.. told.Where(item => item != network).Append(network).TakeLast(Capacity)];
}
