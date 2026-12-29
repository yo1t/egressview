using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace EgressView.Agent.Core;

internal enum ClientHelloResult { Incomplete, Named, Unnamed, NotAClientHello }

/// The server name in the first message of a TLS connection (P3-227).
///
/// Only the name is taken out. Everything here is written by other programs,
/// so every length is checked and every message is bounded.
internal static class ClientHello
{
    /// Larger than any ClientHello seen: about 2 KB with a post-quantum key.
    public const int MaximumBytes = 16_384;

    /// <param name="message">From the handshake type byte on.</param>
    public static ClientHelloResult Parse(ReadOnlySpan<byte> message, out string? name)
    {
        name = null;
        if (message.Length < 4) return ClientHelloResult.Incomplete;
        if (message[0] != 1) return ClientHelloResult.NotAClientHello;
        var length = message[1] << 16 | message[2] << 8 | message[3];
        if (length > MaximumBytes) return ClientHelloResult.NotAClientHello;
        if (message.Length < 4 + length) return ClientHelloResult.Incomplete;
        try
        {
            var body = message.Slice(4, length);
            var at = 34;                                                          // version, random
            at += 1 + body[at];                                                   // session id
            at += 2 + BinaryPrimitives.ReadUInt16BigEndian(body[at..]);           // cipher suites
            at += 1 + body[at];                                                   // compression methods
            at += 2;                                                              // length of the extensions
            while (at + 4 <= body.Length)
            {
                var type = BinaryPrimitives.ReadUInt16BigEndian(body[at..]);
                var extension = body.Slice(at + 4, BinaryPrimitives.ReadUInt16BigEndian(body[(at + 2)..]));
                at += 4 + extension.Length;
                if (type != 0 || extension.Length < 5 || extension[2] != 0) continue;
                name = Encoding.ASCII.GetString(extension.Slice(5, BinaryPrimitives.ReadUInt16BigEndian(extension[3..])));
                return ClientHelloResult.Named;
            }
        }
        catch (Exception exception) when (exception is ArgumentOutOfRangeException or IndexOutOfRangeException)
        {
            return ClientHelloResult.NotAClientHello;
        }
        return ClientHelloResult.Unnamed;
    }

    /// The same, from the start of a TCP stream: the message inside its TLS
    /// records. Other records can follow it at once: a connection taken up again
    /// sends its first data with the message (RFC 8446 2.3).
    public static ClientHelloResult ParseRecords(ReadOnlySpan<byte> stream, out string? name)
    {
        name = null;
        var message = new byte[stream.Length];
        var written = 0;
        var ended = false;
        for (var at = 0; at < stream.Length;)
        {
            if (stream[at] != 22) { ended = true; break; }
            if (at + 5 > stream.Length) break;
            var length = BinaryPrimitives.ReadUInt16BigEndian(stream[(at + 3)..]);
            var part = stream.Slice(at + 5, Math.Min(length, stream.Length - at - 5));
            part.CopyTo(message.AsSpan(written));
            written += part.Length;
            at += 5 + length;
        }
        var result = Parse(message.AsSpan(0, written), out name);
        return ended && result == ClientHelloResult.Incomplete ? ClientHelloResult.NotAClientHello : result;
    }
}

/// Bytes that arrive in pieces, in any order, read from the first one on.
internal sealed class ReassembledStart
{
    private readonly SortedList<int, byte[]> parts = [];
    private int held;

    public void Add(long offset, ReadOnlySpan<byte> data)
    {
        if (data.Length == 0 || offset < 0 || offset + data.Length > ClientHello.MaximumBytes + 4 || held + data.Length > 2 * ClientHello.MaximumBytes) return;
        var at = (int)offset;
        if (parts.TryGetValue(at, out var existing))
        {
            if (existing.Length >= data.Length) return;
            held -= existing.Length;
        }
        parts[at] = data.ToArray();
        held += data.Length;
    }

    public byte[] Joined()
    {
        var joined = new byte[ClientHello.MaximumBytes + 4];
        var end = 0;
        foreach (var (at, data) in parts)
        {
            if (at > end) break;
            if (at + data.Length <= end) continue;
            data.AsSpan(end - at).CopyTo(joined.AsSpan(end));
            end = at + data.Length;
        }
        return joined[..end];
    }
}

/// The first message of a QUIC connection, whose packets are encrypted with
/// keys made from the connection id they carry in the clear (RFC 9001 5.2 and
/// RFC 9369). Anyone who sees the packet can do this. Every later packet is
/// protected with keys only the two ends have, and cannot be read.
internal sealed class QuicInitial : IDisposable
{
    private const uint Version1 = 1, Version2 = 0x6b3343cf;
    private static readonly byte[] Salt1 = Convert.FromHexString("38762cf7f55934b34d179ae6a4c80cadccbb7f0a");
    private static readonly byte[] Salt2 = Convert.FromHexString("0dede3def700a6db819381be6e269dcbf9bd2ed9");
    private readonly AesGcm packetKey;
    private readonly Aes headerKey;
    private readonly byte[] iv;

