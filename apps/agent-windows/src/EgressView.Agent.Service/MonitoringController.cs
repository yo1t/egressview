using EgressView.Agent.Core;

namespace EgressView.Agent.Service;

/// Keeps the Windows service alive while the user deliberately pauses only
/// network observation. A marker beside the database preserves that choice
/// across service and machine restarts.
internal sealed class MonitoringController : IAsyncDisposable
{
    private readonly ObservationStore store;
    private readonly ObservationPipeline pipeline;
    private readonly EtwNetworkCollector collector;
    private readonly string disabledMarker;
    private readonly SemaphoreSlim gate = new(1, 1);
    private long? coverageId;
    private DateTimeOffset lastConfirmedAt;
    private int lastEventsLost;

    /// Stop the collector, and record it when the trace session would not let
    /// go in time. The count is what anyone can act on; the wait itself is
    /// already over by the time it is known.
    private void StopCollector()
    {
        collector.StopAsync().GetAwaiter().GetResult();
        collector.HandshakeNames.ForgetCarried();
        if (!collector.StopTimedOut) return;
        try { store.AddCounter("shutdown-collector-stop-timeout", 1); } catch (Exception) { }
    }

    /// LAN probe summaries for the Hub, filled by the collector (P3-191).
    internal InboundProbeOutbox InboundProbeOutbox => collector.InboundProbeOutbox;

    internal HandshakeNameTable HandshakeNames => collector.HandshakeNames;

    internal AppTrafficHistory AppTraffic => collector.AppTraffic;

    internal MonitoringController(ObservationStore store, ObservationPipeline pipeline, string disabledMarker)
    {
        this.store = store;
        this.pipeline = pipeline;
        this.disabledMarker = disabledMarker;
        collector = new EtwNetworkCollector(pipeline);
        Enabled = !File.Exists(disabledMarker);
        // A marker file like the monitoring one, so the choice survives a
        // restart of the service without the service having to ask the window.
        hostnamesMarker = Path.Combine(Path.GetDirectoryName(disabledMarker) ?? ".", "hostnames.disabled");
        collector.ReadsHostnames = !File.Exists(hostnamesMarker);
        connectionNamesMarker = Path.Combine(Path.GetDirectoryName(disabledMarker) ?? ".", DestinationNameController.MarkerName);
        decoysMarker = Path.Combine(Path.GetDirectoryName(disabledMarker) ?? ".", "decoys.disabled");
        watchesDecoyPorts = !File.Exists(decoysMarker);
        collector.InternetArrivals.Enabled = watchesDecoyPorts;
        DecoyAttempts = new DecoyAttemptLog(Path.GetDirectoryName(disabledMarker) ?? ".");
    }

    /// Who tried this PC's decoy ports, for the window on this PC (P3-208).
    internal DecoyAttemptLog DecoyAttempts { get; }

    private readonly string decoysMarker;
    private volatile bool watchesDecoyPorts;

    internal bool WatchesDecoyPorts => watchesDecoyPorts;

    /// The trace session goes on: the same events show a device trying many
    /// ports, which is still reported. Only what is made of them changes.
    internal bool SetWatchesDecoyPorts(bool watches)
    {
        gate.Wait();
        try
        {
            if (watches) File.Delete(decoysMarker);
            else File.WriteAllText(decoysMarker, "EgressView Honeypots was turned off from the EgressView Agent UI." + Environment.NewLine);
            collector.InternetArrivals.Enabled = watches;
            return watchesDecoyPorts = watches;
        }
        finally { gate.Release(); }
    }

    private static readonly TimeSpan AddressesFor = TimeSpan.FromSeconds(15);
    private (DateTimeOffset At, IReadOnlyList<InternetReach.LocalAddress> Addresses)? localAddresses;

    /// Whether this PC is directly on the internet, and what came from there
    /// (P3-225). Null with the watch off. The status is asked every few
    /// seconds, so the adapters are not read each time.
    internal InternetStatus? Internet()
    {
        if (!watchesDecoyPorts) return null;
        var now = DateTimeOffset.UtcNow;
        if (localAddresses is not { } read || now - read.At >= AddressesFor || now < read.At)
            localAddresses = read = (now, InternetReach.LocalAddresses());
        var snapshot = Snapshot();
        var counting = DecoyWatch.Evaluate(Enabled, snapshot.EtwSessionActive, snapshot.TcpipSourceError) == DecoyWatch.Watching;
        var (arrivals, localAddress) = collector.InternetArrivals.LastHour(now);
        return InternetReach.Status(read.Addresses, counting ? arrivals : null, counting ? localAddress : null);
    }

    private readonly string hostnamesMarker;
    private readonly string connectionNamesMarker;

    internal bool Enabled { get; private set; }

    internal bool ReadsHostnames => collector.ReadsHostnames;

