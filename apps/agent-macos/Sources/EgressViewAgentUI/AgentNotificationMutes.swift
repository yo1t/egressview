import AppKit
import EgressViewAgentCore
import SwiftUI

/// Something a notice was about that can be muted, or that cannot and why
/// (P3-216 C2-A).
public struct AgentMuteChoice: Identifiable, Equatable {
    public enum Obstacle: Equatable, Sendable { case unknownApplication, alreadyMuted }

    public let id: String
    public let subject: NotificationMuteSubject?
    public let title: String
    public let detail: String
    public let obstacle: Obstacle?
    /// Muting this alone would not have held this notice back: the rest was
    /// unusual on its own.
    public let restIsUnusual: Bool

    public init(
        id: String, subject: NotificationMuteSubject?, title: String, detail: String,
        isMuted: Bool = false, restIsUnusual: Bool = false
    ) {
        self.id = id
        self.subject = subject
        self.title = title
        self.detail = detail
        obstacle = subject == nil ? .unknownApplication : isMuted ? .alreadyMuted : nil
        self.restIsUnusual = restIsUnusual
    }

    /// None for traffic spread over many destinations, which a mute never
    /// holds back, and for a notice kept before its pairs were.
    public static func outbound(
        _ record: OutboundAnomalyRecord, mutes: NotificationMuteList, now: Date
    ) -> [AgentMuteChoice] {
        guard record.canBeMuted else { return [] }
        return (record.breakdown?.pairs ?? []).map { pair in
            let subject = NotificationMuteSubject(pair)
            var after = mutes
            let isEnough = subject.flatMap { after.add($0, days: 1, now: now) } != nil
                && !after.explaining(record, at: now).isEmpty
            let title = "\(subject?.who ?? L("Unknown")) → \(pair.destination)"
            return AgentMuteChoice(
                id: title, subject: subject, title: title,
                detail: L("%@ in these 15 minutes", AgentByteText.string(pair.bytesOut)),
                isMuted: mutes.mute(for: subject, at: now) != nil, restIsUnusual: !isEnough
            )
        }
    }

    /// Why nothing in this notice can be muted, for the row to say. Without
    /// it a row that merely lacks the button looks like a mistake.
    public static func obstacle(outbound record: OutboundAnomalyRecord?) -> String {
        if let record, !record.canBeMuted {
            return L("Cannot be muted: the traffic was spread over many destinations")
        }
        guard record?.breakdown?.pairs?.isEmpty == false else { return obstacleNotRecorded }
        return L("Traffic whose application is not known cannot be muted")
    }

    public static var obstacleNotRecorded: String {
        L("Cannot be muted: this notice did not record which application and destination it was about")
    }

    /// One for each device, with every port it tried in that notice.
    public static func decoys(
        _ attempts: [DecoyAttempt], mutes: NotificationMuteList, now: Date
    ) -> [AgentMuteChoice] {
        Dictionary(grouping: attempts, by: \.sourceAddress).sorted { $0.key < $1.key }.compactMap { device, tried in
            guard let subject = NotificationMuteSubject(decoyDevice: device, ports: tried.flatMap(\.ports)) else { return nil }
            return AgentMuteChoice(
                id: device, subject: subject, title: "\(subject.who) → \(subject.place)", detail: "",
                isMuted: mutes.mute(for: subject, at: now) != nil
            )
        }
    }
}

public extension NotificationMuteSubject {
    var kindTitle: String {
        switch kind {
        case .threat: return L("Threat")
        case .outboundAnomaly: return L("Outbound anomaly")
        case .decoyPort: return L("Honeypots")
        }
    }

    var symbol: String {
        switch kind {
        case .threat: return "exclamationmark.shield"
        case .outboundAnomaly: return "arrow.up.right.circle"
        case .decoyPort: return "sensor"
        }
    }

    var tint: Color {
        switch kind {
        case .threat: return .red
        case .outboundAnomaly: return .orange
        case .decoyPort: return .purple
        }
    }

    /// The application, or the device that tried a honeypot port.
    var who: String { application ?? L("Device %@", destination) }

