using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace EgressView.Agent.Core;

// Sign-in to AWS through IAM Identity Center, for Amazon Bedrock. The same
// design as the Mac Agent's AgentAWSSSO (#997):
//
// AWS recommends short-term credentials over long-term IAM access keys or
// long-term Bedrock API keys. The person signs in once in their browser
// (device authorization), the Agent keeps only the Identity Center
// registration and token -- encrypted for this Windows user -- and every
// Bedrock call uses role credentials that expire within hours and live only in
// memory. Signing out deletes the stored sign-in; revoking the session in
// Identity Center stops the Agent without touching this PC.

/// What went wrong with an AWS sign-in or a Bedrock call, as a kind; the words
/// are chosen where the language is known. `Reason` is AWS's own message,
/// already scrubbed of ARNs and account ids, or empty.
public enum AwsFailureKind
{
    InvalidStartUrl, InvalidRegion, IdentityCenterNotFound, InvalidModel, InvalidResponse, ResponseTooLarge,
    SignInRequired, SignInExpired, SignInDenied, SignInTimedOut,
    CredentialsExpired, RoleDenied, AccessDenied, ModelNotEnabled, Rejected, Throttled, OutputLimitReached, Empty, HttpStatus, Timeout,
}

public sealed class AwsException(AwsFailureKind kind, string reason = "", int? statusCode = null, int? tokens = null)
    : Exception($"AWS request failed: {kind}")
{
    public AwsFailureKind Kind { get; } = kind;
    public string Reason { get; } = reason;
    public int? StatusCode { get; } = statusCode;
    /// The output budget the model used up, for OutputLimitReached.
    public int? Tokens { get; } = tokens;
}

public static class AwsRegion
{
    /// Regions offered in pickers, so nobody has to type one. Others can still
    /// be used: the pickers keep whatever value is already set.
    public static readonly IReadOnlyList<string> Common =
    [
        "us-east-1", "us-east-2", "us-west-2", "ca-central-1", "sa-east-1",
        "eu-west-1", "eu-west-2", "eu-west-3", "eu-central-1", "eu-north-1",
        "ap-northeast-1", "ap-northeast-2", "ap-northeast-3",
        "ap-southeast-1", "ap-southeast-2", "ap-south-1",
    ];

    /// us-east-1, ap-northeast-1, us-gov-west-1, eu-central-2, …
    public static bool IsValid(string? region) =>
        region is not null && Regex.IsMatch(region, "^[a-z]{2}(-gov|-iso[a-z]*)?-[a-z]+-[0-9]{1,2}$");
}

public sealed record AwsSsoConfiguration
{
    public string StartUrl { get; }
    public string Region { get; }

