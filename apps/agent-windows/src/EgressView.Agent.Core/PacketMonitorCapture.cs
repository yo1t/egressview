using System.Runtime.InteropServices;

namespace EgressView.Agent.Core;

/// What to have Windows hand over. Its filter does not know which way a packet
/// goes, so everything that is downloaded comes too, and at 1.7 Gbps a third
/// of all packets were lost with the names in them. Each kind has a stream,
/// and so a buffer, of its own: what fills one does not empty another.
public enum CapturedPackets
{
    /// TCP packets that open a connection or end a piece of data. Few of a
    /// download's do, so none were lost. A first message that leaves in one
    /// packet is whole here; of a longer one, as Chrome's, this is the end,
    /// and the beginning is only in Tcp.
    TcpStarts,
    Tcp,
    Udp,
}

/// Packets to and from port 443, from Packet Monitor, which is part of
/// Windows (P3-227). Its driver answers only SYSTEM and administrators.
///
/// The structures are those of packetmonitor.h as Microsoft documents them;
/// Windows ships no header or import library for it.
public sealed unsafe class PacketMonitorCapture : IDisposable
{
    /// Room for a whole first message where the network adapter is left to
    /// cut it into packets. Windows copies no more of any packet than this.
    private const ushort BytesPerPacket = 4096;
    private const uint ApiVersion = 0x00010000;
    private const string Library = "PktMonApi.dll";

    public delegate void PacketHandler(ReadOnlySpan<byte> packet, bool ethernet, DateTimeOffset at);

    private readonly PacketHandler handler;
    private GCHandle self;
    private nint api, session, stream;
    private long packets, lost;
    [ThreadStatic] private static bool hurried;

    public long Packets => Interlocked.Read(ref packets);
    /// Packets Windows could not hand over in time.
    public long Lost => Interlocked.Read(ref lost);

    /// Starts at once, and calls the handler on a thread of Packet Monitor's.
    public PacketMonitorCapture(CapturedPackets kind, PacketHandler handler)
    {
        this.handler = handler;
        self = GCHandle.Alloc(this);
        try
        {
            Check(PacketMonitorInitialize(ApiVersion, null, out api), "initialize");
            Check(PacketMonitorCreateLiveSession(api, "EgressView destination names", out session), "session");
            AddNetworkAdapters();
            const byte syn = 0x02, push = 0x08;
            if (kind == CapturedPackets.TcpStarts) { AddPort443(6, syn); AddPort443(6, push); }
            else AddPort443((byte)(kind == CapturedPackets.Udp ? 17 : 6));
            var configuration = new StreamConfiguration { Context = (void*)GCHandle.ToIntPtr(self), Event = &OnEvent, Data = &OnPacket, BufferSizeMultiplier = 10, TruncationSize = BytesPerPacket };
            Check(PacketMonitorCreateRealtimeStream(api, &configuration, out stream), "stream");
            Check(PacketMonitorAttachOutputToSession(session, stream), "attach");
            Check(PacketMonitorSetSessionActive(session, 1), "start");
        }
        catch { Dispose(); throw; }
    }

    private void AddNetworkAdapters()
    {
        const int networkInterfaces = 1;
        _ = PacketMonitorEnumDataSources(api, networkInterfaces, 0, 0, out var needed, null);
        if (needed == 0) throw new InvalidOperationException("Packet Monitor lists no network adapter.");
        var list = (byte*)NativeMemory.AllocZeroed(needed);
        try
        {
            Check(PacketMonitorEnumDataSources(api, networkInterfaces, 0, needed, out _, list), "adapters");
            var added = 0;
            var sources = (void**)(list + 8);
            for (var i = 0; i < *(uint*)list; i++)
                if (PacketMonitorAddSingleDataSourceToSession(session, sources[i]) >= 0) added++;
            if (added == 0) throw new InvalidOperationException("Packet Monitor took no network adapter.");
        }
        finally { NativeMemory.Free(list); }
    }

    /// PACKETMONITOR_PROTOCOL_CONSTRAINT: a protocol, one port at either end,
    /// and a TCP flag that is set, whatever the others are.
    private void AddPort443(byte protocol, byte tcpFlag = 0)
    {
        const int size = 256, present = 128, transportProtocol = 150, port1 = 186, tcpFlags = 190;
        var constraint = stackalloc byte[size];
        new Span<byte>(constraint, size).Clear();
        "https".AsSpan().CopyTo(new Span<char>(constraint, 63));
        *(uint*)(constraint + present) = 1u << 5 | 1u << 11;
        constraint[transportProtocol] = protocol;
        *(ushort*)(constraint + port1) = HandshakeReader.Port;
        if (tcpFlag != 0) { *(uint*)(constraint + present) |= 1u << 13; constraint[tcpFlags] = tcpFlag; }
        Check(PacketMonitorAddCaptureConstraint(session, constraint), "filter");
    }

