using System.ServiceProcess;
using System.IO.Pipes;
using System.Text;
using Microsoft.Win32;
using EgressView.Agent.Core;

namespace EgressView.Agent.Service;

internal static class Program
{
    private static int Main(string[] args)
    {
        if (args is [DestinationNameHelper.Argument])
        {
            ServiceBase.Run(new DestinationNameWindowsService());
            return 0;
        }
        if (IsCommandLineRequest(args))
        {
            try
            {
                if (args.Contains("--console", StringComparer.OrdinalIgnoreCase))
                    return RunConsoleAsync(args).GetAwaiter().GetResult();
                if (args.Contains("--inspect", StringComparer.OrdinalIgnoreCase))
                    return Inspect(args);
                if (args.Contains("--diagnostics-bundle", StringComparer.OrdinalIgnoreCase))
                    return ExportBundle(args);
                return IpcRequest(args);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(CommandLineFailureMessage(ex));
                return 4;
            }
        }

        ServiceBase.Run(new AgentWindowsService());
        return 0;
    }

    private static bool IsCommandLineRequest(string[] args) =>
        args.Contains("--console", StringComparer.OrdinalIgnoreCase) ||
        args.Contains("--inspect", StringComparer.OrdinalIgnoreCase) ||
        args.Contains("--diagnostics-bundle", StringComparer.OrdinalIgnoreCase) ||
        args.Contains("--ipc-request", StringComparer.OrdinalIgnoreCase);

    internal static string CommandLineFailureMessage(Exception exception) => exception switch
    {
        ArgumentException argument => $"EgressView Agent command failed: {argument.Message}",
        UnauthorizedAccessException => "EgressView Agent command failed: IPC access denied.",
        System.TimeoutException => "EgressView Agent command failed: IPC connection timed out.",
        IOException => "EgressView Agent command failed: an I/O operation failed.",
        _ => $"EgressView Agent command failed ({exception.GetType().Name})."
    };

    private static int IpcRequest(string[] args)
    {
        var request = Argument(args, "--ipc-request") ?? throw new ArgumentException("--ipc-request JSON is required");
        using var client = new NamedPipeClientStream(".", AgentIpcServer.PipeName, PipeDirection.InOut);
        client.Connect(5_000);
        using var writer = new StreamWriter(client, new UTF8Encoding(false), 4096, true) { AutoFlush = true };
        using var reader = new StreamReader(client, Encoding.UTF8, false, 4096, true);
        writer.WriteLine(request);
        Console.WriteLine(reader.ReadLine());
        return 0;
    }

    internal static int ExportBundle(string[] args)
    {
        var database = Argument(args, "--data") ?? throw new ArgumentException("--data is required");
        var destination = Argument(args, "--diagnostics-bundle") ?? throw new ArgumentException("--diagnostics-bundle path is required");
        string report;
        try
        {
            using var store = new ObservationStore(database);
            report = DiagnosticsReport.Create(new CollectorSnapshot("stopped", 0, 0, 0, 0, null, null, 0), store, DiagnosticsReport.CurrentVersion, verifyIntegrity: true);
        }
        catch (Exception exception)
        {
            // Opening it again failed too; say so, and also what the service
            // recorded when it failed, which is usually the more useful half.
            report = DiagnosticsReport.CreateFallback(DiagnosticsReport.CurrentVersion, exception.GetType().Name,
                Path.GetDirectoryName(Path.GetFullPath(database)));
        }
        DiagnosticsBundle.Create(destination, report);
        return 0;
    }

    private static int Inspect(string[] args)
    {
        var database = Argument(args, "--data") ?? throw new ArgumentException("--data is required");
        using var store = new ObservationStore(database);
        Console.WriteLine(DiagnosticsReport.Create(
            new CollectorSnapshot("stopped", 0, 0, 0, 0, null, null, 0), store, DiagnosticsReport.CurrentVersion, verifyIntegrity: true));
        return 0;
    }