    [JsonConstructor]
    public AwsSsoConfiguration(string startUrl, string region)
    {
        var normalized = NormalizedStartUrl(startUrl);
        if (normalized.Length > 512 || !Uri.TryCreate(normalized, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps
            || uri.Host.Length == 0 || uri.UserInfo.Length > 0 || uri.Query.Length > 0 || uri.Fragment.Length > 0)
            throw new AwsException(AwsFailureKind.InvalidStartUrl);
        var cleanRegion = region?.Trim() ?? "";
        if (!AwsRegion.IsValid(cleanRegion)) throw new AwsException(AwsFailureKind.InvalidRegion);
        // A portal URL that names its Region only works in that Region.
        if (RegionOfStartUrl(normalized) is { } named && named != cleanRegion)
            throw new AwsException(AwsFailureKind.IdentityCenterNotFound);
        StartUrl = normalized;
        Region = cleanRegion;
    }

    /// Accepts what people actually paste or remember: the full URL, the URL
    /// without https:// or /start, or only the "d-xxxxxxxxxx" or alias part,
    /// which becomes https://<it>.awsapps.com/start. Copied from the browser it
    /// is often ".../start/#/": the fragment and query are the portal's own page
    /// state and are dropped, never sent.
    /// The Region a portal URL names, or null. An organization instance's URL
    /// is https://ssoins-<id>.portal.<region>.app.aws/, so its Identity Center
    /// Region is known; a d-xxxxxxxxxx.awsapps.com URL names none.
    public static string? RegionOfStartUrl(string? input)
    {
        if (!Uri.TryCreate(NormalizedStartUrl(input), UriKind.Absolute, out var uri)) return null;
        var match = Regex.Match(uri.Host, @"^[a-z0-9-]+\.portal\.([a-z0-9-]+)\.app\.aws$", RegexOptions.CultureInvariant);
        return match.Success && AwsRegion.IsValid(match.Groups[1].Value) ? match.Groups[1].Value : null;
    }

    public static string NormalizedStartUrl(string? input)
    {
        var text = (input ?? "").Trim();
        if (text.Length == 0) return text;
        if (!text.Contains("://", StringComparison.Ordinal))
            text = text.Contains('.') ? "https://" + text : $"https://{text}.awsapps.com/start";
        if (!Uri.TryCreate(text, UriKind.Absolute, out var uri)) return text;
        var path = uri.AbsolutePath;
        if (path.Length > 1 && path.EndsWith('/')) path = path[..^1];
        if (uri.Host.EndsWith(".awsapps.com", StringComparison.OrdinalIgnoreCase) && path is "" or "/") path = "/start";
        var authority = uri.IsDefaultPort ? uri.Host : $"{uri.Host}:{uri.Port}";
        var user = uri.UserInfo.Length > 0 ? uri.UserInfo + "@" : "";
        return $"{uri.Scheme}://{user}{authority.ToLowerInvariant()}{path}";
    }
}

public sealed record AwsSsoRegistration(string ClientId, string ClientSecret, DateTimeOffset ExpiresAt);
public sealed record AwsSsoDeviceAuthorization(string DeviceCode, string UserCode, Uri VerificationUri,
    Uri? VerificationUriComplete, DateTimeOffset ExpiresAt, TimeSpan Interval);
public sealed record AwsSsoToken(string AccessToken, DateTimeOffset ExpiresAt, string? RefreshToken);
public sealed record AwsAccount(string AccountId, string AccountName);

/// HTTPS to AWS, nothing else: no cookies, no redirects, a size cap and a
/// deadline on every request.
public sealed class AwsHttp : IDisposable
{
    public const int MaximumResponseBytes = 2 * 1_048_576;
    private readonly HttpClient http;
    private readonly TimeSpan deadline;

    public AwsHttp(HttpMessageHandler? handler = null, TimeSpan? deadline = null)
    {
        http = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
        { Timeout = Timeout.InfiniteTimeSpan };
        this.deadline = deadline ?? TimeSpan.FromSeconds(30);
    }

    public async Task<(HttpStatusCode Status, byte[] Body, HttpResponseMessage Response)> SendAsync(
        HttpRequestMessage request, CancellationToken cancellationToken)
    {
        using var timer = new CancellationTokenSource(deadline);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timer.Token);
        try
        {
            var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linked.Token);
            if (response.Content.Headers.ContentLength > MaximumResponseBytes) { response.Dispose(); throw new AwsException(AwsFailureKind.ResponseTooLarge); }
            await using var stream = await response.Content.ReadAsStreamAsync(linked.Token);
            using var output = new MemoryStream();
            var buffer = new byte[16_384];
            while (true)
            {
                var read = await stream.ReadAsync(buffer, linked.Token);
                if (read == 0) break;
                if (output.Length + read > MaximumResponseBytes) { response.Dispose(); throw new AwsException(AwsFailureKind.ResponseTooLarge); }
                output.Write(buffer, 0, read);
            }
            return (response.StatusCode, output.ToArray(), response);
        }
        catch (OperationCanceledException) when (timer.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
        {
            throw new AwsException(AwsFailureKind.Timeout);
        }
    }

    public void Dispose() => http.Dispose();
}

/// The IAM Identity Center OIDC and portal calls, nothing else.
public sealed class AwsSsoClient(AwsHttp http, Func<DateTimeOffset>? now = null, Func<TimeSpan, CancellationToken, Task>? delay = null)
{
    public const string ClientName = "EgressView Agent";
    private readonly Func<DateTimeOffset> now = now ?? (() => DateTimeOffset.UtcNow);
    private readonly Func<TimeSpan, CancellationToken, Task> delay = delay ?? Task.Delay;

