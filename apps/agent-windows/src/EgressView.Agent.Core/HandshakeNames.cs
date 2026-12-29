using System.Buffers.Binary;
using System.Net;

namespace EgressView.Agent.Core;

/// The name a connection asked for in its first message.
public sealed record HandshakeName(string Protocol, string LocalAddress, int LocalPort, string RemoteAddress, DateTimeOffset StartedAt, string Hostname);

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
    /// TCP connections done with, so that another stream's copy of the same
    /// opening does not begin them again.
    private readonly Dictionary<Connection, uint> concluded = [];
    private DateTimeOffset expiredAt;

    /// Connections whose first message was read, with or without a name in it.
    public long Read { get; private set; }
    /// Connections given up on: not whole in time, or too many at once.
    public long Missed { get; private set; }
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
        return found is not { } result || HandshakeNameRules.Clean(result.Name) is not { } name ? null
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
            if (concluded.TryGetValue(key, out var done) && done == sequence + 1) return null;
            if (Begin(key, at) is { } begun) { begun.FirstByte = sequence + 1; begun.Tcp = new(); }
            return null;
        }
        var data = segment[Math.Min(segment.Length, (segment[12] >> 4) * 4)..];
        if (data.Length == 0 || !pending.TryGetValue(key, out var connection) || connection.Tcp is null) return null;
        connection.Tcp.Add((int)(sequence - connection.FirstByte), data);
        var result = Conclude(key, connection, ClientHello.ParseRecords(connection.Tcp.Joined(), out var name), name);
        if (!pending.ContainsKey(key)) concluded[key] = connection.FirstByte;
        return result;
    }

    private (string? Name, DateTimeOffset StartedAt)? AcceptDatagram(Connection key, ReadOnlySpan<byte> datagram, DateTimeOffset at)
    {
        if (!QuicInitial.TryReadHeader(datagram, out var version, out var id)) return null;
        if (!pending.TryGetValue(key, out var connection) || connection.Quic?.TryAdd(datagram) != true)
        {
            // Its own connection id opens a connection's first packets. After
            // the server has answered they carry another one, which does not.
            var quic = new QuicInitial(id, version);
            if (!quic.TryAdd(datagram)) { quic.Dispose(); return null; }
            connection = Begin(key, at);
            if (connection is null) { quic.Dispose(); return null; }
            connection.Quic = quic;
        }
        return Conclude(key, connection, ClientHello.Parse(connection.Quic!.Message.Joined(), out var name), name);
    }

    private Pending? Begin(Connection key, DateTimeOffset at)
    {
        if (pending.Remove(key, out var replaced)) replaced.Quic?.Dispose();
        if (pending.Count >= MaximumPending || (at - expiredAt).Duration() > PendingFor) Expire(at);
        if (pending.Count >= MaximumPending) { Missed++; return null; }
        return pending[key] = new Pending(at);
    }

    private (string? Name, DateTimeOffset StartedAt)? Conclude(Connection key, Pending connection, ClientHelloResult result, string? name)
    {
        if (result == ClientHelloResult.Incomplete && ++connection.Packets < MaximumPackets) return null;
        pending.Remove(key);
        connection.Quic?.Dispose();
        if (result is ClientHelloResult.Named or ClientHelloResult.Unnamed) Read++;
        else if (result == ClientHelloResult.Incomplete) Missed++;
        return name is null ? null : (name, connection.StartedAt);
    }

    /// Lets go of connections whose first message never became whole.
    internal void Expire(DateTimeOffset now)
    {
        expiredAt = now;
        concluded.Clear();
        foreach (var (key, connection) in pending.Where(item => now - item.Value.StartedAt > PendingFor || item.Value.StartedAt - now > PendingFor).ToArray())
        {
            pending.Remove(key);
            connection.Quic?.Dispose();
            Missed++;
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
    /// name: shown as a destination, they would name the wrong one.
    private static readonly HashSet<string> SharedNames = new(StringComparer.Ordinal) { "cloudflare-ech.com", "public.tls-ech.dev" };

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

    private sealed class Entry { public readonly List<(DateTimeOffset StartedAt, string Hostname)> Names = []; public DateTimeOffset UsedAt; }
    private readonly Dictionary<(string Protocol, string LocalAddress, int LocalPort, string RemoteAddress), Entry> entries = [];
    private readonly object gate = new();

    public int Count { get { lock (gate) return entries.Count; } }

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
            if (entry.Names.Count > 0 && entry.Names[^1].Hostname == found.Hostname) return;
            entry.Names.Add((found.StartedAt, found.Hostname));
            if (entry.Names.Count > NamesPerKey) entry.Names.RemoveAt(0);
        }
    }

    public string? Resolve(NetworkObservation observation)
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
                return entry.Names[i].Hostname;
            }
            return null;
        }
    }

    public void Clear() { lock (gate) entries.Clear(); }

    /// Idle ones first; when there are none, the tenth used longest ago.
    private void MakeRoom(DateTimeOffset now)
    {
        var idle = entries.Where(item => now - item.Value.UsedAt > IdleFor).Select(item => item.Key).ToArray();
        if (idle.Length == 0) idle = entries.OrderBy(item => item.Value.UsedAt).Take(Capacity / 10).Select(item => item.Key).ToArray();
        foreach (var key in idle) entries.Remove(key);
    }
}