    private static async Task<int> RunConsoleAsync(string[] args)
    {
        var database = Argument(args, "--data") ?? Path.Combine(AppContext.BaseDirectory, "data", "egressview-agent.db");
        var seconds = int.TryParse(Argument(args, "--seconds"), out var parsed) ? parsed : 15;
        using var store = new ObservationStore(database);
        var snapshot = StartupSnapshot.Capture();
        var coverageId = store.BeginCoverage(snapshot, DateTimeOffset.UtcNow);
        await using var pipeline = new ObservationPipeline(store, deliveryEnabled: () => store.DeliveryEnabled);
        await using var collector = new EtwNetworkCollector(pipeline);
        try { collector.Start(); }
        catch (Exception ex) { Console.Error.WriteLine(ex.Message); return 2; }
        await Task.WhenAny(Task.Delay(TimeSpan.FromSeconds(seconds)), pipeline.Completion);
        var snapshotAfterRun = collector.Enrich(pipeline.Snapshot());
        if (snapshotAfterRun.PersistenceFailures == 0) store.EndCoverage(coverageId, DateTimeOffset.UtcNow);
        var diagnostics = DiagnosticsReport.Create(snapshotAfterRun, store, DiagnosticsReport.CurrentVersion);
        Console.WriteLine(diagnostics);
        if (Argument(args, "--diagnostics") is { } diagnosticsPath)
            File.WriteAllText(diagnosticsPath, diagnostics);
        return collector.Error is null && collector.EventsLost == 0 && snapshotAfterRun.PersistenceFailures == 0 ? 0 : 3;
    }

    internal static string? Argument(string[] args, string name)
    {
        var index = Array.FindIndex(args, value => string.Equals(value, name, StringComparison.OrdinalIgnoreCase));
        return index >= 0 && index + 1 < args.Length ? args[index + 1] : null;
    }
}

internal sealed class AgentWindowsService : ServiceBase
{
    private CancellationTokenSource? stop;
    private Task? worker;
    private ObservationStore? activeStore;
    private long activeRunId;
    private ServiceStart? thisStart;

    private static string DataDirectory => Path.Combine(AppContext.BaseDirectory, "data");

    public AgentWindowsService()
    {
        ServiceName = "EgressViewAgent";
        CanHandlePowerEvent = true;
        // Without this, Windows never calls OnShutdown, and every restart of
        // the machine is indistinguishable from a crash.
        CanShutdown = true;
    }

    protected override void OnStart(string[] args)
    {
        // Before anything that can fail. run_history is in the database, and a
        // start that dies opening it leaves no row there; this file needs no
        // database, and the next start that reaches one files what it finds
        // (P3-133).
        thisStart = ServiceStarts.Record(DataDirectory, DiagnosticsReport.CurrentVersion, DateTimeOffset.UtcNow);
        // And an exception on any thread, from here on. The handler that marks
        // the run faulted is registered only once there is a run to mark,
        // which left the first seconds -- opening a multi-gigabyte database,
        // the window in which an upgraded service died on 2026-09-18 --
        // writing nothing at all: startup-error.txt was not touched.
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
        {
            if (e.ExceptionObject is not Exception exception) return;
            WriteStartupFailure(exception);
            ServiceFailure.Append(DataDirectory,
                ServiceFailure.From(exception, Path.Combine(DataDirectory, "egressview-agent.db"), DateTimeOffset.UtcNow));
        };
        stop = new CancellationTokenSource();
        worker = Task.Run(async () =>
        {
            try { await RunAsync(stop.Token); }
            catch (ShutdownIncompleteException incomplete)
            {
                // The body finished; only the tear-down did not. The service
                // stopped, so reporting a failed start would put an untrue
                // "terminated unexpectedly" in the event log for what was a
                // successful, if slow, shutdown. What was not written is worth
                // recording; a false alarm is not.
                WriteStartupFailure(incomplete);
            }
            catch (Exception ex)
            {
                WriteStartupFailure(ex);
                // The part of it a diagnostics bundle may carry. Not for the
                // slow shutdown above: that service stopped as asked, and a
                // bundle listing it among failures would say otherwise.
                var data = Path.Combine(AppContext.BaseDirectory, "data");
                ServiceFailure.Append(data,
                    ServiceFailure.From(ex, Path.Combine(data, "egressview-agent.db"), DateTimeOffset.UtcNow));
                WriteEventLogFailure(ex);
                Environment.Exit(1);
            }
        });
    }

    /// When the stop was asked for, so each phase of the tear-down can say how
    /// long after it the phase ended (P3-126). Zero until a stop arrives.
    private long stopRequestedAt;
    private volatile bool stopIsShutdown;