    /// Where it went, or which honeypots were tried.
    var place: String {
        guard let ports else { return destination }
        return DecoyService.allCases.filter { !Set($0.ports).isDisjoint(with: ports) }
            .map(AgentDecoyDetail.name).joined(separator: ", ")
    }
}

public enum AgentMuteText {
    /// Days while there are some to count, then the time itself.
    public static func remaining(until end: Date, now: Date) -> String {
        let days = Int(end.timeIntervalSince(now) / 86_400)
        return days >= 2 ? L("%lld days left", days) : L("until %@", moment(end))
    }

    public static func moment(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = AgentStrings.dateLocale
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        formatter.doesRelativeDateFormatting = true
        return formatter.string(from: date)
    }

    /// What turning sharing off ends, and on which side.
    public static func overWhenSharingStops(here: Int, onHub: Int) -> String {
        guard here > 0 else {
            return L("The %lld made on this Mac will be over on the Hub, which will send those Slack messages again. They stay muted on this Mac.", onHub)
        }
        guard onHub > 0 else {
            return L("The %lld made on the Hub will be over on this Mac, which will show those notices again. They stay muted on the Hub.", here)
        }
        return L("The %1$lld made on the Hub will be over on this Mac, and the %2$lld made on this Mac will be over on the Hub. Notices come again where they are over. Each stays muted where it was made.", here, onHub)
    }

    /// Said when this Mac sends to a Hub and the two do not share: the Hub does
    /// the telling then, so muting here alone changes nothing the person sees.
    static func missesHub(_ subject: NotificationMuteSubject) -> String? {
        guard subject.kind != .outboundAnomaly else { return nil }
        return L("While this Mac sends to the Hub, the Hub notifies you of this instead, and its Slack messages are not held back. To hold them back too, turn on \"Keep muted notices the same as on the Hub\" in Settings > Hub.")
    }

    /// Whether the Hub is held back too, for the sheet to say before muting.
    static func reachesHub(_ subject: NotificationMuteSubject) -> String {
        guard NotificationMuteSharing.Key(subject) != nil else { return L("This one is muted on this Mac only.") }
        return subject.kind == .decoyPort
            ? L("The Hub's Slack messages about this Mac's honeypots are held back too. Your note is not sent to the Hub.")
            : L("The Hub's Slack messages about this Mac are held back too. One still comes when the Hub cannot tell the application and destination for certain. Your note is not sent to the Hub.")
    }
}

/// The setting in Settings > Hub.
public struct AgentMuteSharingSettings: View {
    @Binding var isEnabled: Bool
    let canTurnOn: Bool
    let status: (text: String, isProblem: Bool)

