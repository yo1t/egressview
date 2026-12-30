using System.Buffers.Binary;
using System.Net;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using EgressView.Agent.Core;
using EgressView.Agent.Service;

/// Names from the first message of a connection (P3-227).
internal static class HandshakeNameTests
{
    private static readonly DateTimeOffset At = new(2026, 12, 29, 12, 0, 0, TimeSpan.Zero);
    private static readonly byte[] ConnectionId = Convert.FromHexString("8394c8f03e515708");
    private const uint QuicVersion2 = 0x6b3343cf;

    internal static void Run(Action<bool, string> assert, string directory)
    {
        ReadsTheMessage(assert);
        ReadsPackets(assert);
        CountsWhy(assert);
        SurvivesAnything(assert);
        MatchesConnections(assert);
        KeepsAndSends(assert, directory);
        HandsOver(assert, directory).GetAwaiter().GetResult();
    }

    private static void ReadsTheMessage(Action<bool, string> assert)
    {
        var (key, iv, header) = QuicInitial.Keys(ConnectionId, 1);
        assert(Hex(key) == "1f369613dd76d5467730efcbe3b1a22d" && Hex(iv) == "fa044b2f42a3fd3b46fb255c" && Hex(header) == "9f50449e04a0e810283a1e9933adedd2",
            "the keys of RFC 9001 A.1");
        (key, iv, header) = QuicInitial.Keys(ConnectionId, QuicVersion2);
        assert(Hex(key) == "8b1a0bc121284290a29e0971b5cd045d" && Hex(iv) == "91f73e2351d8fa91660e909f" && Hex(header) == "45b95e15235d6f45a6b19cbcb0294ba9",
            "the keys of RFC 9369 A.1");
        var hello = Hello("www.example.org");
        assert(ClientHello.Parse(hello, out var name) == ClientHelloResult.Named && name == "www.example.org", "the server name is read");
        assert(ClientHello.Parse(hello.AsSpan(0, 700), out name) == ClientHelloResult.Incomplete && name is null, "half a message waits for the rest");
        assert(ClientHello.Parse(Hello(null), out name) == ClientHelloResult.Unnamed && name is null, "a message without a name has none");
    }

