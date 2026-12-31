namespace EgressView.Agent.Core;

public enum ThreatNote { Shared, Compromised, FileHosting }

/// The note at the end of a feed's tag that says why a match is only a weak
/// one.
///
/// The Hub hands its indicators, tags included, to every Agent, and wrote this
/// note in Japanese, so an Agent used in English showed Japanese. A Hub from
/// 2026-12-31 on writes it in English. The screens put it into the reader's
/// language whichever Hub sent it: the history also keeps old ones. The same
/// spellings as the Mac Agent's.
public static class ThreatTagNote
{
    private static readonly (ThreatNote Note, string[] Spellings)[] Known =
    [
        (ThreatNote.Shared, ["legitimate service — check the URL path", "正規サービス — 要パス確認", "正規サービス上 — 要パス確認"]),
        (ThreatNote.Compromised, ["compromised legitimate site", "改ざんされた正規サイト"]),
        // This PC's own reading of a feed, when no Hub supplies one.
        (ThreatNote.FileHosting, ["file hosting service"]),
    ];

    /// The tag with its note in the words given for it, or as it is when it
    /// carries none.
    public static string With(string tag, Func<ThreatNote, string> words)
    {
        foreach (var (note, spellings) in Known)
            foreach (var spelling in spellings)
                if (tag.EndsWith($" ({spelling})", StringComparison.Ordinal))
                    return $"{tag[..^(spelling.Length + 3)]} ({words(note)})";
        return tag;
    }

    /// In one English spelling, for what is not shown on a screen.
    public static string? Canonical(string? tag) =>
        tag is null ? null : With(tag, note => Known.First(known => known.Note == note).Spellings[0]);
}
