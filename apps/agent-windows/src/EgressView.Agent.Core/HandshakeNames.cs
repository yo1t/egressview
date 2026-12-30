using System.Buffers.Binary;
using System.Net;
using System.Text.Json.Serialization;

namespace EgressView.Agent.Core;

/// The name a connection asked for in its first message.
/// <param name="Hostname">Null for a connection that hides where it goes: the
/// name it gave stands in for many sites, and is not passed on.</param>
public sealed record HandshakeName(string Protocol, string LocalAddress, int LocalPort, string RemoteAddress, DateTimeOffset StartedAt, string? Hostname);

/// What became of the connections that were seen to open. Numbers only: no
/// address, no name and no application goes with them.
/// <param name="Named">A name was read that can be used.</param>
/// <param name="HiddenName">Only a name that stands in for many sites (Encrypted Client Hello).</param>
/// <param name="NoName">The message was whole and had no usable name in it.</param>
/// <param name="NotTls">What was sent first was something else.</param>
/// <param name="OpenedOnly">Nothing was sent within ten seconds. Browsers open connections they may not need.</param>
/// <param name="SentLate">The first message came only after those ten seconds, and was not read.</param>
/// <param name="CutShort">Some of the message came, and never the rest.</param>
/// <param name="TooMany">Too many were opening at once.</param>
public sealed record HandshakeCounts(long Named = 0, long HiddenName = 0, long NoName = 0, long NotTls = 0,
    long OpenedOnly = 0, long SentLate = 0, long CutShort = 0, long TooMany = 0)
{
    /// Whole first messages, with or without a name in them.
    [JsonIgnore] public long Read => Named + HiddenName + NoName;
    /// Connections that sent something, and may have said a name nobody read.
    [JsonIgnore] public long Missed => SentLate + CutShort + TooMany;

    public static HandshakeCounts operator +(HandshakeCounts a, HandshakeCounts b) => new(a.Named + b.Named, a.HiddenName + b.HiddenName,
        a.NoName + b.NoName, a.NotTls + b.NotTls, a.OpenedOnly + b.OpenedOnly, a.SentLate + b.SentLate, a.CutShort + b.CutShort, a.TooMany + b.TooMany);
}

/// Finds that name in packets sent to port 443 (P3-227).
///
/// Holds a connection's packets only until its first message is whole, ten
/// seconds at the most, and only in memory. What leaves here is the name.
/// The same packet may come more than once, from streams that overlap, and in
/// any order. Not thread-safe: those streams take turns.
public sealed class HandshakeReader
{
    public const int Port = 443;
    internal const int MaximumPending = 1024;
    private const int MaximumPackets = 20;
    private static readonly TimeSpan PendingFor = TimeSpan.FromSeconds(10);
    private const int MaximumSilent = 4096;
    private static readonly TimeSpan SilentFor = TimeSpan.FromMinutes(5);

    private readonly record struct Connection(bool Tcp, UInt128 Local, int LocalPort, UInt128 Remote);

    private sealed class Pending(DateTimeOffset startedAt)
    {
        public DateTimeOffset StartedAt { get; } = startedAt;
        public int Packets;
        public uint FirstByte;
        public ReassembledStart? Tcp;
        public QuicInitial? Quic;
    }

    private readonly Dictionary<Connection, Pending> pending = [];
    /// Connections done with, so that another stream's copy of the same
    /// opening, or a packet sent again, does not begin them again. Kept for
    /// ten to twenty seconds.
    private Dictionary<Connection, uint> concluded = [], concludedBefore = [];
    /// Connections let go of before they sent anything, to count those that
    /// send later. No packet is kept.
    private readonly Dictionary<Connection, (uint FirstByte, DateTimeOffset StartedAt)> silent = [];
    private DateTimeOffset turnedAt;

    public HandshakeCounts Counts { get; private set; } = new();
    internal int Waiting => pending.Count;