    /// In order: the body noticed the stop, every background task ended, and
    /// everything was torn down -- the collector stopped and the pipeline
    /// drained to the database.
    private static readonly string[] StopPhases = ["noticed", "tasks", "teardown"];

    /// Writes how long the stop has taken so far, under one name per phase.
    ///
    /// The drain limit is ten seconds, a guess nobody measured, and the plan
    /// was always to measure first. On 2026-10-10 the record said only that
    /// the service was told of a shutdown at 08:17:33.276 and that the event
    /// log stopped 18 ms later -- nothing about whether the tear-down
    /// finished. Each phase is written as it ends, so a shutdown that cuts
    /// the process off still leaves the phases it reached, and the first one
    /// missing is where it was cut.
    private void RecordStopPhase(ObservationStore store, string phase)
    {
        var requested = Interlocked.Read(ref stopRequestedAt);
        if (requested == 0) return;
        try { store.SetCounter($"last-stop-ms-{phase}", (long)System.Diagnostics.Stopwatch.GetElapsedTime(requested).TotalMilliseconds); }
        catch { /* Timing the stop must never be what fails it. */ }
    }

    protected override void OnStop()
    {
        Interlocked.CompareExchange(ref stopRequestedAt, System.Diagnostics.Stopwatch.GetTimestamp(), 0);
        stop?.Cancel();
        try { worker?.Wait(TimeSpan.FromSeconds(20)); } catch { }
        stop?.Dispose();
    }

    /// The machine is going down, which is not the same event as this service
    /// being stopped, and the record should not say it is.
    ///
    /// The ending is written first and the stop attempted afterwards: Windows
    /// gives a shutting-down service only seconds, and being killed partway
    /// through the tear-down is the expected case rather than the exception.
    /// Whatever else is lost, the reason is already on disk.
    protected override void OnShutdown()
    {
        stopIsShutdown = true;
        Interlocked.CompareExchange(ref stopRequestedAt, System.Diagnostics.Stopwatch.GetTimestamp(), 0);
        var runId = Interlocked.Read(ref activeRunId);
        if (runId != 0)
        {
            try { activeStore?.EndSystemShutdownRun(runId); }
            catch (Exception exception) { WriteEventLogFailure(exception); }
        }
        // Zero first, so a stop that never gets as far as its first phase is
        // not read as the previous stop's phases.
        if (activeStore is { } shuttingDown)
            try
            {
                shuttingDown.SetCounter("last-stop-was-shutdown", 1);
                foreach (var phase in StopPhases) shuttingDown.SetCounter($"last-stop-ms-{phase}", 0);
            }
            catch { }
        OnStop();
    }

    protected override bool OnPowerEvent(PowerBroadcastStatus powerStatus)
    {
        try
        {
            var now = DateTimeOffset.UtcNow;
            if (powerStatus == PowerBroadcastStatus.Suspend) activeStore?.BeginSleepPeriod(now);
            else if (powerStatus is PowerBroadcastStatus.ResumeAutomatic or PowerBroadcastStatus.ResumeSuspend)
                activeStore?.EndSleepPeriod(now);
        }
        catch (Exception exception) { WriteEventLogFailure(exception); }
        return true;
    }

