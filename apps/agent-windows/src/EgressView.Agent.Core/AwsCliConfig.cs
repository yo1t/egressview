using System.Text;
using System.Text.RegularExpressions;

namespace EgressView.Agent.Core;

/// Reads the IAM Identity Center profiles from an AWS CLI config file
/// (`%USERPROFILE%\.aws\config`), so setting up Bedrock can start from what
/// `aws configure sso` already wrote. The same rules as the Mac's
/// AgentAWSCLIConfig (#1004).
///
/// Only four non-secret values are taken: the portal URL, the Identity Center
/// Region, the account and the role. Everything else in the file is ignored,
/// and the CLI's token cache and credentials file are never read: their format
/// is the CLI's own, and they hold secrets.
public static class AwsCliConfig
{
    public sealed record Profile(string Name, string StartUrl, string SsoRegion, string AccountId, string RoleName);

    /// The largest config file read; real ones are a few kilobytes.
    public const int MaximumBytes = 262_144;

    public static IReadOnlyList<Profile> Profiles(byte[] data)
    {
        if (data.Length > MaximumBytes) return [];
        string text;
        try { text = new UTF8Encoding(false, true).GetString(data); }
        catch (DecoderFallbackException) { return []; }
        return text.Contains('\0') ? [] : Profiles(text);
    }

    public static IReadOnlyList<Profile> Profiles(string text)
    {
        var sections = new List<(string Kind, string Name, Dictionary<string, string> Values)>();
        foreach (var rawLine in text.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries))
        {
            var line = rawLine.Trim();
            if (line.Length == 0 || line.StartsWith('#') || line.StartsWith(';')) continue;
            if (line.StartsWith('[') && line.EndsWith(']'))
            {
                var header = line[1..^1].Trim();
                var space = header.IndexOf(' ');
                sections.Add(header == "default" ? ("profile", "default", new())
                    : space > 0 ? (header[..space], header[(space + 1)..].Trim(), new())
                    : ("other", header, new()));
                continue;
            }
            // Indented lines continue a nested value (s3 = ...); none matter here.
            if (char.IsWhiteSpace(rawLine[0])) continue;
            var equals = line.IndexOf('=');
            if (equals < 0 || sections.Count == 0) continue;
            sections[^1].Values[line[..equals].Trim().ToLowerInvariant()] = line[(equals + 1)..].Trim();
        }

        var sessions = sections.Where(section => section.Kind == "sso-session")
            .GroupBy(section => section.Name).ToDictionary(group => group.Key, group => group.Last().Values);
        var result = new List<Profile>();
        foreach (var (kind, name, values) in sections)
        {
            if (kind != "profile") continue;
            var session = values.TryGetValue("sso_session", out var sessionName) && sessions.TryGetValue(sessionName, out var found) ? found : [];
            string? Value(string key) => session.TryGetValue(key, out var fromSession) ? fromSession : values.GetValueOrDefault(key);
            if (Value("sso_start_url") is not { } startUrl || Value("sso_region") is not { } region
                || values.GetValueOrDefault("sso_account_id") is not { } account || values.GetValueOrDefault("sso_role_name") is not { } role)
                continue;
            try { _ = new AwsSsoConfiguration(startUrl, region); }
            catch (AwsException) { continue; }
            if (!Regex.IsMatch(account, "^[0-9]{12}$") || role.Length is 0 or > 128) continue;
            result.Add(new Profile(name, startUrl, region, account, role));
        }
        return result;
    }
}
