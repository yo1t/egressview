using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace EgressView.Agent.Core;

/// What the sharing of mutes remembers between runs, beside the database.
/// <param name="Enabled">"Keep these the same on the Hub". Off by default.</param>
/// <param name="HubMayHold">Something may have reached the Hub.</param>
/// <param name="OffOwed">Turned off, and the Hub has not been told yet. Kept
/// when it is turned on again: the Hub is first told to forget.</param>
/// <param name="HubSharing">The Hub knows that sharing is on.</param>
/// <param name="LastRequestNumber">Saved before a request is sent, so that one
/// given up on cannot be taken for a later one.</param>
/// <param name="HubVersion">What the last delivery reply said; it changes when
/// a mute changes on the Hub.</param>
public sealed record NotificationMuteSharingState(bool Enabled = false, bool HubMayHold = false, bool OffOwed = false, bool HubSharing = false,
    long LastRequestNumber = 0, long? HubVersion = null, string Status = "off", DateTimeOffset? StatusAt = null, int? StatusCode = null)
{
    public const string FileName = "notification-mute-sharing.json";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    public static NotificationMuteSharingState Read(string dataDirectory)
    {
        try { return JsonSerializer.Deserialize<NotificationMuteSharingState>(File.ReadAllText(Path.Combine(dataDirectory, FileName)), Json) ?? new(); }
        catch (Exception exception) when (exception is IOException or JsonException or UnauthorizedAccessException) { return new(); }
    }

    public void Write(string dataDirectory)
    {
        Directory.CreateDirectory(dataDirectory);
        var path = Path.Combine(dataDirectory, FileName);
        File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(this, Json));
        File.Move(path + ".tmp", path, overwrite: true);
    }

    /// For the window: how it stands, and nothing it has no use for.
    public object View => new { enabled = Enabled, state = Status, at = StatusAt, statusCode = StatusCode, version = HubVersion };
}

/// <param name="Answer">Null when the Hub gave none; the status says why.</param>
public sealed record NotificationMuteExchange(string Status, SharedMuteAnswer? Answer = null, DateTimeOffset? ReceivedAt = null);

/// Carries mutes between the window and the Hub (P3-216 C2-S), in the service,
/// which holds the Agent's token. One request at a time, each with a number
/// that only grows. Only while the person has it turned on, only to a Hub
/// whose capabilities say <c>notificationMutes: true</c>, and only over HTTPS.
public sealed class NotificationMuteSharer(string dataDirectory, Func<AgentCredential?> credential, HttpClient http, TimeProvider? clock = null)
{
    public const int MaximumChanges = 100;
    private const long NumberLimit = 1L << 52;
    private const int AnswerLimit = 2 * 1024 * 1024;
    /// The window is waiting for this on the pipe.
    private static readonly TimeSpan ExchangeTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan CapabilityKeptFor = TimeSpan.FromHours(1);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly SemaphoreSlim running = new(1, 1);
    private readonly object gate = new();
    private readonly TimeProvider time = clock ?? TimeProvider.System;
    private NotificationMuteSharingState state = NotificationMuteSharingState.Read(dataDirectory);
    private (Uri Hub, DateTimeOffset At, int Maximum)? capable;