    private async Task RunAsync(CancellationToken cancellationToken)
    {
        var root = Path.Combine(AppContext.BaseDirectory, "data");
        Directory.CreateDirectory(root);
        var startup = System.Diagnostics.Stopwatch.StartNew();
        using var store = new ObservationStore(Path.Combine(root, "egressview-agent.db"));
        activeStore = store;
        // A hibernate/update sequence can restart the service instead of
        // delivering Resume. Startup is the conservative end of that sleep.
        store.EndSleepPeriod(DateTimeOffset.UtcNow);
        // Starts before this one that never got this far. Filed first, so the
        // history reads in the order things happened, and cleared only after
        // this run is open: a start that dies in between is recognised next
        // time by its start time and not filed twice.
        var unreached = ServiceStarts.Read(root).Where(start => start.Token != thisStart?.Token);
        var filed = false;
        try { store.RecordUnreachedStarts(unreached); filed = true; }
        catch { /* Filing the past must never be what stops the present. */ }
        // Opened before anything else can fail, and closed last. A run that is
        // still marked open when the next one starts is how a process that was
        // killed gets to say so, since it cannot say anything itself.
        var runId = store.BeginRun(RunComponent.Service, DiagnosticsReport.CurrentVersion, thisStart?.At);
        // Kept if they could not be filed, for the next start to try again.
        // This start's own entry is left with them and is harmless: the run
        // just opened carries the same start time, so it will be skipped.
        if (filed) ServiceStarts.Clear(root);
        Interlocked.Exchange(ref activeRunId, runId);
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
        {
            try { store.FaultRun(runId, (e.ExceptionObject as Exception)?.GetType().FullName ?? "Unknown"); } catch { }
        };
        var bodyCompleted = false;
        try
        {
        // A scope of its own, so everything in it is torn down before the run
        // is recorded. Disposing after the record meant a shutdown that failed
        // to drain was still filed as clean.
        {
        await using var pipeline = new ObservationPipeline(store, deliveryEnabled: () => store.DeliveryEnabled);
        await using var monitoring = new MonitoringController(store, pipeline, Path.Combine(root, "monitoring.disabled"));
        var appTrafficFile = Path.Combine(root, AppTrafficHistory.FileName);
        monitoring.AppTraffic.Restore(appTrafficFile, DateTimeOffset.UtcNow);
        monitoring.Start();
        var credentialStore = new WindowsCredentialStore();
        using var deliveryController = new DeliveryController(store, credentialStore, inboundProbes: monitoring.InboundProbeOutbox,
            dataDirectory: DataDirectory);
        using var enrichmentController = new EnrichmentController(store, credentialStore,
            Path.Combine(root, "public-threat-feeds.enabled"), new MaxMindCredentialStore(), new AbuseChKeyStore(),
            Path.Combine(root, "country", GeoLite2Updater.EditionId + ".mmdb"),
            Path.Combine(root, "country-table.enabled"),
            Path.Combine(root, "geo-lookup-source.txt"));
        pipeline.Written = enrichmentController.NoteDestinations;
        using var sharing = new OutboundSharingController(store, DataDirectory, credentialStore);
        deliveryController.AnswersVersion = sharing.HubAnswersVersion;
        using var muteSharing = new MuteSharingController(DataDirectory, credentialStore);
        deliveryController.MutesVersion = muteSharing.Sharer.NoteHubVersion;
        var connectionNames = new DestinationNameController(DataDirectory, monitoring.HandshakeNames, () => monitoring.Enabled && monitoring.ReadsHostnames);
        await using var ipc = new AgentIpcServer(store, monitoring.Snapshot, ReadAllowedUserSid(), credentialStore,
            () => monitoring.Enabled, value => { try { return monitoring.SetEnabled(value); } finally { connectionNames.Reconsider(); } },
            () => monitoring.ReadsHostnames, value => { try { return monitoring.SetReadsHostnames(value); } finally { connectionNames.Reconsider(); } },
            deliveryController, enrichmentController, sharing,
            () => monitoring.DecoyAttempts.Recent(DateTimeOffset.UtcNow),
            () => monitoring.WatchesDecoyPorts, monitoring.SetWatchesDecoyPorts, monitoring.AppTraffic, monitoring.Internet, connectionNames, muteSharing);
        ipc.Start();
        // Written once per start, because a machine that answers nothing for
        // two minutes after a reboot looks like a machine that did not come
        // back, and the only way to shorten that is to know which part of it
        // is long. Counters rather than a log line: they reach the diagnostics
        // bundle, so the numbers come from the machine that was slow.
        try
        {
            store.SetCounter("startup-ms-store-open", store.OpenMilliseconds);
            store.SetCounter("startup-ms-integrity-check", store.IntegrityCheckMilliseconds);
            store.SetCounter("startup-integrity-was-deep", store.IntegrityCheckWasDeep ? 1 : 0);
            store.SetCounter("startup-ms-until-ipc", startup.ElapsedMilliseconds);
            store.AddCounter("startup-count", 1);
        }
        catch { /* Timing the start must never be what stops it. */ }
        var delivery = deliveryController.RunAsync(cancellationToken);
        var outboundSharing = sharing.RunAsync(cancellationToken);
        var mutesOff = muteSharing.RunAsync(cancellationToken);
        var geoCache = enrichmentController.RunGeoAsync(cancellationToken);
        var newDestinations = enrichmentController.RunNewDestinationsAsync(cancellationToken);
        var threatIntel = enrichmentController.RunThreatAsync(cancellationToken);
        var countryTable = enrichmentController.RunCountryTableAsync(cancellationToken);
        var chartAggregation = RunChartAggregationAsync(store, cancellationToken);
        var maintenance = RunMaintenanceAsync(store, cancellationToken);
        var outboundAnomalies = RunOutboundAnomalyAsync(store, cancellationToken);
        var integrity = RunBackgroundIntegrityAsync(store, cancellationToken);
        var coverage = monitoring.RunCoverageHeartbeatAsync(cancellationToken);
        var runHeartbeat = RunHeartbeatAsync(store, runId, cancellationToken);
        var names = connectionNames.RunAsync(cancellationToken);
        Task lifetime;
        try
        {
            lifetime = Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            var completed = await Task.WhenAny(lifetime, pipeline.Completion);
            if (completed == pipeline.Completion)
            {
                var snapshotAfterFailure = pipeline.Snapshot();
                if (snapshotAfterFailure.PersistenceFailures > 0)
                    throw new InvalidOperationException($"Persistence stopped: {snapshotAfterFailure.PersistenceError ?? "unknown"}");
            }
            await lifetime;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { }
        // Before the waiting below: a shutting-down PC may not let that finish.
        try { monitoring.AppTraffic.Save(appTrafficFile, DateTimeOffset.UtcNow); }
        catch { /* A chart that starts empty is no reason to stop badly. */ }
        // A plain stop zeroes the phases here; a shutdown has done it already
        // in OnShutdown, before anything could cut it short.
        if (Interlocked.Read(ref stopRequestedAt) != 0 && !stopIsShutdown)
            try
            {
                store.SetCounter("last-stop-was-shutdown", 0);
                foreach (var phase in StopPhases) store.SetCounter($"last-stop-ms-{phase}", 0);
            }
            catch { }
        RecordStopPhase(store, "noticed");
        await coverage;
        await runHeartbeat;
        await delivery;
        await outboundSharing;
        await mutesOff;
        await geoCache;
        await newDestinations;
        await threatIntel;
        await countryTable;
        await chartAggregation;
        await maintenance;
        await outboundAnomalies;
        await integrity;
        await names;
        File.WriteAllText(Path.Combine(root, "diagnostics.json"),
            DiagnosticsReport.Create(monitoring.Snapshot(), store, DiagnosticsReport.CurrentVersion, monitoring.Enabled,
                capabilityStatus: deliveryController.CapabilityStatus, deliveryRuntime: deliveryController.Status));
        RecordStopPhase(store, "tasks");
        bodyCompleted = true;
        }
        RecordStopPhase(store, "teardown");
        // Everything above has been disposed by here, so this is the first
        // point at which "clean" is a true thing to say.
        store.EndRun(runId);
        }
        catch (Exception exception)
        {
            try { store.FaultRun(runId, exception.GetType().FullName ?? "Unknown"); } catch { }
            // The work finished and only the tear-down failed. That is a slow
            // stop, not a crash, and the caller must not report it as one.
            if (bodyCompleted) throw new ShutdownIncompleteException(exception);
            throw;
        }
        finally { activeStore = null; Interlocked.Exchange(ref activeRunId, 0); }
    }

    /// A sign of life, so that a run which ends without warning can be dated
    /// to when it was last known to be working rather than to whenever the
    /// next start happened to notice. Without it, a machine left off for a
    /// week would report a week-long crash.
    private static async Task RunHeartbeatAsync(ObservationStore store, long runId, CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try { await Task.Delay(TimeSpan.FromMinutes(1), cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }
            try { store.Heartbeat(runId); } catch { /* Losing a heartbeat must not stop collection. */ }
        }
    }

    private static async Task RunChartAggregationAsync(ObservationStore store, CancellationToken cancellationToken)
    {
        // Let startup finish and IPC become available before a legacy database
        // performs its one-time fold of retained observations.
        await Task.Yield();
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                // Folded in bounded passes, run back to back until the
                // aggregate has caught up. The bound limits how long one
                // transaction holds the lock every other reader needs; it is
                // not a limit on how far behind the chart may be, and a
                // database rebuilding its history must not stay hours behind
                // for hours.
                while (!cancellationToken.IsCancellationRequested && store.PendingChartFoldHours(DateTimeOffset.UtcNow) > 0)
                {
                    var rows = store.FoldCompletedHoursForCharts(DateTimeOffset.UtcNow);
                    if (rows > 0) store.AddCounter("chart-hourly-rows-folded", rows);
                    await Task.Yield();
                }
            }
            catch
            {
                try { store.AddCounter("chart-hourly-fold-failure", 1); }
                catch { /* The original store failure remains visible through diagnostics. */ }
            }
            try { await Task.Delay(TimeSpan.FromMinutes(1), cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }
        }
    }

