import EgressViewAgentCore

public enum AgentThreatText {
    /// Why a destination is on a list, with the note in the reader's language.
    public static func reason(_ tag: String?) -> String {
        guard let tag else { return AgentStrings.text("Listed") }
        guard let (text, note) = ThreatTagNote.split(tag) else { return tag }
        return "\(text) (\(AgentStrings.text(note.rawValue)))"
    }
}
