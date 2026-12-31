import EgressViewAgentUI
import Combine
import EgressViewAgentCore
import Foundation
import os
@preconcurrency import UserNotifications

/// Keeps every notification explicit about the event that caused it.
/// An action alone (for example, "open Settings") does not tell the user why
/// the Agent interrupted them, especially when it is read later in History.
func notificationExplanation(reason: String, action: String? = nil) -> String {
    guard let action, !action.isEmpty else { return L("Why: %@", reason) }
    return L("Why: %@\n%@", reason, action)
}

struct AgentNotificationHistoryEntry: Codable, Identifiable, Equatable {
    let id: UUID
    let date: Date
    let kind: AgentNotificationKind
    let title: String
    let body: String
    let delivered: Bool
    /// What the notice was about, beyond what fits in it. Absent in entries
    /// written before 0.5.97 and for kinds that have nothing more to say.
    let details: AgentNotificationDetails?
    /// Kept from macOS by a mute the person made. Absent before 0.5.182.
    var heldByMute: Bool? = nil

    var deliveryText: String {
        if heldByMute == true { return L("Muted, so it was not sent to macOS") }
        return delivered ? L("Sent to macOS") : L("Not sent to macOS")
    }

    var deliverySymbol: String {
        if heldByMute == true { return "bell.slash" }
        return delivered ? "checkmark.circle" : "exclamationmark.circle"
    }

    /// Held back on request is not a problem; refused by macOS may be one.
    var deliveryNeedsAttention: Bool { !delivered && heldByMute != true }

    /// What of this notice can be muted (P3-216 C2-A). Empty when nothing can:
    /// the Agent's own trouble, a notice kept before its details were, and
    /// traffic spread over many destinations, which a mute never holds back.
    func muteChoices(_ mutes: NotificationMuteList, now: Date) -> [AgentMuteChoice] {
        guard heldByMute != true, let details else { return [] }
        var choices = details.outboundAnomaly.map { AgentMuteChoice.outbound($0, mutes: mutes, now: now) } ?? []
        choices += AgentMuteChoice.decoys(details.decoyAttempts ?? [], mutes: mutes, now: now)
        for threat in details.threats ?? [] {
            let subject = NotificationMuteSubject(
                threatFrom: threat.application, hostname: threat.hostname, address: threat.address
            )
            let title = "\(subject?.who ?? L("Unknown")) → \(subject?.place ?? threat.hostname ?? threat.address)"
            guard !choices.contains(where: { $0.id == title }) else { continue }
            choices.append(AgentMuteChoice(
                id: title, subject: subject, title: title,
                detail: L("On %1$@ · %2$lld connections", threat.feed ?? L("Unknown"), threat.connections),
                isMuted: mutes.mute(for: subject, at: now) != nil
            ))
        }
        return choices.contains { $0.subject != nil } ? choices : []
    }

    /// Why a notice of a kind that can be muted has nothing to mute. Nil for
    /// the other kinds, and for one that was held back already.
    var muteObstacle: String? {
        guard heldByMute != true else { return nil }
        switch kind {
        case .outboundAnomaly:
            return AgentMuteChoice.obstacle(outbound: details?.outboundAnomaly)
        case .threat:
            if details?.internetArrivals != nil { return L("This is told once on each network, so there is nothing to mute") }
            return details?.threats?.isEmpty == false
                ? L("Traffic whose application is not known cannot be muted") : AgentMuteChoice.obstacleNotRecorded
        case .monitoring, .hubDelivery, .threatIntelChange, .recovery, .newVersion:
            return nil
        }
    }
}

/// Kept with a notice so the history can answer "which one, and how much?"
/// after the moment has passed.
///
/// A threat notice says only how many destinations matched, because macOS can
/// show it on the lock screen and the destinations stay inside EgressView. The
/// history is inside EgressView, so it keeps them.
struct AgentNotificationDetails: Codable, Equatable {
    var outboundAnomaly: OutboundAnomalyRecord?
    var threats: [AgentThreatNotificationDetail]?
    /// Matches in the same notice beyond those kept, so a list cut short says so.
    var moreThreats: Int?
    /// The devices a decoy-port notice was about. The notice names none.
    var decoyAttempts: [DecoyAttempt]?
    /// The hour a notice about requests from the internet was sent in.
    var internetArrivals: InternetArrivals?
}

/// One match, as it stood when the notice went out.
struct AgentThreatNotificationDetail: Codable, Equatable, Identifiable {
    let address: String
    let hostname: String?
    let application: String
    let matchedValue: String
    let indicatorKind: String
    let feed: String?
    let reason: String?
    let confidence: String
    let connections: Int
    let bytes: UInt64
    let bytesArePartial: Bool
    let firstSeen: Date
    let lastSeen: Date

    var id: String { "\(address)|\(hostname ?? "")|\(application)|\(matchedValue)" }