    /// <param name="packet">Starting at its Ethernet header, or at its IP header.</param>
    public HandshakeName? Accept(ReadOnlySpan<byte> packet, bool ethernet, DateTimeOffset at)
    {
        if (ethernet)
        {
            if (packet.Length < 18) return null;
            var tagged = BinaryPrimitives.ReadUInt16BigEndian(packet[12..]) == 0x8100;
            if (BinaryPrimitives.ReadUInt16BigEndian(packet[(tagged ? 16 : 12)..]) is not (0x0800 or 0x86DD)) return null;
            packet = packet[(tagged ? 18 : 14)..];
        }
        if (packet.Length < 20) return null;
        var four = packet[0] >> 4 == 4;
        if (!four && (packet[0] >> 4 != 6 || packet.Length < 40)) return null;
        // Only the first fragment has ports, and a whole message is needed.
        if (four && (BinaryPrimitives.ReadUInt16BigEndian(packet[6..]) & 0x3FFF) != 0) return null;
        var header = four ? (packet[0] & 0x0F) * 4 : 40;
        var protocol = four ? packet[9] : packet[6];
        if (protocol is not (6 or 17)) return null;
        // Zero when the network adapter is left to cut the data into packets.
        var total = four ? BinaryPrimitives.ReadUInt16BigEndian(packet[2..]) : BinaryPrimitives.ReadUInt16BigEndian(packet[4..]) is var payload and > 0 ? 40 + payload : 0;
        if (header < 20 || packet.Length < header + 8) return null;
        if (total > header && total < packet.Length) packet = packet[..total];
        var segment = packet[header..];
        if (segment.Length < 8 || BinaryPrimitives.ReadUInt16BigEndian(segment[2..]) != Port) return null;

        var key = new Connection(protocol == 6,
            Address(four ? packet.Slice(12, 4) : packet.Slice(8, 16)), BinaryPrimitives.ReadUInt16BigEndian(segment),
            Address(four ? packet.Slice(16, 4) : packet.Slice(24, 16)));
        var found = protocol == 6 ? AcceptSegment(key, segment, at) : AcceptDatagram(key, segment[8..], at);
        if (found is not { } result) return null;
        var name = HandshakeNameRules.Clean(result.Name);
        return name is null && !HandshakeNameRules.IsShared(result.Name) ? null
            : new HandshakeName(key.Tcp ? "TCP" : "UDP", Text(key.Local, four), key.LocalPort, Text(key.Remote, four), result.StartedAt, name);
    }

    private (string? Name, DateTimeOffset StartedAt)? AcceptSegment(Connection key, ReadOnlySpan<byte> segment, DateTimeOffset at)
    {
        if (segment.Length < 20) return null;
        var sequence = BinaryPrimitives.ReadUInt32BigEndian(segment[4..]);
        if ((segment[13] & 0x12) == 0x02)
        {
            // The same packet is seen again on its way through a virtual switch.
            if (pending.TryGetValue(key, out var same) && same.FirstByte == sequence + 1) return null;
            if (IsConcluded(key, sequence + 1)) return null;
            if (Begin(key, at) is { } begun) { begun.FirstByte = sequence + 1; begun.Tcp = new(); }
            return null;
        }
        var data = segment[Math.Min(segment.Length, (segment[12] >> 4) * 4)..];
        if (data.Length == 0) return null;
        if (!pending.TryGetValue(key, out var connection) || connection.Tcp is null)
        {
            if (silent.TryGetValue(key, out var opened) && opened.FirstByte == sequence)
            {
                silent.Remove(key);
                Counts = Counts with { OpenedOnly = Counts.OpenedOnly - 1, SentLate = Counts.SentLate + 1 };
            }
            return null;
        }
        connection.Tcp.Add((int)(sequence - connection.FirstByte), data);
        return Conclude(key, connection, ClientHello.ParseRecords(connection.Tcp.Joined(), out var name), name);
    }