    public ReassembledStart Message { get; } = new();

    public QuicInitial(ReadOnlySpan<byte> connectionId, uint version)
    {
        var (key, vector, header) = Keys(connectionId, version);
        iv = vector;
        packetKey = new AesGcm(key, 16);
        headerKey = Aes.Create();
        headerKey.Key = header;
    }

    internal static (byte[] Key, byte[] Iv, byte[] Header) Keys(ReadOnlySpan<byte> connectionId, uint version)
    {
        var second = version == Version2;
        var initial = HKDF.Extract(HashAlgorithmName.SHA256, connectionId.ToArray(), second ? Salt2 : Salt1);
        var client = Expand(initial, "client in", 32);
        var prefix = second ? "quicv2 " : "quic ";
        return (Expand(client, prefix + "key", 16), Expand(client, prefix + "iv", 12), Expand(client, prefix + "hp", 16));
    }

    private static byte[] Expand(byte[] secret, string label, int length)
    {
        var name = Encoding.ASCII.GetBytes("tls13 " + label);
        return HKDF.Expand(HashAlgorithmName.SHA256, secret, length, [(byte)(length >> 8), (byte)length, (byte)name.Length, .. name, 0]);
    }

    /// Whether a datagram starts with an Initial packet of a version known here.
    public static bool TryReadHeader(ReadOnlySpan<byte> datagram, out uint version, out ReadOnlySpan<byte> connectionId)
    {
        version = 0;
        connectionId = default;
        if (datagram.Length < 50 || (datagram[0] & 0xC0) != 0xC0) return false;
        version = BinaryPrimitives.ReadUInt32BigEndian(datagram[1..]);
        if (version is not (Version1 or Version2)) return false;
        if ((datagram[0] >> 4 & 3) != (version == Version2 ? 1 : 0)) return false;
        int length = datagram[5];
        if (length > 20 || datagram.Length < 6 + length) return false;
        connectionId = datagram.Slice(6, length);
        return true;
    }

    /// Adds the packet's part of the message. False when it was not sealed
    /// with these keys, which its authentication tag shows.
    public bool TryAdd(ReadOnlySpan<byte> datagram)
    {
        try
        {
            var at = 5;
            at += 1 + datagram[at];                                               // destination connection id
            at += 1 + datagram[at];                                               // source connection id
            var token = Integer(datagram, ref at);
            if (token > datagram.Length) return false;
            at += (int)token;
            var length = Integer(datagram, ref at);
            if (length > datagram.Length - at) return false;
            var end = at + (int)length;
            var mask = headerKey.EncryptEcb(datagram.Slice(at + 4, 16), PaddingMode.None);
            var first = (byte)(datagram[0] ^ mask[0] & 0x0F);
            var numberLength = (first & 3) + 1;
            var header = datagram[..(at + numberLength)].ToArray();
            header[0] = first;
            uint number = 0;
            for (var i = 0; i < numberLength; i++) number = number << 8 | (header[at + i] ^= mask[1 + i]);
            var nonce = (byte[])iv.Clone();
            for (var i = 0; i < 4; i++) nonce[11 - i] ^= (byte)(number >> 8 * i);
            var body = datagram[(at + numberLength)..(end - 16)];
            var plain = new byte[body.Length];
            packetKey.Decrypt(nonce, body, datagram[(end - 16)..end], plain, header);
            ReadFrames(plain);
            return true;
        }
        catch (Exception exception) when (exception is CryptographicException or ArgumentException or IndexOutOfRangeException)
        {
            return false;
        }
    }

    /// Takes the CRYPTO frames; an Initial packet holds little else.
    private void ReadFrames(ReadOnlySpan<byte> frames)
    {
        for (var at = 0; at < frames.Length;)
        {
            var type = Integer(frames, ref at);
            switch (type)
            {
                case 0 or 1: break;                                               // padding, ping
                case 2 or 3:                                                      // acknowledgement
                    Integer(frames, ref at);
                    Integer(frames, ref at);
                    var ranges = Integer(frames, ref at);
                    Integer(frames, ref at);
                    for (; ranges > 0; ranges--) { Integer(frames, ref at); Integer(frames, ref at); }
                    if (type == 3) { Integer(frames, ref at); Integer(frames, ref at); Integer(frames, ref at); }
                    break;
                case 6:
                    var offset = Integer(frames, ref at);
                    var length = Integer(frames, ref at);
                    if (length > frames.Length - at) return;
                    Message.Add(offset, frames.Slice(at, (int)length));
                    at += (int)length;
                    break;
                default: return;
            }
        }
    }

    private static long Integer(ReadOnlySpan<byte> data, ref int at)
    {
        var more = (1 << (data[at] >> 6)) - 1;
        long value = data[at++] & 0x3F;
        for (; more > 0; more--) value = value << 8 | data[at++];
        return value;
    }

    public void Dispose() { packetKey.Dispose(); headerKey.Dispose(); }
}