    init(_ finding: ThreatFinding) {
        address = finding.candidate.address
        hostname = finding.candidate.hostname
        application = finding.candidate.processName
        matchedValue = finding.match.matchedValue
        indicatorKind = finding.match.indicator.kind.rawValue
        feed = finding.match.indicator.source
        reason = finding.match.indicator.tag
        confidence = finding.match.indicator.confidence.rawValue
        connections = finding.candidate.sessionCount
        bytes = finding.candidate.bytes
        bytesArePartial = finding.candidate.bytesArePartial
        firstSeen = finding.candidate.firstObservedAt
        lastSeen = finding.candidate.lastObservedAt
    }
}

@MainActor
final class AgentUserNotifier: ObservableObject, NotificationMuteHolding {
    enum PermissionState { case unknown, allowed, denied }
    static let shared = AgentUserNotifier()

    @Published var threatDetectionsEnabled: Bool { didSet { save(threatDetectionsEnabled, Keys.threat) } }
    @Published var monitoringEnabled: Bool { didSet { save(monitoringEnabled, Keys.monitoring) } }
    @Published var hubDeliveryEnabled: Bool { didSet { save(hubDeliveryEnabled, Keys.hub) } }
    @Published var threatIntelChangesEnabled: Bool { didSet { save(threatIntelChangesEnabled, Keys.intel) } }
    @Published var outboundAnomaliesEnabled: Bool { didSet { save(outboundAnomaliesEnabled, Keys.anomaly) } }
    @Published var recoveryEnabled: Bool { didSet { save(recoveryEnabled, Keys.recovery) } }
    @Published var newVersionsEnabled: Bool { didSet { save(newVersionsEnabled, Keys.newVersion) } }
    @Published var dailyLimit: AgentNotificationDailyLimit {
        didSet { defaults.set(dailyLimit.rawValue, forKey: Keys.dailyLimit) }
    }
    @Published private(set) var history: [AgentNotificationHistoryEntry]
    @Published private(set) var permissionState: PermissionState = .unknown
    @Published private(set) var sentToday = 0
    @Published private(set) var suppressedToday = 0
    /// What the person muted for a time (P3-216 C2-A).
    /// Saved each time it is set, together with what the Hub knows of it.
    @Published var mutes: NotificationMuteList { didSet { saveMutes() } }

    private enum Keys {
        static let threat = "agentNotifications.threat"
        static let monitoring = "agentNotifications.monitoring"
        static let hub = "agentNotifications.hub"
        static let intel = "agentNotifications.intel"
        static let anomaly = "agentNotifications.outboundAnomaly"
        static let recovery = "agentNotifications.recovery"
        static let newVersion = "agentNotifications.newVersion"
        static let dailyLimit = "agentNotifications.dailyLimit"
        static let limiter = "agentNotifications.limiter"
        static let history = "agentNotifications.history"
        static let mutes = "agentNotifications.mutes"
    }

    private let defaults: UserDefaults
    private var limiter: AgentNotificationLimiter