    private (string? Name, DateTimeOffset StartedAt)? AcceptDatagram(Connection key, ReadOnlySpan<byte> datagram, DateTimeOffset at)
    {
        if (!QuicInitial.TryReadHeader(datagram, out var version, out var id)) return null;
        if (!pending.TryGetValue(key, out var connection) || connection.Quic?.TryAdd(datagram) != true)
        {
            // Its own connection id opens a connection's first packets. After
            // the server has answered they carry another one, which does not.
            var mark = Mark(id);
            if (IsConcluded(key, mark)) return null;
            var quic = new QuicInitial(id, version);
            if (!quic.TryAdd(datagram)) { quic.Dispose(); return null; }
            connection = Begin(key, at);
            if (connection is null) { quic.Dispose(); return null; }
            connection.Quic = quic;
            connection.FirstByte = mark;
        }
        return Conclude(key, connection, ClientHello.Parse(connection.Quic!.Message.Joined(), out var name), name);
    }

    private Pending? Begin(Connection key, DateTimeOffset at)
    {
        if (pending.Remove(key, out var replaced)) GiveUp(key, replaced, remember: false);
        silent.Remove(key);
        if (pending.Count >= MaximumPending || (at - turnedAt).Duration() > PendingFor) Expire(at);
        if (pending.Count >= MaximumPending) { Counts = Counts with { TooMany = Counts.TooMany + 1 }; return null; }
        return pending[key] = new Pending(at);
    }

    private (string? Name, DateTimeOffset StartedAt)? Conclude(Connection key, Pending connection, ClientHelloResult result, string? name)
    {
        if (result == ClientHelloResult.Incomplete && ++connection.Packets < MaximumPackets) return null;
        pending.Remove(key);
        concluded[key] = connection.FirstByte;
        connection.Quic?.Dispose();
        Counts = result switch
        {
            ClientHelloResult.Incomplete => Counts with { CutShort = Counts.CutShort + 1 },
            ClientHelloResult.NotAClientHello => Counts with { NotTls = Counts.NotTls + 1 },
            _ when HandshakeNameRules.IsShared(name) => Counts with { HiddenName = Counts.HiddenName + 1 },
            _ when HandshakeNameRules.Clean(name) is null => Counts with { NoName = Counts.NoName + 1 },
            _ => Counts with { Named = Counts.Named + 1 },
        };
        return name is null ? null : (name, connection.StartedAt);
    }

    private bool IsConcluded(Connection key, uint firstByte) =>
        concluded.TryGetValue(key, out var done) && done == firstByte || concludedBefore.TryGetValue(key, out done) && done == firstByte;

    /// Tells a QUIC connection from another one on the same ports.
    private static uint Mark(ReadOnlySpan<byte> connectionId)
    {
        var hash = new HashCode();
        hash.AddBytes(connectionId);
        return (uint)hash.ToHashCode();
    }

    private void GiveUp(Connection key, Pending connection, bool remember)
    {
        connection.Quic?.Dispose();
        if (connection.Packets > 0) { Counts = Counts with { CutShort = Counts.CutShort + 1 }; return; }
        Counts = Counts with { OpenedOnly = Counts.OpenedOnly + 1 };
        if (remember && silent.Count < MaximumSilent) silent[key] = (connection.FirstByte, connection.StartedAt);
    }

    /// Lets go of connections whose first message never became whole.
    public void Expire(DateTimeOffset now)
    {
        if ((now - turnedAt).Duration() > PendingFor)
        {
            turnedAt = now;
            (concludedBefore, concluded) = (concluded, concludedBefore);
            concluded.Clear();
            foreach (var key in silent.Where(item => (now - item.Value.StartedAt).Duration() > SilentFor).Select(item => item.Key).ToArray()) silent.Remove(key);
        }
        foreach (var (key, connection) in pending.Where(item => now - item.Value.StartedAt > PendingFor || item.Value.StartedAt - now > PendingFor).ToArray())
        {
            pending.Remove(key);
            GiveUp(key, connection, remember: true);
        }
    }

