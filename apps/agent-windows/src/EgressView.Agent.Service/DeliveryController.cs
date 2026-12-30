using EgressView.Agent.Core;

namespace EgressView.Agent.Service;

internal sealed class DeliveryController : IDisposable
{
    private readonly ObservationStore store;
    private readonly WindowsCredentialStore credentials;
    private readonly DeliverySender sender;
    private readonly SemaphoreSlim wake = new(0, 1);
    private readonly SemaphoreSlim sendGate = new(1, 1);
    // Read once: the firmware's maker and model do not change while the
    // service runs (P3-199).
    private readonly (string? Manufacturer, string? Model) hardware = WindowsHardware.Read();
    private readonly object stateGate = new();
    private DeliveryRuntimeStatus status = new("idle");
    private readonly DeliveryHistory? history;

    internal DeliveryController(ObservationStore store, WindowsCredentialStore credentials, DeliverySender? sender = null,
        InboundProbeOutbox? inboundProbes = null, string? dataDirectory = null)
    {
        this.store = store;
        if (dataDirectory is not null) history = new DeliveryHistory(dataDirectory);
        this.credentials = credentials;
        this.sender = sender ?? new DeliverySender();
        this.sender.InboundProbes ??= inboundProbes;
    }

    internal DeliveryRuntimeStatus Status { get { lock (stateGate) return status; } }
    internal DeliveryHistory? History => history;
    internal DeliveryCapabilityStatus CapabilityStatus => sender.CapabilityStatus;
    internal Action<int?>? AnswersVersion { set => sender.AnswersVersion = value; }
    internal Action<long?>? MutesVersion { set => sender.MutesVersion = value; }

    internal void RequestNow()
    {
        if (!store.DeliveryEnabled || credentials.Load() is null)
            throw new InvalidOperationException("Delivery must be enabled and enrolled before sending.");
        try { wake.Release(); } catch (SemaphoreFullException) { }
    }

    internal void SettingsChanged()
    {
        try { wake.Release(); } catch (SemaphoreFullException) { }
    }

    internal void PauseAndWait()
    {
        store.DeliveryEnabled = false;
        SettingsChanged();
        sendGate.Wait();
        sendGate.Release();
        SetState("disabled", null);
    }