    private init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        threatDetectionsEnabled = Self.bool(defaults, Keys.threat, true)
        monitoringEnabled = Self.bool(defaults, Keys.monitoring, true)
        hubDeliveryEnabled = Self.bool(defaults, Keys.hub, true)
        threatIntelChangesEnabled = Self.bool(defaults, Keys.intel, false)
        outboundAnomaliesEnabled = Self.bool(defaults, Keys.anomaly, true)
        recoveryEnabled = Self.bool(defaults, Keys.recovery, false)
        newVersionsEnabled = Self.bool(defaults, Keys.newVersion, true)
        dailyLimit = defaults.object(forKey: Keys.dailyLimit) == nil
            ? .defaultValue
            : (AgentNotificationDailyLimit(rawValue: defaults.integer(forKey: Keys.dailyLimit)) ?? .defaultValue)
        let decoder = JSONDecoder()
        let limiterState = defaults.data(forKey: Keys.limiter)
            .flatMap { try? decoder.decode(AgentNotificationLimiterState.self, from: $0) }
            ?? AgentNotificationLimiterState()
        limiter = AgentNotificationLimiter(state: limiterState)
        history = defaults.data(forKey: Keys.history)
            .flatMap { try? decoder.decode([AgentNotificationHistoryEntry].self, from: $0) } ?? []
        // What cannot be read is not a mute: the notices then come back.
        mutes = defaults.data(forKey: Keys.mutes)
            .flatMap { try? decoder.decode(NotificationMuteList.self, from: $0) } ?? NotificationMuteList()
        sentToday = limiterState.sentToday
        suppressedToday = limiterState.suppressedToday
        refreshAuthorizationStatus()
    }

    @discardableResult
    func notify(
        kind: AgentNotificationKind, key: String, title: String, body: String,
        cooldown: TimeInterval = AgentNotificationLimiter.defaultCooldown,
        bypassPreference: Bool = false,
        bypassLimits: Bool = false,
        details: AgentNotificationDetails? = nil
    ) -> Bool {
        guard bypassPreference || isEnabled(kind) else { return false }
        if !bypassLimits {
            guard limiter.consume(
                key: key, cooldown: cooldown, dailyLimit: dailyLimit,
                countsTowardDailyLimit: kind.countsTowardDailyLimit
            ) else {
                publishLimiterState()
                return false
            }
            publishLimiterState()
        }
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            Task { @MainActor in
                guard let self else { return }
                switch settings.authorizationStatus {
                case .authorized, .provisional:
                    self.permissionState = .allowed
                    let delivered = (try? await Self.post(
                        title: title, body: body, to: center
                    )) != nil
                    self.appendHistory(kind, title, body, delivered, details)
                case .denied:
                    self.permissionState = .denied
                    self.appendHistory(kind, title, body, false, details)
                case .notDetermined:
                    let granted = (try? await center.requestAuthorization(
                        options: [.alert, .sound]
                    )) ?? false
                    self.permissionState = granted ? .allowed : .denied
                    var delivered = false
                    if granted {
                        delivered = (try? await Self.post(
                            title: title, body: body, to: center
                        )) != nil
                    }
                    self.appendHistory(kind, title, body, delivered, details)
                @unknown default:
                    self.permissionState = .denied
                    self.appendHistory(kind, title, body, false, details)
                }
            }
        }
        return true
    }

    func notify(title: String, body: String, completion: ((Bool) -> Void)? = nil) {
        let accepted = notify(
            kind: .monitoring, key: "monitoring-stall", title: title, body: body
        )
        completion?(accepted)
    }

    func sendTest() {
        _ = notify(
            kind: .monitoring, key: "test-\(UUID().uuidString)",
            title: L("EgressView Agent test notification"),
            body: notificationExplanation(
                reason: L("You selected Send test notification."),
                action: L("Notifications are configured for this Mac.")
            ),
            cooldown: 0, bypassPreference: true, bypassLimits: true
        )
    }

    /// False when there are already as many as are kept.
    func mute(_ subject: NotificationMuteSubject, days: Int, note: String) -> Bool {
        guard mutes.add(subject, days: days, note: note, now: Date()) != nil else { return false }
        tellHub()
        return true
    }

    func unmute(_ mute: NotificationMute) {
        if mutes.remove(id: mute.id, now: Date()) { tellHub() }
    }

    /// What the lists of threats and honeypot attempts mute with.
    var muting: AgentMuting {
        AgentMuting(
            mutes: mutes, sendsToHub: AgentDeliveryPreferences().isEnabled,
            mute: { [weak self] in self?.mute($0, days: $1, note: $2) ?? false },
            unmute: { [weak self] in self?.unmute($0) }
        )
    }

    /// Noted at once, so what is done while an answer is on its way is later
    /// than that answer.
    private func tellHub() {
        guard mutes.sharing.isEnabled else { return }
        mutes.noteChangesForHub(now: Date())
        NotificationMuteSharingController.shared.sync(asks: false)
    }

    /// Keeps a notice that a mute held back in the history, once a day for
    /// each thing it was about. It uses none of the daily limit.
    func hold(
        kind: AgentNotificationKind, title: String, body: String, details: AgentNotificationDetails,
        by holding: [(mute: NotificationMute, about: String)]
    ) {
        guard isEnabled(kind) else { return }
        let now = Date()
        var isNews = false
        for item in holding where mutes.countHeld(item.mute, about: item.about, now: now) { isNews = true }
        guard isNews else { return }
        appendHistory(kind, title, body, false, details, heldByMute: true)
    }

    private func saveMutes() { defaults.set(try? JSONEncoder().encode(mutes), forKey: Keys.mutes) }

    func clearHistory() {
        history = []
        defaults.removeObject(forKey: Keys.history)
    }

    func refreshAuthorizationStatus() {
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            Task { @MainActor in
                guard let self else { return }
                switch settings.authorizationStatus {
                case .authorized, .provisional: self.permissionState = .allowed
                case .denied: self.permissionState = .denied
                case .notDetermined: self.permissionState = .unknown
                @unknown default: self.permissionState = .unknown
                }
            }
        }
    }

    private func isEnabled(_ kind: AgentNotificationKind) -> Bool {
        switch kind {
        case .threat: return threatDetectionsEnabled
        case .monitoring: return monitoringEnabled
        case .hubDelivery: return hubDeliveryEnabled
        case .threatIntelChange: return threatIntelChangesEnabled
        case .outboundAnomaly: return outboundAnomaliesEnabled
        case .recovery: return recoveryEnabled
        case .newVersion: return newVersionsEnabled
        }
    }

    private func save(_ value: Bool, _ key: String) { defaults.set(value, forKey: key) }

    private func publishLimiterState() {
        sentToday = limiter.state.sentToday
        suppressedToday = limiter.state.suppressedToday
        defaults.set(try? JSONEncoder().encode(limiter.state), forKey: Keys.limiter)
    }

    private func appendHistory(
        _ kind: AgentNotificationKind, _ title: String, _ body: String, _ delivered: Bool,
        _ details: AgentNotificationDetails?, heldByMute: Bool? = nil
    ) {
        history.insert(AgentNotificationHistoryEntry(
            id: UUID(), date: Date(), kind: kind, title: title, body: body,
            delivered: delivered, details: details, heldByMute: heldByMute
        ), at: 0)
        history = AgentNotificationHistoryPolicy.kept(history, kind: \.kind)
        defaults.set(try? JSONEncoder().encode(history), forKey: Keys.history)
    }

    private static func bool(_ defaults: UserDefaults, _ key: String, _ fallback: Bool) -> Bool {
        defaults.object(forKey: key) == nil ? fallback : defaults.bool(forKey: key)
    }

    private static func post(
        title: String, body: String, to center: UNUserNotificationCenter
    ) async throws {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        try await center.add(UNNotificationRequest(
            identifier: UUID().uuidString, content: content, trigger: nil
        ))
    }
}

