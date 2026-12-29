using System.IO.Pipes;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.Json;
using EgressView.Agent.Core;

namespace EgressView.Agent.Service;

/// The Agent's side of reading names from connections (P3-227): keeps the
/// choice, starts the helper while it is wanted, and takes the names.
internal sealed class DestinationNameController
{
    internal const string MarkerName = "connection-names.enabled";
    private readonly string marker;
    private readonly HandshakeNameTable table;
    private readonly Func<bool> wantedByMonitoring;
    private readonly Action start;
    private readonly string pipeName;
    private readonly Func<SecurityIdentifier, bool> trustedOwner;
    private readonly object gate = new();
    private CancellationTokenSource changed = new();
    private volatile bool enabled;
    private volatile string state = Off;
    private DestinationNameProgress? progress;

    public const string Off = "off", Starting = "starting", Reading = "reading", Unavailable = "unavailable";

    /// <param name="wantedByMonitoring">Whether anything is being recorded, with names.</param>
    public DestinationNameController(string dataDirectory, HandshakeNameTable table, Func<bool> wantedByMonitoring,
        Action? start = null, string pipeName = DestinationNameHelper.PipeName, Func<SecurityIdentifier, bool>? trustedOwner = null)
    {
        // Named for being on: without the file, as on every new PC, it is off.
        marker = Path.Combine(dataDirectory, MarkerName);
        this.table = table;
        this.wantedByMonitoring = wantedByMonitoring;
        this.start = start ?? StartHelper;
        this.pipeName = pipeName;
        this.trustedOwner = trustedOwner ?? (owner => owner.IsWellKnown(WellKnownSidType.LocalSystemSid) || owner.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid));
        enabled = File.Exists(marker);
    }

    public bool Enabled => enabled;
    public string State => state;
    public DestinationNameProgress? Progress => Volatile.Read(ref progress);
    public long Given => table.Given;

    public bool SetEnabled(bool value)
    {
        lock (gate)
        {
            if (value) File.WriteAllText(marker, "Reading names from connections was turned on from the EgressView Agent UI." + Environment.NewLine);
            else File.Delete(marker);
            enabled = value;
            // Names already read are not put on anything recorded from now on.
            if (!value) table.Clear();
        }
        Reconsider();
        return value;
    }

    /// Monitoring was paused or resumed, or names were turned off or on.
    public void Reconsider()
    {
        CancellationTokenSource previous;
        lock (gate) { previous = changed; changed = new(); }
        previous.Cancel();
    }

    public async Task RunAsync(CancellationToken stop)
    {
        var failures = 0;
        while (!stop.IsCancellationRequested)
        {
            CancellationToken change;
            lock (gate) change = changed.Token;
            using var either = CancellationTokenSource.CreateLinkedTokenSource(stop, change);
            try
            {
                if (!enabled || !wantedByMonitoring())
                {
                    state = Off;
                    Volatile.Write(ref progress, null);
                    failures = 0;
                    await Task.Delay(Timeout.InfiniteTimeSpan, either.Token);
                }
                if (state != Unavailable) state = Starting;
                await ReadAsync(() => failures = 0, either.Token);
            }
            catch (OperationCanceledException) when (either.IsCancellationRequested) { continue; }
            catch (Exception) { }
            // The helper is gone or never came. Said, and tried again later.
            state = Unavailable;
            failures++;
            try { await Task.Delay(TimeSpan.FromSeconds(Math.Min(300, 5 * Math.Pow(2, Math.Min(failures, 6)))), either.Token); }
            catch (OperationCanceledException) { }
        }
        state = Off;
    }

    /// Closing the pipe is what ends the helper.
    private async Task ReadAsync(Action reading, CancellationToken cancellation)
    {
        start();
        await using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.In, PipeOptions.Asynchronous, TokenImpersonationLevel.Anonymous);
        await pipe.ConnectAsync(TimeSpan.FromSeconds(15), cancellation);
        // Another program could have made a pipe of this name first, to have
        // its own names written into the history.
        if (pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)) is not SecurityIdentifier owner || !trustedOwner(owner))
            throw new UnauthorizedAccessException("The destination-name pipe is not the helper's.");
        table.CountAgain(); // As the helper does.
        using var reader = new StreamReader(pipe, Encoding.UTF8);
        while (await reader.ReadLineAsync(cancellation) is { } text)
        {
            var line = JsonSerializer.Deserialize<DestinationNameLine>(text);
            if (line?.Name is { } name) lock (gate) { if (enabled) table.Add(name); }
            if (line?.Progress is not { } now) continue;
            Volatile.Write(ref progress, now);
            state = now.Failure is null ? Reading : Unavailable;
            if (now.Failure is null) reading();
        }
    }

    private static void StartHelper()
    {
        using var service = new ServiceController(DestinationNameHelper.ServiceName);
        // One that is ending from the last time lets go of its pipe first.
        if (service.Status == ServiceControllerStatus.StopPending) service.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(15));
        if (service.Status == ServiceControllerStatus.Stopped) service.Start();
    }
}