    /// Changing this restarts the trace session, because the subscription is
    /// decided when the session is opened. Monitoring stops for the moment it
    /// takes, and the gap is recorded as an interruption rather than hidden:
    /// a coverage figure that quietly ignores its own restarts is worth less
    /// than one that counts them.
    internal bool SetReadsHostnames(bool reads)
    {
        gate.Wait();
        try
        {
            if (reads == collector.ReadsHostnames) return reads;
            if (reads) File.Delete(hostnamesMarker);
            else File.WriteAllText(hostnamesMarker, "Destination-name reading was turned off from the EgressView Agent UI." + Environment.NewLine);
            collector.ReadsHostnames = reads;
            if (Enabled)
            {
                EndCoverage(DateTimeOffset.UtcNow, interrupted: true);
                StopCollector();
                collector.Start();
                BeginCoverage(DateTimeOffset.UtcNow);
            }
            return reads;
        }
        finally { gate.Release(); }
    }

    internal void Start()
    {
        if (!Enabled) return;
        collector.Start();
        BeginCoverage(DateTimeOffset.UtcNow);
    }

    internal CollectorSnapshot Snapshot()
    {
        var pipelineSnapshot = pipeline.Snapshot();
        if (!Enabled) pipelineSnapshot = pipelineSnapshot with { State = "stopped" };
        return collector.Enrich(pipelineSnapshot);
    }

    internal bool SetEnabled(bool enabled)
    {
        gate.Wait();
        try
        {
            if (enabled == Enabled) return Enabled;
            if (enabled)
            {
                collector.Start();
                try { File.Delete(disabledMarker); }
                catch
                {
                    StopCollector();
                    throw;
                }
                Enabled = true;
                BeginCoverage(DateTimeOffset.UtcNow);
            }
            else
            {
                File.WriteAllText(disabledMarker, "Monitoring was paused from the EgressView Agent UI.\r\n");
                Enabled = false;
                EndCoverage(DateTimeOffset.UtcNow, interrupted: false);
                StopCollector();
            }
            return Enabled;
        }
        finally { gate.Release(); }
    }

    internal async Task RunCoverageHeartbeatAsync(CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try { await Task.Delay(ObservationStore.CoverageHeartbeatInterval, cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }

            await gate.WaitAsync();
            try
            {
                if (!Enabled) continue;
                var now = DateTimeOffset.UtcNow;
                // How far event times had drifted from the wall clock, kept so a
                // diagnostics bundle shows whether they were being corrected
                // (P3-188). Signed: positive means events were stamped late.
                try { store.SetCounter("etw-clock-drift-ms", (long)collector.EventClockDrift.TotalMilliseconds); } catch { }
                collector.ReconcileConnectionEnds(now);
                collector.ConnectionEndsToRecord.Apply(store.RecordConnectionEnds, now);
                var probes = collector.InboundProbes.TakeCompleted(now);
                collector.InboundProbeOutbox.Add(watchesDecoyPorts ? probes : DecoyWatch.WithoutDecoyPorts(probes));
                if (watchesDecoyPorts) DecoyAttempts.Record(probes, now);
                var eventsLost = collector.EventsLost;
                var pipelineSnapshot = pipeline.Snapshot();
                var healthy = collector.IsActive && collector.Error is null && pipelineSnapshot.PersistenceFailures == 0;
                var suspended = now - lastConfirmedAt > ObservationStore.CoverageStaleAfter;
                var lostEvents = eventsLost > lastEventsLost;

                if (coverageId is not null && (suspended || lostEvents || !healthy))
                    EndCoverage(lastConfirmedAt, interrupted: true);
                if (healthy)
                {
                    if (coverageId is null) BeginCoverage(now);
                    else store.ConfirmCoverage(coverageId.Value, now);
                    lastConfirmedAt = now;
                }
                lastEventsLost = eventsLost;
            }
            finally { gate.Release(); }
        }
    }

    private void BeginCoverage(DateTimeOffset at)
    {
        var open = StartupSnapshot.Capture();
        if (collector.ReadsHostnames)
        {
            // An addition: without it those connections go without a name.
            try { open = store.WithNamesFromBefore(open, at, File.Exists(connectionNamesMarker)); } catch (Exception) { }
            collector.HandshakeNames.Carry(open);
        }
        coverageId = store.BeginCoverage(open, at);
        lastConfirmedAt = at;
        lastEventsLost = collector.EventsLost;
    }

    private void EndCoverage(DateTimeOffset at, bool interrupted)
    {
        if (coverageId is not { } active) return;
        if (interrupted) store.InterruptCoverage(active, at);
        else store.EndCoverage(active, at);
        coverageId = null;
    }

    public async ValueTask DisposeAsync()
    {
        await gate.WaitAsync();
        try
        {
            EndCoverage(DateTimeOffset.UtcNow, interrupted: false);
            await collector.DisposeAsync();
        }
        finally
        {
            gate.Release();
            gate.Dispose();
        }
    }
}