    internal async Task RunAsync(CancellationToken cancellationToken)
    {
        var retry = TimeSpan.FromSeconds(5);
        Record(started: true, "start", null);
        while (!cancellationToken.IsCancellationRequested)
        {
            var delay = TimeSpan.FromSeconds(15);
            try
            {
                if (!store.DeliveryEnabled)
                    SetState("disabled", null);
                else if (credentials.Load() is not { } credential)
                    SetState("not-enrolled", null);
                else
                {
                    await sendGate.WaitAsync(cancellationToken);
                    DeliveryAttempt result;
                    var attemptedAt = DateTimeOffset.UtcNow;
                    try
                    {
                        if (!store.DeliveryEnabled) { SetState("disabled", null); continue; }
                        SetState("sending", null, attemptedAt);
                        result = await sender.SendNextAsync(store, credential,
                            new(Environment.MachineName, "windows", Environment.OSVersion.VersionString, DiagnosticsReport.CurrentVersion,
                                hardware.Manufacturer, hardware.Model), cancellationToken);
                    }
                    finally { sendGate.Release(); }
                    delay = result.Narrowed ? NarrowingDelay : result.Kind switch
                    {
                        DeliveryAttemptKind.Acknowledged => TimeSpan.Zero,
                        DeliveryAttemptKind.Empty => TimeSpan.FromSeconds(15),
                        DeliveryAttemptKind.RateLimited => result.RetryAfter ?? TimeSpan.FromMinutes(1),
                        DeliveryAttemptKind.AuthorizationRequired => TimeSpan.FromMinutes(5),
                        DeliveryAttemptKind.Incompatible => TimeSpan.FromHours(1),
                        _ => retry,
                    };
                    var state = State(result.Kind);
                    SetState(state, delay > TimeSpan.Zero ? DateTimeOffset.UtcNow + delay : null, attemptedAt,
                        IsFailure(result.Kind) ? state : null, result.StatusCode);
                    Record(started: false, state, IsFailure(result.Kind) ? result.StatusCode : null);
                    // A refusal that halved the batch is not a reason to wait
                    // longer. Backoff protects a server in trouble, and this
                    // one answered: it said no to a payload we have already
                    // changed. Measured before this was separated out, an
                    // eight-step bisection ran at the retry ceiling and took
                    // long enough for the queue to reach its own ceiling and
                    // start dropping at the far end -- trading the loss the
                    // halving had just prevented for a different one.
                    retry = result.Narrowed ? retry
                        : result.Kind is DeliveryAttemptKind.Retryable or DeliveryAttemptKind.Rejected or DeliveryAttemptKind.InvalidAcknowledgement
                            ? TimeSpan.FromSeconds(Math.Min(retry.TotalSeconds * 2, 300)) : TimeSpan.FromSeconds(5);
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }
            catch
            {
                delay = retry;
                SetState("retryable", DateTimeOffset.UtcNow + delay, DateTimeOffset.UtcNow, "retryable");
                Record(started: false, "retryable", null);
                retry = TimeSpan.FromSeconds(Math.Min(retry.TotalSeconds * 2, 300));
            }

            if (delay <= TimeSpan.Zero) continue;
            try { await wake.WaitAsync(delay, cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { break; }
        }
    }

    /// Writes a change in how delivery is going to delivery-history.json.
    /// Never allowed to fail delivery: the history is for reading afterwards.
    private void Record(bool started, string state, int? statusCode)
    {
        if (history is null) return;
        try
        {
            if (started)
            {
                var queue = store.ReadDeliveryStatus();
                history.Started(DateTimeOffset.UtcNow, queue.Pending, queue.LastAcknowledgedAt);
            }
            else history.Observe(DateTimeOffset.UtcNow, state, statusCode,
                () => store.ReadDeliveryStatus() is var queue ? (queue.Pending, queue.LastAcknowledgedAt) : default,
                WindowsNetwork.Read);
        }
        catch { }
    }

    /// How long to wait between the steps of a bisection.
    ///
    /// Short, because each step is one request against a Hub that is
    /// answering, and there are only about eight of them between a full batch
    /// and the one observation in it that cannot be delivered. Not zero, so a
    /// Hub refusing everything cannot be bisected in a tight loop.
    private static readonly TimeSpan NarrowingDelay = TimeSpan.FromSeconds(2);

    private void SetState(string state, DateTimeOffset? nextRetryAt, DateTimeOffset? lastAttemptAt = null,
        string? failure = null, int? statusCode = null)
    {
        lock (stateGate)
        {
            status = new(state, lastAttemptAt ?? status.LastAttemptAt, nextRetryAt,
                failure ?? status.LastFailure, failure is null ? status.LastFailureAt : DateTimeOffset.UtcNow,
                failure is null ? status.LastStatusCode : statusCode);
        }
    }

    private static string State(DeliveryAttemptKind kind) => kind switch
    {
        DeliveryAttemptKind.Empty => "up-to-date",
        DeliveryAttemptKind.Acknowledged => "acknowledged",
        DeliveryAttemptKind.AuthorizationRequired => "authorization-required",
        DeliveryAttemptKind.RateLimited => "rate-limited",
        DeliveryAttemptKind.Retryable => "retryable",
        DeliveryAttemptKind.Rejected => "contract-rejected",
        DeliveryAttemptKind.InvalidAcknowledgement => "invalid-acknowledgement",
        DeliveryAttemptKind.Incompatible => "hub-incompatible",
        _ => "retryable",
    };

    private static bool IsFailure(DeliveryAttemptKind kind) => kind is not DeliveryAttemptKind.Empty and not DeliveryAttemptKind.Acknowledged;

    public void Dispose() { wake.Dispose(); sendGate.Dispose(); }
}
