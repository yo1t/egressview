using System.IO.Pipes;
using System.Net.NetworkInformation;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using EgressView.Agent.Core;

namespace EgressView.Agent.Service;

/// One line on the pipe: a name, or how the reading is going.
internal sealed record DestinationNameLine(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] HandshakeName? Name = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] DestinationNameProgress? Progress = null);

/// <param name="Failure">Why nothing is read: a step of Packet Monitor's and its
/// error number, never an address or a name.</param>
internal sealed record DestinationNameProgress(HandshakeCounts Tcp, HandshakeCounts Quic, long PacketsLost, string? Failure = null);

/// The second service, EgressViewAgentNames: reads the first message of
/// connections to port 443 and hands the names to the Agent (P3-227).
///
/// Packet Monitor answers only SYSTEM and administrators, and the Agent's
/// service runs as LocalService. Rather than give SYSTEM to all of it, this
/// part has it alone. It opens no file and no connection, takes no request,
/// and runs only while the Agent is reading from it: it is started when the
/// setting is turned on, and ends by itself when the Agent goes away.
internal static class DestinationNameHelper
{
    public const string ServiceName = "EgressViewAgentNames";
    public const string Argument = "--destination-names";
    public const string PipeName = "egressview-agent-names-v1";

    private static readonly TimeSpan WaitForAgent = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan ProgressEvery = TimeSpan.FromSeconds(2);

    /// Only the Agent's own service may read, whoever else is LocalService.
    internal static PipeSecurity Security(SecurityIdentifier agent)
    {
        var security = new PipeSecurity();
        security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
        security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
        security.AddAccessRule(new PipeAccessRule(agent, PipeAccessRights.Read | PipeAccessRights.Synchronize, AccessControlType.Allow));
        return security;
    }

    public static async Task RunAsync(SecurityIdentifier agent, string pipeName, CancellationToken stop)
    {
        // The first of its name or none: another program's pipe is not joined.
        await using var pipe = NamedPipeServerStreamAcl.Create(pipeName, PipeDirection.Out, 1, PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance, 0, 65_536, Security(agent));
        using (var limit = CancellationTokenSource.CreateLinkedTokenSource(stop))
        {
            limit.CancelAfter(WaitForAgent);
            try { await pipe.WaitForConnectionAsync(limit.Token); }
            catch (OperationCanceledException) { return; }
        }

        var lines = Channel.CreateBounded<DestinationNameLine>(new BoundedChannelOptions(4096) { FullMode = BoundedChannelFullMode.DropOldest, SingleReader = true });
        using var changed = new SemaphoreSlim(0, 1);
        void AdaptersChanged(object? sender, EventArgs e) { try { changed.Release(); } catch (SemaphoreFullException) { } }
        NetworkChange.NetworkAddressChanged += AdaptersChanged;
        try
        {
            await using var writer = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = false };
            var total = new DestinationNameProgress(new(), new(), 0);
            // Adapters are listed when reading starts, so one that arrives
            // later - a VPN, a dock - means starting again.
            var again = changed.WaitAsync(stop);
            while (!stop.IsCancellationRequested)
            {
                Reading? tcp = null, udp = null;
                string? failure = null;
                try
                {
                    tcp = new(lines.Writer, CapturedPackets.TcpStarts, CapturedPackets.Tcp);
                    udp = new(lines.Writer, CapturedPackets.Udp);
                }
                catch (Exception exception) { failure = Describe(exception); }
                DestinationNameProgress Progress() => new(total.Tcp + (tcp?.Counts() ?? new()), total.Quic + (udp?.Counts() ?? new()),
                    total.PacketsLost + (tcp?.Lost ?? 0) + (udp?.Lost ?? 0), failure);
                try
                {
                    if (failure is not null)
                    {
                        // Said, and left to the Agent to try again later.
                        await WriteAsync(writer, new(Progress: Progress()), lines.Reader, stop);
                        return;
                    }
                    while (!again.IsCompleted)
                    {
                        await WriteAsync(writer, new(Progress: Progress()), lines.Reader, stop);
                        using var pause = CancellationTokenSource.CreateLinkedTokenSource(stop);
                        pause.CancelAfter(ProgressEvery);
                        try
                        {
                            while (!again.IsCompleted)
                            {
                                var line = await lines.Reader.ReadAsync(pause.Token);
                                await WriteAsync(writer, line, lines.Reader, stop);
                            }
                        }
                        catch (OperationCanceledException) when (!stop.IsCancellationRequested) { }
                    }
                }
                finally { tcp?.Dispose(); udp?.Dispose(); }
                total = Progress();
                // Several changes come together when a network does.
                await Task.Delay(TimeSpan.FromSeconds(1), stop);
                again = changed.WaitAsync(stop);
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (IOException) { } // The Agent has gone, or turned the reading off.
        finally { NetworkChange.NetworkAddressChanged -= AdaptersChanged; }
    }

    /// What is read from one or more streams of packets.
    private sealed class Reading : IDisposable
    {
        private readonly List<PacketMonitorCapture> captures = [];
        private readonly HandshakeReader reader = new();
        public long Lost => captures.Sum(capture => capture.Lost);

        public Reading(ChannelWriter<DestinationNameLine> names, params CapturedPackets[] kinds)
        {
            try
            {
                foreach (var kind in kinds)
                    captures.Add(new(kind, (packet, ethernet, at) =>
                    {
                        lock (reader)
                            if (reader.Accept(packet, ethernet, at) is { } name) names.TryWrite(new(Name: name));
                    }));
            }
            catch { Dispose(); throw; }
        }

        /// Asked every two seconds, which also lets go of what is too old when
        /// no other connection opens.
        public HandshakeCounts Counts() { lock (reader) { reader.Expire(DateTimeOffset.UtcNow); return reader.Counts; } }

        public void Dispose() { foreach (var capture in captures) capture.Dispose(); }
    }

    private static async Task WriteAsync(StreamWriter writer, DestinationNameLine first, ChannelReader<DestinationNameLine> more, CancellationToken stop)
    {
        await writer.WriteLineAsync(JsonSerializer.Serialize(first));
        while (more.TryRead(out var line)) await writer.WriteLineAsync(JsonSerializer.Serialize(line));
        await writer.FlushAsync(stop);
    }

    internal static string Describe(Exception exception) => exception switch
    {
        DllNotFoundException or EntryPointNotFoundException => "not-in-this-windows",
        InvalidOperationException => exception.Message,
        _ => exception.GetType().Name,
    };
}

internal sealed class DestinationNameWindowsService : ServiceBase
{
    private readonly CancellationTokenSource stop = new();
    private Task? worker;
    private volatile bool ended;

    public DestinationNameWindowsService() { ServiceName = DestinationNameHelper.ServiceName; CanShutdown = true; }

    protected override void OnStart(string[] args) => worker = Task.Run(async () =>
    {
        try { await DestinationNameHelper.RunAsync(ServiceIdentity.Sid(), DestinationNameHelper.PipeName, stop.Token); }
        catch (Exception) { ExitCode = 1; }
        // Stop runs OnStop here, which must not wait for this very task.
        ended = true;
        if (!stop.IsCancellationRequested) Stop();
    });

    protected override void OnStop()
    {
        stop.Cancel();
        if (!ended) try { worker?.Wait(TimeSpan.FromSeconds(10)); } catch (AggregateException) { }
    }

    protected override void OnShutdown() => OnStop();
}