    public init(isEnabled: Binding<Bool>, canTurnOn: Bool, status: (text: String, isProblem: Bool)) {
        _isEnabled = isEnabled
        self.canTurnOn = canTurnOn
        self.status = status
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Toggle(L("Keep muted notices the same as on the Hub"), isOn: $isEnabled)
                .disabled(!canTurnOn && !isEnabled)
            Text(L("Muting here also holds back the Hub's Slack, and muting on the Hub also holds back this Mac's notice. \"Notify again\" works on both too. Detection and recording go on."))
                .fixedSize(horizontal: false, vertical: true)
            Text(L("This is for threats and honeypots. Outbound anomalies, and anything whose application and destination cannot be told for certain, are muted on one side only."))
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Text(L("Sent: the application and destination you muted (for a honeypot, the device's address and the ports), when, and until when. Your notes are not sent."))
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !status.text.isEmpty {
                Text(status.text).foregroundStyle(status.isProblem ? Color.orange : Color.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .font(.callout)
    }
}

/// The notices held back now, and how many each has held back. Nothing at all
/// when nothing was ever muted.
public struct AgentMutedNoticesPanel: View {
    let mutes: NotificationMuteList
    let now: Date
    @Binding var showsEnded: Bool
    let restore: (NotificationMute) -> Void

    public init(
        mutes: NotificationMuteList, now: Date, showsEnded: Binding<Bool>,
        restore: @escaping (NotificationMute) -> Void
    ) {
        self.mutes = mutes
        self.now = now
        _showsEnded = showsEnded
        self.restore = restore
    }

    public var body: some View {
        let active = mutes.active(at: now), ended = mutes.ended(at: now)
        if !active.isEmpty || !ended.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    if !active.isEmpty {
                        Text(L("Muted notices")).font(.title3.bold())
                        Text(mutes.sharing.isEnabled
                            ? L("Only the notices are held back. Detection and recording go on.")
                            : L("Only the macOS notice is held back. Detection and recording go on."))
                            .font(.callout).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if !ended.isEmpty {
                        Button(showsEnded ? L("Hide the ones that ended") : L("Show %lld that ended", ended.count)) {
                            showsEnded.toggle()
                        }
                        .buttonStyle(.link)
                    }
                }
                if !active.isEmpty {
                    AgentCardGrid(minimumCardWidth: 300, spacing: 12) {
                        ForEach(active) { card($0) }
                    }
                }
                if showsEnded, !ended.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(ended) { endedRow($0) }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.gray.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
                }
            }
        }
    }

    private func card(_ mute: NotificationMute) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label(mute.subject.kindTitle, systemImage: mute.subject.symbol)
                    .font(.caption.bold()).foregroundStyle(mute.subject.tint)
                Spacer()
                Text(AgentMuteText.remaining(until: mute.expiresAt, now: now)).font(.caption.bold())
            }
            Text(mute.subject.who).font(.headline).lineLimit(1).truncationMode(.middle)
            Text(mute.subject.place).font(.callout).monospaced().lineLimit(1).truncationMode(.middle)
            if !mute.note.isEmpty {
                Text(L("Note: %@", mute.note)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
            if let reach = mutes.reach(of: mute) { reachLabel(reach) }
            HStack {
                Text(L("Held back: %lld", mute.held)).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button(L("Notify again")) { restore(mute) }
                    .accessibilityLabel(L("Notify again: %@", "\(mute.subject.who) → \(mute.subject.place)"))
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.gray.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).stroke(Color.gray.opacity(0.25), lineWidth: 1) }
        .help([mute.subject.who, mute.subject.place, mute.note].filter { !$0.isEmpty }.joined(separator: "\n"))
    }

    private func reachLabel(_ reach: NotificationMuteReach) -> some View {
        let (text, symbol): (String, String) = switch reach {
        case .hubToo: (L("The Hub's Slack is held back too"), "checkmark.circle")
        case .madeOnHub: (L("Muted on the Hub"), "arrow.down.circle")
        case .waiting: (L("The Hub does not know yet"), "clock")
        case .onlyHere: (L("Muted on this Mac only"), "laptopcomputer")
        }
        return Label(text, systemImage: symbol).font(.caption).fixedSize(horizontal: false, vertical: true)
    }

    private func endedRow(_ mute: NotificationMute) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(mute.subject.kindTitle) · \(mute.subject.who) → \(mute.subject.place)")
                .lineLimit(1).truncationMode(.middle)
                .help(mute.note)
            Spacer()
            Text(L("Held back: %lld", mute.held))
            Text(mute.isEndedOnHub
                ? L("Ended on the Hub: %@", AgentMuteText.moment(mute.endedAt))
                : mute.state(at: now) == .removed
                ? L("You ended it: %@", AgentMuteText.moment(mute.endedAt))
                : L("Ended: %@", AgentMuteText.moment(mute.endedAt)))
        }
        .font(.caption).foregroundStyle(.secondary)
    }
}

/// Chooses what to mute, for how long, and says what is told all the same.
public struct AgentMuteSheet: View {
    let choices: [AgentMuteChoice]
    let sharesWithHub: Bool
    let sendsToHub: Bool
    let now: Date
    /// False when there are already as many as are kept.
    let mute: (NotificationMuteSubject, Int, String) -> Bool
    let close: () -> Void
    @State private var chosen: String?
    @State private var days = 7
    @State private var note = ""
    @State private var isFull = false

    public init(
        choices: [AgentMuteChoice], sharesWithHub: Bool = false, sendsToHub: Bool = false, now: Date = Date(),
        mute: @escaping (NotificationMuteSubject, Int, String) -> Bool, close: @escaping () -> Void
    ) {
        self.choices = choices
        self.sharesWithHub = sharesWithHub
        self.sendsToHub = sendsToHub
        self.now = now
        self.mute = mute
        self.close = close
        let first = choices.first { $0.obstacle == nil }
        _chosen = State(initialValue: first?.id)
        // A device is told apart by its address, and an address moves on.
        _days = State(initialValue: first?.subject?.kind == .decoyPort ? 1 : 7)
    }

