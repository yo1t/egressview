using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace EgressView.Agent.Core;

/// <param name="Manufacturer">
/// Who made this PC and which model it is, for the Hub's device list when the
/// router cannot tell (P3-199). Sent only to a Hub that lists them in
/// <c>agentFields</c>: the shipped schema is strict, so an older Hub refuses
/// a batch that carries them.
/// </param>
public sealed record DeliveryMetadata(string HostName, string Platform, string OsVersion, string AgentVersion,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Manufacturer = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Model = null)
{
    public DeliveryMetadata IncludingHardware(bool include) =>
        include ? this : this with { Manufacturer = null, Model = null };
}
public enum DeliveryAttemptKind { Empty, Acknowledged, AuthorizationRequired, RateLimited, Retryable, Rejected, InvalidAcknowledgement, Incompatible }
/// <param name="Narrowed">
/// Whether this refusal halved the batch, so the next attempt carries a
/// different payload. Backing off after one is time spent waiting for a
/// server that is answering perfectly well; the bisection is ours, not its.
/// </param>
public sealed record DeliveryAttempt(DeliveryAttemptKind Kind, TimeSpan? RetryAfter = null, int? StatusCode = null,
    bool Narrowed = false);
public sealed record DeliveryRuntimeStatus(string State, DateTimeOffset? LastAttemptAt = null,
    DateTimeOffset? NextRetryAt = null, string? LastFailure = null, DateTimeOffset? LastFailureAt = null,
    int? LastStatusCode = null);

public sealed class DeliverySender
{
    private readonly HttpClient http;
    private readonly TimeProvider timeProvider;
    private readonly object capabilityGate = new();
    private AgentHubCapabilities? capabilities;
    private string? capabilityHub;
    private DateTimeOffset? capabilityCheckedAt;
    private DeliveryCapabilityStatus capabilityStatus = new("not-checked");
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly TimeSpan CapabilitySuccessRefresh = TimeSpan.FromHours(24);
    private static readonly TimeSpan CapabilityRetry = TimeSpan.FromHours(1);
    private int capabilityFailures;

    /// How long to wait before asking again after the Hub could not be asked.
    ///
    /// It had been the hour an incompatible answer waits. A failure is not an
    /// answer: on 2026-09-27 the Mac Agent asked three seconds after it
    /// started, before the network was ready, and for the next hour treated
    /// the Hub as one that takes no destination names -- none were sent
    /// (P3-179). This had the same shape. Thirty seconds, doubling, up to
    /// that same hour, so a Hub that is down or too old to answer is still
    /// asked at most hourly once it has failed seven times.
    internal static TimeSpan CapabilityFailureRetry(int consecutiveFailures)
    {
        var doublings = Math.Clamp(consecutiveFailures - 1, 0, 16);
        var wait = TimeSpan.FromSeconds(30) * Math.Pow(2, doublings);
        return wait < CapabilityRetry ? wait : CapabilityRetry;
    }

