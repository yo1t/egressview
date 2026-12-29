using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace EgressView.Agent.Core;

/// Which Bedrock model, in which Region.
public sealed record BedrockConfiguration
{
    public string Region { get; }
    public string Model { get; }

    /// `model` is a foundation model id (amazon.nova-pro-v1:0), an inference
    /// profile id (us.amazon.ergo-1.0, global.…, jp.…) or an ARN.
    public BedrockConfiguration(string region, string model)
    {
        var cleanRegion = region?.Trim() ?? "";
        var cleanModel = model?.Trim() ?? "";
        if (!AwsRegion.IsValid(cleanRegion)) throw new AwsException(AwsFailureKind.InvalidRegion);
        if (!Regex.IsMatch(cleanModel, "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,399}$")) throw new AwsException(AwsFailureKind.InvalidModel);
        Region = cleanRegion;
        Model = cleanModel;
    }
}

/// The models a Region offers for chat, grouped the way the Hub groups them.
public sealed record BedrockCatalog(IReadOnlyList<string> Models, IReadOnlySet<string> InferenceProfiles)
{
    /// Geographies of inference profiles, in display order.
    public static readonly IReadOnlyList<string> KnownGeographies = ["global.", "us.", "us-gov.", "eu.", "apac.", "jp.", "au.", "in."];

    /// By the model itself, single-Region first, then its profiles: a
    /// profile-only model such as Ergo sits beside the other amazon.* models.
    internal static IReadOnlyList<string> Sorted(IEnumerable<string> ids, IReadOnlySet<string> profiles) => [.. ids
        .Select(id =>
        {
            var dot = id.IndexOf('.');
            if (!profiles.Contains(id) || dot < 0) return (Id: id, Model: id, Rank: 0, Geography: "");
            var geography = id[..(dot + 1)];
            var rank = KnownGeographies.ToList().IndexOf(geography) is var at and >= 0 ? at + 1 : KnownGeographies.Count + 1;
            return (Id: id, Model: id[(dot + 1)..], Rank: rank, Geography: geography);
        })
        .OrderBy(item => item.Model, StringComparer.Ordinal).ThenBy(item => item.Rank).ThenBy(item => item.Geography, StringComparer.Ordinal)
        .Select(item => item.Id)];

    /// From the narrowest place a model can run in to the widest.
    private static readonly string[] Widening = ["", "jp.", "au.", "in.", "us.", "us-gov.", "eu.", "apac.", "global."];

    internal static (string Geography, string Model) Split(string id) =>
        KnownGeographies.FirstOrDefault(geography => id.StartsWith(geography, StringComparison.Ordinal)) is { } found ? (found, id[found.Length..]) : ("", id);

    /// The id under which this Region offers the same model: jp.X in Tokyo is
    /// us.X in Virginia. The narrowest place comes first. Never global. unless
    /// it was already: where the data is processed must not widen without the
    /// person choosing it. Null when the model is not offered. As on the Mac.
    public string? Counterpart(string model)
    {
        if (Models.Contains(model)) return model;
        var wanted = Split(model);
        return Models.Where(id => Split(id).Model == wanted.Model && (wanted.Geography == "global." || Split(id).Geography != "global."))
            .MinBy(id => Array.IndexOf(Widening, Split(id).Geography));
    }

    /// The one to offer first, as the Mac does: Claude Sonnet, then Ergo,
    /// then Nova Pro, else the first listed.
    public string? Preferred()
    {
        foreach (var family in new[] { "claude-sonnet", "ergo", "nova-pro" })
            if (Models.FirstOrDefault(id => id.Contains(family, StringComparison.OrdinalIgnoreCase)) is { } match) return match;
        return Models.FirstOrDefault();
    }
}

/// Amazon Bedrock over HTTPS, signed with SigV4 using temporary role
/// credentials. No AWS SDK, no long-term keys. The same requests as the Mac's
/// AgentBedrockClient.
public sealed class BedrockClient(AwsHttp http, Func<DateTimeOffset>? now = null)
{
    /// Room for models that reason before they answer: with 2048, Amazon Ergo
    /// spent the whole budget thinking and returned no text on the Hub.
    public const int MaximumOutputTokens = 16_384;
    public const int FallbackOutputTokens = 2_048;
    internal const string SigningService = "bedrock";
    private readonly Func<DateTimeOffset> now = now ?? (() => DateTimeOffset.UtcNow);

