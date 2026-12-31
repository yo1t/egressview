import EgressViewAgentCore
import SwiftUI

/// The mutes, and what muting and unmuting do, for the places outside the
/// notification history that offer it.
///
/// While the Hub takes this Mac's reports, the Hub does the telling and this
/// Mac keeps no notice of a threat or a honeypot in its history. The history
/// was the only place to mute from, so there was nothing to press (P3-216
/// C2-S). What was found is still listed, so it is offered there.
public struct AgentMuting {
    public let mutes: NotificationMuteList
    /// This Mac sends to a Hub, so the Hub may be the one that notifies.
    public let sendsToHub: Bool
    /// False when there are already as many as are kept.
    public let mute: (NotificationMuteSubject, Int, String) -> Bool
    public let unmute: (NotificationMute) -> Void

    public init(
        mutes: NotificationMuteList, sendsToHub: Bool,
        mute: @escaping (NotificationMuteSubject, Int, String) -> Bool, unmute: @escaping (NotificationMute) -> Void
    ) {
        self.mutes = mutes
        self.sendsToHub = sendsToHub
        self.mute = mute
        self.unmute = unmute
    }

    @MainActor
    public func sheet(_ choices: [AgentMuteChoice], close: @escaping () -> Void) -> AgentMuteSheet {
        AgentMuteSheet(
            choices: choices, sharesWithHub: mutes.sharing.isEnabled, sendsToHub: sendsToHub, mute: mute, close: close
        )
    }
}

public extension AgentMuteChoice {
    /// The application and the destination of one match in the Threats tab.
    static func threat(_ finding: ThreatFinding, mutes: NotificationMuteList, now: Date) -> AgentMuteChoice {
        let subject = NotificationMuteSubject(finding), candidate = finding.candidate
        let title = "\(subject?.who ?? L("Unknown")) → \(subject?.place ?? candidate.hostname ?? candidate.address)"
        return AgentMuteChoice(
            id: title, subject: subject, title: title,
            detail: L("On %1$@ · %2$lld connections", finding.match.indicator.source ?? L("Unknown"), candidate.sessionCount),
            isMuted: mutes.mute(for: subject, at: now) != nil
        )
    }
}

/// "Mute for a time…" beside what was found, or until when it is muted and the
/// way back, or why it cannot be muted.
public struct AgentMuteOffer: View {
    enum Shown: Equatable { case muted(NotificationMute), notTold, unknownApplication, offered }

    let choice: AgentMuteChoice
    let muting: AgentMuting
    /// False for what this Mac never notifies about.
    let isTold: Bool
    let now: Date
    let ask: (AgentMuteChoice) -> Void

    public init(
        _ choice: AgentMuteChoice, muting: AgentMuting, isTold: Bool = true, now: Date = Date(),
        ask: @escaping (AgentMuteChoice) -> Void
    ) {
        self.choice = choice
        self.muting = muting
        self.isTold = isTold
        self.now = now
        self.ask = ask
    }

    var shown: Shown {
        if let mute = muting.mutes.mute(for: choice.subject, at: now) { return .muted(mute) }
        guard isTold else { return .notTold }
        return choice.subject == nil ? .unknownApplication : .offered
    }

    public var body: some View {
        switch shown {
        case .muted(let mute):
            HStack(spacing: 8) {
                Label(L("Muted until %@", AgentMuteText.moment(mute.expiresAt)), systemImage: "bell.slash")
                    .font(.caption).foregroundStyle(.secondary)
                Button(L("Notify again")) { muting.unmute(mute) }
                    .controlSize(.small)
                    .accessibilityLabel(L("Notify again: %@", choice.title))
            }
        case .notTold:
            remark(L("This Mac does not notify about low confidence matches"))
        case .unknownApplication:
            remark(L("Traffic whose application is not known cannot be muted"))
        case .offered:
            Button { ask(choice) } label: { Label(L("Mute for a time…"), systemImage: "bell.slash") }
                .controlSize(.small)
                .accessibilityLabel("\(L("Mute for a time…")) \(choice.title)")
        }
    }

    private func remark(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary)
    }
}

/// One line for each device in the honeypot card, with its offer.
struct AgentDecoyMuteOffers: View {
    let attempts: [DecoyAttempt]
    let muting: AgentMuting
    var now = Date()
    let ask: (AgentMuteChoice) -> Void

    var choices: [AgentMuteChoice] { AgentMuteChoice.decoys(attempts, mutes: muting.mutes, now: now) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L("Notices")).font(.callout.weight(.semibold))
            ForEach(choices) { choice in
                HStack(spacing: 10) {
                    Text(verbatim: choice.title).font(.caption).lineLimit(2).truncationMode(.middle)
                        .help(choice.title)
                    Spacer(minLength: 0)
                    AgentMuteOffer(choice, muting: muting, now: now, ask: ask).fixedSize()
                }
            }
        }
    }
}
