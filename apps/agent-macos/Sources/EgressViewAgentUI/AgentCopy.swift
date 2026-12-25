import AppKit
import SwiftUI

public enum AgentClipboard {
    public static func copy(_ text: String, to pasteboard: NSPasteboard = .general) {
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
    }

    /// One line per fact, without the empty ones.
    public static func lines(_ facts: [String?]) -> String {
        facts.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }.joined(separator: "\n")
    }

    /// A line per row and a tab between columns, which a spreadsheet takes as
    /// cells. A tab or a line break inside a value would move the rest.
    public static func table(_ rows: [[String]]) -> String {
        rows.map { row in
            row.map { $0.components(separatedBy: CharacterSet(charactersIn: "\t\r\n")).joined(separator: " ") }
                .joined(separator: "\t")
        }.joined(separator: "\n")
    }
}

public extension View {
    /// Copy by right click, for what a click opens: text there cannot also be
    /// dragged over to select it.
    func agentCopyMenu(_ text: @escaping () -> String) -> some View {
        contextMenu {
            Button(L("Copy")) { AgentClipboard.copy(text()) }
        }
    }
}

/// Copies the rows of a table: the chosen ones with the copy key, or the ones
/// under the pointer from the right click menu. Dragging in a table chooses
/// rows, so text in its cells is not selected by itself.
public struct AgentRowCopy<Row: Identifiable>: ViewModifier {
    let rows: [Row]
    let selection: Set<Row.ID>
    let columns: (Row) -> [String]

    public init(rows: [Row], selection: Set<Row.ID>, columns: @escaping (Row) -> [String]) {
        self.rows = rows
        self.selection = selection
        self.columns = columns
    }

    public func body(content: Content) -> some View {
        content
            .textSelection(.disabled)
            .contextMenu(forSelectionType: Row.ID.self) { ids in
                if !ids.isEmpty { Button(L("Copy")) { AgentClipboard.copy(text(ids)) } }
            }
            .onCopyCommand {
                let copied = text(selection)
                return copied.isEmpty ? [] : [NSItemProvider(object: copied as NSString)]
            }
    }

    func text(_ ids: Set<Row.ID>) -> String {
        AgentClipboard.table(rows.filter { ids.contains($0.id) }.map(columns))
    }
}