    public const string SystemInstruction = AgentAiClient.DeveloperInstruction;

    /// The models this Region offers for text chat. Needs
    /// bedrock:ListFoundationModels; inference profiles are optional.
    public async Task<BedrockCatalog> CatalogAsync(string region, AwsCredentials credentials, CancellationToken cancellationToken)
    {
        if (!AwsRegion.IsValid(region)) throw new AwsException(AwsFailureKind.InvalidRegion);
        var host = $"bedrock.{region}.amazonaws.com";
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var notForConverse = new HashSet<string>(StringComparer.Ordinal);
        using (var foundation = await GetAsync(host, "/foundation-models", "byOutputModality=TEXT", region, credentials, cancellationToken))
        {
            if (foundation.RootElement.TryGetProperty("modelSummaries", out var list) && list.ValueKind == JsonValueKind.Array)
                foreach (var model in list.EnumerateArray())
                {
                    if (!model.TryGetProperty("modelId", out var idValue) || idValue.GetString() is not { Length: > 0 } id) continue;
                    var inputs = Strings(model, "inputModalities");
                    var outputs = Strings(model, "outputModalities");
                    // Speech-to-speech models (Nova Sonic) list TEXT among their
                    // outputs, and Nova 2.5 Sonic among its inputs too, but they
                    // work only over bidirectional streaming; Converse refuses
                    // them. They are the models that answer in SPEECH or cannot
                    // take TEXT.
                    if (inputs is { Count: > 0 } && !inputs.Contains("TEXT") || outputs?.Contains("SPEECH") == true)
                    {
                        notForConverse.Add(id);
                        continue;
                    }
                    // Profile-only models (Ergo) are reached through their profiles.
                    if (Strings(model, "inferenceTypesSupported") is { Count: > 0 } types && !types.Contains("ON_DEMAND")) continue;
                    ids.Add(id);
                }
        }
        var profiles = new HashSet<string>(StringComparer.Ordinal);
        string? next = null;
        try
        {
            for (var page = 0; page < 10; page++)
            {
                var query = "maxResults=1000" + (next is null ? "" : "&nextToken=" + Uri.EscapeDataString(next));
                using var reply = await GetAsync(host, "/inference-profiles", query, region, credentials, cancellationToken);
                if (reply.RootElement.TryGetProperty("inferenceProfileSummaries", out var list) && list.ValueKind == JsonValueKind.Array)
                    foreach (var profile in list.EnumerateArray())
                    {
                        if (!profile.TryGetProperty("inferenceProfileId", out var idValue) || idValue.GetString() is not { Length: > 0 } id) continue;
                        var targets = profile.TryGetProperty("models", out var models) && models.ValueKind == JsonValueKind.Array
                            ? models.EnumerateArray().Select(item => item.TryGetProperty("modelArn", out var arn) ? arn.GetString() : null)
                                .Where(arn => arn is not null).Select(arn => arn!.Split("foundation-model/")[^1]).ToList()
                            : [];
                        if (targets.Count > 0 && targets.All(notForConverse.Contains)) continue;
                        ids.Add(id);
                        profiles.Add(id);
                    }
                var token = reply.RootElement.TryGetProperty("nextToken", out var t) && t.GetString() is { Length: > 0 } text ? text : null;
                if (token is null || token == next) break;
                next = token;
            }
        }
        catch (AwsException error) when (error.Kind is not (AwsFailureKind.CredentialsExpired or AwsFailureKind.SignInRequired))
        {
            // Listing inference profiles is optional (a role may lack
            // bedrock:ListInferenceProfiles); the foundation models still help.
        }
        var sorted = BedrockCatalog.Sorted(ids, profiles).Take(300).ToArray();
        return new BedrockCatalog(sorted, profiles.Intersect(sorted).ToHashSet(StringComparer.Ordinal));
    }

    /// Asks the model for one word. Proves the role may invoke it here.
    public async Task ValidateAsync(BedrockConfiguration configuration, AwsCredentials credentials, CancellationToken cancellationToken) =>
        _ = await ConverseAsync(configuration, credentials, null, [("user", "Reply with the single word OK.")], 16, false, cancellationToken);