/// Turns collector, Hub and threat-intelligence state into bounded user events.
@MainActor
final class AgentNotificationCoordinator {
    private let store: ObservationStore?
    private let hub: HubDeliveryController
    private let threats: ThreatIntelController
    private let notifier: AgentUserNotifier
    private let scanTimer = PeriodicWork()
    private let hubRetryTimer = PeriodicWork()
    private let anomalyTimer = PeriodicWork()
    private let decoyTimer = PeriodicWork()
    /// One the daily limit refused is tried again, but not every minute.
    private var nextDecoyNoticeAt = Date.distantPast
    private var nextInternetNoticeAt = Date.distantPast
    /// Says whether an outage was announced or refused, and whether the retry
    /// is running.
    ///
    /// Without it, "no notification arrived" has two causes that look
    /// identical from outside: the problem was never detected, or it was
    /// detected and the limiter refused it. That ambiguity cost a full
    /// eighty-eight minute measurement on 2026-09-07 (P3-88), and a second one
    /// to resolve. `.notice` and `privacy: .public` because `.info` is not
    /// written to the log store and interpolation is redacted by default --
    /// both learned the same day. None of this carries a destination.
    private let logger = Logger(subsystem: "com.egressview.agent.macos", category: "hub-notify")
    private let scanQueue = DispatchQueue(label: "com.egressview.agent.threat-notifications")
    private var cancellables: Set<AnyCancellable> = []
    private var lastThreatScanAt = Date()
    private var monitoringNeedsAttention = false
    /// Which Hub problem is outstanding and whether the user has heard about
    /// it. `removeDuplicates()` tells this object about a problem once; if the
    /// cooldown refuses that one attempt, nothing else would ever try (P3-88).
    private var hubProblems = AgentHubProblemTracker()
    private var threatPlanner = ThreatNotificationPlanner()
    /// Matches kept with one threat notice; the rest are counted.
    static let threatDetailLimit = 10

    init(
        store: ObservationStore?, hub: HubDeliveryController,
        threats: ThreatIntelController, notifier: AgentUserNotifier
    ) {
        self.store = store
        self.hub = hub
        self.threats = threats
        self.notifier = notifier
    }

    func start() {
        hub.$notificationState.dropFirst().removeDuplicates().sink { [weak self] state in
            self?.handleHubState(state)
        }.store(in: &cancellables)
        threats.$status.dropFirst().removeDuplicates().sink { [weak self] status in
            self?.handleThreatIntelStatus(status)
        }.store(in: &cancellables)
        lastThreatScanAt = Date()
        scanTimer.start(every: 60) { [weak self] in self?.scanForNewThreats() }
        // A problem that persists does not change the published state, so the
        // subscription above fires once and never again. This is what gives an
        // outage a second chance after its cooldown expires.
        hubRetryTimer.start(every: 60) { [weak self] in self?.retryHubAnnouncement() }
        decoyTimer.start(every: 60) { [weak self] in self?.announceDecoyAttempts() }
        anomalyTimer.start(every: 300, runNow: true) { [weak self] in
            self?.scanForOutboundAnomaly()
        }
    }

    func stop() {
        scanTimer.stop()
        hubRetryTimer.stop()
        anomalyTimer.stop()
        decoyTimer.stop()
        cancellables.removeAll()
    }

