using System.Buffers.Binary;
using System.Text;

namespace EgressView.Agent.Core;

/// Reads the program's name out of a Kernel-Process start event.
///
/// Windows puts it there, but behind a security identifier, and TraceEvent
/// lists no field from that identifier on. The event looked as if it had no
/// name, so the name was queried instead, and a process that had already
/// exited was left with the 14 characters its exit event carries.
public static class KernelProcessStart
{
    private const int SidHeaderBytes = 8;
    private const int MaxSubAuthorities = 15;

    /// The program's name as Process.ProcessName gives it, or null when the
    /// data is not laid out as expected. Null means ask some other way; a
    /// guess would put a wrong name on traffic.
    public static string? ProgramName(int version, ReadOnlySpan<byte> data, int processId)
    {
        if (data.Length < sizeof(uint) || BinaryPrimitives.ReadUInt32LittleEndian(data) != (uint)processId) return null;
        int offset;
        switch (version)
        {
            // ProcessID, CreateTime, ParentProcessID, SessionID
            case 0: offset = 20; break;
            // ... and Flags
            case 1 or 2: offset = 24; break;
            // ProcessID, ProcessSequenceNumber, CreateTime, ParentProcessID,
            // ParentProcessSequenceNumber, SessionID, Flags,
            // ProcessTokenElevationType, ProcessTokenIsElevated, then
            // MandatoryLabel, whose length is in its second byte.
            case 3 or 4:
                offset = 48;
                if (data.Length < offset + SidHeaderBytes || data[offset] != 1 || data[offset + 1] > MaxSubAuthorities) return null;
                offset += SidHeaderBytes + data[offset + 1] * sizeof(uint);
                break;
            default: return null;
        }

        for (var end = offset; end + 1 < data.Length; end += 2)
        {
            if (data[end] != 0 || data[end + 1] != 0) continue;
            return FileName(Encoding.Unicode.GetString(data[offset..end]));
        }
        return null;
    }

    private static string? FileName(string path)
    {
        // A kernel path, such as \Device\HarddiskVolume3\Windows\curl.exe.
        // Anything else means the offset was wrong.
        if (!path.StartsWith('\\')) return null;
        var name = path[(path.LastIndexOf('\\') + 1)..];
        if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) name = name[..^4];
        return name.Length == 0 ? null : name;
    }
}