    public async Task<AiReply> ChatAsync(BedrockConfiguration configuration, AwsCredentials credentials, AiInsightContext context,
        IReadOnlyList<AiConversationMessage> history, string question, CancellationToken cancellationToken)
    {
        var contextJson = AiInsightContextBuilder.Preview(context);
        if (Encoding.UTF8.GetByteCount(contextJson) > AgentAiClient.MaximumContextBytes)
            throw new AiRequestException(AiFailureKind.RequestRejected, "The bounded insight context is too large.");
        var cleanQuestion = question.Trim();
        if (cleanQuestion.Length is 0 or > 2_000)
            throw new AiRequestException(AiFailureKind.RequestRejected, "Enter a question of 2,000 characters or fewer.");
        var messages = Turns(history);
        messages.Add(("user", $"EgressView context JSON:\n<egressview_context>\n{contextJson}\n</egressview_context>\n\nUser request:\n{cleanQuestion}"));
        Reply reply;
        try
        {
            reply = await ConverseAsync(configuration, credentials, SystemInstruction, messages, MaximumOutputTokens, true, cancellationToken);
        }
        catch (AwsException error) when (error.Kind == AwsFailureKind.Rejected && NamesTokenLimit(error.Reason))
        {
            // Older models cap output lower; ask once more within their limit.
            reply = await ConverseAsync(configuration, credentials, SystemInstruction, messages, FallbackBudget(error.Reason), true, cancellationToken);
        }
        // Bedrock prices vary by model and Region; unknown is not zero.
        return new AiReply(reply.Text, reply.InputTokens, reply.OutputTokens, null);
    }

    /// Converse needs user and assistant turns to alternate, starting with the
    /// user, so only complete question/answer pairs are replayed.
    internal static List<(string Role, string Text)> Turns(IReadOnlyList<AiConversationMessage> history)
    {
        var prior = new List<(string Role, string Text)>();
        foreach (var message in history.Where(item => string.Equals(item.Provider, nameof(AiProviderKind.Bedrock), StringComparison.OrdinalIgnoreCase)).TakeLast(20))
        {
            var role = message.Role.ToLowerInvariant();
            if (role is not ("user" or "assistant")) continue;
            if (prior.Count > 0 && prior[^1].Role == role) prior.RemoveAt(prior.Count - 1);
            prior.Add((role, message.Body[..Math.Min(message.Body.Length, 8_000)]));
        }
        if (prior.Count > 0 && prior[^1].Role == "user") prior.RemoveAt(prior.Count - 1);
        if (prior.Count > 0 && prior[0].Role == "assistant") prior.RemoveAt(0);
        return prior;
    }

    internal static bool NamesTokenLimit(string reason) =>
        Regex.IsMatch(reason, "max[_ ]?tokens|maximum tokens|output tokens|token limit", RegexOptions.IgnoreCase);

    /// The largest number in the refusal below what was asked ("exceeds the
    /// model limit of 4096"), else the fallback.
    internal static int FallbackBudget(string reason)
    {
        var limits = Regex.Matches(reason, "[0-9]+").Select(match => int.TryParse(match.Value, out var value) ? value : 0)
            .Where(value => value is >= 256 and < MaximumOutputTokens).ToArray();
        return limits.Length > 0 ? limits.Max() : FallbackOutputTokens;
    }

    private sealed record Reply(string Text, int? InputTokens, int? OutputTokens);