    func handleMonitoringStatus(_ status: AgentMonitoringStatus) {
        let issue: (String, String)?
        switch status {
        case .approvalRequired:
            issue = (
                L("Network monitoring needs approval"),
                notificationExplanation(
                    reason: L("Network monitoring has not started because macOS approval is still pending."),
                    action: L("Choose How to allow network monitoring from the EgressView Agent menu.")
                )
            )
        case .rebootRequired:
            issue = (
                L("Restart required for monitoring"),
                notificationExplanation(
                    reason: L("macOS requires a restart before the approved network extension can monitor connections."),
                    action: L("Restart this Mac to finish enabling network monitoring.")
                )
            )
        case .updateNotRunning, .notRecording, .diagnosticNotRecording:
            return
        case .failed:
            issue = (
                L("Network monitoring needs attention"),
                notificationExplanation(
                    reason: L("Network monitoring entered a failed state and may not be recording connections."),
                    action: L("Open EgressView Agent to review the monitoring error.")
                )
            )
        case .fullActive, .lightweight:
            if monitoringNeedsAttention {
                monitoringNeedsAttention = false
                _ = notifier.notify(
                    kind: .recovery, key: "monitoring-recovered",
                    title: L("Network monitoring recovered"),
                    body: notificationExplanation(
                        reason: L("Network monitoring previously needed attention and is now active again."),
                        action: L("EgressView Agent is recording connections again.")
                    )
                )
            }
            return
        default:
            return
        }
        monitoringNeedsAttention = true
        if let issue {
            _ = notifier.notify(
                kind: .monitoring, key: "monitoring-\(status.notificationKey)",
                title: issue.0, body: issue.1
            )
        }
    }

    /// The wording for a delivery problem, or nil when the state is not one.
    ///
    /// Separate from `handleHubState` so the retry can rebuild it from the
    /// state as it stands now, rather than replaying a sentence written when
    /// the problem started (P3-88).
    private func issue(
        for state: HubDeliveryController.NotificationState
    ) -> (String, String, String)? {
        switch state {
        case .unavailable:
            return (
                "unavailable", L("Hub delivery is delayed"),
                notificationExplanation(
                    reason: L("Delivery to the configured Hub failed and a retry was scheduled."),
                    action: L("Observations remain on this Mac and will be retried at low frequency.")
                )
            )
        case .authorizationRequired:
            return (
                "authorization", L("Hub authorization is required"),
                notificationExplanation(
                    reason: L("The Hub authorization expired or was revoked, so queued observations cannot be sent."),
                    action: L("Open EgressView Agent and enroll this Mac with the Hub again.")
                )
            )
        case .dataDropped:
            return (
                "dropped", L("Some Hub observations were not queued"),
                notificationExplanation(
                    reason: L("The queue overflow or contract-rejection counter increased, so some observations were not retained for Hub delivery."),
                    action: L("Open EgressView Agent to review the Hub delivery counters.")
                )
            )
        case .failed:
            return (
                "failed", L("Hub delivery needs attention"),
                notificationExplanation(
                    reason: L("The Hub sender entered a failed state and queued observations are not being delivered."),
                    action: L("Open EgressView Agent to review the delivery error.")
                )
            )
        case .healthy, .inactive:
            return nil
        }
    }

    private func handleHubState(_ state: HubDeliveryController.NotificationState) {
        let issue = issue(for: state)
        switch state {
        case .healthy:
            // Only for a problem the user heard about. Otherwise "delivery
            // recovered" arrives for something they were never told had
            // broken -- which is how the eighty-eight minute outage read.
            if hubProblems.recovered() {
                _ = notifier.notify(
                    kind: .recovery, key: "hub-recovered",
                    title: L("Hub delivery recovered"),
                    body: notificationExplanation(
                        reason: L("Hub delivery previously needed attention and is now healthy again."),
                        action: L("Queued observations can be delivered again.")
                    )
                )
            }
            return
        case .inactive:
            hubProblems.inactive()
            return
        case .unavailable, .authorizationRequired, .dataDropped, .failed:
            break
        }
        guard let issue else { return }
        guard hubProblems.problem(cause: issue.0) else { return }
        announceHubProblem(issue)
    }

    /// Sends one attempt and records whether it reached the user.
    ///
    /// The limiter's answer is the whole point: a notification it refused did
    /// not tell anyone anything, so the problem stays outstanding and the timer
    /// tries again once the cooldown allows it.
    private func announceHubProblem(_ issue: (String, String, String)) {
        let delivered = notifier.notify(
            kind: .hubDelivery, key: "hub-\(issue.0)", title: issue.1, body: issue.2
        )
        logger.notice(
            "hub-notify: cause=\(issue.0, privacy: .public) delivered=\(delivered, privacy: .public)"
        )
        hubProblems.attempted(delivered: delivered)
    }

    private func retryHubAnnouncement() {
        let outstanding = hubProblems.shouldRetryAnnouncement()
        guard outstanding.retry, let cause = outstanding.cause else { return }
        logger.notice("hub-notify: retrying cause=\(cause, privacy: .public)")
        // Rebuild the wording from the state the controller holds now, rather
        // than replaying a stale sentence: an outage that has since become an
        // authorisation failure should say so.
        guard let issue = issue(for: hub.notificationState), issue.0 == cause else { return }
        announceHubProblem(issue)
    }

    private func handleThreatIntelStatus(_ status: ThreatIntelController.Status) {
        let message: String?
        switch status {
        case .updated:
            message = notificationExplanation(reason: L("The locally held threat information was updated."))
        case .partial:
            message = notificationExplanation(reason: L("Threat information changed, but one or more sources could not be read."))
        case .hubHasNoFeeds:
            message = notificationExplanation(reason: L("The connected Hub stopped providing threat information."))
        case .failed:
            message = notificationExplanation(reason: L("The latest threat-information update failed."))
        default: message = nil
        }
        guard let message else { return }
        _ = notifier.notify(
            kind: .threatIntelChange, key: "threat-intel-\(status.notificationKey)",
            title: L("Threat information changed"), body: message
        )
    }