    /// No redirects, no cookies, and the Agent's own User-Agent, as for delivery.
    public static HttpClient CreateClient()
    {
        var http = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false }) { Timeout = TimeSpan.FromSeconds(30) };
        AgentEnrollmentClient.EnsureUserAgent(http);
        return http;
    }

    public NotificationMuteSharingState State { get { lock (gate) return state; } }

    /// False when it could not be written down.
    private bool Update(Func<NotificationMuteSharingState, NotificationMuteSharingState> change)
    {
        lock (gate)
        {
            var next = change(state);
            if (next == state) return true;
            state = next;
            try { state.Write(dataDirectory); return true; }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { return false; }
        }
    }

    private void Report(string status, int? code = null) =>
        Update(value => value with { Status = status, StatusCode = code, StatusAt = time.GetUtcNow() });

    public void SetEnabled(bool enabled) => Update(value => value.Enabled == enabled ? value : value with
    {
        Enabled = enabled,
        OffOwed = value.OffOwed || (!enabled && value.HubMayHold),
        Status = enabled ? "waiting" : value.OffOwed || value.HubMayHold ? "removing" : "off",
        StatusCode = null,
    });

    /// From each delivery reply; null from a Hub that does not share mutes.
    public void NoteHubVersion(long? version) => Update(value => value with { HubVersion = version });

    /// Tells a Hub that may still hold something to delete it. Tried again
    /// until the Hub has taken it.
    public async Task RunAsync(CancellationToken cancellationToken)
    {
        await running.WaitAsync(cancellationToken);
        try { if (State.OffOwed && Reachable() is { } hub) await SendOffAsync(hub, cancellationToken); }
        finally { running.Release(); }
    }

    /// Sends the window's changes and brings back everything the Hub holds.
    public async Task<NotificationMuteExchange> ExchangeAsync(IReadOnlyList<SharedMuteChange> changes, CancellationToken cancellationToken)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(ExchangeTimeout);
        try
        {
            await running.WaitAsync(limit.Token);
            try { return await ExchangeOnceAsync(changes, limit.Token); }
            finally { running.Release(); }
        }
        catch (Exception exception) when (exception is OperationCanceledException or HttpRequestException or IOException or JsonException
            or KeyNotFoundException or InvalidOperationException or FormatException)
        {
            if (cancellationToken.IsCancellationRequested) throw;
            if (State.Enabled) Report("failed");
            return new("failed");
        }
    }

    private async Task<NotificationMuteExchange> ExchangeOnceAsync(IReadOnlyList<SharedMuteChange> changes, CancellationToken cancellationToken)
    {
        if (!State.Enabled) return new("off");
        if (Reachable() is not { } hub) return new(State.Status);
        if (State.OffOwed && !await SendOffAsync(hub, cancellationToken)) return new(State.Status);
        if (await MaximumAsync(hub, cancellationToken) is not { } maximum) return new(State.Status);
        SharedMuteAnswer? answer;
        if (changes.Count == 0 && State.HubSharing)
        {
            using var request = Request(HttpMethod.Get, hub, "/api/agent/notification-mutes");
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            if (!Accepted(response)) return new(State.Status);
            answer = await ReadAsync(response, cancellationToken);
        }
        else answer = await PutAsync(hub, true, [.. changes.Take(maximum)], cancellationToken);
        if (answer is null) return new(State.Status);
        var now = time.GetUtcNow();
        Update(value => value with { HubSharing = answer.Sharing, HubVersion = answer.Version });
        if (State.Enabled) Report("synced");
        return new("synced", answer, now);
    }

    private AgentCredential? Reachable()
    {
        if (credential() is not { } enrolled) { Report(State.Enabled ? "not-enrolled" : "off"); return null; }
        if (OutboundCandidateHubClient.IsAllowed(enrolled.HubUrl)) return enrolled;
        Report("insecure-url");
        return null;
    }

    private async Task<int?> MaximumAsync(AgentCredential hub, CancellationToken cancellationToken)
    {
        var now = time.GetUtcNow();
        if (capable is { } known && known.Hub == hub.HubUrl && now - known.At < CapabilityKeptFor && now >= known.At) return known.Maximum;
        capable = null;
        using var request = Request(HttpMethod.Get, hub, "/api/agent/capabilities");
        using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        if (!Accepted(response)) return null;
        using var document = JsonDocument.Parse(await TextAsync(response, cancellationToken));
        if (!document.RootElement.TryGetProperty("notificationMutes", out var takes) || takes.ValueKind != JsonValueKind.True) { Report("hub-too-old"); return null; }
        var maximum = document.RootElement.TryGetProperty("maxNotificationMuteChanges", out var most) && most.TryGetInt32(out var count) && count > 0
            ? Math.Min(count, MaximumChanges) : MaximumChanges;
        capable = (hub.HubUrl, now, maximum);
        return maximum;
    }

    private async Task<bool> SendOffAsync(AgentCredential hub, CancellationToken cancellationToken)
    {
        try { if (await PutAsync(hub, false, [], cancellationToken) is null && State.Status != "hub-too-old") return false; }
        catch (Exception exception) when (exception is HttpRequestException or IOException or JsonException or KeyNotFoundException or InvalidOperationException
            or OperationCanceledException && !cancellationToken.IsCancellationRequested)
        {
            Report("failed");
            return false;
        }
        Update(value => value with { OffOwed = false, HubMayHold = false, HubSharing = false });
        Report(State.Enabled ? "waiting" : "removed");
        return true;
    }

    /// Null when it was not taken; the status says why.
    private async Task<SharedMuteAnswer?> PutAsync(AgentCredential hub, bool sharing, IReadOnlyList<SharedMuteChange> changes, CancellationToken cancellationToken)
    {
        // Twice more when the Hub says it has seen a later number: this PC
        // lost its own, and its clock was behind.
        for (var attempt = 0; attempt < 3; attempt++)
        {
            var now = time.GetUtcNow();
            var number = SharedMuteRules.NextRequestNumber(State.LastRequestNumber, now);
            if (!Update(value => value with { LastRequestNumber = number, HubMayHold = value.HubMayHold || sharing })) break;
            using var request = Request(HttpMethod.Put, hub, "/api/agent/notification-mutes");
            request.Content = new StringContent(JsonSerializer.Serialize(Payload(number, sharing, now, changes), Json), Encoding.UTF8, "application/json");
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            if (response.StatusCode == HttpStatusCode.Conflict && await LaterNumberAsync(response, cancellationToken) is { } later)
            {
                Update(value => value with { LastRequestNumber = Math.Max(value.LastRequestNumber, later) });
                continue;
            }
            return Accepted(response) ? await ReadAsync(response, cancellationToken) : null;
        }
        Report("failed");
        return null;
    }

    /// As the shared samples write it.
    public static object Payload(long number, bool sharing, DateTimeOffset now, IReadOnlyList<SharedMuteChange> changes) => new
    {
        schemaVersion = 1, requestNumber = number, sharing, sentAt = Stamp(now),
        changes = changes.Select(change => new
        {
            changeId = change.ChangeId, subject = change.Subject, state = change.State, changedAt = Stamp(change.ChangedAt),
            expiresAt = change.ExpiresAt is { } end ? Stamp(end) : null, baseRevision = change.BaseRevision,
        }).ToArray(),
    };

    public static SharedMuteAnswer? Parse(string json) =>
        JsonSerializer.Deserialize<SharedMuteAnswer>(json, Json) is { Entries: not null } answer
            && answer.Entries.All(entry => entry is { Subject: not null, ChangeId: not null, State: not null, Origin: not null }) ? answer : null;

    private async Task<SharedMuteAnswer> ReadAsync(HttpResponseMessage response, CancellationToken cancellationToken) =>
        Parse(await TextAsync(response, cancellationToken)) ?? throw new JsonException("The Hub's answer about mutes cannot be read.");

    private static async Task<long?> LaterNumberAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        using var document = JsonDocument.Parse(await TextAsync(response, cancellationToken));
        return document.RootElement.TryGetProperty("stale", out var stale) && stale.ValueKind == JsonValueKind.True
            && document.RootElement.TryGetProperty("lastRequestNumber", out var last) && last.TryGetInt64(out var number) && number is > 0 and < NumberLimit ? number : null;
    }

    private bool Accepted(HttpResponseMessage response)
    {
        if (response.StatusCode == HttpStatusCode.OK) return true;
        if (response.StatusCode == HttpStatusCode.NotFound) { capable = null; Report("hub-too-old", 404); }
        else Report("failed", (int)response.StatusCode);
        return false;
    }

    private static async Task<string> TextAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        await response.Content.LoadIntoBufferAsync(AnswerLimit, cancellationToken);
        return await response.Content.ReadAsStringAsync(cancellationToken);
    }

    private static HttpRequestMessage Request(HttpMethod method, AgentCredential hub, string path)
    {
        var request = new HttpRequestMessage(method, new Uri(hub.HubUrl.ToString().TrimEnd('/') + path));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", hub.Token);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        return request;
    }

    private static string Stamp(DateTimeOffset value) => value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
}
