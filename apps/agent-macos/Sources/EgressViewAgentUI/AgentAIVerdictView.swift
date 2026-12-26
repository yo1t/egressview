import EgressViewAgentCore
import SwiftUI

/// Above an AI answer: whether it reads the traffic as ordinary, and why.
public struct AgentAIVerdictView: View {
    let verdict: AgentAIVerdict

    public init(verdict: AgentAIVerdict) { self.verdict = verdict }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: symbol).foregroundStyle(tint).font(.title3).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(verdict.isOverruled || verdict.isPremature ? L("From this Mac's records") : L("The AI's view")).font(.caption).foregroundStyle(.secondary)
                Text(Self.title(verdict)).font(.title3.weight(.semibold))
                ForEach(Self.details(verdict), id: \.self) {
                    Text(AgentInlineFormat.attributed($0)).font(.callout)
                }
                ForEach(Self.elsewhere(verdict) + Self.limits(verdict), id: \.self) {
                    Text($0).font(.caption).foregroundStyle(.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 9))
        .accessibilityElement(children: .combine)
    }

    private var symbol: String {
        switch verdict.shownLevel {
        case .normal: return "checkmark.circle.fill"
        case .check: return "exclamationmark.triangle.fill"
        case .unclear, .missing: return "questionmark.circle.fill"
        }
    }

    private var tint: Color {
        switch verdict.shownLevel {
        case .normal: return .green
        case .check: return .orange
        case .unclear, .missing: return .secondary
        }
    }

    static func title(_ verdict: AgentAIVerdict) -> String {
        switch verdict.shownLevel {
        case .normal: return L("Nothing stands out")
        case .check: return L("There is something to check")
        case .unclear: return L("This cannot be judged from what was sent")
        case .missing: return L("The AI did not give a view")
        }
    }

    /// The model's reason, or this Mac's own records where the two disagree:
    /// "nothing unusual" would read wrongly under "something to check".
    static func details(_ verdict: AgentAIVerdict) -> [String] {
        if verdict.isPremature {
            return [L("This Mac's usual level is not known yet, so whether this is ordinary cannot be told.")]
        }
        guard verdict.isOverruled else { return verdict.reason.isEmpty ? [] : [verdict.reason] }
        var lines = [L("The AI did not point to it, but this Mac's records have something to check.")]
        if verdict.listedDestinations > 0 {
            lines.append(L("Destinations on a threat list: %lld", verdict.listedDestinations))
        }
        if verdict.honeypotAttempts > 0 {
            lines.append(L("Attempts on the honeypot ports: %lld", verdict.honeypotAttempts))
        }
        if verdict.investigating > 0 {
            lines.append(L("Candidates you answered \"Look into it\": %lld", verdict.investigating))
        }
        return lines
    }

    /// What was recorded about something else, so that it is neither lost nor
    /// taken for the reason of the view.
    static func elsewhere(_ verdict: AgentAIVerdict) -> [String] {
        guard let rest = verdict.elsewhere else { return [] }
        return [
            (rest.listedDestinations, L("Apart from this question, destinations on a threat list: %lld", rest.listedDestinations)),
            (rest.honeypotAttempts, L("Apart from this question, attempts on the honeypot ports: %lld", rest.honeypotAttempts)),
            (rest.investigating, L("Apart from this question, candidates you answered \"Look into it\": %lld", rest.investigating)),
        ].filter { $0.0 > 0 }.map(\.1)
    }

    static func limits(_ verdict: AgentAIVerdict) -> [String] {
        (verdict.threatsChecked ? [] : [L("Threat lists were not checked, so this view does not cover them.")])
            + (verdict.shownLevel == .missing
                ? [] : [L("Judged from the figures that were sent. It does not mean this Mac is safe.")])
    }

    /// The whole answer as text, the view first.
    public static func copyText(_ message: AgentAIConversationMessage) -> String {
        guard let verdict = message.verdict else { return message.body }
        return ([title(verdict)] + details(verdict) + elsewhere(verdict)).joined(separator: "\n") + "\n\n" + message.body
    }
}