    /// Tells the person that a device tried a decoy port of this Mac, unless
    /// the Hub takes those reports and delivery is working. Run when reports
    /// arrive, and each minute for one the daily limit refused.
    func announceDecoyAttempts() {
        let watch = AgentDecoyWatchModel.shared
        let mutes = notifier.mutes
        guard !watch.due(now: Date(), mutes: mutes).isEmpty
            || !watch.newlyHeld(now: Date(), mutes: mutes).isEmpty else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let hubTellsThem = await self.hub.hubAcceptsDecoyReports()
            // Read again after the wait: another run may have settled them.
            let now = Date()
            let due = watch.due(now: now, mutes: self.notifier.mutes)
            if hubTellsThem {
                watch.settle(due, now: now)
                return
            }
            let held = watch.newlyHeld(now: now, mutes: self.notifier.mutes)
            if !held.isEmpty {
                self.notifier.hold(
                    kind: .threat, title: L("A device tried a honeypot port on this Mac"),
                    body: Self.decoyBody(held.map(\.attempt)),
                    details: AgentNotificationDetails(decoyAttempts: held.map(\.attempt)),
                    by: held.map { ($0.mute, $0.attempt.sourceAddress) }
                )
            }
            guard !due.isEmpty, now >= self.nextDecoyNoticeAt else { return }
            let accepted = self.notifier.notify(
                kind: .threat, key: "decoy-\(Int(now.timeIntervalSince1970 / 60))",
                title: L("A device tried a honeypot port on this Mac"),
                body: Self.decoyBody(due),
                cooldown: 0,
                details: AgentNotificationDetails(decoyAttempts: due)
            )
            self.nextDecoyNoticeAt = accepted ? .distantPast : now.addingTimeInterval(600)
            if accepted { watch.settle(due, now: now) }
        }
    }

    /// Tells the person once on each network that requests from the internet
    /// reach this Mac. The Hub is not told of them, so it cannot say it instead.
    func announceInternetArrivals() {
        let now = Date()
        guard now >= nextInternetNoticeAt, let due = AgentDecoyWatchModel.shared.dueInternetNotice() else { return }
        let accepted = notifier.notify(
            kind: .threat, key: "internet-\(due.network)",
            title: L("Connection requests are arriving from the internet"),
            body: notificationExplanation(
                reason: L("This Mac can be tried from outside on this network."),
                action: L("Check the macOS firewall and the sharing settings. The \"Honeypots\" card in the Insights tab has the details.")
            ),
            cooldown: 0,
            details: AgentNotificationDetails(internetArrivals: due.arrivals)
        )
        nextInternetNoticeAt = accepted ? .distantPast : now.addingTimeInterval(600)
        if accepted { AgentDecoyWatchModel.shared.settleInternetNotice(due.network) }
    }

    private static func decoyBody(_ attempts: [DecoyAttempt]) -> String {
        let devices = Set(attempts.map(\.sourceAddress)).count
        let services = DecoyService.allCases
            .filter { service in attempts.contains { !$0.ports.filter(service.ports.contains).isEmpty } }
            .map(AgentDecoyDetail.name).joined(separator: ", ")
        return notificationExplanation(
            reason: L("%lld device(s) on your LAN tried to connect to %@ on this Mac.", devices, services),
            action: L("Point at \"Honeypots\" at the top of the EgressView window to see which. If you did this yourself, nothing is wrong.")
        )
    }

    private func scanForNewThreats() {
        let to = Date()
        let from = lastThreatScanAt
        lastThreatScanAt = to
        guard hub.notificationState != .healthy,
              case .checked = threats.availability,
              let store else { return }
        let availability = threats.availability
        scanQueue.async { [weak self] in
            let report = Result {
                ThreatReport.evaluate(
                    candidates: try store.destinationsForThreatMatching(from: from, to: to),
                    matcher: ThreatMatcher(indicators: try store.threatIndicators()),
                    availability: availability
                )
            }
            DispatchQueue.main.async { self?.handleThreatReport(report, since: from, now: to) }
        }
    }

    private func scanForOutboundAnomaly() {
        guard let store else { return }
        let logger = logger
        scanQueue.async { [weak self] in
            // This Mac's usual traffic, an hour at a time (P3-192 phase 1).
            // Before the window, and failing on its own: a baseline that
            // cannot be written must not cost the detector.
            do {
                let hours = try store.captureBaselineHours()
                if hours > 0 { logger.info("baseline: read hours=\(hours, privacy: .public)") }
            } catch {
                logger.error("baseline: failed \(String(describing: error), privacy: .public)")
            }
            let result: Result<OutboundAnomalyReport?, Error> = Result {
                guard let captured = try store.captureOutboundTrafficWindow() else { return nil }
                let finding = OutboundAnomalyDetector().evaluate(
                    current: captured.current, baseline: captured.baseline
                )
                guard let finding else { return nil }
                try store.recordOutboundAnomaly(
                    windowStart: finding.window.startedAt, kind: finding.kind
                )
                // Read who and where while the window's raw rows are still
                // there. Without the names, the notice is a number the reader
                // cannot act on (P3-122).
                let contributors = try? store.outboundWindowContributors(
                    windowStart: finding.window.startedAt, limit: 5
                )
                let sent = try? store.outboundWindowPairs(windowStart: finding.window.startedAt)
                // What the person said before about the pair that sent most
                // of it (P3-194). Only said, never used to hold the notice.
                let previousAnswer: OutboundAnomalyReport.PreviousAnswer? = {
                    guard let sent, let pair = sent.pairs.first,
                          pair.bytesOut * 2 >= sent.windowBytesOut,
                          let answer = try? store.latestOutboundCandidateAnswer(
                            application: pair.application, destination: pair.destination
                          )
                    else { return nil }
                    return .init(
                        application: pair.application, destination: pair.destination,
                        verdict: answer.verdict, judgedAt: answer.judgedAt
                    )
                }()
                let report = OutboundAnomalyReport(
                    finding: finding,
                    applications: contributors?.applications ?? [],
                    destinations: contributors?.destinations ?? [],
                    destinationCount: contributors?.destinationCount ?? 0,
                    pairs: sent?.pairs,
                    previousAnswer: previousAnswer
                )
                // Kept with the window whether or not the notice is sent, so
                // the overview can explain the anomaly later (0.5.97).
                if contributors != nil, let breakdown = report.record.breakdown {
                    try? store.recordOutboundAnomalyBreakdown(
                        windowStart: finding.window.startedAt, breakdown: breakdown
                    )
                }
                return report
            }
            DispatchQueue.main.async { self?.handleOutboundAnomaly(result) }
        }
    }

    private func handleOutboundAnomaly(
        _ result: Result<OutboundAnomalyReport?, Error>
    ) {
        guard case .success(let report?) = result else { return }
        let finding = report.finding
        let bytes = AgentByteText.string(finding.window.bytesOut)
        let baseline = AgentByteText.string(finding.baselineMedianBytesOut)
        let record = report.record
        let reason: String
        switch finding.kind {
        case .distributedTransfer where record.isFewLargeTransfers:
            reason = L(
                "Outbound traffic was %@ in 15 minutes, compared with a usual %@. Most of it was a few large transfers. This is a behavioural anomaly, not a malware verdict.",
                bytes, baseline
            )
        case .largeTransfer:
            reason = L(
                "Outbound traffic was %@ in 15 minutes, compared with a usual %@. This is a behavioural anomaly, not a malware verdict.",
                bytes, baseline
            )
        case .distributedTransfer:
            reason = L(
                "Outbound traffic was %@ across %lld applications and %lld destinations in 15 minutes, compared with a usual %@. No single application dominated it. This is a behavioural anomaly, not a malware verdict.",
                bytes, finding.window.applicationCount, finding.window.destinationCount, baseline
            )
        }
        let culprits = OutboundAnomalyWording.contributorLine(report)
            .joinedLine(OutboundAnomalyWording.previousAnswerLine(report))
        let title = L("Unusual outbound traffic detected")
        let body = notificationExplanation(
            reason: culprits.isEmpty ? reason : reason + "\n" + culprits,
            action: L("Open Network status or Connection log to review the applications and destinations involved.")
        )
        let details = AgentNotificationDetails(outboundAnomaly: record)
        let holding = notifier.mutes.explaining(record, at: Date())
        guard holding.isEmpty else {
            notifier.hold(
                kind: .outboundAnomaly, title: title, body: body, details: details,
                by: holding.map { ($0, "outbound") }
            )
            return
        }
        _ = notifier.notify(
            kind: .outboundAnomaly,
            // Its own key, so that a few large transfers do not use up the
            // notice of traffic that is truly spread.
            key: "outbound-anomaly-\(record.isFewLargeTransfers ? "fewLargeTransfers" : finding.kind.rawValue)",
            title: title, body: body, details: details
        )
    }

    private func handleThreatReport(
        _ result: Result<ThreatReport, Error>, since: Date, now: Date
    ) {
        guard case .success(let report) = result else { return }
        let mutes = notifier.mutes
        let held = threatPlanner.held(report, since: since, now: now, mutes: mutes)
        if !held.isEmpty {
            let findings = held.map(\.finding)
            notifier.hold(
                kind: .threat, title: L("New threat match detected"),
                body: Self.threatBody(Set(findings.map(\.candidate.address)).count),
                details: Self.threatDetails(findings),
                by: held.map { ($0.mute, $0.finding.candidate.address) }
            )
        }
        guard let notice = threatPlanner.notice(report, since: since, now: now, mutes: mutes) else { return }
        let accepted = notifier.notify(
            kind: .threat, key: "threat-scan-\(Int(now.timeIntervalSince1970 / 60))",
            title: L("New threat match detected"),
            body: Self.threatBody(notice.addresses.count),
            cooldown: 0,
            details: Self.threatDetails(notice.findings)
        )
        if accepted { threatPlanner.told(notice, now: now) }
    }

    private static func threatBody(_ destinations: Int) -> String {
        notificationExplanation(
            reason: L("The latest scan found %lld previously unnotified destinations that matched threat information.", destinations),
            action: L("Open the Threats tab to review them. Addresses and host names stay inside EgressView.")
        )
    }

    private static func threatDetails(_ findings: [ThreatFinding]) -> AgentNotificationDetails {
        AgentNotificationDetails(
            threats: findings.prefix(threatDetailLimit).map(AgentThreatNotificationDetail.init),
            moreThreats: findings.count > threatDetailLimit ? findings.count - threatDetailLimit : nil
        )
    }
}