    private var selected: AgentMuteChoice? { choices.first { $0.id == chosen && $0.obstacle == nil } }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(L("Mute for a time")).font(.title3.bold())
            VStack(alignment: .leading, spacing: 8) {
                Text(L("What to mute")).font(.callout.bold())
                if choices.count > 6 {
                    ScrollView { choiceList }.frame(height: 210)
                } else {
                    choiceList
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                Text(L("Until when")).font(.callout.bold())
                HStack(spacing: 10) {
                    Picker(L("Until when"), selection: $days) {
                        ForEach(NotificationMuteList.dayChoices, id: \.self) { count in
                            Text(count == 1 ? L("1 day") : L("%lld days", count)).tag(count)
                        }
                    }
                    .pickerStyle(.segmented).labelsHidden().frame(width: 220)
                    Text(L("until %@", AgentMuteText.moment(now.addingTimeInterval(TimeInterval(days) * 86_400))))
                        .font(.callout).foregroundStyle(.secondary)
                }
                if selected?.subject?.kind == .decoyPort {
                    remark(L("A device is told apart by its IP address. If the address changes, this may mute another device."))
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                Text(L("Note (optional)")).font(.callout.bold())
                TextField(L("Note (optional)"), text: $note).textFieldStyle(.roundedBorder).labelsHidden()
            }
            if let subject = selected?.subject {
                VStack(alignment: .leading, spacing: 5) {
                    Text(L("You are still told when")).font(.callout.bold())
                    ForEach(Self.stillTold(subject), id: \.self) { line in
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Image(systemName: "bell").font(.caption).foregroundStyle(Color.accentColor)
                            Text(line).font(.callout).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.accentColor.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
            }
            if let hub = selected?.subject.flatMap({ subject in
                sharesWithHub ? AgentMuteText.reachesHub(subject) : sendsToHub ? AgentMuteText.missesHub(subject) : nil
            }) {
                Text(hub).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if isFull {
                Text(L("%lld are muted already, the most there can be. Let one notify again first.", NotificationMuteList.capacity))
                    .font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button(L("Cancel"), action: close).keyboardShortcut(.cancelAction)
                Button(L("Mute")) {
                    guard let subject = selected?.subject else { return }
                    if mute(subject, days, note) { close() } else { isFull = true }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(selected == nil)
            }
        }
        .padding(18)
        .frame(width: 440, alignment: .topLeading)
    }

    private var choiceList: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(choices) { choice in
                Button { chosen = choice.id } label: { row(choice) }
                    .buttonStyle(.plain)
                    .disabled(choice.obstacle != nil)
                    .accessibilityAddTraits(choice.id == chosen ? .isSelected : [])
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func row(_ choice: AgentMuteChoice) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: choice.id == chosen ? "largecircle.fill.circle" : "circle")
                .foregroundStyle(choice.id == chosen ? Color.accentColor : Color.secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(choice.title).lineLimit(2).truncationMode(.middle)
                    .foregroundStyle(choice.obstacle == nil ? Color.primary : Color.secondary)
                switch choice.obstacle {
                case .unknownApplication: remark(L("Traffic whose application is not known cannot be muted"))
                case .alreadyMuted: remark(L("Muted already"))
                case nil:
                    if !choice.detail.isEmpty { remark(choice.detail) }
                    if choice.restIsUnusual {
                        remark(L("The rest was unusual on its own, so muting this alone would not have stopped this notice"))
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .help(choice.title)
    }

    private func remark(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    static func stillTold(_ subject: NotificationMuteSubject) -> [String] {
        switch subject.kind {
        case .threat:
            return [
                L("Another application reaches the same destination"),
                L("%@ reaches another destination on a threat list", subject.who),
            ]
        case .outboundAnomaly:
            return [
                L("The rest is a lot on its own (at least the larger of 100 MB and three times the usual)"),
                L("Traffic is spread over many destinations"),
            ]
        case .decoyPort:
            return [L("This device tries another honeypot port"), L("Another device tries one")]
        }
    }
}
