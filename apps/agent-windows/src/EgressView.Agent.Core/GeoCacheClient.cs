using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace EgressView.Agent.Core;

public sealed record GeoCacheFetchResult(bool NotModified, string? ETag, IReadOnlyList<GeoLocation> Locations, string? Cursor = null);

/// What moved in the Hub's locations, and where to continue from.
public sealed record GeoChanges(IReadOnlyList<GeoLocation> Moved, IReadOnlyList<string> Removed, string Cursor);

public sealed class GeoCacheClient
{
    private const string CursorHeader = "X-EgressView-Geo-Cursor";
    private readonly HttpClient http;

    public GeoCacheClient() : this(new HttpClient(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
    })
    {
        Timeout = TimeSpan.FromMinutes(2),
    }) { }

    public GeoCacheClient(HttpClient http)
    {
        this.http = http;
        AgentEnrollmentClient.EnsureUserAgent(http);
    }

    public async Task<GeoCacheFetchResult> FetchAsync(AgentCredential credential, string? etag,
        CancellationToken cancellationToken = default)
    {
        using var request = Request(credential, "/api/agent/geo-cache");
        if (!string.IsNullOrWhiteSpace(etag)) request.Headers.TryAddWithoutValidation("If-None-Match", etag);
        using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        var responseEtag = response.Headers.ETag?.ToString() ?? etag;
        if (response.StatusCode == HttpStatusCode.NotModified) return new(true, responseEtag, [], CursorOf(response));
        response.EnsureSuccessStatusCode();
        using var document = await ReadAsync(response, cancellationToken);
        return new(false, responseEtag, Entries(document.RootElement), CursorOf(response));
    }

    /// Only what moved since the cursor, which goes back as it came. Null when
    /// the Hub cannot continue from it -- it restarted, or too much moved --
    /// and the whole list is needed.
    public async Task<GeoChanges?> FetchChangesAsync(AgentCredential credential, string cursor,
        CancellationToken cancellationToken = default)
    {
        using var request = Request(credential, "/api/agent/geo-changes?since=" + Uri.EscapeDataString(cursor));
        using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        if (response.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();
        using var document = await ReadAsync(response, cancellationToken);
        var root = document.RootElement;
        if (root.GetProperty("reset").GetBoolean() || root.GetProperty("cursor").GetString() is not { Length: > 0 } next) return null;
        return new(Entries(root), [.. root.GetProperty("removed").EnumerateArray().Select(ip => ip.GetString()).OfType<string>()], next);
    }

    private static HttpRequestMessage Request(AgentCredential credential, string path)
    {
        if (!AgentEnrollmentClient.IsValidCredential(credential)) throw new ArgumentException("Invalid Agent credential.", nameof(credential));
        var request = new HttpRequestMessage(HttpMethod.Get, new Uri(credential.HubUrl.AbsoluteUri.TrimEnd('/') + path));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential.Token);
        return request;
    }

    /// A Hub from before this sends none, and is asked for the whole list.
    private static string? CursorOf(HttpResponseMessage response) =>
        response.Headers.TryGetValues(CursorHeader, out var values) && values.FirstOrDefault() is { Length: > 0 } value ? value : null;

    private static async Task<JsonDocument> ReadAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
        var document = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
        var root = document.RootElement;
        if (root.GetProperty("schemaVersion").GetInt32() == 1 && root.GetProperty("entries").ValueKind == JsonValueKind.Array) return document;
        document.Dispose();
        throw new InvalidDataException("Unsupported geo cache response.");
    }

    private static List<GeoLocation> Entries(JsonElement root)
    {
        var result = new List<GeoLocation>();
        foreach (var entry in root.GetProperty("entries").EnumerateArray())
        {
            if (entry.ValueKind != JsonValueKind.Array || entry.GetArrayLength() != 5) continue;
            var ip = entry[0].GetString();
            var latitude = entry[1].GetDouble();
            var longitude = entry[2].GetDouble();
            if (string.IsNullOrWhiteSpace(ip) || !double.IsFinite(latitude) || latitude is < -90 or > 90 ||
                !double.IsFinite(longitude) || longitude is < -180 or > 180) continue;
            result.Add(new(ip, latitude, longitude,
                entry[3].ValueKind == JsonValueKind.Null ? null : entry[3].GetString(),
                entry[4].ValueKind == JsonValueKind.Null ? null : entry[4].GetString()));
        }
        return result;
    }
}