    private static void ReadsPackets(Action<bool, string> assert)
    {
        var records = Records(Hello("www.example.org"));
        var reader = new HandshakeReader();
        assert(Send(reader, Tcp(50000, 999, 0x02, []), At) is null, "the opening packet has no name");
        assert(Send(reader, Tcp(50000, 1400, 0x10, records.AsSpan(400).ToArray()), At.AddMilliseconds(30)) is null, "the second half first");
        var found = Send(reader, Tcp(50000, 1000, 0x18, records.AsSpan(0, 400).ToArray()), At.AddMilliseconds(31));
        assert(found == new HandshakeName("TCP", "10.0.0.5", 50000, "203.0.113.9", At, "www.example.org"), "TCP in two packets, out of order, dated from its opening");
        assert(Send(reader, Tcp(50000, 1000, 0x18, records), At.AddSeconds(1)) is null && reader.Waiting == 0, "nothing after the first message is looked at");
        assert(Send(reader, Tcp(50001, 1000, 0x18, records), At) is null, "a connection that was open before reading began is left alone");

        // A connection taken up again sends its first data with the message
        // (RFC 8446 2.3), so other records can follow it in the same packet.
        byte[] early = [.. records, 20, 3, 3, 0, 1, 1, 23, 3, 3, .. Two(600), .. new byte[600]];
        reader = new HandshakeReader();
        Send(reader, Tcp(50000, 999, 0x02, []), At);
        assert(Send(reader, Tcp(50000, 1000, 0x18, early), At)?.Hostname == "www.example.org", "data sent along with the message does not hide its name");
        Send(reader, Tcp(50001, 999, 0x02, []), At);
        assert(Send(reader, Tcp(50001, 1000, 0x10, early.AsSpan(0, 1000).ToArray()), At) is null
            && Send(reader, Tcp(50001, 2000, 0x18, early.AsSpan(1000).ToArray()), At)?.Hostname == "www.example.org", "nor when the message comes in two packets");
        assert(ClientHello.ParseRecords([.. records.AsSpan(0, 305), 23, 3, 3, 0, 1, 0], out _) == ClientHelloResult.NotAClientHello, "half a message with something else after it never becomes whole");

        // Two overlapping streams: one has the opening and the end of the
        // message, the other has all of it, late.
        reader = new HandshakeReader();
        byte[][] whole = [Tcp(51000, 999, 0x02, []), Tcp(51000, 1000, 0x10, records.AsSpan(0, 400).ToArray()), Tcp(51000, 1400, 0x18, records.AsSpan(400).ToArray())];
        var names = new[] { whole[0], whole[2], whole[0], whole[1], whole[2], whole[0], whole[1], whole[2] }.Select((packet, i) => Send(reader, packet, At.AddMilliseconds(i))).ToArray();
        assert(names.Count(name => name is not null) == 1 && names[3]!.StartedAt == At && reader is { Counts: { Read: 1, Missed: 0 }, Waiting: 0 }, "a message pieced together from two streams is read once");
        Send(reader, Tcp(51000, 4999, 0x02, []), At.AddSeconds(1));
        assert(Send(reader, Tcp(51000, 5000, 0x18, records), At.AddSeconds(1)) is not null, "the port used again is another connection");

        foreach (var version in new[] { 1u, QuicVersion2 })
            foreach (var six in new[] { false, true })
            {
                reader = new HandshakeReader();
                var hello = Hello("quic.example.org");
                assert(Send(reader, Udp(50002, Initial(version, 1, Crypto(hello, 900, hello.Length - 900)), six), At) is null, "QUIC waits for its other packet");
                found = Send(reader, Udp(50002, Initial(version, 0, [.. Crypto(hello, 500, 400), 1, 0, .. Crypto(hello, 0, 500)]), six), At.AddMilliseconds(1));
                assert(found is { Protocol: "UDP", Hostname: "quic.example.org", LocalPort: 50002 } && found.RemoteAddress == (six ? "2001:db8::9" : "203.0.113.9"),
                    $"QUIC version {version:x} in two packets, out of order, over IPv{(six ? 6 : 4)}");
                var changed = Initial(version, 0, Crypto(hello, 0, 900));
                changed[^30] ^= 1;
                assert(Send(reader, Udp(50003, changed, six), At) is null && reader.Waiting == 0, "a packet that fails its own check is not used");
            }

        reader = new HandshakeReader();
        Send(reader, Tcp(50000, 999, 0x02, []), At);
        assert(Send(reader, Tcp(50000, 1000, 0x18, Encoding.ASCII.GetBytes("GET / HTTP/1.1")), At) is null && reader.Waiting == 0, "what is not TLS is let go");
        Send(reader, Tcp(50000, 999, 0x02, []), At);
        assert(Send(reader, Tcp(50000, 1000, 0x18, records, port: 8443), At) is null, "another port is not looked at");
        for (var i = 0; i < HandshakeReader.MaximumPending + 50; i++) Send(reader, Tcp(1000 + i, 999, 0x02, []), At);
        assert(reader.Waiting == HandshakeReader.MaximumPending && reader.Counts.TooMany == 50, "a flood of openings is bounded");
        Send(reader, Tcp(60000, 999, 0x02, []), At.AddSeconds(30));
        assert(reader.Waiting == 1, "and let go after ten seconds");

        assert(HandshakeNameRules.Clean("WWW.Example.org.") == "www.example.org", "a name is kept as DNS writes it");
        foreach (var refused in new[] { "localhost", "192.0.2.1", "a b.example", "<b>.example", "a..example", "", new string('a', 260) + ".example", "cloudflare-ech.com", "public.tls-ech.dev" })
            assert(HandshakeNameRules.Clean(refused) is null, $"not a destination's name: {refused[..Math.Min(20, refused.Length)]}");
    }

