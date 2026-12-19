using System.Net;
using System.Net.Sockets;

namespace EgressView.Agent.Core;

/// One LAN sender reaching this PC's closed ports in one window (P3-191), in
/// the shape the Hub stores and the Mac Agent sends.
public sealed record InboundProbeSummary(DateTimeOffset WindowStart, int WindowSeconds, string LocalAddress,
    string SourceAddress, string NetworkProtocol, int DistinctPorts, int Packets, IReadOnlyList<int> SamplePorts)
{
    /// Below the probe threshold, and so reported only because a decoy port
    /// was reached (P3-208). Sent only to a Hub that asks for these.
    public bool IsDecoyOnly => DistinctPorts < InboundProbeCounter.ReportMinPorts;
}

/// Counts, per LAN sender and two-minute window, how many of this PC's ports
/// it tried and was turned away from (P3-191).
///
/// The Windows counterpart of the Mac's packet-filter counter, fed by a
/// different source: Microsoft-Windows-TCPIP reports a TCP segment or UDP
/// datagram it dropped because nothing listens on the port
/// (TcpipTransportPacketDrops, reason 4), with the sender's address. That is
/// what a probe of a closed port looks like from here; a probe of an open port
/// becomes a connection and is seen with the rest of the traffic. The event carries no TCP flags, so the Mac's
/// "SYN without ACK" test has no equivalent; a stray late segment to a port a
/// connection has just left is told apart by the port instead -- those land
/// on the ephemeral range, which is not counted, as on the Mac. Measured on
/// 2026-10-20: a Mac's `nc -z` to ports 1-30 showed as 30 ports, 60 drops.
///
/// UDP is counted the same way, in its own tally. Measured on 2026-11-03: a
/// Mac's datagrams to ports 1-30 showed as 30 ports, each with a second row
/// whose ports are both 0 (not counted, as port 0 never is). A datagram sent
/// to everyone is dropped the same way wherever nothing listens for it, and is
/// discovery rather than a probe of this PC, so only drops addressed to this
/// PC count, as on the Mac: of 4,160 drops below the ephemeral range in the
/// 2 h 40 min around that measurement, all but 39 were sent to everyone.
/// Windows picks a UDP socket's own port from 49152 up, so a late reply to a
/// closed socket is not counted -- the Mac had to remember what it sent (#833)
/// because macOS picks from 1024.
///
/// Only addresses and port numbers are kept, never content.
public sealed class InboundProbeCounter
{
    public const int WindowSeconds = 120;
    /// Reported from this many distinct ports; the Hub notifies from 10.
    public const int ReportMinPorts = 5;
    public const int EphemeralFloor = 49152;
    /// TCP ports nobody on a home or small-office LAN has a reason to try on
    /// this PC: Telnet, Remote Desktop and Windows remote management. One
    /// attempt on one of them is reported (P3-208). Nothing is opened, and a
    /// PC that does offer one of them is not affected: an accepted connection
    /// is not a drop. Same list as the Mac Agent and the Hub
    /// (src/decoy-ports.js).
    public static readonly IReadOnlySet<int> DecoyPorts = new HashSet<int> { 23, 2323, 3389, 5985, 5986 };
    const int MaxSenders = 4096;
    const int MaxPortsPerSender = 4096;
    const int SampleSize = 10;

    private readonly object gate = new();
    private readonly Dictionary<(long Window, string Protocol, string Local, string Source), (HashSet<int> Ports, int Packets)> tallies = [];
    private long countedPackets, sendersReported;

    public long CountedPackets { get { lock (gate) return countedPackets; } }
    public long SendersReported { get { lock (gate) return sendersReported; } }

    /// `localIsSubnetBroadcast` says the drop was addressed to the broadcast
    /// address of a subnet this PC is on. The address alone cannot say so
    /// when the subnet is not a /24 or wider -- a /25's broadcast ends .127 --
    /// so the collector, which knows the subnets, answers it.
    public void Record(string protocol, string? sourceAddress, string? localAddress, int localPort, DateTimeOffset at,
        bool localIsSubnetBroadcast = false)
    {
        if (localPort is <= 0 or >= EphemeralFloor) return;
        if (Normal(sourceAddress) is not { } source || Normal(localAddress) is not { } local || source == local) return;
        if (!IsLanUnicast(source) || IsBroadcastOrMulticast(local) || localIsSubnetBroadcast) return;
        var window = at.ToUnixTimeSeconds() / WindowSeconds * WindowSeconds;
        lock (gate)
        {
            var key = (window, protocol, local, source);
            if (!tallies.TryGetValue(key, out var tally))
            {
                if (tallies.Count >= MaxSenders) return;
                tally = ([], 0);
            }
            if (tally.Ports.Count < MaxPortsPerSender) tally.Ports.Add(localPort);
            tallies[key] = (tally.Ports, tally.Packets + 1);
            countedPackets++;
        }
    }