    private static UInt128 Address(ReadOnlySpan<byte> bytes) =>
        bytes.Length == 4 ? BinaryPrimitives.ReadUInt32BigEndian(bytes) : BinaryPrimitives.ReadUInt128BigEndian(bytes);

    private static string Text(UInt128 address, bool four)
    {
        Span<byte> bytes = stackalloc byte[16];
        BinaryPrimitives.WriteUInt128BigEndian(bytes, address);
        return new IPAddress(four ? bytes[12..] : bytes).ToString();
    }
}

internal static class HandshakeNameRules
{
    /// Names given in the clear in place of the real one, for many sites, when
    /// a connection hides where it goes (Encrypted Client Hello). Kept as no
    /// name: shown as a destination, they would name the wrong one. The two
    /// seen in place of another site in a controlled test; ECH cannot be told
    /// from the connection, since Chrome sends the same extension without it.
    private static readonly HashSet<string> SharedNames = new(StringComparer.Ordinal) { "cloudflare-ech.com", "public.tls-ech.dev" };

    public static bool IsShared(string? value) => value is not null && SharedNames.Contains(value.TrimEnd('.').ToLowerInvariant());

    /// The name as it is stored, or null for what is not a host name. The
    /// text comes from whichever program made the connection.
    public static string? Clean(string? value)
    {
        if (value is null) return null;
        var name = value.TrimEnd('.').ToLowerInvariant();
        if (name.Length is 0 or > 253 || !name.Contains('.') || IPAddress.TryParse(name, out _) || SharedNames.Contains(name)) return null;
        return name.Split('.').All(label => label.Length is > 0 and <= 63)
            && name.All(character => character is >= 'a' and <= 'z' or >= '0' and <= '9' or '-' or '.' or '_') ? name : null;
    }
}

/// Which name belongs to which connection, for the observations of it.
///
/// Matched by both addresses and both ports, and by time: a port is used
/// again for another connection. In memory only.
public sealed class HandshakeNameTable
{
    internal const int Capacity = 20_000;
    private const int NamesPerKey = 4;
    /// Long enough for a connection that says nothing for a while.
    private static readonly TimeSpan IdleFor = TimeSpan.FromHours(2);
    /// Windows can report the first bytes just before the packet is seen.
    private static readonly TimeSpan Tolerance = TimeSpan.FromSeconds(1);

    private sealed class Entry { public readonly List<(DateTimeOffset StartedAt, string? Hostname)> Names = []; public DateTimeOffset UsedAt; public bool Waiting; }
    private readonly Dictionary<(string Protocol, string LocalAddress, int LocalPort, string RemoteAddress), Entry> entries = [];
    private readonly object gate = new();

    private long given;

    public int Count { get { lock (gate) return entries.Count; } }
    /// Names put on a connection that was recorded. Fewer than were read when
    /// a name and its connection did not find each other.
    public long Given { get { lock (gate) return given; } }
    public void CountAgain() { lock (gate) given = 0; }

    public void Add(HandshakeName found)
    {
        lock (gate)
        {
            var key = (found.Protocol, found.LocalAddress, found.LocalPort, found.RemoteAddress);
            if (!entries.TryGetValue(key, out var entry))
            {
                if (entries.Count >= Capacity) MakeRoom(found.StartedAt);
                entries[key] = entry = new Entry();
            }
            entry.UsedAt = found.StartedAt;
            entry.Waiting = true;
            if (entry.Names.Count > 0 && entry.Names[^1].Hostname == found.Hostname) return;
            entry.Names.Add((found.StartedAt, found.Hostname));
            if (entry.Names.Count > NamesPerKey) entry.Names.RemoveAt(0);
        }
    }

    public string? Resolve(NetworkObservation observation) => Find(observation)?.Hostname;

