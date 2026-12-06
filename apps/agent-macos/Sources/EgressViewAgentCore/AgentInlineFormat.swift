import Foundation

/// Show the **bold** runs of an AI answer as bold.
///
/// Models write Markdown, and raw `**` made answers hard to scan. Only bold is
/// honoured. `AttributedString(markdown:)` is deliberately not used: it would
/// also turn `[text](url)` into a clickable link, and answers quote device,
/// host and destination names that anyone on the network can choose.
public enum AgentInlineFormat {
    public struct Segment: Equatable, Sendable {
        public let text: String
        public let bold: Bool
    }

    /// Split `text` into plain and bold runs. An unpaired or empty `**`, and
    /// a run that would cross a line, stay as written. Same rule as the Hub.
    public static func segments(_ text: String) -> [Segment] {
        var result: [Segment] = []
        var plain = ""
        var rest = Substring(text)
        while let open = rest.range(of: "**") {
            let afterOpen = rest[open.upperBound...]
            guard let close = afterOpen.range(of: "**") else { break }
            let inner = afterOpen[..<close.lowerBound]
            let valid = !inner.isEmpty
                && !inner.contains("*")
                && !inner.contains(where: \.isNewline)
                && inner.contains(where: { !$0.isWhitespace })
            if valid {
                plain += rest[..<open.lowerBound]
                if !plain.isEmpty { result.append(Segment(text: plain, bold: false)) }
                plain = ""
                result.append(Segment(text: String(inner), bold: true))
                rest = afterOpen[close.upperBound...]
            } else {
                // Keep the first `*` as text and look again from the next one,
                // so "x****y" or "a ** b **\nc" stay as written.
                let next = rest.index(after: open.lowerBound)
                plain += rest[..<next]
                rest = rest[next...]
            }
        }
        plain += rest
        if !plain.isEmpty || result.isEmpty { result.append(Segment(text: plain, bold: false)) }
        return result
    }

    /// The answer as an AttributedString whose only attribute is bold.
    public static func attributed(_ text: String) -> AttributedString {
        var output = AttributedString()
        for segment in segments(text) {
            var run = AttributedString(segment.text)
            if segment.bold { run.inlinePresentationIntent = .stronglyEmphasized }
            output += run
        }
        return output
    }
}