    /// Watches for outbound traffic that does not look like this machine.
    ///
    /// The detector is the Mac Agent's, thresholds and all, and it needs a
    /// full day of measured windows before it will say anything. Until then
    /// it returns nothing -- which is not the same as "nothing unusual", and
    /// the counter names keep the two apart.
    /// Reads the whole database, after the Agent is already answering.
    ///
    /// It used to happen before anything else, and on a 7 GB database from a
    /// cold disk that was 118 seconds during which the service existed and
    /// replied to nothing -- so a person checking whether their agent survived
    /// the reboot found nothing there (P3-134). The check is still worth
    /// doing; it is the waiting that was not.
    ///
    /// Only when one is owed: after a run that did not end cleanly the open
    /// has already read every page, synchronously, before trusting the file.
    private static async Task RunBackgroundIntegrityAsync(ObservationStore store, CancellationToken cancellationToken)
    {
        if (!store.BackgroundIntegrityCheckDue) return;
        // Let the start settle first. Nothing here is urgent, and competing
        // with the first minute of collection would trade one slow start for
        // another.
        try { await Task.Delay(TimeSpan.FromMinutes(2), cancellationToken); }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { return; }
        var timer = System.Diagnostics.Stopwatch.StartNew();
        var answer = await Task.Run(store.VerifyIntegrityInBackground, cancellationToken);
        try
        {
            store.SetCounter("integrity-background-ms", timer.ElapsedMilliseconds);
            // Loud on purpose. A database found damaged here has been written
            // to since the start, and that is worth saying plainly rather than
            // leaving as an absence.
            store.SetCounter("integrity-background-ok", string.Equals(answer, "ok", StringComparison.Ordinal) ? 1 : 0);
            if (answer is null) store.AddCounter("integrity-background-unavailable", 1);
        }
        catch { /* Recording the check must not be what stops the agent. */ }
    }