    /// Every connection seen to open is counted once, for what became of it.
    private static void CountsWhy(Action<bool, string> assert)
    {
        var records = Records(Hello("www.example.org"));
        var reader = new HandshakeReader();
        void Is(HandshakeCounts expected, string what) => assert(reader.Counts == expected, $"{what}: {reader.Counts}");
        void Open(int port) { Send(reader, Tcp(port, 999, 0x02, []), At); Send(reader, Tcp(port, 999, 0x02, []), At); }

        Open(50000); Open(50001); Open(50002); Open(50003); Open(50004); Open(50005);
        Send(reader, Tcp(50000, 1000, 0x18, records), At);
        assert(Send(reader, Tcp(50001, 1000, 0x18, Records(Hello(null))), At) is null, "a message with no name says nothing");
        assert(Send(reader, Tcp(50002, 1000, 0x18, Records(Hello("Cloudflare-ECH.com"))), At) is { Hostname: null, LocalPort: 50002 }, "a hidden destination is passed on, without the name that stands in for it");
        Send(reader, Tcp(50003, 1000, 0x18, Encoding.ASCII.GetBytes("GET / HTTP/1.1")), At);
        Send(reader, Tcp(50004, 1000, 0x18, records.AsSpan(0, 400).ToArray()), At);
        var sofar = new HandshakeCounts(Named: 1, NoName: 1, HiddenName: 1, NotTls: 1);
        Is(sofar, "read at once");
        reader.Expire(At.AddSeconds(9));
        Is(sofar, "the others have ten seconds");
        reader.Expire(At.AddSeconds(11));
        Is(sofar with { CutShort = 1, OpenedOnly = 1 }, "cut short, and never used");
        assert(reader.Waiting == 0 && reader.Counts is { Read: 3, Missed: 1 }, "a connection that sent nothing was not missed");
        Send(reader, Tcp(50005, 999, 0x10, [0]), At.AddSeconds(50));
        Is(sofar with { CutShort = 1, OpenedOnly = 1 }, "keeping a connection alive is not sending");
        Send(reader, Tcp(50005, 1000, 0x18, records), At.AddSeconds(60));
        Send(reader, Tcp(50005, 1000, 0x18, records), At.AddSeconds(60));
        Is(sofar with { CutShort = 1, SentLate = 1 }, "one that sends later was, once");

        // QUIC sends its first packets again until the server answers.
        reader = new HandshakeReader();
        var hello = Hello("quic.example.org");
        var half = Udp(50002, Initial(1, 0, Crypto(hello, 0, 900)), false);
        Send(reader, half, At);
        Send(reader, Udp(50002, Initial(1, 1, Crypto(hello, 900, hello.Length - 900)), false), At);
        Send(reader, half, At.AddSeconds(1));
        reader.Expire(At.AddSeconds(12));
        Send(reader, half, At.AddSeconds(13));
        reader.Expire(At.AddSeconds(25));
        Is(new(Named: 1), "a packet sent again is not another connection");
        assert(new HandshakeCounts(1, 2, 3, 4, 5, 6, 7, 8) + new HandshakeCounts(10, 20, 30, 40, 50, 60, 70, 80) == new HandshakeCounts(11, 22, 33, 44, 55, 66, 77, 88), "counts add up");

        // What is said of it is numbers, under these names.
        var said = System.Text.Json.JsonSerializer.SerializeToElement(DiagnosticsReport.Describe(new ConnectionNamesStatus(true, "reading", null, new(1, 2, 3, 4, 5, 6, 7, 8), new(Named: 9), 9, 0)));
        assert(said.GetProperty("read").GetInt64() == 15 && said.GetProperty("missed").GetInt64() == 21 && said.GetProperty("given").GetInt64() == 9
            && string.Join(' ', said.GetProperty("tcp").EnumerateObject().Select(item => $"{item.Name}={item.Value}")) == "named=1 hiddenName=2 noName=3 notTls=4 openedOnly=5 sentLate=6 cutShort=7 tooMany=8"
            && said.GetProperty("quic").GetProperty("named").GetInt64() == 9, "the diagnostics say why");
    }