    public async Task<AwsSsoRegistration> RegisterClientAsync(string region, CancellationToken cancellationToken)
    {
        using var reply = await SignInStepAsync(region, "/client/register", new
        {
            clientName = ClientName, clientType = "public", scopes = new[] { "sso:account:access" },
            grantTypes = new[] { "urn:ietf:params:oauth:grant-type:device_code", "refresh_token" },
        }, cancellationToken);
        var root = reply.RootElement;
        return new AwsSsoRegistration(Text(root, "clientId"), Text(root, "clientSecret"),
            DateTimeOffset.FromUnixTimeSeconds((long)Number(root, "clientSecretExpiresAt")));
    }

    public async Task<AwsSsoDeviceAuthorization> StartDeviceAuthorizationAsync(AwsSsoConfiguration configuration,
        AwsSsoRegistration registration, CancellationToken cancellationToken)
    {
        using var reply = await SignInStepAsync(configuration.Region, "/device_authorization", new
        {
            clientId = registration.ClientId, clientSecret = registration.ClientSecret, startUrl = configuration.StartUrl,
        }, cancellationToken);
        var root = reply.RootElement;
        // Only ever hand an https URL to the browser.
        if (!Uri.TryCreate(Text(root, "verificationUri"), UriKind.Absolute, out var verification) || verification.Scheme != Uri.UriSchemeHttps)
            throw new AwsException(AwsFailureKind.InvalidResponse);
        Uri? complete = root.TryGetProperty("verificationUriComplete", out var value) && value.ValueKind == JsonValueKind.String
            && Uri.TryCreate(value.GetString(), UriKind.Absolute, out var parsed) && parsed.Scheme == Uri.UriSchemeHttps ? parsed : null;
        var interval = root.TryGetProperty("interval", out var seconds) && seconds.ValueKind == JsonValueKind.Number ? seconds.GetDouble() : 5;
        return new AwsSsoDeviceAuthorization(Text(root, "deviceCode"), Text(root, "userCode"), verification, complete,
            now().AddSeconds(Number(root, "expiresIn")), TimeSpan.FromSeconds(Math.Max(1, interval)));
    }

    /// Waits for the person to approve the code in their browser.
    public async Task<AwsSsoToken> WaitForTokenAsync(string region, AwsSsoRegistration registration,
        AwsSsoDeviceAuthorization authorization, CancellationToken cancellationToken)
    {
        var interval = authorization.Interval;
        while (now() < authorization.ExpiresAt)
        {
            await delay(interval, cancellationToken);
            try
            {
                return await CreateTokenAsync(region, registration, new Dictionary<string, string>
                {
                    ["grantType"] = "urn:ietf:params:oauth:grant-type:device_code", ["deviceCode"] = authorization.DeviceCode,
                }, cancellationToken);
            }
            catch (OidcException error)
            {
                switch (error.Code)
                {
                    case "authorization_pending": continue;
                    case "slow_down": interval += TimeSpan.FromSeconds(5); continue;
                    case "expired_token": throw new AwsException(AwsFailureKind.SignInExpired);
                    case "access_denied": throw new AwsException(AwsFailureKind.SignInDenied);
                    default: throw new AwsException(AwsFailureKind.HttpStatus, "", 400);
                }
            }
        }
        throw new AwsException(AwsFailureKind.SignInTimedOut);
    }

    public async Task<AwsSsoToken> RefreshAsync(string region, AwsSsoRegistration registration, string refreshToken, CancellationToken cancellationToken)
    {
        try
        {
            return await CreateTokenAsync(region, registration, new Dictionary<string, string>
            { ["grantType"] = "refresh_token", ["refreshToken"] = refreshToken }, cancellationToken);
        }
        // invalid_grant: revoked, expired or reused refresh token.
        catch (OidcException) { throw new AwsException(AwsFailureKind.SignInRequired); }
    }

