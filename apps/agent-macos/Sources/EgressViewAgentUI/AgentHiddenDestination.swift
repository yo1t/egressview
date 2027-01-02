import EgressViewAgentCore
import SwiftUI

// Said beside a destination name that is not the destination (P3-227).

/// "The real destination is hidden", when one of the names is a public name
/// many sites share. Nothing otherwise.
public struct AgentHiddenDestinationNote: View {
    private let text: String?

    /// Under one name.
    public init(_ name: String?) {
        text = DestinationName.hidesRealDestination(name) ? L("The real destination is hidden") : nil
    }

    /// Under a list of names, so it says which of them it is about.
    public init(among names: [String]) {
        let hidden = names.filter { DestinationName.hidesRealDestination($0) }
        text = hidden.isEmpty ? nil : L("%@: the real destination is hidden", hidden.joined(separator: ", "))
    }

    public static var explanation: String {
        L("This is a name that many sites share. The site really contacted is encrypted (ECH), so neither EgressView nor the network in between can read it.")
    }

    public var body: some View {
        if let text {
            Label(text, systemImage: "eye.slash")
                .font(.caption).foregroundStyle(.secondary)
                .help(Self.explanation)
                .accessibilityHint(Self.explanation)
        }
    }
}

/// The destination column of the connection log. The mark comes first, so a
/// narrow column still shows it.
public struct AgentLogDestinationCell: View {
    private let text: String
    private let origin: String

    public init(_ text: String, origin: String) {
        self.text = text
        self.origin = origin
    }

    public var body: some View {
        if DestinationName.hidesRealDestination(text) {
            // As much of the note as the column has room for, never cut short.
            ViewThatFits(in: .horizontal) {
                marked(note: L("The real destination is hidden"))
                marked(note: L("Hidden destination"))
                marked(note: nil)
            }
            .help("\(text)\n\(AgentHiddenDestinationNote.explanation)")
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(text), \(L("The real destination is hidden"))")
        } else {
            Text(text).monospaced().help("\(text)\n\(origin)")
        }
    }

    private func marked(note: String?) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "eye.slash").foregroundStyle(.secondary)
            Text(text).monospaced()
            if let note { Text(note).font(.caption).foregroundStyle(.secondary) }
        }
        .lineLimit(1)
    }
}
