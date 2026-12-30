using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// How a destination's name was learned, in words (P3-227).
internal static class HostnameSourceText
{
    /// The whole of it, and what it leaves open.
    public static string Sentence(string? source) => LocalizationManager.Text(source switch
    {
        HostnameSources.Connection => "NameOriginConnection",
        HostnameSources.Dns => "NameOriginDns",
        HostnameSources.DnsSeveral => "NameOriginDnsSeveral",
        HostnameSources.SameAddress => "NameOriginSameAddress",
        _ => "NameOriginUnknown",
    });

    /// For a column. A row of several connections can have several.
    public static string Short(string? hostname, string? sources) => hostname is null ? sources == HostnameSources.Hidden ? LocalizationManager.Text("NameOriginShortHidden") : "—"
        : string.Join(" · ", HostnameSources.Split(sources ?? HostnameSources.Unknown).Select(source => LocalizationManager.Text(source switch
        {
            HostnameSources.Connection => "NameOriginShortConnection",
            HostnameSources.Dns => "NameOriginShortDns",
            HostnameSources.DnsSeveral => "NameOriginShortDnsSeveral",
            HostnameSources.SameAddress => "NameOriginShortSameAddress",
            _ => "NameOriginShortUnknown",
        })));

    public static string Sentences(string? hostname, string? sources) => string.IsNullOrWhiteSpace(hostname) ? LocalizationManager.Text(sources == HostnameSources.Hidden ? "NameOriginHidden" : "NameOriginNone")
        : string.Join("\n", HostnameSources.Split(sources ?? HostnameSources.Unknown).Select(Sentence));

    /// Whether the name may be another destination's.
    public static bool IsUnsure(string? sources) =>
        HostnameSources.Split(sources).Any(source => source is HostnameSources.DnsSeveral or HostnameSources.SameAddress);
}