    /// Whatever arrives, nothing is thrown and nothing is kept for long.
    private static void SurvivesAnything(Action<bool, string> assert)
    {
        var random = new Random(227);
        var reader = new HandshakeReader();
        byte[][] good = [Tcp(50000, 1000, 0x18, Records(Hello("www.example.org"))), Udp(50002, Initial(1, 0, Crypto(Hello("www.example.org"), 0, 900)), false), Tcp(50000, 999, 0x02, [])];
        for (var i = 0; i < 20_000; i++)
        {
            var packet = (byte[])good[random.Next(good.Length)].Clone();
            for (var change = random.Next(1, 6); change > 0; change--) packet[random.Next(random.Next(2) == 0 ? Math.Min(80, packet.Length) : packet.Length)] = (byte)random.Next(256);
            Send(reader, packet.AsSpan(0, random.Next(packet.Length + 1)).ToArray(), At.AddMilliseconds(i));
            ClientHello.Parse(packet, out _);
            ClientHello.ParseRecords(packet, out _);
        }
        assert(reader.Waiting <= HandshakeReader.MaximumPending, "20,000 damaged packets do no harm");
    }

    private static void MatchesConnections(Action<bool, string> assert)
    {
        var table = new HandshakeNameTable();
        table.Add(new("TCP", "10.0.0.5", 50000, "203.0.113.9", At, "one.example"));
        table.Add(new("TCP", "10.0.0.5", 50000, "203.0.113.9", At.AddMinutes(5), "two.example"));
        assert(table.Resolve(Observed(At.AddMilliseconds(-200))) == "one.example" && table.Resolve(Observed(At.AddMinutes(4))) == "one.example", "the connection's own name");
        assert(table.Resolve(Observed(At.AddMinutes(6))) == "two.example", "the port used again has the later connection's name");
        assert(table.Resolve(Observed(At.AddMinutes(-1))) is null, "nothing before it opened");
        var hides = new HandshakeNameTable();
        hides.Add(new("TCP", "10.0.0.5", 50000, "203.0.113.9", At, null));
        assert(hides.Name(Observed(At.AddSeconds(1))) is { RemoteHostname: null, HostnameSource: HostnameSources.Hidden } && hides.Given == 0, "a connection that hides its destination is marked, and not counted as named");
        assert(hides.Name(Observed(At.AddSeconds(1)) with { RemoteHostname = "looked.example", HostnameSource = HostnameSources.Dns }) is { RemoteHostname: "looked.example", HostnameSource: HostnameSources.Dns }, "a name that was looked up stays");
        assert(hides.Name(Observed(At.AddSeconds(1)) with { LocalPort = 50001 }).HostnameSource is null, "another connection is not marked");
        assert(table.Given == 1, "a name is counted once, when its connection has it");
        table.Add(new("TCP", "10.0.0.5", 50000, "203.0.113.9", At.AddMinutes(8), "two.example"));
        assert(table.Resolve(Observed(At.AddMinutes(9))) == "two.example" && table.Given == 2, "and again for the next connection to the same place");
        assert(table.Resolve(Observed(At) with { Protocol = "UDP" }) is null && table.Resolve(Observed(At) with { LocalPort = 50001 }) is null
            && table.Resolve(Observed(At) with { RemoteAddress = "203.0.113.10" }) is null && table.Resolve(Observed(At) with { LocalAddress = "10.0.0.6" }) is null,
            "another connection does not get it");
        for (var i = 0; i < HandshakeNameTable.Capacity + 10; i++)
            table.Add(new("TCP", "10.0.0.5", i % 60000, $"198.51.{i / 60000}.7", At.AddMinutes(10).AddMilliseconds(i), "many.example"));
        assert(table.Count <= HandshakeNameTable.Capacity && table.Resolve(Observed(At)) is null, "bounded, the oldest go first");
        table.Clear();
        assert(table.Count == 0, "and forgotten when it is turned off");
    }