private extension AgentMonitoringStatus {
    var notificationKey: String {
        switch self {
        case .approvalRequired: return "approval"
        case .rebootRequired: return "reboot"
        case .updateNotRunning: return "update"
        case .notRecording: return "not-recording"
        case .diagnosticNotRecording: return "diagnostic-not-recording"
        case .failed: return "failed"
        default: return "state"
        }
    }
}

private extension ThreatIntelController.Status {
    var notificationKey: String {
        switch self {
        case .updated: return "updated"
        case .partial: return "partial"
        case .hubHasNoFeeds: return "no-feeds"
        case .failed: return "failed"
        default: return "state"
        }
    }
}

/// The window's findings, with the names that make it judgeable.
struct OutboundAnomalyReport {
    /// An answer the person gave earlier about the app and destination that
    /// sent at least half of this window.
    struct PreviousAnswer {
        let application: String
        let destination: String
        let verdict: OutboundCandidateVerdict
        let judgedAt: Date
    }

    let finding: OutboundAnomalyFinding
    let applications: [(name: String, bytesOut: UInt64)]
    let destinations: [(name: String, bytesOut: UInt64)]
    let destinationCount: Int
    var pairs: [OutboundPair]? = nil
    var previousAnswer: PreviousAnswer? = nil

    /// The same, in the form kept with the window and the notice.
    var record: OutboundAnomalyRecord {
        OutboundAnomalyRecord(
            kind: finding.kind,
            windowStart: finding.window.startedAt,
            bytesOut: finding.window.bytesOut,
            applicationCount: finding.window.applicationCount,
            destinationCount: finding.window.destinationCount,
            breakdown: .init(
                usualBytesOut: finding.baselineMedianBytesOut,
                applications: applications.map { .init(name: $0.name, bytesOut: $0.bytesOut) },
                destinations: destinations.map { .init(name: $0.name, bytesOut: $0.bytesOut) },
                sendingDestinationCount: destinationCount,
                pairs: pairs
            )
        )
    }
}

