import AppKit
import EgressViewAgentCore
import SwiftUI

/// What the decoy-port badge shows, and what was tried, kept on this Mac so
/// that it works with no Hub.
@MainActor
public final class AgentDecoyWatchModel: ObservableObject {
    public static let shared = AgentDecoyWatchModel(defaults: .standard)
    static let logKey = "decoyAttemptLog"
    static let disabledKey = "decoyWatchDisabled"
    static let internetNoticesKey = "internetArrivalNotices"
    /// The extension is asked once a minute while the window is open. An
    /// answer older than this no longer says what is running now.
    static let answerStaleAfter: TimeInterval = 180

    @Published public private(set) var state: DecoyWatchState = .monitoringOff
    @Published public private(set) var log: DecoyAttemptLog
    /// Whether this Mac's own IPv4 address is one of the internet's (P3-225).
    @Published public private(set) var isDirectlyOnInternet = false
    @Published private var arrivals: InternetArrivals?
    /// On unless the person turned it off. Off, an attempt is not kept, told
    /// or sent; what was kept before stays in the list.
    @Published public var isEnabled: Bool {
        didSet {
            defaults.set(!isEnabled, forKey: Self.disabledKey)
            refresh()
        }
    }

    private let defaults: UserDefaults
    private var monitoringActive = false
    private var countingEnabled = false
    private var answer: (running: Bool, at: Date)?
    private var arrivalsAt = Date.distantPast
    private var internetNotices: InternetArrivalNotices

    public init(defaults: UserDefaults) {
        self.defaults = defaults
        isEnabled = !defaults.bool(forKey: Self.disabledKey)
        log = defaults.data(forKey: Self.logKey)
            .flatMap { try? JSONDecoder().decode(DecoyAttemptLog.self, from: $0) } ?? DecoyAttemptLog()
        internetNotices = defaults.data(forKey: Self.internetNoticesKey)
            .flatMap { try? JSONDecoder().decode(InternetArrivalNotices.self, from: $0) } ?? InternetArrivalNotices()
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
            isEnabled: isEnabled, monitoringActive: monitoringActive, countingEnabled: countingEnabled,
            packetFilterRunning: current
        )
        if next != state { state = next }
        if arrivals != nil, now.timeIntervalSince(arrivalsAt) >= Self.answerStaleAfter { arrivals = nil }
    }

    public func record(_ summaries: [InboundProbeSummary], now: Date = Date()) {
        if isEnabled, log.record(summaries, now: now) { save() }
    }

    /// The extension's count for the hour up to now.
    public func record(_ internet: InternetArrivals, now: Date = Date()) {
        arrivalsAt = now
        if arrivals != internet { arrivals = internet }
    }

    public func checkAddresses(_ addresses: [InternetReach.LocalAddress] = InternetReach.localAddresses()) {
        let direct = InternetReach.isDirect(addresses)
        if direct != isDirectlyOnInternet { isDirectlyOnInternet = direct }
    }

    /// What to say about the internet beside the LAN attempts, or nil on an
    /// ordinary network with nothing to say.
    public var internet: AgentInternetGlance? {
        guard isEnabled else { return nil }
        return AgentInternetGlance(isDirect: isDirectlyOnInternet, arrivals: arrivals)
    }

    /// The arrivals to tell the person about, once on each network.
    public func dueInternetNotice(
        current: [InternetReach.LocalAddress] = InternetReach.localAddresses()
    ) -> (network: String, arrivals: InternetArrivals)? {
        guard isEnabled, let arrivals, let network = internetNotices.due(arrivals, current: current) else { return nil }
        return (network, arrivals)
    }

    public func settleInternetNotice(_ network: String) {
        internetNotices.settle(network)
        defaults.set(try? JSONEncoder().encode(internetNotices), forKey: Self.internetNoticesKey)
    }

    public func forHub(_ summaries: [InboundProbeSummary]) -> [InboundProbeSummary] {
        isEnabled ? summaries : summaries.withoutDecoyPorts
    }

    public var unseen: [DecoyAttempt] { isEnabled ? log.unseen : [] }

    public func due(now: Date, mutes: NotificationMuteList = NotificationMuteList()) -> [DecoyAttempt] {
        isEnabled ? log.due(now: now, mutes: mutes) : []
    }

    /// The attempts a mute held back, not counted yet today.
    public func newlyHeld(now: Date, mutes: NotificationMuteList) -> [(attempt: DecoyAttempt, mute: NotificationMute)] {
        guard isEnabled else { return [] }
        return log.held(now: now, mutes: mutes).filter {
            mutes.isNewlyHeld($0.mute, about: $0.attempt.sourceAddress, now: now)
        }
    }

    public func settle(_ told: [DecoyAttempt], now: Date = Date()) {
        guard !told.isEmpty else { return }
        log.settle(told, now: now)
        save()
    }

    /// What a card says about a period, the same on both tabs.
    public func glance(from start: Date?, to end: Date?) -> AgentDecoyGlance {
        var counted: String?
        if let start, let end {
            let inPeriod = isEnabled ? log.attempts(from: start, to: end).count : 0
            // A dash when nothing was watched and nothing came: zero would say
            // the ports were watched and quiet.
            counted = inPeriod == 0 && state != .watching ? "—"
                : log.mayHaveDropped(from: start) ? "≥ \(inPeriod)" : inPeriod.formatted()
        }
        return AgentDecoyGlance(
            state: state, count: counted, attempts: log.attempts, unseen: unseen, internet: internet
        )
    }

    /// The same period for an AI question, with who tried and where.
    public func insight(from start: Date, to end: Date) -> AgentLocalInsightHoneypots {
        AgentLocalInsightHoneypots(
            watching: state == .watching, attempts: isEnabled ? log.attempts(from: start, to: end) : [],
            attemptsAreAtLeast: isEnabled && log.mayHaveDropped(from: start)
        )
    }

    public func markSeen(_ shown: [DecoyAttempt]) {
        if log.markSeen(shown) { save() }
    }

    private func save() { defaults.set(try? JSONEncoder().encode(log), forKey: Self.logKey) }
}