    private async Task<Reply> ConverseAsync(BedrockConfiguration configuration, AwsCredentials credentials, string? system,
        IReadOnlyList<(string Role, string Text)> messages, int maxTokens, bool requireText, CancellationToken cancellationToken)
    {
        var payload = new Dictionary<string, object>
        {
            ["messages"] = messages.Select(message => new { role = message.Role, content = new[] { new { text = message.Text } } }).ToArray(),
            ["inferenceConfig"] = new { maxTokens },
        };
        if (system is not null) payload["system"] = new[] { new { text = system } };
        var body = JsonSerializer.SerializeToUtf8Bytes(payload);
        if (body.Length > AgentAiClient.MaximumContextBytes * 2)
            throw new AiRequestException(AiFailureKind.RequestRejected, "The bounded insight context is too large.");

        // One encoding in the URL (a colon becomes %3A, a slash in an ARN %2F);
        // the signer encodes the path once more, as SigV4 requires.
        using var request = new HttpRequestMessage(HttpMethod.Post,
            new Uri($"https://bedrock-runtime.{configuration.Region}.amazonaws.com/model/{AwsSigV4.UriEncode(configuration.Model)}/converse"))
        { Content = new ByteArrayContent(body) };
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        AwsSigV4.Sign(request, body, credentials, configuration.Region, SigningService, now());
        using var document = await SendAsync(request, cancellationToken);
        var root = document.RootElement;
        var text = root.TryGetProperty("output", out var output) && output.TryGetProperty("message", out var message)
            && message.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array
            ? string.Join('\n', content.EnumerateArray()
                .Select(item => item.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null)
                .Where(item => item is not null)).Trim()
            : "";
        if (requireText && text.Length == 0)
        {
            if (root.TryGetProperty("stopReason", out var stop) && stop.GetString() == "max_tokens")
                throw new AwsException(AwsFailureKind.OutputLimitReached, tokens: maxTokens);
            throw new AwsException(AwsFailureKind.Empty);
        }
        int? Usage(string name) => root.TryGetProperty("usage", out var usage) && usage.TryGetProperty(name, out var value)
            && value.ValueKind == JsonValueKind.Number ? value.GetInt32() : null;
        return new Reply(text, Usage("inputTokens"), Usage("outputTokens"));
    }

    private async Task<JsonDocument> GetAsync(string host, string path, string query, string region, AwsCredentials credentials,
        CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri($"https://{host}{path}?{query}"));
        AwsSigV4.Sign(request, [], credentials, region, SigningService, now());
        return await SendAsync(request, cancellationToken);
    }

    private async Task<JsonDocument> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var (status, data, response) = await http.SendAsync(request, cancellationToken);
        using (response)
        {
            if ((int)status is >= 200 and < 300)
            {
                try { return JsonDocument.Parse(data); }
                catch (JsonException) { throw new AwsException(AwsFailureKind.InvalidResponse); }
            }
            var type = response.Headers.TryGetValues("x-amzn-ErrorType", out var values) ? values.First().Split(':')[0] : "";
            var reason = "";
            try
            {
                using var error = JsonDocument.Parse(data);
                foreach (var name in new[] { "message", "Message" })
                    if (error.RootElement.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String)
                    { reason = Scrub(value.GetString() ?? ""); break; }
            }
            catch (JsonException) { }
            throw (status, type) switch
            {
                (_, "ExpiredTokenException") or (_, "UnrecognizedClientException") or (HttpStatusCode.Unauthorized, _)
                    => new AwsException(AwsFailureKind.CredentialsExpired),
                // Named only when enabling a third-party model failed. A role that
                // lacks bedrock:InvokeModel gets a reason without these actions.
                _ when reason.Contains("aws-marketplace:", StringComparison.Ordinal) => new AwsException(AwsFailureKind.ModelNotEnabled, reason),
                (HttpStatusCode.Forbidden, _) or (_, "AccessDeniedException") => new AwsException(AwsFailureKind.AccessDenied, reason),
                (HttpStatusCode.TooManyRequests, _) or (_, "ThrottlingException") or (_, "ServiceQuotaExceededException")
                    => new AwsException(AwsFailureKind.Throttled),
                (HttpStatusCode.BadRequest, _) or (HttpStatusCode.NotFound, _) or (_, "ValidationException") or (_, "ResourceNotFoundException")
                    => new AwsException(AwsFailureKind.Rejected, reason),
                _ => new AwsException(AwsFailureKind.HttpStatus, "", (int)status),
            };
        }
    }

    private static List<string>? Strings(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Array
            ? [.. value.EnumerateArray().Select(item => item.GetString() ?? "")]
            : null;

    /// AWS messages can carry ARNs and account ids; keep them off screen and
    /// out of the stored conversation.
    public static string Scrub(string message)
    {
        var text = Regex.Replace(message, "arn:aws[a-z-]*:[^\\s\"',)]+", "<arn>");
        text = Regex.Replace(text, "\\b[0-9]{12}\\b", "<account>");
        text = string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        // AWS's explanations run past 300 characters, and what to do comes last.
        return text.Length > 800 ? text[..799] + "…" : text;
    }
}