    public DeliverySender(HttpClient? http = null, TimeProvider? timeProvider = null)
    {
        this.http = http ?? new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false })
        {
            Timeout = TimeSpan.FromSeconds(20),
        };
        this.timeProvider = timeProvider ?? TimeProvider.System;
        AgentEnrollmentClient.EnsureUserAgent(this.http);
    }

    public DeliveryCapabilityStatus CapabilityStatus { get { lock (capabilityGate) return capabilityStatus; } }

    /// Inbound probe summaries to send with the observations, when the Hub
    /// takes them (P3-191).
    public InboundProbeOutbox? InboundProbes { get; set; }

    /// Told what each acknowledgement says about the answers given on the
    /// Hub (P3-194 stage 2): <c>outboundAnswersVersion</c>, or null from a Hub
    /// that does not answer candidates.
    public Action<int?>? AnswersVersion { get; set; }

    /// The same for mutes shared with the Hub (P3-216 C2-S):
    /// <c>notificationMutesVersion</c>, or null from a Hub without them.
    public Action<long?>? MutesVersion { get; set; }

    public async Task<DeliveryAttempt> SendNextAsync(ObservationStore store, AgentCredential credential,
        DeliveryMetadata metadata, CancellationToken cancellationToken = default)
    {
        if (!AgentEnrollmentClient.IsValidCredential(credential)) return new(DeliveryAttemptKind.AuthorizationRequired);
        var outcome = await NegotiateAsync(credential, cancellationToken);
        if (outcome.Kind == AgentCapabilityOutcomeKind.Incompatible)
            return new(DeliveryAttemptKind.Incompatible);
        var batch = store.PrepareDeliveryBatch(timeProvider.GetUtcNow(), outcome.BatchSize);
        if (batch is null) return new(DeliveryAttemptKind.Empty);
        // Taken now and handed back unless this batch is acknowledged, so a
        // failed send loses none of them.
        IReadOnlyList<InboundProbeSummary> probes = outcome.IncludeInboundProbes && InboundProbes is { } outbox ? outbox.Take(outcome.IncludeDecoyProbes) : [];
        var acknowledged = false;
        try
        {
            var attempt = await SendBatchAsync(store, credential, metadata, outcome, batch, probes, cancellationToken);
            acknowledged = attempt.Kind == DeliveryAttemptKind.Acknowledged;
            return attempt;
        }
        finally
        {
            if (acknowledged) InboundProbes?.MarkSent(probes);
            else InboundProbes?.Return(probes);
        }
    }

    private async Task<DeliveryAttempt> SendBatchAsync(ObservationStore store, AgentCredential credential, DeliveryMetadata metadata,
        AgentCapabilityOutcome outcome, DeliveryBatch batch, IReadOnlyList<InboundProbeSummary> probes, CancellationToken cancellationToken)
    {
        var envelope = new DeliveryEnvelope(outcome.SchemaVersion, batch.BatchId, Timestamp(batch.SentAt),
            metadata.IncludingHardware(outcome.IncludeHardware),
            batch.Observations.Select(item => new DeliveryPayload(
                item.ObservationId, item.NetworkProtocol, item.LocalAddress, item.LocalPort, item.RemoteAddress,
                item.RemotePort, item.ProcessId, item.ProcessName, item.BundleID, Timestamp(item.FirstObservedAt),
                Timestamp(item.LastObservedAt), item.BytesIn?.ToString(), item.BytesOut?.ToString(), item.Collector, item.Confidence,
                outcome.IncludeRemoteHostname ? item.RemoteHostname : null)).ToArray(),
            probes.Count == 0 ? null : probes.Select(probe => new InboundProbePayload(Timestamp(probe.WindowStart), probe.WindowSeconds,
                probe.LocalAddress, probe.SourceAddress, probe.NetworkProtocol, probe.DistinctPorts, probe.Packets, probe.SamplePorts)).ToArray());
        using var request = new HttpRequestMessage(HttpMethod.Post,
            new Uri(credential.HubUrl.AbsoluteUri.TrimEnd('/') + "/api/agent/ingest"))
        {
            Content = JsonContent.Create(envelope, options: Json),
        };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential.Token);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        HttpResponseMessage response;
        try { response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken); }
        catch (HttpRequestException) { return new(DeliveryAttemptKind.Retryable); }
        catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested) { return new(DeliveryAttemptKind.Retryable); }
        using (response)
        {
            var status = (int)response.StatusCode;
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                return new(DeliveryAttemptKind.AuthorizationRequired, StatusCode: status);
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
                return new(DeliveryAttemptKind.RateLimited, ParseRetryAfter(response), status);
            if (status >= 500) return new(DeliveryAttemptKind.Retryable, StatusCode: status);
            if (response.StatusCode != HttpStatusCode.OK)
                return Refused(store, batch.BatchId, DeliveryAttemptKind.Rejected, status);
            AgentIngestAcknowledgement? acknowledgement;
            try { acknowledgement = await response.Content.ReadFromJsonAsync<AgentIngestAcknowledgement>(Json, cancellationToken); }
            catch (JsonException) { return Refused(store, batch.BatchId, DeliveryAttemptKind.InvalidAcknowledgement, status); }
            if (acknowledgement is null || acknowledgement.BatchId != batch.BatchId
                || acknowledgement.Accepted < 0 || acknowledgement.Duplicate < 0 || acknowledgement.Rejected < 0
                || (long)acknowledgement.Accepted + acknowledgement.Duplicate + acknowledgement.Rejected != batch.Observations.Count)
                return Refused(store, batch.BatchId, DeliveryAttemptKind.InvalidAcknowledgement, status);
            if (acknowledgement.Rejected != 0)
                return Refused(store, batch.BatchId, DeliveryAttemptKind.Rejected, status);
            store.AcknowledgeDelivery(batch.BatchId, timeProvider.GetUtcNow());
            try { AnswersVersion?.Invoke(acknowledgement.OutboundAnswersVersion); } catch { }
            try { MutesVersion?.Invoke(acknowledgement.NotificationMutesVersion); } catch { }
            return new(DeliveryAttemptKind.Acknowledged);
        }
    }

    /// A refusal of the batch's contents, counted against the batch.
    ///
    /// Separated from the transport failures above it because only these say
    /// anything about the batch. Retrying an identical payload against the
    /// same answer is what left one batch claimed for three hours while the
    /// queue behind it overflowed.
    private static DeliveryAttempt Refused(ObservationStore store, Guid batchId, DeliveryAttemptKind kind, int status)
    {
        var narrowed = false;
        try { narrowed = store.RecordDeliveryBatchRejection(batchId) == DeliveryRefusal.Split; }
        // The attempt's own outcome is what the caller acts on. Failing to
        // write the count must not turn a refusal into an exception that the
        // controller reports as a transport problem.
        catch (Exception) { }
        return new(kind, StatusCode: status, Narrowed: narrowed);
    }

    private async Task<AgentCapabilityOutcome> NegotiateAsync(AgentCredential credential, CancellationToken cancellationToken)
    {
        var hub = credential.HubUrl.AbsoluteUri.TrimEnd('/');
        var now = timeProvider.GetUtcNow();
        lock (capabilityGate)
        {
            if (!string.Equals(capabilityHub, hub, StringComparison.Ordinal))
            {
                capabilityHub = hub;
                capabilities = null;
                capabilityCheckedAt = null;
                capabilityFailures = 0;
                capabilityStatus = new("not-checked");
            }
            if (capabilityCheckedAt is { } checkedAt)
            {
                var refresh = capabilityStatus.State == "unavailable" ? CapabilityFailureRetry(capabilityFailures)
                    : capabilities is null || capabilityStatus.State == "incompatible" ? CapabilityRetry
                    : CapabilitySuccessRefresh;
                if (now - checkedAt < refresh) return AgentCapabilityNegotiation.Decide(capabilities);
            }
            // Record the attempt before awaiting so concurrent callers cannot
            // turn a temporary outage into a request storm.
            capabilityCheckedAt = now;
        }

        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(hub + "/api/agent/capabilities"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential.Token);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        try
        {
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            var statusCode = (int)response.StatusCode;
            if (response.StatusCode != HttpStatusCode.OK)
            {
                SetCapabilities(null, new("unavailable", now, statusCode, Failure: $"http-{statusCode}"));
                return AgentCapabilityNegotiation.Decide(null);
            }
            AgentHubCapabilities? decoded;
            try { decoded = await response.Content.ReadFromJsonAsync<AgentHubCapabilities>(Json, cancellationToken); }
            catch (JsonException)
            {
                SetCapabilities(null, new("unavailable", now, statusCode, Failure: "invalid-response"));
                return AgentCapabilityNegotiation.Decide(null);
            }
            if (decoded is null)
            {
                SetCapabilities(null, new("unavailable", now, statusCode, Failure: "empty-response"));
                return AgentCapabilityNegotiation.Decide(null);
            }
            var outcome = AgentCapabilityNegotiation.Decide(decoded);
            SetCapabilities(decoded, new(outcome.Kind == AgentCapabilityOutcomeKind.Incompatible ? "incompatible" : "agreed",
                now, statusCode, outcome.SchemaVersion, outcome.BatchSize, outcome.IncludeRemoteHostname,
                outcome.Kind == AgentCapabilityOutcomeKind.Incompatible ? "no-common-schema" : null,
                outcome.IncludeDecoyProbes));
            return outcome;
        }
        catch (HttpRequestException)
        {
            SetCapabilities(null, new("unavailable", now, Failure: "request-failed"));
            return AgentCapabilityNegotiation.Decide(null);
        }
        catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            SetCapabilities(null, new("unavailable", now, Failure: "request-timeout"));
            return AgentCapabilityNegotiation.Decide(null);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            SetCapabilities(null, new("unavailable", now, Failure: "request-failed"));
            return AgentCapabilityNegotiation.Decide(null);
        }
    }

    private void SetCapabilities(AgentHubCapabilities? value, DeliveryCapabilityStatus status)
    {
        lock (capabilityGate)
        {
            capabilities = value;
            capabilityStatus = status;
            capabilityFailures = status.State == "unavailable" ? capabilityFailures + 1 : 0;
        }
    }

    private static TimeSpan? ParseRetryAfter(HttpResponseMessage response)
    {
        if (response.Headers.RetryAfter?.Delta is { } delta) return delta;
        if (response.Headers.RetryAfter?.Date is { } date) return date - DateTimeOffset.UtcNow is { } value && value > TimeSpan.Zero ? value : TimeSpan.Zero;
        return null;
    }
    private static string Timestamp(DateTimeOffset value) => value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");

    private sealed record DeliveryEnvelope(int SchemaVersion, Guid BatchId, string SentAt, DeliveryMetadata Agent,
        IReadOnlyList<DeliveryPayload> Observations,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<InboundProbePayload>? InboundProbes = null);
    private sealed record InboundProbePayload(string WindowStart, int WindowSeconds, string LocalAddress, string SourceAddress,
        string NetworkProtocol, int DistinctPorts, int Packets, IReadOnlyList<int> SamplePorts);
    private sealed record DeliveryPayload(Guid ObservationId, string NetworkProtocol, string LocalAddress, int LocalPort,
        string RemoteAddress, int RemotePort, [property: JsonPropertyName("processID")] int ProcessId, string ProcessName,
        [property: JsonPropertyName("bundleID")] string? BundleId, string FirstObservedAt, string LastObservedAt,
        string? BytesIn, string? BytesOut, string Collector, string Confidence,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? RemoteHostname);
    private sealed record AgentIngestAcknowledgement(Guid BatchId, int Accepted, int Duplicate, int Rejected, bool Replayed,
        int? OutboundAnswersVersion = null, long? NotificationMutesVersion = null);
}