/// The badge at the top of the window: green while an attempt on a decoy port
/// would be seen, and pulsing yellow from an attempt until somebody has looked
/// at it. What it stands for and what was tried is behind the pointer.
public struct AgentDecoyBadge: View {
    let state: DecoyWatchState
    let attempts: [DecoyAttempt]
    let unseen: [DecoyAttempt]
    let internet: AgentInternetGlance?
    let onSeen: ([DecoyAttempt]) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(
        state: DecoyWatchState, attempts: [DecoyAttempt], unseen: [DecoyAttempt] = [],
        internet: AgentInternetGlance? = nil,
        onSeen: @escaping ([DecoyAttempt]) -> Void = { _ in }
    ) {
        self.state = state
        self.attempts = attempts
        self.unseen = unseen
        self.internet = internet
        self.onSeen = onSeen
    }

    public var body: some View {
        label
            .background {
                if unseen.isEmpty {
                    Capsule().fill(tint.opacity(0.12))
                } else {
                    AgentAttentionPulse(isMoving: !reduceMotion)
                }
            }
            .contentShape(Capsule())
            .agentHoverPopover(onRead: { onSeen(unseen) }) {
                AgentDecoyDetail(state: state, attempts: attempts, unseen: unseen, internet: internet)
            }
            .accessibilityLabel(title)
            .accessibilityValue(AgentDecoyDetail.title(state))
    }

    /// The badge without the pointer's popover and without movement, neither
    /// of which an offscreen renderer can draw.
    public var face: some View {
        label.background(
            unseen.isEmpty ? tint.opacity(0.12) : Color(nsColor: AgentAttentionColor.strong), in: Capsule()
        )
    }

    private var label: some View {
        Label {
            Text(title).foregroundStyle(unseen.isEmpty ? Color.primary : .black)
        } icon: {
            Image(systemName: symbol).foregroundStyle(unseen.isEmpty ? tint : .black)
        }
        .font(.callout)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .fixedSize()
    }

    private var title: String {
        if !unseen.isEmpty { return L("Honeypots: %lld new", unseen.deviceCount) }
        switch state {
        case .notRunning: return L("Honeypots (stopped)")
        case .switchedOff: return L("Honeypots (off)")
        case .watching, .checking, .countingOff, .monitoringOff: return L("Honeypots")
        }
    }

    private var symbol: String {
        if !unseen.isEmpty { return "exclamationmark.shield.fill" }
        return state.symbol
    }

    private var tint: Color { state.tint }
}

private extension DecoyWatchState {
    var symbol: String {
        switch self {
        case .watching: return "checkmark.shield.fill"
        case .checking: return "shield"
        case .switchedOff, .countingOff, .monitoringOff: return "shield.slash"
        case .notRunning: return "exclamationmark.shield.fill"
        }
    }

    var tint: Color {
        switch self {
        case .watching: return .green
        case .notRunning: return .orange
        case .switchedOff, .checking, .countingOff, .monitoringOff: return .secondary
        }
    }
}

