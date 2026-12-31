import Foundation

/// The note at the end of a feed's tag that says why a match is only a weak one.
///
/// The Hub hands its indicators, tags included, to every Mac. Until 2026-12-31
/// it wrote this note in Japanese, so an Agent used in English showed Japanese
/// under "Why". Kept in one English spelling here, whichever Hub sent it, and
/// put into the reader's language on screen (`AgentThreatText`).
public enum ThreatTagNote: String, CaseIterable, Sendable {
    case shared = "legitimate service — check the URL path"
    case compromised = "compromised legitimate site"
    /// This Mac's own reading of a feed, when no Hub supplies one.
    case fileHosting = "file hosting service"

    private var spellings: [String] {
        switch self {
        case .shared: return [rawValue, "正規サービス — 要パス確認", "正規サービス上 — 要パス確認"]
        case .compromised: return [rawValue, "改ざんされた正規サイト"]
        case .fileHosting: return [rawValue]
        }
    }

    /// The tag without its note, and the note; nil when it carries none.
    public static func split(_ tag: String) -> (text: String, note: ThreatTagNote)? {
        for note in allCases {
            for words in note.spellings where tag.hasSuffix(" (\(words))") {
                return (String(tag.dropLast(words.count + 3)), note)
            }
        }
        return nil
    }

    static func canonical(_ tag: String) -> String {
        split(tag).map { "\($0.text) (\($0.note.rawValue))" } ?? tag
    }
}
