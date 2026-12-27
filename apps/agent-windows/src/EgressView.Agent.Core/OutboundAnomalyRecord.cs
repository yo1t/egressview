using System.Text.Json;
using System.Text.Json.Serialization;

namespace EgressView.Agent.Core;

/// One application or destination and what it sent in an anomalous window.
public sealed record OutboundContributor(string Name, ulong BytesOut);

/// One application and one destination, and what the first sent the second.
public sealed record OutboundPair(string Application, string Destination, ulong BytesOut);

/// What the person last answered about the application and destination that
/// sent most of an anomalous window (P3-194, as the Mac's #905). Only said,
/// never used to hold a notice back: an app the person trusts is exactly what
/// a careful sender would use (P3-193).
public sealed record OutboundPreviousAnswer(string Application, string Destination, string Verdict, DateTimeOffset JudgedAt);

/// What explains an anomaly: the usual level it was compared with, and who
/// sent the most.
///
/// Written when the anomaly is found, because that is the only time it can
/// be: the usual level is not kept anywhere else, and the window's
/// observations age out of the store. Same content as the Mac Agent's
/// breakdown (P3-180), so the two describe the same laptop the same way.
///
/// <paramref name="Pairs"/> says which application sent to which destination.
/// The two ranked lists alone cannot: the largest sender and the largest
/// destination need not be the same connection. Null in breakdowns kept by
/// 0.1.140, which did not record it; the lists still stand on their own.
public sealed record OutboundAnomalyBreakdown(
    ulong UsualBytesOut,
    IReadOnlyList<OutboundContributor> Applications,
    IReadOnlyList<OutboundContributor> Destinations,
    int SendingDestinationCount,
    IReadOnlyList<OutboundPair>? Pairs = null,
    OutboundPreviousAnswer? PreviousAnswer = null)
{
    /// The most applications and destinations kept, each.
    public const int ContributorLimit = 5;

    public string ToJson() => JsonSerializer.Serialize(this);

    /// Null for anything that does not read back, rather than a breakdown
    /// that says nobody sent anything.
    public static OutboundAnomalyBreakdown? FromJson(string? json)
    {
        if (string.IsNullOrEmpty(json)) return null;
        try { return JsonSerializer.Deserialize<OutboundAnomalyBreakdown>(json); }
        catch (JsonException) { return null; }
    }
}

/// A window the detector flagged, with whatever was kept about it.
/// <see cref="Breakdown"/> is null for windows flagged before 0.1.140, which
/// began keeping it, and the screen says so rather than showing nothing.
public sealed record OutboundAnomalyRecord(
    OutboundAnomalyKind Kind,
    DateTimeOffset WindowStart,
    ulong BytesOut,
    int ApplicationCount,
    int DestinationCount,
    OutboundAnomalyBreakdown? Breakdown)
{
    public static readonly TimeSpan WindowLength = TimeSpan.FromMinutes(15);

    /// At most this many sends, each a tenth of the window or more, that
    /// together make up at least this share of it, are "a few large transfers".
    public const int FewLargeLimit = 3;
    public const double FewLargeShare = 0.8;
    public const double LargeShare = 0.1;

    public DateTimeOffset WindowEnd => WindowStart + WindowLength;

    /// The detector calls a window distributed when several applications took
    /// part and none of them sent most of it. Applications and destinations
    /// are counted however little they sent, so on a busy PC two equal uploads
    /// at once are enough: all 52 such windows measured on one were that.
    /// What was kept about the window tells the two apart, for windows found
    /// before this rule too. The kind that is stored stays the detector's.
    [JsonIgnore]
    public bool IsFewLarge
    {
        get
        {
            if (Kind != OutboundAnomalyKind.DistributedTransfer || Breakdown?.Pairs is not { } pairs) return false;
            // One name at several addresses is one destination.
            var large = pairs
                .GroupBy(pair => (pair.Application.ToUpperInvariant(), NotificationMuteSubject.WithoutAddress(pair.Destination).ToUpperInvariant()))
                .Select(group => group.Sum(pair => (double)pair.BytesOut))
                .Where(bytes => bytes >= BytesOut * LargeShare).ToArray();
            return large.Length is > 0 and <= FewLargeLimit && large.Sum() >= BytesOut * FewLargeShare;
        }
    }

    /// Spread over many destinations, as far as is known: also when who sent
    /// it was not kept.
    [JsonIgnore]
    public bool IsSpread => Kind == OutboundAnomalyKind.DistributedTransfer && !IsFewLarge;

    public static string KindName(OutboundAnomalyKind kind) =>
        kind == OutboundAnomalyKind.DistributedTransfer ? "distributed-transfer" : "large-transfer";

    public static OutboundAnomalyKind ParseKind(string? name) =>
        name == "distributed-transfer" ? OutboundAnomalyKind.DistributedTransfer : OutboundAnomalyKind.LargeTransfer;
}