/// The two ends of the pulse. Black text is readable on both, in light and in
/// dark, and they are far enough apart in brightness to be seen as a pulse: a
/// pale yellow instead of the amber (1.29:1) looked like no movement at all on
/// a real screen. The Windows Agent uses the same two.
public enum AgentAttentionColor {
    public static let strong = NSColor(srgbRed: 1.0, green: 0.80, blue: 0.0, alpha: 1)
    public static let dim = NSColor(srgbRed: 184 / 255, green: 116 / 255, blue: 0, alpha: 1)
}

/// The yellow dot on the menu bar icon.
public enum AgentAttentionMark {
    /// Beside the foot of the E. The dot at the top right is what tells
    /// monitoring, paused and needs attention apart, and must stay in sight.
    static func rect(onIcon icon: NSRect) -> NSRect {
        let unit = icon.width / 18
        return NSRect(x: icon.minX + 10.9 * unit, y: icon.minY + 1.8 * unit, width: 6 * unit, height: 6 * unit)
    }

    public static func draw(onIcon icon: NSRect) {
        guard icon.width > 0 else { return }
        // A dark rim, so it can be told from a light menu bar.
        let circle = NSBezierPath(ovalIn: rect(onIcon: icon).insetBy(dx: 0.4, dy: 0.4))
        AgentAttentionColor.strong.setFill()
        circle.fill()
        NSColor.black.withAlphaComponent(0.55).setStroke()
        circle.lineWidth = 0.75
        circle.stroke()
    }
}

/// A capsule that goes between yellow and amber, two seconds there and back.
/// Only the background moves, so the words stay readable throughout. Drawn by
/// Core Animation, which costs this process nothing while it runs.
private struct AgentAttentionPulse: NSViewRepresentable {
    let isMoving: Bool

    final class PulseView: NSView {
        var isMoving = false { didSet { if isMoving != oldValue { animate() } } }

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            layer?.backgroundColor = AgentAttentionColor.strong.cgColor
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { nil }

        override func layout() {
            super.layout()
            layer?.cornerRadius = bounds.height / 2
        }

        // An animation does not survive its layer leaving the window.
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            animate()
        }

        private func animate() {
            layer?.removeAnimation(forKey: "pulse")
            guard isMoving, window != nil else { return }
            let pulse = CABasicAnimation(keyPath: "backgroundColor")
            pulse.fromValue = AgentAttentionColor.strong.cgColor
            pulse.toValue = AgentAttentionColor.dim.cgColor
            pulse.duration = 1
            pulse.autoreverses = true
            pulse.repeatCount = .infinity
            pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            pulse.isRemovedOnCompletion = false
            layer?.add(pulse, forKey: "pulse")
        }
    }

    func makeNSView(context: Context) -> PulseView { PulseView() }
    func updateNSView(_ view: PulseView, context: Context) { view.isMoving = isMoving }
}

public struct AgentDecoyDetail: View {
    static let shownAttempts = 5
    let state: DecoyWatchState
    let attempts: [DecoyAttempt]
    let unseen: [DecoyAttempt]
    let internet: AgentInternetGlance?
    /// The card on the Insights tab lists more, and says what it left out and
    /// what of it goes along with a question to AI.
    var onInsights = false
    /// Offered on the card only: a popover of the pointer closes on the way to
    /// a button.
    var muting: AgentMuting?
    var askToMute: (AgentMuteChoice) -> Void = { _ in }

    public init(
        state: DecoyWatchState, attempts: [DecoyAttempt], unseen: [DecoyAttempt] = [],
        internet: AgentInternetGlance? = nil
    ) {
        self.state = state
        self.attempts = attempts
        self.unseen = unseen
        self.internet = internet
    }

    init(
        onInsights glance: AgentDecoyGlance, muting: AgentMuting? = nil,
        askToMute: @escaping (AgentMuteChoice) -> Void = { _ in }
    ) {
        self.init(state: glance.state, attempts: glance.attempts, unseen: glance.unseen, internet: glance.internet)
        onInsights = true
        self.muting = muting
        self.askToMute = askToMute
    }

