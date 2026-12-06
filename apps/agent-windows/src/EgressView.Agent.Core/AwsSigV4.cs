using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace EgressView.Agent.Core;

/// Temporary AWS credentials for one IAM Identity Center role session.
///
/// Held in memory only. They come from GetRoleCredentials, expire within
/// hours, and are fetched again from the sign-in when they do, so they are
/// never written to disk or to Credential Manager.
public sealed class AwsCredentials(string accessKeyId, string secretAccessKey, string? sessionToken, DateTimeOffset? expiration)
{
    public string AccessKeyId { get; } = accessKeyId;
    internal string SecretAccessKey { get; } = secretAccessKey;
    internal string? SessionToken { get; } = sessionToken;
    public DateTimeOffset? Expiration { get; } = expiration;

    /// True while the credentials have at least `margin` left.
    public bool IsValid(DateTimeOffset now, TimeSpan? margin = null) =>
        Expiration is not { } expiration || expiration - now > (margin ?? TimeSpan.FromMinutes(5));

    // Never print the secret or the session token, even in a debugger or log.
    public override string ToString() => $"AwsCredentials({AccessKeyId[..Math.Min(4, AccessKeyId.Length)]}…, redacted)";
}

/// AWS Signature Version 4 for the requests this app makes (Bedrock).
///
/// Checked against AWS's published test vectors and against botocore's
/// signature for the same Converse request, as the Mac's AgentAWSSigV4 is.
public static class AwsSigV4
{
    internal const string Algorithm = "AWS4-HMAC-SHA256";

    /// RFC 3986 encoding as SigV4 defines it: only A-Z a-z 0-9 - _ . ~ stay.
    public static string UriEncode(string value, bool encodeSlash = true)
    {
        var builder = new StringBuilder(value.Length);
        foreach (var b in Encoding.UTF8.GetBytes(value))
        {
            var c = (char)b;
            if (c is >= 'A' and <= 'Z' or >= 'a' and <= 'z' or >= '0' and <= '9' or '-' or '_' or '.' or '~' || c == '/' && !encodeSlash)
                builder.Append(c);
            else builder.Append('%').Append(b.ToString("X2", CultureInfo.InvariantCulture));
        }
        return builder.ToString();
    }

    /// Signs `request` in place. Sets X-Amz-Date, X-Amz-Security-Token (when
    /// the credentials have one) and Authorization. `body` is the exact bytes
    /// of the request's content, or empty.
    public static void Sign(HttpRequestMessage request, ReadOnlySpan<byte> body, AwsCredentials credentials,
        string region, string service, DateTimeOffset now)
    {
        var amzDate = now.UtcDateTime.ToString("yyyyMMdd'T'HHmmss'Z'", CultureInfo.InvariantCulture);
        var day = amzDate[..8];
        request.Headers.Remove("X-Amz-Date");
        request.Headers.Remove("X-Amz-Security-Token");
        request.Headers.Remove("Authorization");
        request.Headers.TryAddWithoutValidation("X-Amz-Date", amzDate);
        if (credentials.SessionToken is { } token) request.Headers.TryAddWithoutValidation("X-Amz-Security-Token", token);

        var (canonical, signedHeaders) = CanonicalRequest(request, body);
        var scope = $"{day}/{region}/{service}/aws4_request";
        var stringToSign = string.Join('\n', Algorithm, amzDate, scope, Hex(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))));
        var key = SigningKey(credentials.SecretAccessKey, day, region, service);
        var signature = Hex(HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(stringToSign)));
        request.Headers.TryAddWithoutValidation("Authorization",
            $"{Algorithm} Credential={credentials.AccessKeyId}/{scope}, SignedHeaders={signedHeaders}, Signature={signature}");
    }

    internal static byte[] SigningKey(string secret, string day, string region, string service)
    {
        var key = Encoding.UTF8.GetBytes("AWS4" + secret);
        foreach (var part in new[] { day, region, service, "aws4_request" })
            key = HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(part));
        return key;
    }

    internal static (string Request, string SignedHeaders) CanonicalRequest(HttpRequestMessage request, ReadOnlySpan<byte> body)
    {
        var uri = request.RequestUri ?? throw new InvalidOperationException("The request has no URI.");
        // The path is already percent-encoded once in the URI. SigV4 for every
        // service except S3 encodes each segment again, so a model id such as
        // `…-v1:0` (sent as `%3A`) is signed as `%253A`.
        var path = uri.AbsolutePath;
        var canonicalPath = path.Length == 0 ? "/" : string.Join('/', path.Split('/').Select(segment => UriEncode(segment)));

        var query = uri.Query.TrimStart('?');
        var pairs = query.Length == 0 ? [] : query.Split('&').Select(pair =>
        {
            var at = pair.IndexOf('=');
            var name = Uri.UnescapeDataString(at < 0 ? pair : pair[..at]);
            var value = at < 0 ? "" : Uri.UnescapeDataString(pair[(at + 1)..]);
            return (Name: UriEncode(name), Value: UriEncode(value));
        }).OrderBy(pair => pair.Name, StringComparer.Ordinal).ThenBy(pair => pair.Value, StringComparer.Ordinal).ToArray();
        var canonicalQuery = string.Join('&', pairs.Select(pair => pair.Name + "=" + pair.Value));

        var headers = new SortedDictionary<string, string>(StringComparer.Ordinal)
        {
            ["host"] = uri.IsDefaultPort ? uri.Host : $"{uri.Host}:{uri.Port}",
        };
        foreach (var header in request.Headers)
        {
            var lower = header.Key.ToLowerInvariant();
            if (lower.StartsWith("x-amz-", StringComparison.Ordinal)) headers[lower] = Squeeze(string.Join(",", header.Value));
        }
        if (request.Content?.Headers.ContentType is { } contentType) headers["content-type"] = Squeeze(contentType.ToString());
        var canonicalHeaders = string.Concat(headers.Select(pair => $"{pair.Key}:{pair.Value}\n"));
        var signedHeaders = string.Join(';', headers.Keys);
        var text = string.Join('\n', request.Method.Method, canonicalPath, canonicalQuery, canonicalHeaders, signedHeaders, Hex(SHA256.HashData(body)));
        return (text, signedHeaders);
    }

    private static string Squeeze(string value) =>
        string.Join(' ', value.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries));

    internal static string Hex(ReadOnlySpan<byte> bytes) => Convert.ToHexStringLower(bytes);
}