    private static void KeepsAndSends(Action<bool, string> assert, string directory)
    {
        using var store = new ObservationStore(Path.Combine(directory, "connection-names.db"));
        store.DeliveryEnabled = true;
        // The first second is written before the name is known.
        store.WriteBatch([Observed(At), Observed(At.AddSeconds(2)) with { RemoteHostname = "www.example.org" }], true);
        assert(store.ReadRecentFlows(50).Single().RemoteHostname == "www.example.org", "the connection has its name in the history");
        assert(store.PrepareDeliveryBatch(At.AddSeconds(5), 10)!.Observations.Single().RemoteHostname == "www.example.org", "and it goes to the Hub with it");

        string Ask(object request, Func<bool, bool>? set) =>
            IpcProtocol.Handle(System.Text.Json.JsonSerializer.Serialize(request), () => "{}", _ => [], setReadsConnectionNames: set);
        bool? asked = null;
        assert(Ask(new { v = 1, op = "set-connection-names", enabled = true }, value => (asked = value).Value).Contains("\"ok\"") && asked == true, "the window turns it on");
        assert(Ask(new { v = 1, op = "set-connection-names", enabled = "yes" }, value => value).Contains("rejected"), "only with a plain yes or no");
    }

    /// The helper and the Agent over a real pipe. Packet Monitor answers
    /// administrators only, so on most PCs the helper says it could not read.
    private static async Task HandsOver(Action<bool, string> assert, string directory)
    {
        var me = WindowsIdentity.GetCurrent().User!;
        var pipe = $"egressview-names-test-{Guid.NewGuid():N}";
        var data = Directory.CreateDirectory(Path.Combine(directory, "names")).FullName;
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var table = new HandshakeNameTable();
        Task? helper = null;
        var monitoring = true;
        var controller = new DestinationNameController(data, table, () => monitoring,
            () => helper = DestinationNameHelper.RunAsync(me, pipe, stop.Token), pipe, _ => true);
        assert(!controller.Enabled, "off on a new PC");
        var running = controller.RunAsync(stop.Token);
        await Task.Delay(200);
        assert(helper is null && controller.State == DestinationNameController.Off, "off starts nothing");

        controller.SetEnabled(true);
        for (var i = 0; i < 200 && controller.Progress is null; i++) await Task.Delay(50);
        assert(controller.Progress is not null && controller.State is DestinationNameController.Reading or DestinationNameController.Unavailable
            && (controller.State == DestinationNameController.Reading) == (controller.Progress!.Failure is null), "turned on, the helper answers and says how it is going");
        assert(new DestinationNameController(data, table, () => true).Enabled, "the choice outlives a restart");

        table.Add(new("TCP", "10.0.0.5", 50000, "203.0.113.9", At, "one.example"));
        controller.SetEnabled(false);
        assert(table.Count == 0 && !new DestinationNameController(data, table, () => true).Enabled, "turned off, what was read is forgotten");
        await helper!.WaitAsync(TimeSpan.FromSeconds(15));
        await Task.Delay(200);
        assert(helper.IsCompletedSuccessfully && controller.State == DestinationNameController.Off, "and the helper ends by itself");

        // Someone else's pipe of the same name.
        var strange = new DestinationNameController(data, table, () => true, () => helper = DestinationNameHelper.RunAsync(me, pipe + "x", stop.Token), pipe + "x", _ => false);
        strange.SetEnabled(true);
        var refusing = strange.RunAsync(stop.Token);
        for (var i = 0; i < 200 && strange.State != DestinationNameController.Unavailable; i++) await Task.Delay(50);
        assert(strange.State == DestinationNameController.Unavailable && strange.Progress is null, "a pipe that is not the helper's is not read");
        await stop.CancelAsync();
        await Task.WhenAll(running, refusing);
    }

    private static NetworkObservation Observed(DateTimeOffset at) =>
        new(at, 5, "TCP", "10.0.0.5", 50000, "203.0.113.9", 443, 100, 100, ObservationLayer.Logical, null, "etw", "Browser", null, "browser-1");