    public async Task<IReadOnlyList<AwsAccount>> ListAccountsAsync(string region, string accessToken, CancellationToken cancellationToken)
    {
        var accounts = new List<AwsAccount>();
        string? next = null;
        for (var page = 0; page < 10; page++)
        {
            var query = "max_result=100" + (next is null ? "" : "&next_token=" + Uri.EscapeDataString(next));
            using var reply = await PortalAsync(region, "/assignment/accounts", query, accessToken, cancellationToken);
            if (reply.RootElement.TryGetProperty("accountList", out var list) && list.ValueKind == JsonValueKind.Array)
                foreach (var item in list.EnumerateArray())
                {
                    var id = Text(item, "accountId");
                    var name = item.TryGetProperty("accountName", out var n) && n.GetString() is { Length: > 0 } s ? s : id;
                    accounts.Add(new AwsAccount(id, name));
                }
            var token = NextToken(reply.RootElement);
            if (token is null || token == next) break;
            next = token;
        }
        return [.. accounts.OrderBy(account => account.AccountName, StringComparer.CurrentCultureIgnoreCase)];
    }

    public async Task<IReadOnlyList<string>> ListRolesAsync(string region, string accessToken, string accountId, CancellationToken cancellationToken)
    {
        var roles = new List<string>();
        string? next = null;
        for (var page = 0; page < 10; page++)
        {
            var query = $"account_id={Uri.EscapeDataString(accountId)}&max_result=100" + (next is null ? "" : "&next_token=" + Uri.EscapeDataString(next));
            using var reply = await PortalAsync(region, "/assignment/roles", query, accessToken, cancellationToken);
            if (reply.RootElement.TryGetProperty("roleList", out var list) && list.ValueKind == JsonValueKind.Array)
                roles.AddRange(list.EnumerateArray().Select(item => Text(item, "roleName")));
            var token = NextToken(reply.RootElement);
            if (token is null || token == next) break;
            next = token;
        }
        return [.. roles.Order(StringComparer.Ordinal)];
    }

    public async Task<AwsCredentials> RoleCredentialsAsync(string region, string accessToken, string accountId, string roleName,
        CancellationToken cancellationToken)
    {
        using var reply = await PortalAsync(region, "/federation/credentials",
            $"role_name={Uri.EscapeDataString(roleName)}&account_id={Uri.EscapeDataString(accountId)}", accessToken, cancellationToken);
        if (!reply.RootElement.TryGetProperty("roleCredentials", out var value)) throw new AwsException(AwsFailureKind.InvalidResponse);
        return new AwsCredentials(Text(value, "accessKeyId"), Text(value, "secretAccessKey"),
            value.TryGetProperty("sessionToken", out var token) ? token.GetString() : null,
            // GetRoleCredentials reports milliseconds since the epoch.
            DateTimeOffset.FromUnixTimeMilliseconds((long)Number(value, "expiration")));
    }

    private sealed class OidcException(string code) : Exception(code) { public string Code { get; } = code; }

    private async Task<AwsSsoToken> CreateTokenAsync(string region, AwsSsoRegistration registration,
        Dictionary<string, string> grant, CancellationToken cancellationToken)
    {
        grant["clientId"] = registration.ClientId;
        grant["clientSecret"] = registration.ClientSecret;
        using var reply = await PostAsync(region, "/token", grant, cancellationToken);
        var root = reply.RootElement;
        return new AwsSsoToken(Text(root, "accessToken"), now().AddSeconds(Number(root, "expiresIn")),
            root.TryGetProperty("refreshToken", out var refresh) ? refresh.GetString() : null);
    }

    /// Registering and starting a sign-in. AWS answers invalid_request when the
    /// portal URL has no Identity Center instance in that Region (usually the
    /// Region is the wrong one), and that is said as such, not as an
    /// unreadable answer.
    private async Task<JsonDocument> SignInStepAsync(string region, string path, object body, CancellationToken cancellationToken)
    {
        try { return await PostAsync(region, path, body, cancellationToken); }
        catch (OidcException error) when (error.Code == "invalid_request") { throw new AwsException(AwsFailureKind.IdentityCenterNotFound); }
        catch (OidcException) { throw new AwsException(AwsFailureKind.HttpStatus, "", 400); }
    }