enum OutboundAnomalyWording {
    /// "Most of it was curl → example.com, which you marked Expected on
    /// 10 Nov." The answer only, never the note: a notification can show on
    /// a locked screen.
    static func previousAnswerLine(_ report: OutboundAnomalyReport) -> String {
        guard let answer = report.previousAnswer else { return "" }
        let day = answer.judgedAt.formatted(date: .abbreviated, time: .omitted)
        switch answer.verdict {
        case .expected:
            return L("Most of it was %1$@ → %2$@, which you marked Expected on %3$@. Check that this is the same thing.",
                     answer.application, answer.destination, day)
        case .investigate:
            return L("Most of it was %1$@ → %2$@, which you marked Look into it on %3$@.",
                     answer.application, answer.destination, day)
        }
    }

    /// "Mostly Google Chrome Helper (804.9 MB), to speedtest.example.net and
    /// 194 other destinations."
    ///
    /// A notice that gives only the totals leaves the reader unable to tell a
    /// speed test from something worth investigating. The names are the part
    /// they can act on, so they belong in the notification rather than only
    /// behind a click (P3-122).
    static func contributorLine(_ report: OutboundAnomalyReport) -> String {
        guard let application = report.applications.first else { return "" }
        let sent = AgentByteText.string(application.bytesOut)
        guard let destination = report.destinations.first else {
            return L("Mostly %@ (%@).", application.name, sent)
        }
        let others = max(0, report.destinationCount - 1)
        if others == 0 {
            return L("Mostly %@ (%@), to %@.", application.name, sent, destination.name)
        }
        return L(
            "Mostly %@ (%@), to %@ and %lld other destinations.",
            application.name, sent, destination.name, others
        )
    }
}

private extension String {
    /// Another line under this one, leaving out whichever is empty.
    func joinedLine(_ next: String) -> String {
        if next.isEmpty { return self }
        return isEmpty ? next : self + "\n" + next
    }
}