    private static HandshakeName? Send(HandshakeReader reader, byte[] frame, DateTimeOffset at) => reader.Accept(frame, true, at);
    private static string Hex(byte[] bytes) => Convert.ToHexStringLower(bytes);
    private static byte[] Two(int value) => [(byte)(value >> 8), (byte)value];

    private static byte[] Hello(string? host)
    {
        byte[] extensions = [0, 21, .. Two(1200), .. new byte[1200]];
        if (host is not null)
        {
            var name = Encoding.ASCII.GetBytes(host);
            extensions = [.. extensions, 0, 0, .. Two(name.Length + 5), .. Two(name.Length + 3), 0, .. Two(name.Length), .. name];
        }
        byte[] body = [3, 3, .. new byte[32], 0, 0, 2, 0x13, 1, 1, 0, .. Two(extensions.Length), .. extensions];
        return [1, 0, .. Two(body.Length), .. body];
    }

    private static byte[] Records(byte[] message) => [22, 3, 1, .. Two(300), .. message[..300], 22, 3, 1, .. Two(message.Length - 300), .. message[300..]];
    private static byte[] Crypto(byte[] message, int offset, int length) => [6, .. Two(0x4000 | offset), .. Two(0x4000 | length), .. message[offset..(offset + length)]];

    private static byte[] Tcp(int localPort, uint sequence, byte flags, byte[] data, int port = 443)
    {
        var segment = new byte[20 + data.Length];
        Two(localPort).CopyTo(segment, 0);
        Two(port).CopyTo(segment, 2);
        BinaryPrimitives.WriteUInt32BigEndian(segment.AsSpan(4), sequence);
        segment[12] = 5 << 4;
        segment[13] = flags;
        data.CopyTo(segment, 20);
        return Frame(6, segment, false);
    }

    private static byte[] Udp(int localPort, byte[] data, bool six) => Frame(17, [.. Two(localPort), .. Two(443), .. Two(8 + data.Length), 0, 0, .. data], six);

    private static byte[] Frame(byte protocol, byte[] segment, bool six) => six
        ? [.. new byte[12], 0x86, 0xDD, 0x60, 0, 0, 0, .. Two(segment.Length), protocol, 64, .. IPAddress.Parse("2001:db8::5").GetAddressBytes(), .. IPAddress.Parse("2001:db8::9").GetAddressBytes(), .. segment]
        : [.. new byte[12], 8, 0, 0x45, 0, .. Two(20 + segment.Length), 0, 0, 0x40, 0, 64, protocol, 0, 0, 10, 0, 0, 5, 203, 0, 113, 9, .. segment];

    /// Seals a packet the way a browser does, padded to 1,200 bytes and more.
    private static byte[] Initial(uint version, uint number, byte[] frames)
    {
        var (key, iv, headerKey) = QuicInitial.Keys(ConnectionId, version);
        var plain = new byte[Math.Max(1162, frames.Length)];
        frames.CopyTo(plain, 0);
        var numberBytes = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(numberBytes, number);
        var versionBytes = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(versionBytes, version);
        byte[] header = [(byte)(version == 1 ? 0xC3 : 0xD3), .. versionBytes, (byte)ConnectionId.Length, .. ConnectionId, 0, 0, .. Two(0x4000 | 4 + plain.Length + 16), .. numberBytes];
        for (var i = 0; i < 4; i++) iv[11 - i] ^= (byte)(number >> 8 * i);
        var sealedBytes = new byte[plain.Length];
        var tag = new byte[16];
        using (var gcm = new AesGcm(key, 16)) gcm.Encrypt(iv, plain, sealedBytes, tag, header);
        byte[] packet = [.. header, .. sealedBytes, .. tag];
        using var aes = Aes.Create();
        aes.Key = headerKey;
        var at = header.Length - 4;
        var mask = aes.EncryptEcb(packet.AsSpan(at + 4, 16), PaddingMode.None);
        packet[0] ^= (byte)(mask[0] & 0x0F);
        for (var i = 0; i < 4; i++) packet[at + i] ^= mask[1 + i];
        return packet;
    }
}