    /// The windows that have ended by `now`, reported and forgotten.
    public IReadOnlyList<InboundProbeSummary> TakeCompleted(DateTimeOffset now)
    {
        var current = now.ToUnixTimeSeconds() / WindowSeconds * WindowSeconds;
        var summaries = new List<InboundProbeSummary>();
        lock (gate)
        {
            foreach (var (key, tally) in tallies.Where(pair => pair.Key.Window < current).ToList())
            {
                tallies.Remove(key);
                var reachedDecoy = key.Protocol == "tcp" && tally.Ports.Overlaps(DecoyPorts);
                if (tally.Ports.Count < ReportMinPorts && !reachedDecoy) continue;
                summaries.Add(new(DateTimeOffset.FromUnixTimeSeconds(key.Window), WindowSeconds, key.Local, key.Source, key.Protocol,
                    tally.Ports.Count, tally.Packets, [.. tally.Ports.Order().Take(SampleSize)]));
            }
            sendersReported += summaries.Count;
        }
        return [.. summaries.OrderBy(summary => summary.WindowStart).ThenBy(summary => summary.SourceAddress, StringComparer.Ordinal).ThenBy(summary => summary.NetworkProtocol, StringComparer.Ordinal)];
    }

    static string? Normal(string? value)
    {
        if (!IPAddress.TryParse(value, out var address)) return null;
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (address.AddressFamily == AddressFamily.InterNetworkV6 && address.ScopeId != 0)
            address = new IPAddress(address.GetAddressBytes());
        return address.ToString();
    }

    /// A LAN address that is one device.
    static bool IsLanUnicast(string address) =>
        PrivateAddress.NetworkName(address) == PrivateAddress.Lan && !IsBroadcastOrMulticast(address);

    /// This network's broadcast, the limited broadcast or a multicast group,
    /// which are discovery rather than probing. The same ranges as the Mac.
    static bool IsBroadcastOrMulticast(string address)
    {
        if (!IPAddress.TryParse(address, out var parsed)) return false;
        if (parsed.AddressFamily != AddressFamily.InterNetwork) return parsed.IsIPv6Multicast;
        var bytes = parsed.GetAddressBytes();
        return bytes[3] == 255 || bytes[0] >= 224;
    }
}

/// Inbound probe summaries waiting to go to the Hub with the next batch.
///
/// Held in memory and bounded: they are a few a day on a quiet network, and a
/// burst that outruns delivery keeps the newest rather than growing without
/// end. Taken for a batch and returned if the batch is not acknowledged, so a
/// failed send does not lose them.
public sealed class InboundProbeOutbox
{
    public const int MaxPerBatch = 50;
    public const int Capacity = 500;

    private readonly object gate = new();
    private readonly List<InboundProbeSummary> waiting = [];
    private long sent, dropped;

    public int Pending { get { lock (gate) return waiting.Count; } }
    public long Sent { get { lock (gate) return sent; } }
    public long Dropped { get { lock (gate) return dropped; } }

    public void Add(IEnumerable<InboundProbeSummary> summaries)
    {
        lock (gate)
        {
            waiting.AddRange(summaries);
            if (waiting.Count > Capacity)
            {
                dropped += waiting.Count - Capacity;
                waiting.RemoveRange(0, waiting.Count - Capacity);
            }
        }
    }

    /// A Hub that does not take decoy reports never will from this outbox;
    /// they are let go rather than crowding out real probes.
    public IReadOnlyList<InboundProbeSummary> Take(bool includeDecoys = false)
    {
        lock (gate)
        {
            if (!includeDecoys) waiting.RemoveAll(summary => summary.IsDecoyOnly);
            var taken = waiting.Take(MaxPerBatch).ToList();
            waiting.RemoveRange(0, taken.Count);
            return taken;
        }
    }

    public void MarkSent(IReadOnlyList<InboundProbeSummary> summaries) { lock (gate) sent += summaries.Count; }

    public void Return(IReadOnlyList<InboundProbeSummary> summaries)
    {
        if (summaries.Count == 0) return;
        lock (gate) waiting.InsertRange(0, summaries);
    }
}