    /// Every unseen attempt is listed, however many: opening this is what
    /// marks them as seen.
    private var listed: [DecoyAttempt] {
        let waiting = Set(unseen.map(\.id))
        let last = attempts.lastIndex { waiting.contains($0.id) } ?? -1
        return Array(attempts.prefix(max(onInsights ? 20 : Self.shownAttempts, last + 1)))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(L("EgressView Honeypots")).font(.headline)
                Text(Self.title(state)).font(.callout.weight(.semibold))
            }
            if !unseen.isEmpty {
                Text(L("%lld device(s) tried since you last looked.", unseen.deviceCount)).font(.callout)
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
            if let internet {
                Divider()
                AgentInternetDetail(internet: internet, isWatching: state == .watching)
            }
            Divider()
            Text(L("Recent attempts from your LAN")).font(.callout.weight(.semibold))
            AgentDecoyAttemptList(attempts: listed)
            if onInsights, attempts.count > listed.count {
                note(L("%lld older attempt(s) are not listed.", attempts.count - listed.count))
            }
            if !attempts.isEmpty {
                note(L("An attempt does not mean anything was broken into. Apps that look for devices on the network can cause one too."))
            }
            // Off, nothing is notified, so there is nothing to mute.
            if let muting, state != .switchedOff, !listed.isEmpty {
                Divider()
                AgentDecoyMuteOffers(attempts: listed, muting: muting, ask: askToMute)
            }
            if onInsights {
                note(L("The attempts from your LAN in the period go along with a question to AI. The counts from the internet do not."))
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    static func title(_ state: DecoyWatchState) -> String {
        switch state {
        case .watching: return L("The honeypot ports are being watched")
        case .switchedOff: return L("The honeypot ports are not being watched")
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
        case .switchedOff:
            return L("You turned this off in Settings > Data Enrichment. An attempt is not listed, announced or sent to your Hub.")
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

/// What the honeypot card shows before it is opened.
public struct AgentDecoyGlance {
    let state: DecoyWatchState
    /// Attempts in the period. Nil when there is no period to count in.
    public let count: String?
    let attempts: [DecoyAttempt]
    let unseen: [DecoyAttempt]
    let internet: AgentInternetGlance?

    public init(
        state: DecoyWatchState, count: String?, attempts: [DecoyAttempt], unseen: [DecoyAttempt],
        internet: AgentInternetGlance? = nil
    ) {
        self.internet = internet
        self.state = state
        self.count = count
        self.attempts = attempts
        self.unseen = unseen
    }
}

/// The honeypot ports beside the counts on the Insights tab: how many attempts
/// this period, whether the watch works, and the newest two. The ports, what
/// the state means and the longer list open on a click. Being on the screen
/// marks nothing as seen; opening it does.
struct AgentDecoyCard: View {
    static let newest = 2
    let glance: AgentDecoyGlance
    @Binding var isOpen: Bool
    var muting: AgentMuting?
    let onSeen: ([DecoyAttempt]) -> Void
    @State private var isHovered = false
    /// The device being asked about, in the popover in place of the list. A
    /// sheet over a popover would close it.
    @State private var asking: AgentMuteChoice?
    /// The unseen ones when it was opened. One that comes in while it is open
    /// stays unseen.
    @State private var reading: [DecoyAttempt] = []

    var body: some View {
        Button { isOpen = true } label: {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 14) {
                    VStack(alignment: .leading, spacing: 7) {
                        Label(L("Honeypots"), systemImage: "shield.lefthalf.filled")
                            .font(.caption).foregroundStyle(.secondary)
                        if let count = glance.count {
                            Text(verbatim: count).font(.system(size: 24, weight: .semibold, design: .rounded))
                        }
                        status
                    }
                    .fixedSize()
                    Divider()
                    VStack(alignment: .leading, spacing: 7) {
                        Text(L("Recent attempts from your LAN")).font(.caption).foregroundStyle(.secondary)
                        newest
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .fixedSize(horizontal: false, vertical: true)
                if let internet = glance.internet {
                    Divider()
                    AgentInternetLine(internet: internet, isWatching: glance.state == .watching)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(
                Color.primary.opacity(isHovered || isOpen ? 0.1 : 0.055),
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help(L("Click to see the ports and the recent attempts."))
        .agentCopyMenu {
            AgentClipboard.lines([L("Honeypots"), glance.count, glance.internet?.title] + glance.attempts.prefix(Self.newest).map {
                "\(Self.time($0.at)) \($0.sourceAddress) \(Self.services($0))"
            })
        }
        .accessibilityElement(children: .combine)
        .onAppear { if isOpen { reading = glance.unseen } }
        .onChange(of: isOpen) { open in
            if open {
                reading = glance.unseen
            } else {
                onSeen(reading)
                reading = []
                asking = nil
            }
        }
        .popover(isPresented: $isOpen, arrowEdge: .bottom) {
            if let muting, let asking {
                muting.sheet([asking]) { self.asking = nil }
            } else {
                // As tall as what it says, and scrolling only past that.
                ScrollView {
                    AgentDecoyDetail(onInsights: glance, muting: muting, askToMute: { asking = $0 }).padding(16)
                }
                .frame(width: 440)
                .frame(maxHeight: 560)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private var status: some View {
        if glance.unseen.isEmpty {
            Label {
                Text(Self.shortTitle(glance.state)).foregroundStyle(.secondary)
            } icon: {
                Image(systemName: glance.state.symbol).foregroundStyle(glance.state.tint)
            }
            .font(.caption)
        } else {
            Text(L("New: %lld device(s)", glance.unseen.deviceCount))
                .font(.caption.weight(.semibold)).foregroundStyle(.black)
                .padding(.horizontal, 6)
                .background(Color(nsColor: AgentAttentionColor.strong), in: Capsule())
        }
    }

    @ViewBuilder
    private var newest: some View {
        if glance.attempts.isEmpty {
            Text(L("None in the last 30 days.")).font(.caption).foregroundStyle(.secondary)
        } else {
            Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 7) {
                ForEach(glance.attempts.prefix(Self.newest)) { attempt in
                    GridRow {
                        Text(verbatim: Self.time(attempt.at)).foregroundStyle(.secondary).fixedSize()
                        Text(verbatim: attempt.sourceAddress).monospaced().truncationMode(.middle)
                            .layoutPriority(1)
                        Text(verbatim: Self.services(attempt)).foregroundStyle(.secondary)
                    }
                    .lineLimit(1)
                }
            }
            .font(.callout)
        }
    }

    static func shortTitle(_ state: DecoyWatchState) -> String {
        switch state {
        case .watching: return L("Watching")
        case .checking: return L("Checking")
        case .switchedOff, .countingOff, .monitoringOff: return L("Not watching")
        case .notRunning: return L("Cannot watch")
        }
    }

    /// Without the year: nothing older than 30 days is kept.
    private static func time(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("Mdjmm")
        return formatter.string(from: date)
    }

    static func services(_ attempt: DecoyAttempt) -> String {
        DecoyService.allCases.filter { !Set($0.ports).isDisjoint(with: attempt.ports) }
            .map(AgentDecoyDetail.name).joined(separator: ", ")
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

/// The switch in Settings, under its heading. It says what keeps working, because the same
/// packet headers serve the data volume and the check for port probes.
public struct AgentDecoyWatchSettings: View {
    let countsPackets: Bool
    @ObservedObject private var watch: AgentDecoyWatchModel

    public init(countsPackets: Bool, watch: AgentDecoyWatchModel = .shared) {
        self.countsPackets = countsPackets
        self.watch = watch
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Toggle(isOn: $watch.isEnabled) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L("Watch the honeypot ports"))
                    Text(L("Tells you when a device on your LAN tries Telnet, Remote Desktop or Windows remote management on this Mac. No port is opened. With this off, an attempt is not listed, announced or sent to your Hub; data volume and the check for devices that try many ports are not affected."))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Text(L("It also tells you, once on each network, when connection requests reach this Mac from the internet. Those are only counted: the count stays on this Mac and is not sent to your Hub or to AI."))
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if watch.isEnabled, !countsPackets {
                Text(L("Not working now: it needs \"Count them from packet headers\" above."))
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
        }
    }
}

/// The honeypot tile's popover on Network status: this period's attempts.
public struct AgentDecoyPeriodDetail: View {
    let state: DecoyWatchState
    let attempts: [DecoyAttempt]
    let mayHaveDropped: Bool

    public init(state: DecoyWatchState, attempts: [DecoyAttempt], mayHaveDropped: Bool) {
        self.state = state
        self.attempts = attempts
        self.mayHaveDropped = mayHaveDropped
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L("EgressView Honeypots")).font(.headline)
            Text(L("%lld attempt(s) from %lld device(s) in this period.", attempts.count, attempts.deviceCount))
                .font(.callout.weight(.semibold))
            Text(AgentDecoyDetail.title(state)).font(.callout)
            if mayHaveDropped {
                note(L("Only the newest 500 attempts are kept, so there may have been more."))
            }
            AgentDecoyAttemptList(attempts: Array(attempts.prefix(AgentDecoyDetail.shownAttempts)))
            if attempts.count > AgentDecoyDetail.shownAttempts {
                note(L("%lld older attempt(s) are not listed.", attempts.count - AgentDecoyDetail.shownAttempts))
            }
            note(L("Click to see every attempt in the Insights tab."))
        }
        .frame(width: 340, alignment: .leading)
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}