    private async Task<JsonDocument> PostAsync(string region, string path, object body, CancellationToken cancellationToken)
    {
        if (!AwsRegion.IsValid(region)) throw new AwsException(AwsFailureKind.InvalidRegion);
        using var request = new HttpRequestMessage(HttpMethod.Post, $"https://oidc.{region}.amazonaws.com{path}")
        { Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json") };
        var (status, data, response) = await http.SendAsync(request, cancellationToken);
        response.Dispose();
        if ((int)status is >= 200 and < 300) return Parse(data);
        if (status is HttpStatusCode.BadRequest or HttpStatusCode.Unauthorized)
        {
            try
            {
                using var error = JsonDocument.Parse(data);
                if (error.RootElement.TryGetProperty("error", out var code) && code.GetString() is { Length: > 0 } text) throw new OidcException(text);
            }
            catch (JsonException) { }
        }
        throw new AwsException(AwsFailureKind.HttpStatus, "", (int)status);
    }

    private async Task<JsonDocument> PortalAsync(string region, string path, string query, string accessToken, CancellationToken cancellationToken)
    {
        if (!AwsRegion.IsValid(region)) throw new AwsException(AwsFailureKind.InvalidRegion);
        using var request = new HttpRequestMessage(HttpMethod.Get, $"https://portal.sso.{region}.amazonaws.com{path}?{query}");
        request.Headers.TryAddWithoutValidation("x-amz-sso_bearer_token", accessToken);
        var (status, data, response) = await http.SendAsync(request, cancellationToken);
        response.Dispose();
        return (int)status switch
        {
            >= 200 and < 300 => Parse(data),
            401 => throw new AwsException(AwsFailureKind.SignInRequired),
            403 => throw new AwsException(AwsFailureKind.RoleDenied),
            _ => throw new AwsException(AwsFailureKind.HttpStatus, "", (int)status),
        };
    }

    private static JsonDocument Parse(byte[] data)
    {
        try { return JsonDocument.Parse(data); }
        catch (JsonException) { throw new AwsException(AwsFailureKind.InvalidResponse); }
    }

    private static string? NextToken(JsonElement root) =>
        root.TryGetProperty("nextToken", out var token) && token.GetString() is { Length: > 0 } text ? text : null;

    internal static string Text(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String && value.GetString() is { Length: > 0 } text
            ? text : throw new AwsException(AwsFailureKind.InvalidResponse);

    internal static double Number(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number
            ? value.GetDouble() : throw new AwsException(AwsFailureKind.InvalidResponse);
}

/// Where the one stored sign-in lives. On Windows it is a file encrypted with
/// DPAPI for this Windows user (the UI provides it); tests use memory.
public interface IAwsSignInStore
{
    string? Load();
    void Save(string value);
    void Delete();
}

/// What is kept for one sign-in: the client registration and the Identity
/// Center token. No AWS access key, no role credentials.
public sealed record AwsSsoStoredSession(AwsSsoConfiguration Configuration, AwsSsoRegistration Registration, AwsSsoToken Token);

/// One Identity Center sign-in and the role credentials derived from it.
public sealed class AwsSsoSession(AwsSsoClient client, IAwsSignInStore store, Func<DateTimeOffset>? now = null)
{
    private readonly Func<DateTimeOffset> now = now ?? (() => DateTimeOffset.UtcNow);
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly Dictionary<string, AwsCredentials> cachedCredentials = new(StringComparer.Ordinal);
    private AwsSsoStoredSession? stored;
    private bool loaded;
    private (AwsSsoConfiguration Configuration, AwsSsoRegistration Registration, AwsSsoDeviceAuthorization Authorization)? pending;

    /// The configuration of the stored sign-in, if there is one.
    public AwsSsoConfiguration? SignedInConfiguration => Load()?.Configuration;

    /// Step 1: show this code and open the URL in the browser.
    public async Task<AwsSsoDeviceAuthorization> BeginSignInAsync(AwsSsoConfiguration configuration, CancellationToken cancellationToken)
    {
        var existing = Load();
        var registration = existing is not null && existing.Configuration.Region == configuration.Region
            && existing.Registration.ExpiresAt - now() > TimeSpan.FromHours(1)
            ? existing.Registration
            : await client.RegisterClientAsync(configuration.Region, cancellationToken);
        var authorization = await client.StartDeviceAuthorizationAsync(configuration, registration, cancellationToken);
        pending = (configuration, registration, authorization);
        return authorization;
    }

    /// Step 2: waits for the approval, then keeps the token.
    public async Task CompleteSignInAsync(CancellationToken cancellationToken)
    {
        if (pending is not { } started) throw new AwsException(AwsFailureKind.SignInRequired);
        try
        {
            var token = await client.WaitForTokenAsync(started.Configuration.Region, started.Registration, started.Authorization, cancellationToken);
            Save(new AwsSsoStoredSession(started.Configuration, started.Registration, token));
            lock (cachedCredentials) cachedCredentials.Clear();
        }
        finally { pending = null; }
    }

    public async Task<IReadOnlyList<AwsAccount>> AccountsAsync(CancellationToken cancellationToken)
    {
        var (session, token) = await ValidTokenAsync(cancellationToken);
        return await client.ListAccountsAsync(session.Configuration.Region, token, cancellationToken);
    }

    public async Task<IReadOnlyList<string>> RolesAsync(string accountId, CancellationToken cancellationToken)
    {
        var (session, token) = await ValidTokenAsync(cancellationToken);
        return await client.ListRolesAsync(session.Configuration.Region, token, accountId, cancellationToken);
    }

    /// Role credentials for Bedrock, from memory while they last.
    public async Task<AwsCredentials> CredentialsAsync(string accountId, string roleName, CancellationToken cancellationToken)
    {
        var key = accountId + "/" + roleName;
        lock (cachedCredentials)
            if (cachedCredentials.TryGetValue(key, out var cached) && cached.IsValid(now())) return cached;
        var (session, token) = await ValidTokenAsync(cancellationToken);
        var credentials = await client.RoleCredentialsAsync(session.Configuration.Region, token, accountId, roleName, cancellationToken);
        lock (cachedCredentials) cachedCredentials[key] = credentials;
        return credentials;
    }

    /// Whether the stored sign-in can still be used, refreshing the token if
    /// it is due. Throws SignInRequired when it has ended. Talks to AWS only to
    /// refresh, so the Insights tab can ask every time it is shown.
    public async Task EnsureSignedInAsync(CancellationToken cancellationToken) => await ValidTokenAsync(cancellationToken);

    /// Forgets the role credentials, e.g. after AWS rejected them.
    public void DropCachedCredentials() { lock (cachedCredentials) cachedCredentials.Clear(); }

    /// Deletes the stored sign-in and everything in memory.
    public void SignOut()
    {
        pending = null;
        DropCachedCredentials();
        stored = null;
        loaded = true;
        store.Delete();
    }

    private async Task<(AwsSsoStoredSession Session, string Token)> ValidTokenAsync(CancellationToken cancellationToken)
    {
        await gate.WaitAsync(cancellationToken);
        try
        {
            if (Load() is not { } session) throw new AwsException(AwsFailureKind.SignInRequired);
            if (session.Token.ExpiresAt - now() > TimeSpan.FromMinutes(1)) return (session, session.Token.AccessToken);
            if (session.Token.RefreshToken is not { } refreshToken || session.Registration.ExpiresAt <= now())
                throw new AwsException(AwsFailureKind.SignInRequired);
            var token = await client.RefreshAsync(session.Configuration.Region, session.Registration, refreshToken, cancellationToken);
            // A new refresh token may be issued; keep the old one if not.
            var kept = token with { RefreshToken = token.RefreshToken ?? refreshToken };
            var updated = session with { Token = kept };
            Save(updated);
            return (updated, kept.AccessToken);
        }
        finally { gate.Release(); }
    }

    private static readonly JsonSerializerOptions StoreJson = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    private AwsSsoStoredSession? Load()
    {
        if (loaded) return stored;
        loaded = true;
        try { stored = store.Load() is { } text ? JsonSerializer.Deserialize<AwsSsoStoredSession>(text, StoreJson) : null; }
        catch (Exception) { stored = null; }
        return stored;
    }

    private void Save(AwsSsoStoredSession session)
    {
        store.Save(JsonSerializer.Serialize(session, StoreJson));
        stored = session;
        loaded = true;
    }
}