    /// Null when nothing was read from the connection; no host name in it when
    /// what was read hides the destination.
    private (DateTimeOffset StartedAt, string? Hostname)? Find(NetworkObservation observation)
    {
        if (observation.RemotePort != HandshakeReader.Port) return null;
        lock (gate)
        {
            if (!entries.TryGetValue((observation.Protocol, observation.LocalAddress, observation.LocalPort, observation.RemoteAddress), out var entry)) return null;
            if (observation.ObservedAt - entry.UsedAt > IdleFor) return null;
            for (var i = entry.Names.Count - 1; i >= 0; i--)
            {
                if (entry.Names[i].StartedAt - Tolerance > observation.ObservedAt) continue;
                if (observation.ObservedAt > entry.UsedAt) entry.UsedAt = observation.ObservedAt;
                if (i == entry.Names.Count - 1 && entry.Waiting) { entry.Waiting = false; if (entry.Names[i].Hostname is not null) given++; }
                return entry.Names[i];
            }
            return null;
        }
    }

    public void Clear() { lock (gate) { entries.Clear(); carried.Clear(); } }

    private sealed class Carried(string hostname, string? source) { public readonly string Hostname = hostname; public readonly string? Source = source; public DateTimeOffset? Until; }
    private readonly Dictionary<(string LocalAddress, int LocalPort, string RemoteAddress, int RemotePort, int ProcessId), Carried> carried = [];

    /// Names of connections that were open before monitoring began, from the
    /// history. They go with the rest when names are turned off.
    public void Carry(IEnumerable<StartupFlow> open)
    {
        lock (gate)
            foreach (var flow in open)
                if (flow is { Protocol: "TCP", Hostname: { } name })
                    carried[(flow.LocalAddress, flow.LocalPort, flow.RemoteAddress, flow.RemotePort, flow.ProcessId)] = new(name, flow.HostnameSource);
    }

    /// The connection ended, or another began with the same ports. What was
    /// seen before then and is still being summed keeps the name.
    public void EndCarried(string? address, int port, string? otherAddress, int otherPort, DateTimeOffset at)
    {
        lock (gate)
        {
            if (carried.Count == 0) return;
            foreach (var key in carried.Keys.Where(key => key.LocalPort == port && key.RemotePort == otherPort && key.LocalAddress == address && key.RemoteAddress == otherAddress
                         || key.LocalPort == otherPort && key.RemotePort == port && key.LocalAddress == otherAddress && key.RemoteAddress == address))
                carried[key].Until ??= at;
        }
    }

    /// Monitoring stopped: ends are no longer seen.
    public void ForgetCarried() { lock (gate) carried.Clear(); }

    /// The observation with the best name known for its connection: read from
    /// it now, then read from it before a restart, then the one it came with,
    /// then any other it had before. One that hides its destination keeps a
    /// name that was looked up, and without one is marked as hiding it.
    public NetworkObservation Name(NetworkObservation observation)
    {
        if (Find(observation) is { } read)
            return read.Hostname is { } name ? observation with { RemoteHostname = name, HostnameSource = HostnameSources.Connection }
                : observation.RemoteHostname is null ? observation with { HostnameSource = HostnameSources.Hidden } : observation;
        if (observation.Protocol != "TCP") return observation;
        lock (gate)
            return carried.TryGetValue((observation.LocalAddress, observation.LocalPort, observation.RemoteAddress, observation.RemotePort, observation.ProcessId), out var before)
                && !(observation.ObservedAt > before.Until) && (observation.RemoteHostname is null || before.Source == HostnameSources.Connection)
                ? observation with { RemoteHostname = before.Hostname, HostnameSource = before.Source } : observation;
    }

    /// Idle ones first; when there are none, the tenth used longest ago.
    private void MakeRoom(DateTimeOffset now)
    {
        var idle = entries.Where(item => now - item.Value.UsedAt > IdleFor).Select(item => item.Key).ToArray();
        if (idle.Length == 0) idle = entries.OrderBy(item => item.Value.UsedAt).Take(Capacity / 10).Select(item => item.Key).ToArray();
        foreach (var key in idle) entries.Remove(key);
    }
}