    private static async Task RunOutboundAnomalyAsync(ObservationStore store, CancellationToken cancellationToken)
    {
        var detector = new OutboundAnomalyDetector();
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                // Capturing is idempotent per window, so checking more often
                // than the window length costs a COUNT and finds the window
                // sooner after a restart.
                // This machine's usual traffic, an hour at a time (P3-192
                // phase 1). Before the window, and failing on its own: a
                // baseline that cannot be written must not cost the detector.
                try
                {
                    var hours = store.CaptureBaselineHours(DateTimeOffset.UtcNow);
                    if (hours > 0) store.AddCounter("baseline-hours-read", hours);
                }
                catch { store.AddCounter("baseline-failure", 1); }
                if (store.CaptureOutboundTrafficWindow(DateTimeOffset.UtcNow) is { } captured)
                {
                    store.AddCounter("outbound-windows-captured", 1);
                    if (detector.Evaluate(captured.Current, captured.Baseline) is { } finding)
                    {
                        // Who sent it is read now, while the window's
                        // observations are still there. A failure to read it
                        // must not cost the anomaly itself.
                        OutboundAnomalyBreakdown? breakdown = null;
                        try { breakdown = store.ReadOutboundAnomalyBreakdown(finding.Window.StartedAt, finding.BaselineMedianBytesOut); }
                        catch { store.AddCounter("outbound-anomaly-breakdown-failure", 1); }
                        store.RecordOutboundAnomaly(finding.Window.StartedAt, finding.Kind, breakdown);
                        store.AddCounter(finding.Kind == OutboundAnomalyKind.DistributedTransfer
                            ? "outbound-anomaly-distributed" : "outbound-anomaly-large", 1);
                    }
                }
            }
            catch
            {
                try { store.AddCounter("outbound-anomaly-failure", 1); }
                catch { /* The original store failure remains visible through diagnostics. */ }
            }
            try { await Task.Delay(TimeSpan.FromMinutes(1), cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }
        }
    }

    private static async Task RunMaintenanceAsync(ObservationStore store, CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                // Preserve application-level history before raw retention can
                // remove it during the first maintenance pass after upgrade.
                //
                // Every pending hour, not one bounded pass: pruning deletes
                // raw observations old enough to go, and an hour deleted
                // before it was summarised is gone from the charts for good.
                while (!cancellationToken.IsCancellationRequested && store.PendingChartFoldHours(DateTimeOffset.UtcNow) > 0)
                {
                    var chartRows = store.FoldCompletedHoursForCharts(DateTimeOffset.UtcNow);
                    if (chartRows > 0) store.AddCounter("chart-hourly-rows-folded", chartRows);
                    await Task.Yield();
                }
                RetentionMaintenanceResult result;
                do
                {
                    result = store.PruneRetentionBatch(DateTimeOffset.UtcNow);
                    if (result.ObservationsDeleted > 0) store.AddCounter("retention-observations-deleted", result.ObservationsDeleted);
                    if (result.FlowsDeleted > 0) store.AddCounter("retention-flows-deleted", result.FlowsDeleted);
                    if (result.HourlySummariesDeleted > 0) store.AddCounter("retention-hourly-deleted", result.HourlySummariesDeleted);
                    if (result.ChartSummariesDeleted > 0) store.AddCounter("retention-chart-hourly-deleted", result.ChartSummariesDeleted);
                    if (result.CoverageSessionsDeleted > 0) store.AddCounter("retention-coverage-deleted", result.CoverageSessionsDeleted);
                    if (result.SleepPeriodsDeleted > 0) store.AddCounter("retention-sleep-periods-deleted", result.SleepPeriodsDeleted);
                    if (result.MayHaveMore(50_000)) await Task.Delay(100, cancellationToken);
                } while (result.MayHaveMore(50_000) && !cancellationToken.IsCancellationRequested);
                // Before compaction, because a backup that goes now is
                // disk returned without rewriting eight gigabytes to get it.
                var backupBytes = store.PruneProvenMigrationBackups(DateTimeOffset.UtcNow);
                if (backupBytes > 0)
                {
                    store.AddCounter("migration-backups-deleted", 1);
                    store.AddCounter("migration-backup-bytes-freed", backupBytes);
                }
                if (store.CompactIfBeneficial()) store.AddCounter("retention-compactions", 1);
                store.MarkRetentionMaintenanceCompleted(DateTimeOffset.UtcNow);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }
            catch
            {
                try { store.AddCounter("retention-maintenance-failure", 1); }
                catch { /* The original store failure remains visible through health/startup diagnostics. */ }
            }

            try { await Task.Delay(TimeSpan.FromHours(24), cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }
        }
    }

    private static void WriteStartupFailure(Exception exception)
    {
        try
        {
            var root = Path.Combine(AppContext.BaseDirectory, "data");
            Directory.CreateDirectory(root);
            File.WriteAllText(Path.Combine(root, "startup-error.txt"),
                $"{DateTimeOffset.UtcNow:O} {exception.GetType().Name}: {exception.Message}");
        }
        catch { }
    }

    private static string ReadAllowedUserSid()
    {
        using var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\EgressView\Agent", writable: false);
        var sid = key?.GetValue("AllowedUserSid") as string;
        if (string.IsNullOrWhiteSpace(sid)) throw new InvalidOperationException("IPC allowed user SID is not configured.");
        _ = new System.Security.Principal.SecurityIdentifier(sid);
        return sid;
    }

    private static void WriteEventLogFailure(Exception exception)
    {
        try
        {
            System.Diagnostics.EventLog.WriteEntry("EgressViewAgent",
                $"EgressView Agent stopped collecting. {exception.GetType().Name}: {exception.Message}",
                System.Diagnostics.EventLogEntryType.Error, 1001);
        }
        catch { }
    }
}
