import EgressViewAgentCore
import SwiftUI

/// What the decoy-port badge shows, and what was tried, kept on this Mac so
/// that it works with no Hub.
@MainActor
public final class AgentDecoyWatchModel: ObservableObject {
    public static let shared = AgentDecoyWatchModel(defaults: .standard)
    static let logKey = "decoyAttemptLog"
    /// The extension is asked once a minute while the window is open. An
    /// answer older than this no longer says what is running now.
    static let answerStaleAfter: TimeInterval = 180

    @Published public private(set) var state: DecoyWatchState = .monitoringOff
    @Published public private(set) var log: DecoyAttemptLog

    private let defaults: UserDefaults
    private var monitoringActive = false
    private var countingEnabled = false
    private var answer: (running: Bool, at: Date)?

    public init(defaults: UserDefaults) {
        self.defaults = defaults
        log = defaults.data(forKey: Self.logKey)
            .flatMap { try? JSONDecoder().decode(DecoyAttemptLog.self, from: $0) } ?? DecoyAttemptLog()
    }

    public func update(monitoringActive: Bool, countingEnabled: Bool, now: Date = Date()) {
        // An answer from before either was switched describes something else.
        if monitoringActive != self.monitoringActive || countingEnabled != self.countingEnabled { answer = nil }
        self.monitoringActive = monitoringActive
        self.countingEnabled = countingEnabled
        refresh(now: now)
    }

    /// The extension's answer. Nil comes from an extension too old to say.
    public func extensionAnswered(packetFilterRunning: Bool?, now: Date = Date()) {
        answer = packetFilterRunning.map { ($0, now) }
        refresh(now: now)
    }

    public func refresh(now: Date = Date()) {
        let current = answer.flatMap { now.timeIntervalSince($0.at) < Self.answerStaleAfter ? $0.running : nil }
        let next = DecoyWatchState.evaluate(
            monitoringActive: monitoringActive, countingEnabled: countingEnabled, packetFilterRunning: current
        )
        if next != state { state = next }
    }

    public func record(_ summaries: [InboundProbeSummary], now: Date = Date()) {
        if log.record(summaries, now: now) { save() }
    }

    public func settle(_ told: [DecoyAttempt], now: Date = Date()) {
        guard !told.isEmpty else { return }
        log.settle(told, now: now)
        save()
    }

    private func save() { defaults.set(try? JSONEncoder().encode(log), forKey: Self.logKey) }
}

/// The badge at the top of the window: green while an attempt on a decoy port
/// would be seen. What it stands for and what was tried is behind the pointer.
public struct AgentDecoyBadge: View {
    let state: DecoyWatchState
    let attempts: [DecoyAttempt]

    public init(state: DecoyWatchState, attempts: [DecoyAttempt]) {
        self.state = state
        self.attempts = attempts
    }

    public var body: some View {
        face
            .contentShape(Capsule())
            .agentHoverPopover { AgentDecoyDetail(state: state, attempts: attempts) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(L("Honeypots"))
            .accessibilityValue(AgentDecoyDetail.title(state))
    }

    /// The badge without the pointer's popover, which an offscreen renderer
    /// cannot draw.
    public var face: some View {
        Label {
            Text(L("Honeypots")).foregroundStyle(.primary)
        } icon: {
            Image(systemName: symbol).foregroundStyle(tint)
        }
        .font(.callout)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(tint.opacity(0.12), in: Capsule())
        .fixedSize()
    }

    private var symbol: String {
        switch state {
        case .watching: return "checkmark.shield.fill"
        case .checking: return "shield"
        case .countingOff, .monitoringOff: return "shield.slash"
        case .notRunning: return "exclamationmark.shield.fill"
        }
    }

    private var tint: Color {
        switch state {
        case .watching: return .green
        case .notRunning: return .orange
        case .checking, .countingOff, .monitoringOff: return .secondary
        }
    }
}

public struct AgentDecoyDetail: View {
    static let shownAttempts = 5
    let state: DecoyWatchState
    let attempts: [DecoyAttempt]

    public init(state: DecoyWatchState, attempts: [DecoyAttempt]) {
        self.state = state
        self.attempts = attempts
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(L("EgressView Honeypots")).font(.headline)
                Text(Self.title(state)).font(.callout.weight(.semibold))
            }
            note(Self.explanation(state))
            Divider()
            Text(L("Honeypots on this Mac")).font(.callout.weight(.semibold))
            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
                ForEach(DecoyService.allCases, id: \.self) { service in
                    GridRow {
                        Text(Self.name(service))
                        Text(verbatim: "TCP " + service.ports.map(String.init).joined(separator: ", "))
                            .monospacedDigit().foregroundStyle(.secondary)
                    }
                }
            }
            .font(.callout)
            note(L("EgressView opens no port and sends no answer. It only notices attempts by devices on your LAN, from the packet headers."))
            Divider()
            Text(L("Recent attempts")).font(.callout.weight(.semibold))
            AgentDecoyAttemptList(attempts: Array(attempts.prefix(Self.shownAttempts)))
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    static func title(_ state: DecoyWatchState) -> String {
        switch state {
        case .watching: return L("The honeypot ports are being watched")
        case .checking: return L("Checking the honeypot ports")
        case .countingOff: return L("The honeypot ports are not being watched")
        case .monitoringOff: return L("Network monitoring is not running")
        case .notRunning: return L("The honeypot ports cannot be watched")
        }
    }

    static func explanation(_ state: DecoyWatchState) -> String {
        switch state {
        case .watching:
            return L("Nobody should need these ports on this Mac, so a device that tries one is worth a look. Green means the watch is working, not that the network is safe.")
        case .checking:
            return L("Waiting for the network extension to answer.")
        case .countingOff:
            return L("To watch them, turn on \"Count them from packet headers\" in Settings > Data Enrichment. It works without a Hub, and uses more CPU.")
        case .monitoringOff:
            return L("The honeypot ports are watched only while network monitoring is running.")
        case .notRunning:
            return L("Header counting is on, but macOS is not running the packet filter. Turn \"Count them from packet headers\" off and on again in Settings > Data Enrichment.")
        }
    }

    public static func name(_ service: DecoyService) -> String {
        switch service {
        case .telnet: return L("Telnet")
        case .remoteDesktop: return L("Remote Desktop")
        case .windowsRemoteManagement: return L("Windows remote management")
        }
    }
}

/// Who tried what and when. Shared by the badge and the notification history.
public struct AgentDecoyAttemptList: View {
    let attempts: [DecoyAttempt]

    public init(attempts: [DecoyAttempt]) { self.attempts = attempts }

    public var body: some View {
        if attempts.isEmpty {
            Text(L("None in the last 30 days."))
                .font(.caption).foregroundStyle(.secondary)
        } else {
            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
                ForEach(attempts) { attempt in
                    GridRow {
                        Text(DateFormatter.localizedString(from: attempt.at, dateStyle: .short, timeStyle: .short))
                            .foregroundStyle(.secondary)
                        Text(verbatim: attempt.sourceAddress).monospaced().textSelection(.enabled)
                            .lineLimit(1).truncationMode(.middle)
                        Text(verbatim: Self.ports(attempt))
                    }
                }
            }
            .font(.caption)
        }
    }

    static func ports(_ attempt: DecoyAttempt) -> String {
        attempt.ports.map { port in
            DecoyService(port: port).map { "\(AgentDecoyDetail.name($0)) (\(port))" } ?? String(port)
        }.joined(separator: ", ")
    }
}