    private static void Check(int result, string step)
    {
        if (result < 0) throw new InvalidOperationException($"Packet Monitor {step} failed (0x{result:X8}).") { HResult = result };
    }

    [UnmanagedCallersOnly]
    private static void OnEvent(void* context, void* information, int kind) { }

    [UnmanagedCallersOnly]
    private static void OnPacket(void* context, PacketDescriptor* packet)
    {
        // Nothing may be thrown into Windows' own code.
        try
        {
            if (GCHandle.FromIntPtr((nint)context).Target is not PacketMonitorCapture capture) return;
            Interlocked.Increment(ref capture.packets);
            // The buffer holds a few milliseconds of a fast download. Set once:
            // the thread is Packet Monitor's own, and does nothing else.
            if (!hurried) { hurried = true; Thread.CurrentThread.Priority = ThreadPriority.Highest; }
            if (packet->MissedWrite + packet->MissedRead is > 0 and var missed) Interlocked.Add(ref capture.lost, missed);
            const int packetType = 14, timeStamp = 40;
            var metadata = packet->Data + packet->MetadataOffset;
            var type = *(ushort*)(metadata + packetType);
            if (type is not (1 or 3) || packet->PacketOffset >= packet->Size) return;
            var length = (int)Math.Min(packet->PacketLength, packet->Size - packet->PacketOffset);
            capture.handler(new ReadOnlySpan<byte>(packet->Data + packet->PacketOffset, length), type == 1, When(*(long*)(metadata + timeStamp)));
        }
        catch (Exception) { }
    }

    /// When the packet passed, not when it was handed over.
    private static DateTimeOffset When(long fileTime)
    {
        var now = DateTimeOffset.UtcNow;
        if (fileTime <= 0 || fileTime > now.ToFileTime() + TimeSpan.TicksPerMinute || fileTime < now.ToFileTime() - TimeSpan.TicksPerMinute) return now;
        return DateTimeOffset.FromFileTime(fileTime).ToUniversalTime();
    }

    public void Dispose()
    {
        if (session != 0) { PacketMonitorSetSessionActive(session, 0); PacketMonitorCloseSessionHandle(session); session = 0; }
        if (stream != 0) { PacketMonitorCloseRealtimeStream(stream); stream = 0; }
        if (api != 0) { PacketMonitorUninitialize(api); api = 0; }
        if (self.IsAllocated) self.Free();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StreamConfiguration
    {
        public void* Context;
        public delegate* unmanaged<void*, void*, int, void> Event;
        public delegate* unmanaged<void*, PacketDescriptor*, void> Data;
        public ushort BufferSizeMultiplier, TruncationSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PacketDescriptor
    {
        public byte* Data;
        public uint Size, MetadataOffset, PacketOffset, PacketLength, MissedWrite, MissedRead;
    }

    [DllImport(Library)] private static extern int PacketMonitorInitialize(uint version, void* reserved, out nint handle);
    [DllImport(Library)] private static extern void PacketMonitorUninitialize(nint handle);
    [DllImport(Library, CharSet = CharSet.Unicode)] private static extern int PacketMonitorCreateLiveSession(nint handle, string name, out nint session);
    [DllImport(Library)] private static extern void PacketMonitorCloseSessionHandle(nint session);
    [DllImport(Library)] private static extern int PacketMonitorAddCaptureConstraint(nint session, byte* constraint);
    [DllImport(Library)] private static extern int PacketMonitorEnumDataSources(nint handle, int kind, byte showHidden, nuint capacity, out nuint needed, void* list);
    [DllImport(Library)] private static extern int PacketMonitorAddSingleDataSourceToSession(nint session, void* source);
    [DllImport(Library)] private static extern int PacketMonitorCreateRealtimeStream(nint handle, StreamConfiguration* configuration, out nint stream);
    [DllImport(Library)] private static extern void PacketMonitorCloseRealtimeStream(nint stream);
    [DllImport(Library)] private static extern int PacketMonitorAttachOutputToSession(nint session, nint output);
    [DllImport(Library)] private static extern int PacketMonitorSetSessionActive(nint session, byte active);
}
