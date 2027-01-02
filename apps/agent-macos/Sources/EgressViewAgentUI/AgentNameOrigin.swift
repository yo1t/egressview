import EgressViewAgentCore
import SwiftUI

/// How a destination's name was learned, in words (P3-227).
public enum AgentNameOriginText {
    /// For a column. Connections counted together can have several.
    public static func short(_ sources: Set<HostnameSource>, hostname: String?) -> String {
        guard hostname != nil else { return "—" }
        if DestinationName.hidesRealDestination(hostname) { return L("Hidden destination") }
        return ordered(sources).map { source in
            switch source {
            case .system: return "macOS"
            case .connection: return L("Connection")
            case .unknown: return L("Not recorded")
            }
        }.joined(separator: " · ")
    }

    /// The whole of it, one line for each source.
    public static func sentences(_ sources: Set<HostnameSource>, hostname: String?) -> String {
        guard hostname != nil else { return L("No name was found for this address.") }
        // A shared public name was said by the application too, but it is not
        // where the application went.
        if DestinationName.hidesRealDestination(hostname) { return AgentHiddenDestinationNote.explanation }
        return ordered(sources).map { source in
            switch source {
            case .system: return L("Name from: macOS. The app asked macOS to connect to this name.")
            case .connection:
                return L("Name from: the first message of this connection. It is the name the app itself asked for.")
            case .unknown:
                return L("Name from: not recorded. The name was saved by an earlier version of the Agent.")
            }
        }.joined(separator: "\n")
    }

    /// For one connection.
    public static func sentence(_ observation: ConnectionObservation) -> String {
        sentences([observation.remoteHostnameSource ?? .unknown], hostname: observation.remoteHostname)
    }

    private static func ordered(_ sources: Set<HostnameSource>) -> [HostnameSource] {
        let known = HostnameSource.allCases.filter(sources.contains)
        return known.isEmpty ? [.unknown] : known
    }
}

/// Under the connection log: the selected connection's destination and how its
/// name was learned. The line is always there, so selecting a row does not move
/// the table.
public struct AgentLogNameOriginLine: View {
    private let selected: [ConnectionObservation]

    public init(selected: [ConnectionObservation]) { self.selected = selected }

    var text: String {
        guard selected.count == 1, let observation = selected.first else {
            return L("Select one row to see how its destination name was learned.")
        }
        // With the address, which the table hides when it shows names.
        let destination = [observation.remoteHostname, observation.remoteAddress].compactMap { $0 }
            .joined(separator: " · ")
        return destination + " — " + AgentNameOriginText.sentence(observation)
    }

    public var body: some View {
        Text(verbatim: text)
            .font(.caption).foregroundStyle(.secondary)
            .lineLimit(2, reservesSpace: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
            .help(text)
    }
}
