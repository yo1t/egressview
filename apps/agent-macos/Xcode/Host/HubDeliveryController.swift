import EgressViewAgentUI
import AppKit
import EgressViewAgentCore
import Network
import SwiftUI

@MainActor
final class HubDeliveryController: ObservableObject {
    enum NotificationState: Equatable {
        case inactive
        case healthy
        case unavailable
        case authorizationRequired
        case dataDropped
        case failed
    }

    @Published var hubAddress = ""
    @Published var enrollmentCode = ""
    @Published var consentConfirmed = false
    @Published private(set) var enrolledHub = L("Not enrolled")
    @Published private(set) var deliveryEnabled = false
    @Published private(set) var canEnableDelivery = false
    @Published private(set) var isEnrolling = false
    @Published private(set) var status = L("Delivery is off")
    @Published private(set) var pending = L(
        "Pending: %lld · invalid: %lld · overflow: %lld · prior unclassified: %lld",
        0, 0, 0, 0
    )
    @Published private(set) var oldestPending = L("Oldest pending: %@", L("none"))
    @Published private(set) var lastAcknowledged = L("Last acknowledged: %@", L("never"))
    /// The queue figures as numbers, kept alongside the strings the settings
    /// screen shows. The diagnostics export needs the numbers, and reopening
    /// the queue to get them would mean a second handle on a file the sender
    /// already holds -- which would fail exactly when the agent is already in
    /// the state the export exists to explain.
    private(set) var latestQueueStatus: AgentDeliveryQueueStatus?
    /// For the diagnostics export, for the same reason: what delivery is
    /// doing and the last time it did not go through (P3-148).
    var senderStateForDiagnostics: AgentIngestSenderState { senderState }
    private(set) var latestDeliveryFailure: AgentDeliveryFailureRecord?
    @Published var errorMessage: String?
    @Published private(set) var notificationState: NotificationState = .inactive

    /// Times nothing reached the Hub for five minutes or more, oldest first.
    @Published private(set) var outages: [AgentDeliveryOutage] = []

    private let credentialStore = KeychainAgentCredentialStore()
    private let preferences = AgentDeliveryPreferences()
    private let outageLog = AgentDeliveryOutageLog()
    private let networkMonitor = NWPathMonitor()
    private let networkQueue = DispatchQueue(label: "com.egressview.agent.hub-connectivity")
    private var deliverySampler = ObservationPersistenceSampler(refreshInterval: 60)
    private lazy var sender: AgentIngestSender? = makeSender()
    private var senderState: AgentIngestSenderState = .off
    private var droppedObservations = AgentDroppedObservationWatcher()
    private var deliveryHealth = AgentDeliveryHealthEvaluator()

    init() {
        _ = sender
        restore()
        startConnectivityMonitor()
    }

    deinit {
        networkMonitor.cancel()
    }

    func refresh() {
        restore()
    }

    func enqueue(_ observations: [ConnectionObservation]) {
        guard preferences.isEnabled else { return }
        let sampled = deliverySampler.observationsToPersist(observations)
        guard !sampled.isEmpty else { return }
        Task { await sender?.enqueue(sampled) }
    }

    func enqueueInboundProbes(_ probes: [InboundProbeSummary]) {
        guard preferences.isEnabled, !probes.isEmpty else { return }
        Task { await sender?.enqueueInboundProbes(probes) }
    }

    func hubAcceptsDecoyReports() async -> Bool {
        guard notificationState == .healthy, let sender else { return false }
        return await sender.hubAcceptsDecoyReports
    }

    func requestAccess() {
        guard consentConfirmed else {
            errorMessage = L("Review the data summary and confirm consent before enrolling.")
            return
        }
        guard let hubURL = URL(string: hubAddress.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            errorMessage = L("Enter a valid Hub URL.")
            return
        }

        let code = enrollmentCode.trimmingCharacters(in: .whitespacesAndNewlines)
        isEnrolling = true
        let metadata = AgentEnrollmentMetadata(
            hostName: Host.current().localizedName ?? ProcessInfo.processInfo.hostName,
            platform: "macos",
            osVersion: ProcessInfo.processInfo.operatingSystemVersionString,
            agentVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
        )
        Task {
            let service = AgentEnrollmentService(credentialStore: credentialStore)
            do {
                let ticket = try await service.apply(hubURL: hubURL, code: code, metadata: metadata)
                enrollmentCode = ""
                enrolledHub = L("Waiting for approval on %@", ticket.hubURL.absoluteString)
                let credential = try await service.waitForApproval(ticket: ticket)
                enrolledHub = L("Enrolled Hub: %@", credential.hubURL.absoluteString)
                canEnableDelivery = sender != nil
                deliveryEnabled = false
                preferences.isEnabled = false
                isEnrolling = false
                await sender?.setEnabled(false)
                await sender?.credentialDidChange()
            } catch {
                isEnrolling = false
                errorMessage = Self.enrollmentMessage(for: error)
            }
        }
    }

    func setDeliveryEnabled(_ enabled: Bool) {
        guard !enabled || consentConfirmed else {
            deliveryEnabled = false
            errorMessage = L("Confirm the delivery summary before enabling delivery.")
            return
        }
        guard !enabled || canEnableDelivery else {
            deliveryEnabled = false
            errorMessage = L("Enroll this Mac with a Hub before enabling delivery.")
            return
        }
        deliveryEnabled = enabled
        preferences.isEnabled = enabled
        Task { await sender?.setEnabled(enabled) }
    }

    func sendNow() {
        Task { await sender?.sendNow() }
    }

    func stopForUninstall() async {
        deliveryEnabled = false
        preferences.isEnabled = false
        await sender?.pause()
    }

    private func makeSender() -> AgentIngestSender? {
        let queue: AgentDeliveryQueue
        do {
            queue = try AgentDeliveryQueue()
        } catch {
            status = L("Delivery unavailable: the private pending queue could not be opened")
            canEnableDelivery = false
            return nil
        }
        let metadata = AgentIngestMetadata(
            hostName: Host.current().localizedName ?? ProcessInfo.processInfo.hostName,
            platform: .macOS,
            osVersion: ProcessInfo.processInfo.operatingSystemVersionString,
            agentVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown",
            manufacturer: "Apple",
            model: MacHardwareModel.current()
        )
        return AgentIngestSender(
            queue: queue,
            outages: outageLog,
            credentialStore: credentialStore,
            metadata: metadata,
            statusHandler: { [weak self] state, queueStatus in
                Task { @MainActor in self?.render(state: state, queueStatus: queueStatus) }
            },
            failureHandler: { [weak self] failure in
                Task { @MainActor in self?.latestDeliveryFailure = failure }
            },
            answersVersionHandler: { version in
                Task { @MainActor in OutboundCandidateSharingController.shared.hubAnswersVersion(version) }
            },
            mutesVersionHandler: { version in
                Task { @MainActor in NotificationMuteSharingController.shared.hubMutesVersion(version) }
            }
        )
    }

    private func restore() {
        Task {
            let credentialStore = credentialStore
            let credential = await credentialStore.loadDetached()
            let senderAvailable = sender != nil
            hubAddress = credential?.hubURL.absoluteString ?? hubAddress
            enrolledHub = credential.map { L("Enrolled Hub: %@", $0.hubURL.absoluteString) } ?? L("Not enrolled")
            deliveryEnabled = preferences.isEnabled && credential != nil
            canEnableDelivery = credential != nil && senderAvailable
            if let queueStatus = await sender?.currentQueueStatus() {
                render(state: senderState, queueStatus: queueStatus)
            }
            await sender?.setEnabled(preferences.isEnabled && credential != nil && senderAvailable)
        }
    }

    private func startConnectivityMonitor() {
        networkMonitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in
                guard let sender = self?.sender else { return }
                await sender.setConnectivityAvailable(path.status == .satisfied)
            }
        }
        networkMonitor.start(queue: networkQueue)
    }

    private func render(state: AgentIngestSenderState, queueStatus: AgentDeliveryQueueStatus) {
        senderState = state
        status = label(for: state)
        let newlyDropped = droppedObservations.observe(
            queueOverflowCount: queueStatus.queueOverflowCount,
            contractRejectedCount: queueStatus.contractRejectedCount,
            abandonedCount: queueStatus.abandonedCount
        )
        if newlyDropped {
            notificationState = .dataDropped
        } else {
            // Authorisation is not a health question. It needs the user, it
            // will not resolve on its own, and delaying it buys nothing.
            switch state {
            case .authorizationRequired:
                notificationState = .authorizationRequired
            default:
                notificationState = deliveryNotificationState(for: state, queueStatus: queueStatus)
            }
        }
        latestQueueStatus = queueStatus
        let outages = outageLog?.outages ?? []
        if outages != self.outages { self.outages = outages }
        pending = L(
            "Pending: %lld · invalid: %lld · overflow: %lld · prior unclassified: %lld",
            queueStatus.pendingCount,
            queueStatus.contractRejectedCount,
            queueStatus.queueOverflowCount,
            queueStatus.legacyUnclassifiedCount
        )
        if queueStatus.setAsideCount > 0 {
            pending += " · " + L("kept beside the queue: %lld", queueStatus.setAsideCount)
        }
        // Only when it has happened. The Hub refusing an observation this
        // agent considered valid means the two disagree about the contract,
        // and that is worth its own line -- but a line reading "given up on:
        // 0" on every healthy install is noise.
        if queueStatus.abandonedCount > 0 {
            pending += " · " + L(
                "given up on: %lld (after %lld split)", queueStatus.abandonedCount,
                queueStatus.splitCount
            )
        }
        oldestPending = L("Oldest pending: %@", format(queueStatus.oldestPendingAt, fallback: L("none")))
        lastAcknowledged = L("Last acknowledged: %@", format(queueStatus.lastAcknowledgedAt, fallback: L("never")))
    }

    /// Judged by acknowledgement and by how long a problem has lasted, not by
    /// the name of the sender's current state (P3-85, P3-68).
    ///
    /// `.idle` used to mean healthy here. It means "not sending right now",
    /// which a sender that has delivered nothing for nine hours passes through
    /// between retries -- and on 2026-09-06 that told the user delivery had
    /// recovered eight times while 7,981 observations sat in the queue.
    private func deliveryNotificationState(
        for state: AgentIngestSenderState,
        queueStatus: AgentDeliveryQueueStatus
    ) -> NotificationState {
        let isProblem: Bool
        let isInactive: Bool
        switch state {
        case .retryScheduled, .failed:
            isProblem = true
            isInactive = false
        case .off, .paused, .waitingForNetwork:
            isProblem = false
            isInactive = true
        case .idle, .sending:
            isProblem = false
            isInactive = !deliveryEnabled
        case .authorizationRequired:
            isProblem = true
            isInactive = false
        }
        let verdict = deliveryHealth.evaluate(
            isDelivering: !isProblem && !isInactive,
            isProblem: isProblem,
            isInactive: isInactive,
            pendingCount: queueStatus.pendingCount,
            lastAcknowledgedAt: queueStatus.lastAcknowledgedAt
        )
        switch verdict {
        case .healthy: return .healthy
        case .unavailable: return .unavailable
        // Too new to report. Hold the previous state rather than announcing
        // either a problem or a recovery on the strength of a few seconds.
        case .settling: return notificationState
        case .inactive: return .inactive
        }
    }

    private func label(for state: AgentIngestSenderState) -> String {
        switch state {
        case .off: return L("Delivery is off")
        case .paused: return L("Delivery is paused")
        case .waitingForNetwork: return L("Waiting for a network path to the configured Hub")
        case .idle: return L("Ready")
        case .sending: return L("Sending a bounded batch...")
        case .retryScheduled(let date): return L("Hub unavailable; next low-frequency retry %@", format(date, fallback: ""))
        case .authorizationRequired: return L("Hub authorization expired or was revoked")
        case .failed(let failure): return Self.describe(failure)
        }
    }

    static func describe(_ failure: AgentIngestFailure) -> String {
        switch failure {
        case .queueNotStored:
            return L("Pending observations could not be stored")
        case let .rejected(statusCode):
            return L("Hub rejected the pending batch (HTTP %lld)", statusCode)
        case .hubIncompatible:
            return failure.hubIsNewer
                ? L("This Hub only accepts a newer format than this agent sends. Update the agent.")
                : L("This Hub only accepts an older format than this agent sends. Update the Hub.")
        case let .clockOff(seconds):
            let formatter = DateComponentsFormatter()
            formatter.unitsStyle = .full
            formatter.allowedUnits = abs(seconds) >= 2 * 86_400 ? [.day] : [.hour]
            formatter.maximumUnitCount = 1
            let amount = formatter.string(from: TimeInterval(abs(seconds))) ?? "\(abs(seconds))s"
            return seconds > 0
                ? L("This Mac's clock is %@ ahead of the Hub's. Correct the date and time; sending resumes on its own.", amount)
                : L("This Mac's clock is %@ behind the Hub's. Correct the date and time; sending resumes on its own.", amount)
        }
    }

    private func format(_ date: Date?, fallback: String) -> String {
        guard let date else { return fallback }
        return DateFormatter.localizedString(from: date, dateStyle: .short, timeStyle: .medium)
    }

    static func enrollmentMessage(for error: Error) -> String {
        switch error {
        case AgentEnrollmentError.declined:
            return L("The Hub administrator declined this device.")
        case AgentEnrollmentError.expired:
            return L("The request expired before it was approved. Ask for a new code and try again.")
        case AgentEnrollmentError.plaintextNotAccepted:
            return L("The Hub refuses unencrypted connections. Enable HTTPS on the Hub, or accept unencrypted agent traffic in its settings.")
        case AgentEnrollmentError.invalidEnrollmentCode:
            return L("That code is not in the expected format. It is six characters, letters and digits.")
        case AgentEnrollmentError.invalidHubURL:
            return L("Enter an https:// address, or http:// only when the Hub runs on this Mac.")
        default:
            return L("Could not reach the Hub. Check the address and try again.")
        }
    }
}

enum AgentMonitoringMode: String, CaseIterable, Identifiable {
    case full
    case lightweight
    case paused

    var id: String { rawValue }
    var title: String {
        switch self {
        case .full: return L("Network")
        case .lightweight: return L("Lightweight")
        case .paused: return L("Paused")
        }
    }
}

@MainActor
private final class AgentSettingsViewModel: ObservableObject {
    @Published var monitoringMode = AgentMonitoringMode.paused
    @Published private(set) var monitoringStatus = L("Monitoring paused")
    @Published private(set) var launchAtLogin = false
    @Published private(set) var launchAtLoginDetail = ""
    @Published var retentionDays = ObservationWindowController.configuredRetentionDays
    @Published var message: String?
    /// Off unless the user turns it on: this is the one setting that would send
    /// the destinations the agent is watching to somebody else.
    /// The country table on this Mac. The MaxMind account behind it comes
    /// from the file MaxMind hands out, and lives in the Keychain.
    @Published var usesLocalCountryTable = GeoCachePreferences().localTableEnabled {
        didSet { GeoCachePreferences().localTableEnabled = usesLocalCountryTable }
    }

    @Published var geoLookupSource = GeoCachePreferences().lookupSource {
        didSet { GeoCachePreferences().lookupSource = geoLookupSource }
    }
    @Published var readsServerName = ServerNamePreferences().isEnabled {
        didSet {
            ServerNamePreferences().isEnabled = readsServerName
            onServerNameChanged(readsServerName)
        }
    }
    @Published var countsZeroReportFlows = PacketCountingPreferences().isEnabled {
        didSet {
            PacketCountingPreferences().isEnabled = countsZeroReportFlows
            onPacketCountingChanged()
        }
    }
    @Published private(set) var quicDiagnostics: QUICFeasibilityDiagnostics?
    @Published private(set) var flowDiagnostics: FlowCaptureDiagnostics?
    @Published private(set) var flowPersistenceDiagnostics: FlowPersistenceDiagnostics?
    let isLightweightMonitoringAvailable = false

    var availableMonitoringModes: [AgentMonitoringMode] {
        isLightweightMonitoringAvailable ? AgentMonitoringMode.allCases : [.full, .paused]
    }

    private let store: ObservationStore?
    private let launchController: LaunchAtLoginController
    private let onMonitoringMode: (AgentMonitoringMode) -> Void
    private let onRetentionChanged: (Int) -> Void
    private let onLanguageChanged: () -> Void
    private let onRefreshQUICDiagnostics: () -> Void
    private let onRefreshFlowDiagnostics: () -> Void
    private let onSaveDiagnostics: () -> Void
    private let onRepairMonitoring: () -> Void
    private let onServerNameChanged: (Bool) -> Void
    private let onPacketCountingChanged: () -> Void
    private let maintenanceQueue = DispatchQueue(label: "com.egressview.agent.settings-maintenance")

    init(
        store: ObservationStore?,
        launchController: LaunchAtLoginController,
        onMonitoringMode: @escaping (AgentMonitoringMode) -> Void,
        onRetentionChanged: @escaping (Int) -> Void,
        onLanguageChanged: @escaping () -> Void,
        onServerNameChanged: @escaping (Bool) -> Void,
        onPacketCountingChanged: @escaping () -> Void = {},
        onRefreshQUICDiagnostics: @escaping () -> Void,
        onRefreshFlowDiagnostics: @escaping () -> Void,
        onSaveDiagnostics: @escaping () -> Void,
        onRepairMonitoring: @escaping () -> Void = {}
    ) {
        self.store = store
        self.launchController = launchController
        self.onMonitoringMode = onMonitoringMode
        self.onRetentionChanged = onRetentionChanged
        self.onLanguageChanged = onLanguageChanged
        self.onServerNameChanged = onServerNameChanged
        self.onPacketCountingChanged = onPacketCountingChanged
        self.onRefreshQUICDiagnostics = onRefreshQUICDiagnostics
        self.onRefreshFlowDiagnostics = onRefreshFlowDiagnostics
        self.onSaveDiagnostics = onSaveDiagnostics
        self.onRepairMonitoring = onRepairMonitoring
        refreshLaunchAtLogin()
    }

    func repairMonitoring() {
        onRepairMonitoring()
    }

    func setMonitoringMode(_ mode: AgentMonitoringMode) {
        monitoringMode = mode
        onMonitoringMode(mode)
    }

    func updateMonitoringStatus(_ status: AgentMonitoringStatus) {
        monitoringStatus = status.label
        switch status {
        case .fullActive, .fullStarting, .fullActivationRequested, .approvalRequired,
             .rebootRequired, .updateNotRunning, .notRecording, .diagnosticNotRecording:
            monitoringMode = .full
        case .lightweight:
            monitoringMode = .lightweight
        case .paused:
            monitoringMode = .paused
        case .deactivating, .removalApprovalRequired, .removalRebootRequired, .failed:
            break
        }
    }

    func updateQUICDiagnostics(_ diagnostics: QUICFeasibilityDiagnostics?) {
        quicDiagnostics = diagnostics
    }

    func refreshQUICDiagnostics() {
        onRefreshQUICDiagnostics()
    }

    func updateFlowDiagnostics(_ extensionDiagnostics: FlowCaptureDiagnostics, hostDiagnostics: FlowPersistenceDiagnostics) {
        flowDiagnostics = extensionDiagnostics
        flowPersistenceDiagnostics = hostDiagnostics
    }

    func refreshFlowDiagnostics() {
        onRefreshFlowDiagnostics()
    }

    func saveDiagnostics() {
        onSaveDiagnostics()
    }

    func toggleLaunchAtLogin() {
        do {
            try launchController.toggle()
            message = nil
        } catch {
            message = L("Launch at login failed: %@", error.localizedDescription)
        }
        refreshLaunchAtLogin()
    }

    func setRetentionDays(_ days: Int) {
        guard ObservationRetention.allowedRetentionDays.contains(days) else { return }
        retentionDays = days
        ObservationWindowController.configuredRetentionDays = days
        onRetentionChanged(days)
    }

    func setLanguage(_ language: AgentLanguage) {
        AgentLanguageSettings.shared.language = language
        refreshLocalization()
        onLanguageChanged()
    }

    func refreshLocalization() {
        refreshLaunchAtLogin()
    }

    /// Writes the records a deletion is about to remove, so a person can keep
    /// a copy of exactly that -- not of whatever period a chart happened to be
    /// showing. `nil` is the delete-everything case.
    func exportHistoryBeforeDeleting(before cutoff: Date?) {
        guard let store else {
            message = L("Local history is unavailable.")
            return
        }
        NSApplication.shared.activate(ignoringOtherApps: true)
        let panel = NSSavePanel()
        panel.title = L("Save a copy before deleting")
        // Named for what is in it. Passing the epoch as the start produced
        // `egressview-19700101-0900-to-...`, which is accurate about the range
        // asked for and useless as a file name.
        let oldest = (try? store.storageSummary().oldestObservationAt) ?? nil
        panel.nameFieldStringValue = ObservationCSV.suggestedFileName(
            from: oldest ?? cutoff ?? Date(), to: cutoff ?? Date()
        )
        panel.allowedContentTypes = [.commaSeparatedText]
        // Rolled-up hours have no individual records left to write. A file
        // that quietly omits them would look complete and would not be.
        panel.message = L("Individual records only. Hours already reduced to totals cannot be written out as records, and are not in this file.")
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            let rows = try store.observations(before: cutoff)
            try ObservationCSV.export(rows).write(to: url, atomically: true, encoding: .utf8)
            message = L("Saved %lld records to %@.", rows.count, url.lastPathComponent)
        } catch {
            message = L("Could not write the file: %@", error.localizedDescription)
        }
    }

    func removeHistory(before cutoff: Date) {
        guard let store else {
            message = L("Local history is unavailable.")
            return
        }
        maintenanceQueue.async { [weak self] in
            let result = Result { try store.removeObservations(before: cutoff) }
            DispatchQueue.main.async {
                switch result {
                case .success(let count):
                    AgentAppTrafficModel.shared.forget(before: cutoff)
                    self?.message = L("Deleted %lld local records.", count)
                case .failure(let error): self?.message = L("Could not delete local history: %@", error.localizedDescription)
                }
            }
        }
    }

    /// The settings this Mac would hand to another one. Not a backup: see
    /// `AgentSettingsFile` for what is deliberately not in it.
    func currentSettingsFile() -> AgentSettingsFile {
        AgentSettingsFile(
            retentionDays: retentionDays,
            hubDeliveryEnabled: AgentDeliveryPreferences().isEnabled,
            readServerNameFromHandshake: readsServerName,
            automaticUpdateChecks: AgentUpdatePreferences().isEnabled,
            language: AgentLanguageSettings.shared.language.rawValue
        )
    }

    func exportSettings() {
        NSApplication.shared.activate(ignoringOtherApps: true)
        let panel = NSSavePanel()
        panel.title = L("Save EgressView Agent settings")
        panel.nameFieldStringValue = AgentSettingsFile.suggestedFileName()
        panel.allowedContentTypes = [.json]
        panel.message = L("Preferences only. It contains no Hub credential, no Hub address, and nothing that identifies this Mac -- open it and read it before you pass it on.")
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try currentSettingsFile().encoded().write(to: url, options: .atomic)
            message = L("Saved settings to %@.", url.lastPathComponent)
        } catch {
            message = L("Could not write the file: %@", error.localizedDescription)
        }
    }

    func importSettings() {
        NSApplication.shared.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.title = L("Import EgressView Agent settings")
        panel.allowedContentTypes = [.json]
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            let (settings, ignored) = try AgentSettingsFile.decode(Data(contentsOf: url)).validated()
            apply(settings)
            // Naming what was skipped matters more than naming what worked: a
            // value silently dropped is a setting the user believes is applied.
            message = ignored.isEmpty
                ? L("Applied %lld settings.", settings.presentFields.count)
                : L("Applied %lld settings. Ignored: %@.",
                    settings.presentFields.count,
                    ignored.map(\.rawValue).joined(separator: ", "))
        } catch {
            message = L("Could not read the settings file: %@", error.localizedDescription)
        }
    }

    private func apply(_ settings: AgentSettingsFile) {
        if let days = settings.retentionDays { setRetentionDays(days) }
        if let enabled = settings.hubDeliveryEnabled {
            AgentDeliveryPreferences().isEnabled = enabled
        }
        if let enabled = settings.readServerNameFromHandshake { readsServerName = enabled }
        if let enabled = settings.automaticUpdateChecks {
            AgentUpdatePreferences().isEnabled = enabled
        }
        if let language = settings.language,
           let value = AgentLanguage(rawValue: language) {
            setLanguage(value)
        }
    }

    func removeAllHistory() {
        guard let store else {
            message = L("Local history is unavailable.")
            return
        }
        maintenanceQueue.async { [weak self] in
            let result = Result { try store.removeAll() }
            DispatchQueue.main.async {
                switch result {
                case .success(let count):
                    AgentAppTrafficModel.shared.forget(before: nil)
                    self?.message = L("Deleted %lld local records.", count)
                case .failure(let error): self?.message = L("Could not delete local history: %@", error.localizedDescription)
                }
            }
        }
    }

    private func refreshLaunchAtLogin() {
        switch launchController.state {
        case .enabled:
            launchAtLogin = true
            launchAtLoginDetail = L("Starts automatically after you sign in.")
        case .disabled:
            launchAtLogin = false
            launchAtLoginDetail = L("The agent must be opened manually after sign-in.")
        case .requiresApproval:
            launchAtLogin = false
            launchAtLoginDetail = L("Approval is required in System Settings > Login Items.")
        case .unavailable:
            launchAtLogin = false
            launchAtLoginDetail = L("Launch at login is unavailable for this build.")
        }
    }
}

private enum AgentSettingsSection: String, CaseIterable, Identifiable {
    case general
    case notifications
    case hub
    case enrichment
    case ai
    case history
    case diagnostics
    case uninstall

    var id: String { rawValue }
    var title: String {
        switch self {
        case .general: return L("General")
        case .notifications: return L("Notifications")
        case .hub: return L("Hub")
        case .enrichment: return L("Data Enrichment")
        case .ai: return L("AI")
        case .history: return L("History")
        case .diagnostics: return L("Diagnostics")
        case .uninstall: return L("Uninstall")
        }
    }
    var symbol: String {
        switch self {
        case .general: return "gearshape"
        case .notifications: return "bell"
        case .hub: return "network"
        case .enrichment: return "sparkles"
        case .ai: return "cpu"
        case .history: return "clock.arrow.circlepath"
        case .diagnostics: return "stethoscope"
        case .uninstall: return "trash"
        }
    }
}

private struct AgentNotificationHistoryView: View {
    let entries: [AgentNotificationHistoryEntry]
    let onClear: () -> Void

    var body: some View {
        if entries.isEmpty {
            Text(L("No notifications have been attempted yet."))
                .foregroundStyle(.secondary)
        } else {
            SwiftUI.ForEach<[AgentNotificationHistoryEntry], UUID, AgentNotificationHistoryRow>(
                entries, id: \.id
            ) { entry in
                AgentNotificationHistoryRow(entry: entry)
            }
            Button(L("Clear notification history"), role: .destructive, action: onClear)
        }
    }
}

private struct AgentNotificationHistoryRow: View {
    let entry: AgentNotificationHistoryEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(entry.title).font(.callout.bold())
                Spacer()
                Text(entry.deliveryText)
                    .font(.caption)
                    .foregroundStyle(entry.deliveryNeedsAttention ? Color.orange : Color.secondary)
            }
            Text(entry.body).font(.caption).foregroundStyle(.secondary)
            Text(DateFormatter.localizedString(
                from: entry.date, dateStyle: .short, timeStyle: .short
            )).font(.caption2).foregroundStyle(.tertiary)
            Divider()
        }
    }
}

private struct AgentSettingsView: View {
    @ObservedObject var model: AgentSettingsViewModel
    @ObservedObject var hub: HubDeliveryController
    @ObservedObject var updates: AgentUpdateController
    @ObservedObject var uninstall: AgentUninstallController
    @ObservedObject var geo: GeoCacheController
    @ObservedObject var threats: ThreatIntelController
    @ObservedObject var ollama: AgentOllamaController
    @ObservedObject private var notifications = AgentUserNotifier.shared
    @ObservedObject private var candidateSharing = OutboundCandidateSharingController.shared
    @ObservedObject private var muteSharing = NotificationMuteSharingController.shared
    @ObservedObject private var language = AgentLanguageSettings.shared
    @AppStorage(AgentGlobeFrameRate.defaultsKey)
    private var globeFrameRateRaw = AgentGlobeFrameRate.defaultValue.rawValue
    @AppStorage(HomeLocation.defaultsKey)
    private var homeCountry = ""
    @State private var section = AgentSettingsSection.general

    /// Every country the globe can draw, once; the same atlas the globe uses,
    /// so a country offered here is one it can place.
    private static let homeCountryChoices: [String] =
        homeCountryAtlas?.countryCodes ?? []
    @State private var confirmStopSharingMutes = false
    @State private var confirmHistoryDeletion = false
    @State private var confirmDatedHistoryDeletion = false
    @State private var deleteHistoryBefore = Calendar.current.startOfDay(
        for: Date().addingTimeInterval(-7 * 86_400)
    )
    @State private var confirmUninstall = false
    @State private var confirmRepair = false
    @State private var confirmLocalOnlyUninstall = false
    @State private var anthropicAPIKey = ""
    @State private var abuseChKeyInput = ""
    @State private var anthropicCloudConsent = false
    @State private var openAIAPIKey = ""
    @State private var openAICloudConsent = false
    @State private var bedrockCloudConsent = false
    @State private var bedrockModelInput = ""
    @State private var bedrockCLIProfiles: [AgentAWSCLIConfig.Profile] = []
    @State private var bedrockCLIProfileName = ""
    @State private var bedrockCLIMessage: String?

    var body: some View {
        NavigationSplitView {
            List(AgentSettingsSection.allCases, selection: $section) { item in
                Label(item.title, systemImage: item.symbol).tag(item)
            }
            .navigationSplitViewColumnWidth(min: 150, ideal: 170, max: 200)
        } detail: {
            ScrollView {
                Group {
                    switch section {
                    case .general: general
                    case .notifications: notificationSettings
                    case .hub: hubSettings
                    case .enrichment: enrichmentSettings
                    case .ai: aiSettings
                    case .history: history
                    case .diagnostics: diagnosticsSettings
                    case .uninstall: uninstallSettings
                    }
                }
                .padding(28)
                .frame(maxWidth: 620, alignment: .leading)
            }
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .id(language.language.rawValue)
        .frame(minWidth: 760, minHeight: 540)
        .environment(\.locale, language.language.locale)
        .alert("EgressView Agent", isPresented: messagePresented) {
            Button(L("OK"), role: .cancel) {
                model.message = nil
                hub.errorMessage = nil
            }
        } message: {
            Text(model.message ?? hub.errorMessage ?? "")
        }
    }

    private var followSystemTitle: String {
        if let region = Locale.current.region?.identifier,
           HomeLocation.coordinate(for: region, atlas: Self.homeCountryAtlas) != nil {
            return L("Follow macOS (%@)", countryName(region))
        }
        return L("Follow macOS (not set)")
    }

    private static let homeCountryAtlas = try? WorldAtlas.bundled()

    private var sortedHomeCountryChoices: [String] {
        Self.homeCountryChoices.sorted {
            countryName($0).localizedStandardCompare(countryName($1)) == .orderedAscending
        }
    }

    private func countryName(_ code: String) -> String {
        language.language.locale.localizedString(forRegionCode: code) ?? code
    }

    private var general: some View {
        VStack(alignment: .leading, spacing: 24) {
            settingsTitle(L("General"), subtitle: L("Collection and startup behavior for this Mac."))
            settingsGroup(L("Monitoring")) {
                Picker(L("Mode"), selection: monitoringBinding) {
                    ForEach(model.availableMonitoringModes) { mode in Text(mode.title).tag(mode) }
                }
                .pickerStyle(.segmented)
                .disabled(uninstall.isRunning || uninstall.isReadyToRemoveApplication)
                Text(model.monitoringStatus).font(.callout).foregroundStyle(.secondary)
            }
            settingsGroup(L("Startup")) {
                Toggle(L("Launch EgressView Agent at login"), isOn: launchBinding)
                Text(model.launchAtLoginDetail).font(.callout).foregroundStyle(.secondary)
            }
            settingsGroup(L("Language")) {
                Picker(L("Display language"), selection: languageBinding) {
                    ForEach(AgentLanguage.allCases) { option in Text(option.title).tag(option) }
                }
                .frame(width: 240)
            }
            settingsGroup(L("Country")) {
                Picker(L("This Mac is in"), selection: $homeCountry) {
                    Text(followSystemTitle).tag("")
                    Divider()
                    ForEach(sortedHomeCountryChoices, id: \.self) { code in
                        Text(countryName(code)).tag(code)
                    }
                }
                .frame(width: 360)
                Text(L("Where the globe draws connections from. It stays on this Mac: nothing is looked up and nothing is sent to a Hub."))
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            settingsGroup(L("Globe animation")) {
                Picker(L("Frame rate"), selection: $globeFrameRateRaw) {
                    ForEach(AgentGlobeFrameRate.allCases) { option in
                        Text(option.title).tag(option.rawValue)
                    }
                }
                .frame(width: 240)
                Text(L("A lower frame rate uses less CPU. Rotation continues while the globe is visible."))
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            settingsGroup(L("Updates")) {
                Toggle(L("Check automatically once per day"), isOn: updateCheckBinding)
                Text(L("Update checks send only the Agent version and macOS version. They do not send a device or installation identifier."))
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Text(updates.status).font(.callout).foregroundStyle(.secondary)
                HStack {
                    Button(updates.isChecking ? L("Checking...") : L("Check now")) {
                        updates.checkNow()
                    }
                    .disabled(updates.isChecking)
                    if updates.availableVersion != nil {
                        Button(L("Open installer")) {
                            updates.openInstaller()
                        }
                        .disabled(updates.isOpeningInstaller)
                    }
                }
                if updates.availableVersion != nil {
                    Text(L("Installing temporarily stops monitoring and macOS may ask you to approve the System Extension again."))
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            }
            settingsGroup(L("Settings file")) {
                Text(L("Carries your preferences to another Mac. It holds no Hub credential, no Hub address, and nothing that identifies this Mac, so you can read it before passing it on. Launching at login and third-party lookups are left out: a file should not be able to make those changes for you."))
                    .font(.callout).foregroundStyle(.secondary)
                HStack {
                    Button(L("Export settings...")) { model.exportSettings() }
                    Button(L("Import settings...")) { model.importSettings() }
                }
            }
        }
    }

    private var notificationSettings: some View {
        VStack(alignment: .leading, spacing: 22) {
            settingsTitle(
                L("Notifications"),
                subtitle: L("Choose which changes need your attention on this Mac.")
            )
            settingsGroup(L("Notify me about")) {
                notificationToggle(
                    L("New threat matches"),
                    L("New matches are grouped into one notification. Addresses and host names are shown only inside EgressView. Also tells you when a device on your LAN tries one of this Mac's honeypot ports."),
                    $notifications.threatDetectionsEnabled
                )
                notificationToggle(
                    L("Network monitoring problems"),
                    L("Approval, restart, stopped recording, and other monitoring failures."),
                    $notifications.monitoringEnabled
                )
                notificationToggle(
                    L("Hub delivery problems"),
                    L("Authorization, delivery failure, or observations that could not be queued."),
                    $notifications.hubDeliveryEnabled
                )
                notificationToggle(
                    L("Threat information changes"),
                    L("Feed updates and source failures. Off by default because these usually require no action."),
                    $notifications.threatIntelChangesEnabled
                )
                notificationToggle(
                    L("Unusual outbound traffic"),
                    L("Large changes in non-local outbound traffic. LAN and loopback transfers are excluded, even when spread across applications and destinations."),
                    $notifications.outboundAnomaliesEnabled
                )
                notificationToggle(
                    L("Recovery"),
                    L("Monitoring or Hub delivery returning to normal. Off by default."),
                    $notifications.recoveryEnabled
                )
                notificationToggle(
                    L("New versions"),
                    L("Once for each new version of EgressView Agent that is ready to install. The daily limit does not hold it back."),
                    $notifications.newVersionsEnabled
                )
            }
            settingsGroup(L("Frequency")) {
                Picker(L("Maximum per day"), selection: $notifications.dailyLimit) {
                    ForEach(AgentNotificationDailyLimit.allCases, id: \.rawValue) { limit in
                        Text(notificationLimitTitle(limit)).tag(limit)
                    }
                }
                .frame(width: 240)
                Text(L("The same cause is notified at most once per hour. New threat matches are grouped."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(L("Network monitoring problems do not use the daily limit, but their one-hour duplicate suppression still applies."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(L(
                    "Today: %lld attempted · %lld suppressed by the daily limit",
                    notifications.sentToday,
                    notifications.suppressedToday
                ))
                .font(.callout)
            }
            settingsGroup(L("macOS Notification Center")) {
                Text(notificationPermissionText)
                    .font(.callout)
                    .foregroundStyle(
                        notifications.permissionState == .denied ? Color.orange : Color.secondary
                    )
                Button(L("Send test notification")) { notifications.sendTest() }
            }
            settingsGroup(L("Recent notification history")) {
                AgentNotificationHistoryView(
                    entries: Swift.Array(notifications.history.prefix(10)),
                    onClear: notifications.clearHistory
                )
            }
        }
    }

    private func notificationToggle(
        _ title: String, _ detail: String, _ binding: Binding<Bool>
    ) -> some View {
        Toggle(isOn: binding) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func notificationLimitTitle(_ limit: AgentNotificationDailyLimit) -> String {
        limit == .unlimited ? L("Unlimited") : L("%lld per day", limit.rawValue)
    }

    private var notificationPermissionText: String {
        switch notifications.permissionState {
        case .unknown: return L("Permission will be requested when the first notification needs to be shown.")
        case .allowed: return L("Notifications are allowed in macOS.")
        case .denied: return L("Notifications are disabled in macOS System Settings.")
        }
    }

    private var hubSettings: some View {
        VStack(alignment: .leading, spacing: 22) {
            settingsTitle(L("Hub delivery"), subtitle: L("This Mac pushes only to the Hub you choose. The Hub never polls this Mac."))
            settingsGroup(L("Enrollment")) {
                TextField("https://hub.example", text: $hub.hubAddress)
                    .textFieldStyle(.roundedBorder)
                SecureField(L("Six-character enrollment code"), text: $hub.enrollmentCode)
                    .textFieldStyle(.roundedBorder)
                Text(L("Sent metadata summary"))
                    .font(.callout).foregroundStyle(.secondary)
                Text(L("Not sent metadata summary"))
                    .font(.callout).foregroundStyle(.secondary)
                Toggle(L("Confirm metadata delivery"), isOn: $hub.consentConfirmed)
                Button(hub.isEnrolling ? L("Waiting for Hub approval...") : L("Request access")) {
                    hub.requestAccess()
                }
                .disabled(hub.isEnrolling)
            }
            .disabled(uninstall.isRunning || uninstall.isReadyToRemoveApplication)
            settingsGroup(L("Delivery")) {
                Text(hub.enrolledHub).font(.headline)
                Toggle(L("Send observations to the enrolled Hub"), isOn: deliveryBinding)
                    .disabled(!hub.canEnableDelivery && !hub.deliveryEnabled)
                Text(hub.status).foregroundStyle(.secondary)
                Text(hub.pending).font(.callout)
                Text(hub.oldestPending).font(.callout).foregroundStyle(.secondary)
                Text(hub.lastAcknowledged).font(.callout).foregroundStyle(.secondary)
                Button(L("Send now")) { hub.sendNow() }.disabled(!hub.deliveryEnabled)
            }
            .disabled(uninstall.isRunning || uninstall.isReadyToRemoveApplication)
            settingsGroup(L("When delivery stopped")) {
                AgentDeliveryOutageList(outages: hub.outages)
            }
            candidateSharingSettings
                .disabled(uninstall.isRunning || uninstall.isReadyToRemoveApplication)
            muteSharingSettings
                .disabled(uninstall.isRunning || uninstall.isReadyToRemoveApplication)
        }
    }

    /// Off by default, and the note behind a second switch: the list says
    /// what this Mac sent, and a note is the person's own words about it,
    /// while the Hub is often someone else's (P3-194).
    private var candidateSharingSettings: some View {
        settingsGroup(L("Worth a look")) {
            Toggle(L("Send the \"worth a look\" list and your answers to the Hub"), isOn: $candidateSharing.isEnabled)
            Toggle(L("Include your notes"), isOn: $candidateSharing.includesNotes)
                .disabled(!candidateSharing.isEnabled)
                .padding(.leading, 20)
            Text(L("Sent: each app and destination on the list for the last 14 days, the day, how much was sent and how much is usual, and your answer. Not sent: connections, addresses, or your notes unless you include them. Turning this off removes the list from the Hub."))
                .font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Text(candidateSharing.statusText).font(.callout).foregroundStyle(.secondary)
        }
    }

    /// Off by default. Turning it off ends mutes on both sides, so it says how
    /// many before it does; with none, it just turns off.
    private var muteSharingSettings: some View {
        let sharing = notifications.mutes.sharing
        let over = notifications.mutes.overWhenSharingStops(at: Date())
        return settingsGroup(L("Mute for a time")) {
            AgentMuteSharingSettings(
                isEnabled: Binding(
                    get: { sharing.isEnabled },
                    set: { enabled in
                        if !enabled, over.here + over.onHub > 0 {
                            confirmStopSharingMutes = true
                        } else {
                            muteSharing.setEnabled(enabled)
                        }
                    }
                ),
                canTurnOn: hub.deliveryEnabled,
                status: muteSharing.status(deliveryIsOn: hub.deliveryEnabled)
            )
            .confirmationDialog(L("Stop keeping mutes the same as the Hub?"), isPresented: $confirmStopSharingMutes) {
                Button(L("Stop keeping them the same")) { muteSharing.setEnabled(false) }
                Button(L("Cancel"), role: .cancel) {}
            } message: {
                Text(AgentMuteText.overWhenSharingStops(here: over.here, onHub: over.onHub))
            }
        }
    }

    private var enrichmentSettings: some View {
        VStack(alignment: .leading, spacing: 22) {
            settingsTitle(
                L("Data Enrichment"),
                subtitle: L("Add names, location and threat context to observed destinations.")
            )
            // Naming a destination, placing it, and judging it are the same
            // kind of question -- what else is known about this address --
            // and they read as a sequence: the name first, since it is the
            // one thing the Mac can answer without asking anyone. This
            // section sat under General, next to the monitoring mode and
            // launch-at-login, where it was the only setting about the data
            // rather than about the app.
            serverNameSection
            packetCountingSection
            settingsGroup(L("EgressView Honeypots")) {
                AgentDecoyWatchSettings(countsPackets: model.countsZeroReportFlows)
            }
            geoSection
            threatSection
        }
    }

    private var aiSettings: some View {
        VStack(alignment: .leading, spacing: 22) {
            settingsTitle(
                L("AI"),
                subtitle: L("Choose local AI or explicitly configure a cloud provider for Insights.")
            )
            settingsGroup(L("AI provider")) {
                Picker(L("Provider"), selection: Binding(
                    get: { ollama.provider }, set: { ollama.selectProvider($0) }
                )) {
                    ForEach(AgentAIProvider.allCases) { provider in
                        Text(provider.title).tag(provider)
                    }
                }
                .pickerStyle(.segmented)
                .disabled(ollama.isRunning)
            }
            switch ollama.provider {
            case .ollama:
                settingsGroup(L("Local AI with Ollama")) {
                Text(L("Optional and manual only. EgressView connects only to Ollama on this Mac; it never sends this analysis to the public Internet."))
                    .font(.callout)
                    .foregroundStyle(.secondary)
                HStack(alignment: .bottom, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(L("Endpoint")).font(.caption).foregroundStyle(.secondary)
                        TextField("http://127.0.0.1:11434", text: Binding(
                            get: { ollama.endpoint }, set: { ollama.setEndpoint($0) }
                        ))
                        .textFieldStyle(.roundedBorder)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(L("Model")).font(.caption).foregroundStyle(.secondary)
                        // Chosen from what Ollama reports, not typed. A typed
                        // name has to match one that is installed, and the
                        // person had no way to see the list before pressing
                        // Save and test.
                        Picker(L("Model"), selection: Binding(
                            get: { ollama.model }, set: { ollama.selectModel($0) }
                        )) {
                            if ollama.modelChoices.isEmpty {
                                Text(L("Press Save and test to list models")).tag("")
                            }
                            ForEach(ollama.modelChoices, id: \.self) { name in
                                Text(name).tag(name)
                            }
                        }
                        .labelsHidden()
                        .disabled(ollama.isRunning)
                    }
                    .frame(width: 220)

                    // Without this, listing models again meant pressing "Save
                    // and test", which also decides whether AI stays enabled.
                    // Asking what is installed should not carry that weight.
                    Button {
                        ollama.refreshAvailableModels(userInitiated: true)
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .buttonStyle(.borderless)
                    .disabled(ollama.isRunning)
                    .help(L("Ask Ollama which models are installed now"))
                    .accessibilityLabel(L("Refresh model list"))
                }
                Button(ollama.isRunning ? L("Checking...") : L("Save and test")) {
                    ollama.saveAndTest()
                }
                .disabled(ollama.isRunning)
                if let status = ollama.status {
                    Text(status)
                        .font(.callout)
                        .foregroundStyle(ollama.isEnabled ? Color.green : Color.orange)
                        .textSelection(.enabled)
                }
                }
            case .anthropic:
                anthropicSettings
            case .openAI:
                openAISettings
            case .bedrock:
                bedrockSettings
            }
        }
    }

    private var bedrockSettings: some View {
        settingsGroup(L("Amazon Bedrock")) {
            Text(L("Use the AI models in your organization's AWS account. You sign in with IAM Identity Center, so there are no keys to copy or store."))
                .font(.callout)
                .foregroundStyle(.secondary)
            DisclosureGroup(L("Who can use this, and what leaves this Mac")) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L("Not for you if your AWS account uses only IAM users or access keys: ask your administrator to enable IAM Identity Center, or use Anthropic or OpenAI instead."))
                    Text(L("You sign in on AWS's own page; EgressView stores no access keys or API keys. The sign-in stays in Keychain on this Mac, and the temporary role credentials are kept only in memory."))
                    Text(L("Off by default. What the Insights tab shows is sent as soon as you ask a question. Amazon Bedrock receives application names, destination names or addresses, times, counts and amounts, what was unusual with your answers and notes, the addresses that tried the honeypot ports, and destinations found on a threat list. AWS charges may apply."))
                    Text(L("The role needs bedrock:InvokeModel. Listing models also needs bedrock:ListFoundationModels and bedrock:ListInferenceProfiles."))
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.top, 4)
            }
            .font(.callout)

            Divider()
            bedrockSignInStep
            if ollama.bedrockSignedIn && ollama.bedrockUserCode == nil {
                Divider()
                bedrockAccountStep
                if !ollama.bedrockRoleName.isEmpty {
                    Divider()
                    bedrockModelStep
                }
            }

            if let status = ollama.status {
                Text(status)
                    .font(.callout)
                    .foregroundStyle(ollama.bedrockEnabled ? Color.green : Color.secondary)
                    .textSelection(.enabled)
            }
        }
        .onAppear {
            bedrockModelInput = ollama.bedrockModel
            ollama.refreshBedrockAssignments()
        }
    }

    private func bedrockStep(_ number: Int, _ title: String, done: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: done ? "checkmark.circle.fill" : "\(number).circle")
                .foregroundStyle(done ? Color.green : Color.accentColor)
                .font(.title3)
            Text(title).font(.headline)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var bedrockSignInStep: some View {
        bedrockStep(1, L("Sign in to AWS"), done: ollama.bedrockSignedIn && ollama.bedrockUserCode == nil)
        if let code = ollama.bedrockUserCode {
            VStack(alignment: .leading, spacing: 8) {
                Text(L("A browser window opened. Check that it shows this code, then allow access."))
                    .font(.callout)
                Text(code)
                    .font(.system(.title, design: .monospaced).weight(.semibold))
                    .textSelection(.enabled)
                HStack {
                    if let url = ollama.bedrockVerificationURL {
                        Button(L("Open the sign-in page again")) { NSWorkspace.shared.open(url) }
                    }
                    Button(L("Cancel sign-in")) { ollama.stop() }
                }
            }
        } else if ollama.bedrockSignedIn {
            HStack {
                Text(URL(string: ollama.bedrockStartURL)?.host ?? ollama.bedrockStartURL)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer()
                Button(L("Sign out of AWS"), role: .destructive) {
                    bedrockCloudConsent = false
                    ollama.signOutOfBedrock()
                }
                .disabled(ollama.isRunning)
            }
        } else {
            bedrockCLIImport
            VStack(alignment: .leading, spacing: 4) {
                Text(L("AWS access portal URL")).font(.caption).foregroundStyle(.secondary)
                TextField(
                    L("AWS access portal URL"),
                    text: $ollama.bedrockStartURL,
                    prompt: Text(L("d-xxxxxxxxxx, or the full https://…/start URL"))
                )
                .textFieldStyle(.roundedBorder)
                .onSubmit { if ollama.bedrockSignInBlocker == nil { signInToBedrock() } }
                Text(L("Shown in the IAM Identity Center console under Settings, and in the invitation email."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 4) {
                Picker(L("Identity Center Region"), selection: $ollama.bedrockSSORegion) {
                    ForEach(AgentAWSRegion.choices(including: ollama.bedrockSSORegion), id: \.self) { region in
                        Text(AgentAWSRegion.title(region)).tag(region)
                    }
                }
                .frame(maxWidth: 420)
                Text(L("Shown on the same Settings page. Not sure? Ask whoever set up your AWS sign-in."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 10) {
                Button(ollama.isRunning ? L("Signing in...") : L("Sign in with AWS")) { signInToBedrock() }
                    .buttonStyle(.borderedProminent)
                    .disabled(ollama.isRunning || ollama.bedrockSignInBlocker != nil)
                if let blocker = ollama.bedrockSignInBlocker {
                    Text(blocker).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    /// Fill the form from ~/.aws/config. The file is read once, only after
    /// the person picks it in the open panel (the app is sandboxed), and only
    /// the four sign-in values are taken; no token cache or key file is read.
    @ViewBuilder
    private var bedrockCLIImport: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Button(L("Read from AWS CLI settings…")) { chooseAWSCLIConfig() }
                    .disabled(ollama.isRunning)
                Text(L("If you use aws sso login, pick ~/.aws/config to fill this in."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if bedrockCLIProfiles.count > 1 {
                HStack {
                    Picker(L("Profile"), selection: $bedrockCLIProfileName) {
                        ForEach(bedrockCLIProfiles) { profile in
                            Text("\(profile.name) · \(profile.roleName)").tag(profile.name)
                        }
                    }
                    .frame(maxWidth: 420)
                    Button(L("Use this profile")) {
                        if let profile = bedrockCLIProfiles.first(where: { $0.name == bedrockCLIProfileName }) {
                            ollama.applyBedrockCLIProfile(profile)
                            bedrockCLIProfiles = []
                        }
                    }
                }
            }
            if let message = bedrockCLIMessage {
                Text(message).font(.caption).foregroundStyle(.orange)
            }
        }
    }

    private func chooseAWSCLIConfig() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        panel.message = L("Choose your AWS CLI config file (usually ~/.aws/config).")
        // The sandbox's home is the container; the open panel needs the real one.
        if let home = getpwuid(getuid())?.pointee.pw_dir {
            panel.directoryURL = URL(fileURLWithPath: String(cString: home)).appendingPathComponent(".aws")
        }
        guard panel.runModal() == .OK, let url = panel.url else { return }
        bedrockCLIMessage = nil
        guard let handle = try? FileHandle(forReadingFrom: url),
              let data = try? handle.read(upToCount: AgentAWSCLIConfig.maximumBytes + 1) else {
            bedrockCLIMessage = L("The file could not be read.")
            return
        }
        try? handle.close()
        let profiles = AgentAWSCLIConfig.profiles(in: data)
        switch profiles.count {
        case 0:
            bedrockCLIProfiles = []
            bedrockCLIMessage = L("No IAM Identity Center profile with an account and role was found in this file.")
        case 1:
            bedrockCLIProfiles = []
            ollama.applyBedrockCLIProfile(profiles[0])
        default:
            bedrockCLIProfiles = profiles
            bedrockCLIProfileName = profiles[0].name
        }
    }

    private func signInToBedrock() {
        ollama.signInToBedrock { url in NSWorkspace.shared.open(url) }
    }

    @ViewBuilder
    private var bedrockAccountStep: some View {
        bedrockStep(2, L("Choose the account and role"),
                    done: !ollama.bedrockAccountID.isEmpty && !ollama.bedrockRoleName.isEmpty)
        Picker(L("AWS account"), selection: Binding(
            get: { ollama.bedrockAccountID }, set: { ollama.selectBedrockAccount($0) }
        )) {
            if ollama.bedrockAccountID.isEmpty || !ollama.bedrockAccounts.contains(where: { $0.accountID == ollama.bedrockAccountID }) {
                Text(ollama.bedrockAccountID.isEmpty ? L("Choose an account") : ollama.bedrockAccountID)
                    .tag(ollama.bedrockAccountID)
            }
            ForEach(ollama.bedrockAccounts) { account in
                Text("\(account.accountName) (\(account.accountID))").tag(account.accountID)
            }
        }
        .frame(maxWidth: 420)
        .disabled(ollama.isRunning)
        Picker(L("Role"), selection: Binding(
            get: { ollama.bedrockRoleName }, set: { ollama.selectBedrockRole($0) }
        )) {
            if ollama.bedrockRoleName.isEmpty || !ollama.bedrockRoles.contains(ollama.bedrockRoleName) {
                Text(ollama.bedrockRoleName.isEmpty ? L("Choose a role") : ollama.bedrockRoleName)
                    .tag(ollama.bedrockRoleName)
            }
            ForEach(ollama.bedrockRoles, id: \.self) { role in
                Text(role).tag(role)
            }
        }
        .frame(maxWidth: 420)
        .disabled(ollama.isRunning || ollama.bedrockAccountID.isEmpty)
    }

    @ViewBuilder
    private var bedrockModelStep: some View {
        bedrockStep(3, L("Choose a model and test it"), done: ollama.bedrockEnabled)
        Picker(L("Bedrock Region"), selection: Binding(
            get: { ollama.bedrockRegion }, set: { ollama.selectBedrockRegion($0) }
        )) {
            ForEach(AgentAWSRegion.choices(including: ollama.bedrockRegion), id: \.self) { region in
                Text(AgentAWSRegion.title(region)).tag(region)
            }
        }
        .frame(maxWidth: 420)
        .disabled(ollama.isRunning)
        if ollama.bedrockModels.isEmpty && ollama.isRunning {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(L("Listing models...")).font(.callout).foregroundStyle(.secondary)
            }
        } else {
            HStack {
                Picker(L("Model"), selection: Binding(
                    get: { ollama.bedrockModel },
                    set: { value in
                        bedrockModelInput = value
                        ollama.setBedrockModel(value)
                    }
                )) {
                    if ollama.bedrockModel.isEmpty { Text(L("Choose a model")).tag("") }
                    ForEach(ollama.bedrockModelChoices, id: \.self) { model in
                        Text(ollama.bedrockProfiles.contains(model) ? L("%@ (inference profile)", model) : model)
                            .tag(model)
                    }
                }
                .frame(maxWidth: 420)
                .disabled(ollama.isRunning)
                Button {
                    ollama.refreshBedrockModels()
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .disabled(ollama.isRunning)
                .help(L("List the models again"))
                .accessibilityLabel(L("List the models again"))
            }
        }
        DisclosureGroup(L("Enter a model id instead")) {
            HStack {
                TextField(L("Model or inference profile id"), text: $bedrockModelInput,
                          prompt: Text("us.anthropic.claude-…"))
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { ollama.setBedrockModel(bedrockModelInput) }
                Button(L("Use this id")) { ollama.setBedrockModel(bedrockModelInput) }
                    .disabled(ollama.isRunning || bedrockModelInput.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            .padding(.top, 4)
        }
        .font(.callout)
        Toggle(isOn: $bedrockCloudConsent) {
            Text(L("I understand that the displayed bounded metadata is sent to Amazon Bedrock and may incur AWS charges."))
        }
        Button(ollama.isRunning ? L("Checking...") : L("Save and test")) {
            ollama.saveAndTestBedrock(consent: bedrockCloudConsent)
        }
        .buttonStyle(.borderedProminent)
        .disabled(ollama.isRunning || !bedrockCloudConsent || ollama.bedrockModel.isEmpty)
    }

    private var anthropicSettings: some View {
        settingsGroup(L("Anthropic API")) {
            Text(L("Off by default. What the Insights tab shows is sent as soon as you ask a question. Anthropic receives application names, destination names or addresses, times, counts and amounts, what was unusual with your answers and notes, the addresses that tried the honeypot ports, and destinations found on a threat list. API charges may apply."))
                .font(.callout)
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 4) {
                Text(L("API key (stored only in Keychain)"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                SecureField(
                    ollama.anthropicEnabled ? L("Key stored in Keychain · enter only to replace") : L("Anthropic API key"),
                    text: $anthropicAPIKey
                )
                .textFieldStyle(.roundedBorder)
            }
            Picker(L("Model"), selection: Binding(
                get: { ollama.anthropicModel }, set: { ollama.selectCurrentModel($0) }
            )) {
                ForEach(AgentAnthropicConfiguration.models, id: \.self) { model in
                    Text(model).tag(model)
                }
            }
            Toggle(isOn: $anthropicCloudConsent) {
                Text(L("I understand that the displayed bounded metadata is sent to Anthropic and may incur API charges."))
            }
            Button(ollama.isRunning ? L("Checking...") : L("Save and test")) {
                let key = anthropicAPIKey
                anthropicAPIKey = ""
                ollama.saveAndTestAnthropic(apiKey: key, consent: anthropicCloudConsent)
            }
            .disabled(ollama.isRunning || !anthropicCloudConsent)
            if ollama.anthropicEnabled {
                Button(L("Remove Anthropic API key"), role: .destructive) {
                    anthropicAPIKey = ""
                    anthropicCloudConsent = false
                    ollama.removeAnthropicConfiguration()
                }
                .disabled(ollama.isRunning)
            }
            if let status = ollama.status {
                Text(status)
                    .font(.callout)
                    .foregroundStyle(ollama.anthropicEnabled ? Color.green : Color.orange)
                    .textSelection(.enabled)
            }
            Text(L("Pricing estimate catalog: %@. Actual billing may differ.", AgentAIPriceCatalog.version))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var openAISettings: some View {
        settingsGroup(L("OpenAI API")) {
            Text(L("Off by default. What the Insights tab shows is sent as soon as you ask a question. OpenAI receives application names, destination names or addresses, times, counts and amounts, what was unusual with your answers and notes, the addresses that tried the honeypot ports, and destinations found on a threat list. API charges may apply."))
                .font(.callout)
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 4) {
                Text(L("API key (stored only in Keychain)"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                SecureField(
                    ollama.openAIEnabled ? L("Key stored in Keychain · enter only to replace") : L("OpenAI API key"),
                    text: $openAIAPIKey
                )
                .textFieldStyle(.roundedBorder)
            }
            Picker(L("Model"), selection: Binding(
                get: { ollama.openAIModel }, set: { ollama.selectCurrentModel($0) }
            )) {
                ForEach(AgentOpenAIConfiguration.models, id: \.self) { model in
                    Text(model).tag(model)
                }
            }
            Toggle(isOn: $openAICloudConsent) {
                Text(L("I understand that the displayed bounded metadata is sent to OpenAI and may incur API charges."))
            }
            Button(ollama.isRunning ? L("Checking...") : L("Save and test")) {
                let key = openAIAPIKey
                openAIAPIKey = ""
                ollama.saveAndTestOpenAI(apiKey: key, consent: openAICloudConsent)
            }
            .disabled(ollama.isRunning || !openAICloudConsent)
            if ollama.openAIEnabled {
                Button(L("Remove OpenAI API key"), role: .destructive) {
                    openAIAPIKey = ""
                    openAICloudConsent = false
                    ollama.removeOpenAIConfiguration()
                }
                .disabled(ollama.isRunning)
            }
            if let status = ollama.status {
                Text(status)
                    .font(.callout)
                    .foregroundStyle(ollama.openAIEnabled ? Color.green : Color.orange)
                    .textSelection(.enabled)
            }
            Text(L("Pricing estimate catalog: %@. Actual billing may differ.", AgentAIPriceCatalog.version))
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var geoSection: some View {
        settingsGroup(L("Destination locations")) {
            Text(L("Used to place traffic on the map. The whole cache comes from the Hub once a day, and that request contains no destinations."))
                .font(.caption)
                .foregroundStyle(.secondary)
            HStack(spacing: 10) {
                Button(L("Fetch now")) {
                    Task { await geo.refresh() }
                }
                .disabled(geo.status == .fetching)
                Text(geoStatusText).font(.caption).foregroundStyle(.secondary)
            }
            // The daily fetch cannot show a country reached for the first
            // time: it is not in the cache yet, so the map stays grey until
            // tomorrow (P3-115). This is what to do about that.
            VStack(alignment: .leading, spacing: 4) {
                Picker(L("When an address is not in the cache"), selection: $model.geoLookupSource) {
                    ForEach(GeoLookupSource.allCases, id: \.self) { source in
                        Text(Self.title(for: source)).tag(source)
                    }
                }
                .pickerStyle(.radioGroup)
                // Said plainly: one of these sends the very destinations this
                // Mac is watching to someone else.
                Text(Self.explanation(for: model.geoLookupSource))
                    .font(.caption)
                    .foregroundStyle(model.geoLookupSource.usesThirdParty ? .orange : .secondary)
                // Only the setting that spends it shows the figure.
                if model.geoLookupSource.usesThirdParty {
                    Text(Self.budgetText(remaining: geo.thirdPartyRemainingToday))
                        .font(.caption)
                        .foregroundStyle(geo.thirdPartyRemainingToday == 0 ? .orange : .secondary)
                }
            }
            .onAppear {
                geo.refreshRemainingBudget()
                geo.refreshConfiguredAccount()
            }
            Divider()

            // The table on this Mac. Off until someone turns it on, because it
            // works only with their own MaxMind account -- the licence is
            // between them and MaxMind, and that is the point (P3-117).
            VStack(alignment: .leading, spacing: 6) {
                Toggle(isOn: $model.usesLocalCountryTable) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L("Use a country table on this Mac"))
                        Text(L("Answers without asking anyone. Needs a free MaxMind account, because the licence is between you and MaxMind."))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                if model.usesLocalCountryTable {
                    // One way in. The licence key is forty characters and
                    // MaxMind shows it once, so the file it hands out is the
                    // reliable path -- and a second, typed path is a second
                    // way to get it wrong, which is exactly what happened on
                    // 2026-09-16 (P3-117).
                    //
                    // The account is shown so the setting can be read at a
                    // glance. The key never is.
                    Text(Self.accountLine(geo.configuredAccountID))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    HStack(spacing: 10) {
                        Button(L("Read GeoIP.conf...")) {
                            guard let url = Self.chooseConfiguration() else { return }
                            Task { await geo.importConfiguration(at: url) }
                        }
                        .disabled(geo.localTableStatus == .fetching)
                        Button(L("Fetch the table")) {
                            Task { await geo.refreshLocalTable() }
                        }
                        .disabled(geo.localTableStatus == .fetching || geo.configuredAccountID == nil)
                        Text(Self.localTableText(geo.localTableStatus, answered: geo.localTableAnswered))
                            .font(.caption)
                            .foregroundStyle(Self.localTableIsWrong(geo.localTableStatus) ? .orange : .secondary)
                    }
                    // What crosses the network here, said in the same plain way
                    // as the third-party setting above.
                    Text(L("Only your account ID and licence key are sent to MaxMind. No watched address leaves this Mac."))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(LocalCountryDatabase.attribution)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
            }
        }
    }

    private static func title(for source: GeoLookupSource) -> String {
        switch source {
        case .cacheOnly: return L("Do not look it up")
        case .hub: return L("Ask the Hub")
        case .hubThenThirdParty: return L("Ask the Hub, then ipwho.is")
        }
    }

    /// "Account 1411827." -- or that there is none yet.
    static func accountLine(_ accountID: String?) -> String {
        guard let accountID, !accountID.isEmpty else {
            return L("No MaxMind account yet. Read the GeoIP.conf that MaxMind gave you.")
        }
        return L("Using MaxMind account %@.", accountID)
    }

    /// Asks for MaxMind's `GeoIP.conf`.
    ///
    /// An open panel rather than a path field: it works inside the sandbox,
    /// and it is the file the portal already put in Downloads.
    static func chooseConfiguration() -> URL? {
        let panel = NSOpenPanel()
        panel.title = L("Read GeoIP.conf")
        panel.message = L("Choose the GeoIP.conf that MaxMind gave you. Only the account ID and licence key are read from it.")
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        return panel.runModal() == .OK ? panel.url : nil
    }

    /// What the local table is doing, in a line.
    static func localTableText(
        _ status: GeoCacheController.LocalTableStatus, answered: Int
    ) -> String {
        switch status {
        case .idle:
            return answered > 0
                ? L("%lld destinations placed without asking anyone.", answered)
                : L("No table yet.")
        case .needsCredentials:
            return L("Add your MaxMind account ID and licence key to download the table.")
        case .fetching:
            return L("Downloading...")
        case let .ready(builtAt):
            let formatter = DateFormatter()
            formatter.dateStyle = .medium
            formatter.timeStyle = .none
            // The build date, not the download date: the licence counts from
            // when MaxMind published it.
            return L("Table built %@.", formatter.string(from: builtAt))
        case let .failed(message):
            return message
        }
    }

    static func localTableIsWrong(_ status: GeoCacheController.LocalTableStatus) -> Bool {
        switch status {
        case .failed, .needsCredentials: return true
        default: return false
        }
    }

    /// Says what is left, and -- when there is nothing left -- that this is a
    /// limit rather than a failure, and when it lifts.
    static func budgetText(remaining: Int) -> String {
        guard remaining > 0 else {
            return L("Today's %lld lookups are used up. Locations resume tomorrow; nothing else is affected.",
                     ThirdPartyGeoLookup.dailyBudget)
        }
        return L("%lld of today's %lld lookups left.", remaining, ThirdPartyGeoLookup.dailyBudget)
    }

    private static func explanation(for source: GeoLookupSource) -> String {
        switch source {
        case .cacheOnly:
            return L("Countries reached for the first time stay off the map until the next daily fetch.")
        case .hub:
            return L("Asks your Hub again when a destination has no country yet. Nothing leaves the network your Hub is on.")
        case .hubThenThirdParty:
            return L("Sends destination IP addresses to ipwho.is when your Hub cannot place them, at most %lld a day. This is the only setting that sends a watched address outside.", ThirdPartyGeoLookup.dailyBudget)
        }
    }

    private var packetCountingSection: some View {
        settingsGroup(L("Data volume")) {
            Text(L("macOS reports zero bytes for every connection made through its own networking — URLSession and Network.framework, and the QUIC connections they make — however much they carried. Those connections are recorded as not measured."))
                .font(.caption)
                .foregroundStyle(.secondary)
            Toggle(isOn: $model.countsZeroReportFlows) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L("Count them from packet headers"))
                    // The cost is stated with the number it was measured at,
                    // because that is what the person is deciding about.
                    Text(L("Reads the IP and TCP/UDP header of each packet — protocol, addresses, ports and lengths — and counts the bytes of connections macOS reports as zero. It also counts how many of this Mac's ports each device on the LAN tries, and sends those counts to your Hub. Contents are not read, and every packet passes unchanged. Uses more CPU: on a test Mac the monitor went from about 0.1% to about 1.2% of one core, and more on heavy traffic. Off unless you turn it on. Applies to connections started after the change."))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var serverNameSection: some View {
        settingsGroup(L("Destination names")) {
            Text(L("macOS supplies the name for applications that use its own networking. About half of connections come from applications that do not, including every browser measured — those show as addresses."))
                .font(.caption)
                .foregroundStyle(.secondary)
            Toggle(isOn: $model.readsServerName) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L("Read the name from the handshake"))
                    // Said plainly, because the honest objection to this
                    // setting is "you told me you never look inside
                    // connections" -- and since QUIC, part of the answer is
                    // that one packet is decrypted. Claiming otherwise would
                    // be false, and the claim is the whole reason anyone
                    // trusts the setting.
                    Text(L("Reads the first message of a connection, in which the client says where it is going. Over TLS that message is in the clear. Over QUIC it is encrypted with keys derived from the connection ID, which is not — so that one packet is decrypted, exactly as any observer of the network could. Nothing after the first message is read, no later packet can be read at all, and the name stays on this Mac. Off unless you turn it on. Applies to connections started after the change."))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var diagnosticsSettings: some View {
        VStack(alignment: .leading, spacing: 22) {
            settingsTitle(
                L("Diagnostics"),
                subtitle: L("Technical counters for troubleshooting network monitoring.")
            )
            settingsGroup(L("Diagnostics file")) {
                Text(L("Writes what is needed to explain a fault: which build is running, whether the extension answered, when the last observation landed, and what the installer did. It contains no destination address, process name or host name, and it is plain text so you can read all of it before sending it anywhere."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Button(L("Save diagnostics...")) { model.saveDiagnostics() }
                // Also in the menu bar, deliberately. This screen is one of
                // the things that can fail to open, and that is exactly when
                // the file is wanted.
                Text(L("Also available from the menu bar, which still works if this window will not open."))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            settingsGroup(L("Repair network monitoring")) {
                Text(L("If monitoring stays stopped or nothing is recorded, this sets up the network monitoring configuration again. Recording pauses for a few seconds. If macOS asks you to allow the network extension, follow the guide that appears. History and settings are kept. This does not replace the network extension itself; if monitoring still does not resume, uninstall and install EgressView Agent again."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Button(L("Repair network monitoring...")) { confirmRepair = true }
                    .confirmationDialog(
                        L("Set up network monitoring again?"),
                        isPresented: $confirmRepair
                    ) {
                        Button(L("Repair")) { model.repairMonitoring() }
                        Button(L("Cancel"), role: .cancel) {}
                    }
            }
            settingsGroup(L("QUIC destination-name diagnostics")) {
                Text(L("These aggregate counters help determine whether QUIC Initial packets reach the network extension. They do not retain packet content, IP addresses, host names, or application identity."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if model.readsServerName {
                    if let diagnostics = model.quicDiagnostics {
                        Text(L(
                            "QUIC check since extension start: UDP/443 flows %lld · data callbacks %lld (offset 0: %lld) · inspected bytes %lld · Initial candidates %lld (v1 %lld / v2 %lld) · other long headers %lld · names read %lld (waiting for a second datagram %lld). No packet content or identity is retained.",
                            diagnostics.udp443Flows,
                            diagnostics.outboundCallbacks,
                            diagnostics.zeroOffsetCallbacks,
                            diagnostics.inspectedBytes,
                            diagnostics.initialCandidates,
                            diagnostics.version1InitialCandidates,
                            diagnostics.version2InitialCandidates,
                            diagnostics.unsupportedVersionLongHeaders,
                            diagnostics.serverNamesFound,
                            diagnostics.awaitingMoreDatagrams
                        ))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                    } else {
                        Text(L("Press Refresh to read aggregate QUIC counters from network monitoring."))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Button(L("Refresh QUIC check counters")) {
                        model.refreshQUICDiagnostics()
                    }
                } else {
                    Text(L("Enable destination-name reading in General settings to collect QUIC diagnostic counters."))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            settingsGroup(L("Connection capture diagnostics")) {
                Text(L("Aggregate counts only. No destination, application identity, or packet content is retained in these counters."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let extensionCounts = model.flowDiagnostics,
                   let hostCounts = model.flowPersistenceDiagnostics {
                    Text(L("Extension since %@: new %lld · registered %lld · missing local endpoint %lld · missing remote endpoint %lld",
                           extensionCounts.startedAt.formatted(), extensionCounts.newFlows,
                           extensionCounts.registeredFlows, extensionCounts.missingLocalEndpoints,
                           extensionCounts.missingRemoteEndpoints))
                    Text(L("Other skipped flows: non-socket %lld · inbound %lld · unsupported protocol %lld",
                           extensionCounts.nonSocketFlows, extensionCounts.nonOutboundFlows,
                           extensionCounts.unsupportedProtocols))
                    Text(L("Extension delivery: outbound callbacks %lld · closed reports %lld · emitted %lld · queued %lld · dropped %lld · drained %lld · encode failures %lld",
                           extensionCounts.outboundCallbacks, extensionCounts.closedReports,
                           extensionCounts.emittedObservations, extensionCounts.enqueuedObservations,
                           extensionCounts.droppedObservations, extensionCounts.drainedObservations,
                           extensionCounts.encodingFailures))
                    Text(L("Unregistered closes: recovered %lld · unresolved %lld",
                           extensionCounts.unregisteredClosesRecovered,
                           extensionCounts.unregisteredClosesUnresolved))
                    Text(L("Duplicate close reports set aside: %lld", extensionCounts.duplicateCloses))
                    Text(L("Unresolved closes by reason: inbound %lld · source not known %lld · destination not known %lld · outbound with bytes %lld",
                           extensionCounts.unresolvedClosesInbound,
                           extensionCounts.unresolvedClosesMissingLocalEndpoint,
                           extensionCounts.unresolvedClosesMissingRemoteEndpoint,
                           extensionCounts.unresolvedOutboundClosesWithBytes))
                    Text(L("Closed reports: with bytes %lld · zero bytes %lld · zero after sending, recorded as not measured %lld",
                           extensionCounts.closedReportsWithBytes,
                           extensionCounts.closedReportsWithoutBytes,
                           extensionCounts.zeroClosesRecordedAsUnmeasured))
                    Text(L("Host since %@: received %lld · saved %lld · failed batches %lld · zero-byte closes %lld",
                           hostCounts.startedAt.formatted(), hostCounts.receivedObservations,
                           hostCounts.persistedObservations, hostCounts.failedBatches,
                           hostCounts.completedWithoutBytes))
                    Text(L("Host XPC: drain timeouts %lld · failures %lld",
                           hostCounts.drainTimeouts, hostCounts.xpcFailures))
                    if let probes = extensionCounts.inboundProbes {
                        let queue = hub.latestQueueStatus
                        Text(L("LAN probes (packet counting): counted packets %lld · UDP replies set aside %lld · senders reported %lld (last %@) · waiting %lld · sent to Hub %lld · dropped %lld",
                               probes.countedPackets, probes.repliesSetAside, probes.sendersReported,
                               probes.lastReportAt?.formatted() ?? L("never"),
                               queue?.inboundProbesPending ?? 0, queue?.inboundProbesSent ?? 0,
                               queue?.inboundProbesDropped ?? 0))
                    }
                } else {
                    Text(L("Press Refresh to compare the Extension and local database stages."))
                }
                Button(L("Refresh capture counters")) { model.refreshFlowDiagnostics() }
            }
        }
    }

    private var threatSection: some View {
        settingsGroup(L("Threat information")) {
            Text(L("Destinations are checked against threat feeds on this Mac. The check itself never leaves the machine, whichever source the feeds came from."))
                .font(.caption)
                .foregroundStyle(.secondary)
            HStack(spacing: 10) {
                Button(threats.hasHub ? L("Retry Hub") : L("Fetch now")) {
                    Task { await threats.refresh() }
                }
                .disabled(threats.status == .fetching)
                Text(threatStatusText).font(.caption).foregroundStyle(.secondary)
            }
            Text(threatSourceText)
                .font(.caption)
                .foregroundStyle(.secondary)
            if let lastUpdatedAt = threats.lastUpdatedAt {
                Text(L(
                    "Last successful update: %@",
                    DateFormatter.localizedString(
                        from: lastUpdatedAt,
                        dateStyle: .medium,
                        timeStyle: .short
                    )
                ))
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            if threats.isDirectDownloadAvailable {
                Toggle(isOn: Binding(
                    get: { threats.isDirectDownloadEnabled },
                    set: { threats.isDirectDownloadEnabled = $0 }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L("Download threat feeds without a Hub"))
                        Text(L("Downloads public block lists from abuse.ch and spamhaus.org. No destination from this Mac is sent to them; they only learn that this Mac asked. Off unless you turn it on."))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        threatFeedTerms
                    }
                }
            } else {
                Button(L("Fetch once from public feeds")) {
                    Task { await threats.fetchDirectlyOnce() }
                }
                .disabled(threats.status == .fetching)
                Toggle(isOn: Binding(
                    get: { threats.isHubFallbackEnabled },
                    set: { threats.isHubFallbackEnabled = $0 }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L("Use public feeds when the Hub is unavailable"))
                        Text(L("The Hub is always tried first. Automatic fallback starts only when the cached threat information is at least 24 hours old."))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Text(L("Public-feed downloads send no destinations, but the feed operators can see that this Mac connected. Automatic fallback is off unless you turn it on."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                threatFeedTerms
            }
            abuseChKeySection
        }
    }

    /// ThreatFox and URLhaus need the user's own abuse.ch Auth-Key since
    /// 2026-10-22. Without it, a public-feed download reads only Feodo Tracker
    /// and Spamhaus, and the screen says so rather than calling it a failure.
    private var abuseChKeySection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L("abuse.ch Auth-Key (ThreatFox and URLhaus)"))
            Text(L("abuse.ch requires a free Auth-Key for ThreatFox and URLhaus. Without one, public-feed downloads read only Feodo Tracker and Spamhaus. The key is stored only in the Keychain and is sent only to abuse.ch, as part of the download address."))
                .font(.caption)
                .foregroundStyle(.secondary)
            Link(L("Get a free Auth-Key at auth.abuse.ch"), destination: ThreatFeedDownloader.abuseChAuthKeyURL)
                .font(.caption)
            HStack(spacing: 8) {
                SecureField(
                    threats.hasAbuseChKey ? L("Key stored in Keychain · enter only to replace") : L("abuse.ch Auth-Key"),
                    text: $abuseChKeyInput
                )
                .textFieldStyle(.roundedBorder)
                Button(L("Save Auth-Key")) {
                    let key = abuseChKeyInput
                    abuseChKeyInput = ""
                    Task { await threats.saveAbuseChKey(key) }
                }
                .disabled(abuseChKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                if threats.hasAbuseChKey {
                    Button(L("Remove Auth-Key"), role: .destructive) {
                        abuseChKeyInput = ""
                        Task { await threats.removeAbuseChKey() }
                    }
                }
            }
            if let error = threats.abuseChKeyError {
                Text(error).font(.caption).foregroundStyle(.red)
            }
        }
    }

    private static func feedName(_ source: String) -> String {
        switch source {
        case "feodo": return "Feodo Tracker"
        case "threatfox": return "ThreatFox"
        case "urlhaus": return "URLhaus"
        case "spamhaus": return "Spamhaus DROP"
        default: return source
        }
    }

    private static func feedNames(_ sources: [String]) -> String {
        sources.map(feedName).joined(separator: ", ")
    }

    private var threatFeedTerms: some View {
        HStack(spacing: 6) {
            Link(L("abuse.ch terms"), destination: URL(string: "https://abuse.ch/terms-of-service/")!)
            Text("·").foregroundStyle(.secondary)
            Link(L("Spamhaus terms"), destination: URL(string: "https://www.spamhaus.org/legal/")!)
        }
        .font(.caption)
    }

    private var threatSourceText: String {
        switch threats.activeSource {
        case .none: return L("Current source: none")
        case .cache: return L("Current source: saved cache")
        case .hub: return L("Current source: Hub")
        case .publicFeeds:
            return threats.hasHub
                ? L("Current source: public feeds (Hub unavailable)")
                : L("Current source: public feeds")
        }
    }

    private var threatStatusText: String {
        switch threats.status {
        case .idle: return ""
        case .fetching: return L("Fetching...")
        case let .updated(count, _): return L("%lld indicators", count)
        case let .partial(count, shortfall, _):
            // The count on its own would read as success. Which lists are
            // missing, and why, is the part that lets someone judge what the
            // check is worth right now -- and whether it is theirs to fix.
            var parts = [L("%lld indicators.", count)]
            if !shortfall.needingKey.isEmpty {
                parts.append(L("%@ need a free abuse.ch Auth-Key (set it below).", Self.feedNames(shortfall.needingKey)))
            }
            if !shortfall.rejectingKey.isEmpty {
                parts.append(L("abuse.ch refused the Auth-Key for %@. Check the key below.", Self.feedNames(shortfall.rejectingKey)))
            }
            if !shortfall.failed.isEmpty {
                parts.append(L("%@ could not be read.", Self.feedNames(shortfall.failed)))
            }
            parts.append(shortfall.kept.isEmpty
                ? L("Destinations are checked against the rest.")
                : L("The list held before is still used for %@.", Self.feedNames(shortfall.kept)))
            return parts.joined(separator: " ")
        case .unchanged: return L("Already up to date")
        case .hubHasNoFeeds: return L("The Hub is not running threat feeds")
        case .notEnabled: return L("Not switched on")
        case let .failed(message): return message
        }
    }

    private var geoStatusText: String {
        switch geo.status {
        case .idle: return ""
        case .fetching: return L("Fetching...")
        case let .updated(count, _): return L("%lld locations", count)
        case .unchanged: return L("Already up to date")
        case .unavailableWithoutHub: return L("Not enrolled with a Hub")
        case let .failed(message): return message
        }
    }


    private var history: some View {
        VStack(alignment: .leading, spacing: 24) {
            settingsTitle(L("Local history"), subtitle: L("Choose how long this Mac keeps connection metadata."))
            settingsGroup(L("Retention")) {
                Picker(L("Keep history"), selection: retentionBinding) {
                    ForEach(ObservationRetention.allowedRetentionDays, id: \.self) { days in
                        Text(days == 1 ? L("1 day") : L("%lld days", days)).tag(days)
                    }
                }
                .frame(width: 220)
                Text(L("Recent individual records are kept for up to 14 days. Older data is reduced to hourly totals until the selected retention expires."))
                    .font(.callout).foregroundStyle(.secondary)
            }
            settingsGroup(L("Delete")) {
                Text(L("This permanently deletes local history. It does not delete observations already accepted by a Hub."))
                    .font(.callout).foregroundStyle(.secondary)
                // Deleting everything used to be the only option offered, which
                // made "I want last month gone" cost this year as well.
                HStack {
                    DatePicker(
                        L("Delete records from before"),
                        selection: $deleteHistoryBefore,
                        in: ...Date(),
                        displayedComponents: .date
                    )
                    .datePickerStyle(.compact)
                    Button(L("Delete")) { confirmDatedHistoryDeletion = true }
                }
                .confirmationDialog(
                    L("Delete records from before this date?"),
                    isPresented: $confirmDatedHistoryDeletion
                ) {
                    Button(L("Save a copy first...")) {
                        model.exportHistoryBeforeDeleting(before: deleteHistoryBefore)
                    }
                    Button(L("Delete"), role: .destructive) {
                        model.removeHistory(before: deleteHistoryBefore)
                    }
                    Button(L("Cancel"), role: .cancel) {}
                } message: {
                    Text(L("This cannot be undone. Saving a copy writes the records to a file and does not delete anything."))
                }
                Button(L("Delete all local history"), role: .destructive) {
                    confirmHistoryDeletion = true
                }
                .confirmationDialog(L("Delete all local history?"), isPresented: $confirmHistoryDeletion) {
                    Button(L("Save a copy first...")) {
                        model.exportHistoryBeforeDeleting(before: nil)
                    }
                    Button(L("Delete history"), role: .destructive) { model.removeAllHistory() }
                    Button(L("Cancel"), role: .cancel) {}
                } message: {
                    Text(L("This cannot be undone. Saving a copy writes the records to a file and does not delete anything."))
                }
            }
        }
    }

    private var uninstallSettings: some View {
        VStack(alignment: .leading, spacing: 24) {
            settingsTitle(
                L("Uninstall EgressView Agent"),
                subtitle: L("Stop monitoring cleanly before moving the app to Trash.")
            )
            settingsGroup(L("What will be removed")) {
                Label(L("System Extension and network filter configuration"), systemImage: "network.slash")
                Label(L("Login item"), systemImage: "person.crop.circle.badge.minus")
                Label(L("Hub credential and pending delivery queue"), systemImage: "key.slash")
                Label(L("This Mac's registration at the enrolled Hub"), systemImage: "server.rack")
                Toggle(L("Also delete local connection history"), isOn: $uninstall.removeHistory)
                Text(L("History is kept by default. Data already accepted by a Hub is never deleted from the Hub by this operation."))
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            settingsGroup(L("Remove")) {
                Text(uninstall.status)
                    .font(.callout)
                    .foregroundStyle(uninstall.needsManualHubRevocation ? .orange : .secondary)
                if uninstall.needsManualHubRevocation {
                    Text(L("Continuing locally leaves the Hub registration active. Revoke this Mac manually in the Hub's Agent settings."))
                        .font(.callout)
                        .foregroundStyle(.orange)
                    HStack {
                        Button(L("Retry Hub revocation")) { uninstall.begin() }
                        Button(L("Continue locally"), role: .destructive) {
                            confirmLocalOnlyUninstall = true
                        }
                    }
                    .confirmationDialog(
                        L("Continue without revoking the Hub registration?"),
                        isPresented: $confirmLocalOnlyUninstall
                    ) {
                        Button(L("Continue and revoke manually"), role: .destructive) {
                            uninstall.continueWithoutHub()
                        }
                        Button(L("Cancel"), role: .cancel) {}
                    }
                } else if uninstall.isReadyToRemoveApplication {
                    HStack {
                        Button(L("Move to Trash and Quit"), role: .destructive) { uninstall.moveApplicationToTrashAndQuit() }
                        Button(L("Show EgressView Agent in Finder")) { uninstall.revealApplication() }
                    }
                } else {
                    Button(L("Prepare to uninstall..."), role: .destructive) {
                        confirmUninstall = true
                    }
                    .disabled(uninstall.isRunning)
                    .confirmationDialog(
                        L("Prepare EgressView Agent for removal?"),
                        isPresented: $confirmUninstall
                    ) {
                        Button(L("Stop monitoring and continue"), role: .destructive) {
                            uninstall.begin()
                        }
                        Button(L("Cancel"), role: .cancel) {}
                    }
                }
                if uninstall.isReadyToRemoveApplication {
                    Text(L("Move to Trash and Quit finishes the uninstall. If it cannot, quit EgressView Agent and move it to Trash in Finder."))
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var monitoringBinding: Binding<AgentMonitoringMode> {
        Binding(get: { model.monitoringMode }, set: { model.setMonitoringMode($0) })
    }

    private var launchBinding: Binding<Bool> {
        Binding(get: { model.launchAtLogin }, set: { _ in model.toggleLaunchAtLogin() })
    }

    private var retentionBinding: Binding<Int> {
        Binding(get: { model.retentionDays }, set: { model.setRetentionDays($0) })
    }

    private var languageBinding: Binding<AgentLanguage> {
        Binding(get: { language.language }, set: { model.setLanguage($0) })
    }

    private var updateCheckBinding: Binding<Bool> {
        Binding(get: { updates.isEnabled }, set: { updates.setEnabled($0) })
    }

    private var deliveryBinding: Binding<Bool> {
        Binding(get: { hub.deliveryEnabled }, set: { hub.setDeliveryEnabled($0) })
    }

    private var messagePresented: Binding<Bool> {
        Binding(
            get: { model.message != nil || hub.errorMessage != nil },
            set: { if !$0 { model.message = nil; hub.errorMessage = nil } }
        )
    }

    private func settingsTitle(_ title: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.largeTitle.bold())
            Text(subtitle).foregroundStyle(.secondary)
        }
    }

    private func settingsGroup<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(.headline)
            content()
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
    }
}

@MainActor
final class SettingsWindowController: NSWindowController, NSWindowDelegate {
    private let model: AgentSettingsViewModel
    private let hub: HubDeliveryController
    private let updates: AgentUpdateController
    private let uninstall: AgentUninstallController
    private let geo: GeoCacheController
    private let threats: ThreatIntelController
    private let ollama: AgentOllamaController
    private let onClose: () -> Void

    init(
        store: ObservationStore?,
        hub: HubDeliveryController,
        updates: AgentUpdateController,
        uninstall: AgentUninstallController,
        geo: GeoCacheController,
        threats: ThreatIntelController,
        ollama: AgentOllamaController,
        launchController: LaunchAtLoginController,
        onMonitoringMode: @escaping (AgentMonitoringMode) -> Void,
        onRetentionChanged: @escaping (Int) -> Void,
        onLanguageChanged: @escaping () -> Void,
        onServerNameChanged: @escaping (Bool) -> Void,
        onPacketCountingChanged: @escaping () -> Void = {},
        onRefreshQUICDiagnostics: @escaping () -> Void,
        onRefreshFlowDiagnostics: @escaping () -> Void,
        onSaveDiagnostics: @escaping () -> Void,
        onRepairMonitoring: @escaping () -> Void = {},
        onClose: @escaping () -> Void = {}
    ) {
        self.hub = hub
        self.updates = updates
        self.uninstall = uninstall
        self.geo = geo
        self.threats = threats
        self.ollama = ollama
        self.onClose = onClose
        let model = AgentSettingsViewModel(
            store: store,
            launchController: launchController,
            onMonitoringMode: onMonitoringMode,
            onRetentionChanged: onRetentionChanged,
            onLanguageChanged: onLanguageChanged,
            onServerNameChanged: onServerNameChanged,
            onPacketCountingChanged: onPacketCountingChanged,
            onRefreshQUICDiagnostics: onRefreshQUICDiagnostics,
            onRefreshFlowDiagnostics: onRefreshFlowDiagnostics,
            onSaveDiagnostics: onSaveDiagnostics,
            onRepairMonitoring: onRepairMonitoring
        )
        self.model = model
        let hostingController = NSHostingController(
            rootView: AgentSettingsView(
                model: model,
                hub: hub,
                updates: updates,
                uninstall: uninstall,
                geo: geo,
                threats: threats,
                ollama: ollama
            )
        )
        let window = NSWindow(contentViewController: hostingController)
        window.title = L("EgressView Agent Settings")
        window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
        window.setContentSize(NSSize(width: 820, height: 600))
        window.minSize = NSSize(width: 760, height: 540)
        super.init(window: window)
        window.delegate = self
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func show() {
        hub.refresh()
        showWindow(nil)
        window?.center()
        window?.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)
    }

    func updateMonitoringStatus(_ status: AgentMonitoringStatus) {
        model.updateMonitoringStatus(status)
    }

    func updateQUICDiagnostics(_ diagnostics: QUICFeasibilityDiagnostics?) {
        model.updateQUICDiagnostics(diagnostics)
    }

    func updateFlowDiagnostics(_ extensionDiagnostics: FlowCaptureDiagnostics, hostDiagnostics: FlowPersistenceDiagnostics) {
        model.updateFlowDiagnostics(extensionDiagnostics, hostDiagnostics: hostDiagnostics)
    }

    func refreshLocalization() {
        window?.title = L("EgressView Agent Settings")
        model.refreshLocalization()
        hub.refresh()
        updates.refreshLocalization()
        uninstall.refreshLocalization()
    }

    func windowWillClose(_ notification: Notification) {
        // Released a turn later, not here. AppKit is still closing this window
        // when `windowWillClose` runs, and the callback drops the last
        // reference to the controller that owns it.
        DispatchQueue.main.async { [onClose] in onClose() }
    }
}

// MARK: - Destination locations

/// Keeps the local location table fed from the Hub the agent is enrolled with.
///
/// Runs on launch and once a day. There is no "wait until tomorrow" on a fresh
/// install: an agent with no locations has an empty map, and making the user
/// wait a day for their first one would be a strange way to introduce it.
@MainActor
final class GeoCacheController: ObservableObject {
    enum Status: Equatable {
        case idle
        case fetching
        case updated(count: Int, at: Date)
        case unchanged(at: Date)
        case unavailableWithoutHub
        case failed(String)
    }

    @Published private(set) var status: Status = .idle

    /// What is left of today's third-party allowance.
    ///
    /// The budget was invisible until it mattered: on 2026-09-13 a defect sent
    /// one Mac's own LAN to the location service and spent 400 of 500 requests
    /// in about two minutes, and nothing on the screen said so. A number that
    /// only exists in preferences cannot be noticed going wrong.
    @Published private(set) var thirdPartyRemainingToday = ThirdPartyGeoLookup.dailyBudget

    /// The country table kept on this Mac, when there is one.
    enum LocalTableStatus: Equatable {
        case idle
        case needsCredentials
        case fetching
        case ready(builtAt: Date)
        case failed(String)
    }

    @Published private(set) var localTableStatus: LocalTableStatus = .idle
    /// How many addresses this Mac answered on its own. Shown so the setting
    /// can be judged by what it did, not by what it promised.
    @Published private(set) var localTableAnswered = 0
    /// The account the table is fetched with, for the screen to show. Never
    /// the key.
    @Published private(set) var configuredAccountID: String?

    let localTable: LocalCountryDatabase? = LocalCountryDatabase.defaultURL()
        .map { LocalCountryDatabase(url: $0) }
    private let credentialsForLocalTable = GeoLite2CredentialStore()

    private let store: ObservationStore?
    private let credentialStore: any AgentCredentialStoring
    private let preferences = GeoCachePreferences()
    private let agentVersion: String
    private let timer = PeriodicWork()
    private var pace = GeoOnDemandPace()
    private var positions = GeoPositionWait()
    /// A Hub from before cursors never sends one. Asking it for the whole list
    /// each time a country was worked out here would be megabytes for nothing.
    private var askedForCursor = false
    private var followUp: Task<Void, Never>?
    private var lastThirdPartyAt: Date?

    init(store: ObservationStore?, credentialStore: any AgentCredentialStoring, agentVersion: String) {
        self.store = store
        self.credentialStore = credentialStore
        self.agentVersion = agentVersion
        refreshRemainingBudget()
    }

    /// Read the tally back. Called when the screen opens and after every run,
    /// so the figure is the one the next lookup would actually get.
    func refreshRemainingBudget() {
        thirdPartyRemainingToday = max(
            0,
            ThirdPartyGeoLookup.dailyBudget
                - preferences.thirdPartySpent(on: GeoCachePreferences.day(for: Date()))
        )
    }

    func start() {
        if let store {
            Task.detached(priority: .utility) {
                try? store.backfillCountryVisitsFromRetainedHistory()
            }
        }
        Task { await self.refreshIfDue() }
        Task { await self.refreshLocalTableIfDue() }
        timer.start(every: 3_600) { [weak self] in
            Task { @MainActor in
                await self?.refreshIfDue()
                // Weekly, checked hourly: the licence asks for the current
                // build promptly, and a Mac that is asleep at the appointed
                // hour would otherwise wait another week.
                await self?.refreshLocalTableIfDue()
            }
        }
    }

    func stop() {
        timer.stop()
    }

    private func refreshIfDue() async {
        let credential = await credentialStore.loadDetached()
        guard preferences.shouldFetch(now: Date(), hasHub: credential != nil) else { return }
        await refresh()
    }

    /// Answers what the local country table can, and reports whether anything
    /// is still unplaced.
    ///
    /// Returns true when the other routes still have work to do -- including
    /// when there is no table at all, which is the ordinary case.
    @discardableResult
    private func resolveFromLocalTable() -> Bool {
        guard let store else { return false }
        let pending = ((try? store.pendingCountryAddresses(limit: 500)) ?? [])
            .filter { !NonPublicAddress.isNonPublic($0) }
        guard !pending.isEmpty else { return false }
        guard preferences.localTableEnabled, let localTable else { return true }
        let found = pending.compactMap { address in
            localTable.countryCode(for: address).map { GeoLocation.country($0, ip: address) }
        }
        guard !found.isEmpty else { return true }
        try? store.addGeoLocations(found)
        localTableAnswered += found.count
        positions.add(found.map(\.ip), now: Date())
        // Anything the table could not place is still someone else's question.
        return found.count < pending.count
    }

    /// Downloads the country table when it is due, using the reader's own
    /// MaxMind account. Only the credentials leave this Mac.
    func refreshLocalTableIfDue() async {
        guard preferences.shouldFetchLocalTable(now: Date()) else { return }
        // Written before the attempt, not after it: a failure has to hold the
        // next automatic try back too, and only a success moves the weekly
        // clock.
        preferences.localTableAttemptedAt = Date()
        await refreshLocalTable()
    }

    /// Takes the account and key out of MaxMind's own file, then fetches.
    ///
    /// The file itself is not kept: the Keychain holds the credentials, and a
    /// copy of them sitting in Downloads is the reader's to delete.
    func importConfiguration(at url: URL) async {
        let text: String
        do {
            text = try String(contentsOf: url, encoding: .utf8)
        } catch {
            localTableStatus = .failed(
                L("Could not read that file: %@", (error as NSError).localizedDescription)
            )
            return
        }
        guard let credentials = GeoLite2Updater.Credentials(configuration: text) else {
            localTableStatus = .failed(
                L("That file has no AccountID and LicenseKey in it.")
            )
            return
        }
        await saveAndRefreshLocalTable(
            accountID: credentials.accountID, licenseKey: credentials.licenseKey
        )
    }

    /// Saves what was typed, then fetches. One button, because typing a key
    /// and not fetching leaves the setting looking on while nothing happened.
    /// Reads back which account is configured, so the screen can say so.
    func refreshConfiguredAccount() {
        configuredAccountID = (try? credentialsForLocalTable.load())?.accountID
    }

    func saveAndRefreshLocalTable(accountID: String, licenseKey: String) async {
        let credentials = GeoLite2Updater.Credentials(
            accountID: accountID, licenseKey: licenseKey
        )
        if credentials.isComplete {
            do {
                try credentialsForLocalTable.save(credentials)
            } catch {
                localTableStatus = .failed(Self.describeLocalTable(error))
                return
            }
            refreshConfiguredAccount()
        }
        await refreshLocalTable()
    }

    func refreshLocalTable() async {
        guard let url = LocalCountryDatabase.defaultURL() else { return }
        do {
            guard let credentials = try credentialsForLocalTable.load() else {
                localTableStatus = .needsCredentials
                return
            }
            localTableStatus = .fetching
            let updater = GeoLite2Updater(transport: URLSessionGeoLite2Transport())
            let result = try await updater.fetch(credentials: credentials)
            try GeoLite2Updater.install(result.data, at: url)
            preferences.localTableFetchedAt = Date()
            preferences.localTableAttemptedAt = nil
            localTable?.reload()
            localTableStatus = .ready(builtAt: result.metadata.builtAt)
        } catch {
            localTableStatus = .failed(Self.describeLocalTable(error))
        }
    }

    static func describeLocalTable(_ error: any Error) -> String {
        switch error {
        case GeoLite2Updater.Failure.missingCredentials:
            return L("Add your MaxMind account ID and licence key to download the table.")
        case let GeoLite2Updater.Failure.unauthorised(reason):
            // MaxMind's own sentence tells a mistyped key from an account that
            // cannot reach this edition. Ours cannot.
            return reason.isEmpty
                ? L("MaxMind refused that account ID and licence key.")
                : L("MaxMind refused it: %@", reason)
        case let GeoLite2Updater.Failure.httpStatus(code, reason):
            return reason.isEmpty
                ? L("MaxMind returned HTTP %lld.", code)
                : L("MaxMind returned HTTP %lld: %@", code, reason)
        case let GeoLite2Updater.Failure.notADatabase(reason):
            return L("What arrived is not a MaxMind database, so the old table was kept: %@", reason)
        case let GeoLite2Updater.Failure.archive(reason):
            return L("The downloaded archive could not be opened: %@", reason)
        default:
            return L("Could not fetch the country table: %@", (error as NSError).localizedDescription)
        }
    }

    /// New destinations have been seen. Fill in the ones nothing can name.
    ///
    /// The daily fetch is what the map normally runs on, and it is why a
    /// country reached for the first time did not appear until the next one:
    /// measured 2026-09-13, three countries were resolved by the Hub within
    /// seconds of the visit and were still missing from the map eight hours
    /// later (P3-115).
    ///
    /// Asking needs a reason and a gap. The reason is an address in the
    /// pending queue; the gap keeps a page full of new destinations to one
    /// request.
    func resolveNewDestinations() async {
        guard let store else { return }
        // The table on this Mac answers first, because it asks nobody. What it
        // cannot place falls through to exactly the routes that existed
        // before (P3-117).
        let stillUnknown = resolveFromLocalTable()
        let source = preferences.lookupSource
        guard source.usesHub else { return }
        // A country worked out here still has no position, and the globe needs
        // one. The Hub usually has it within seconds.
        let awaitsPosition = positions.isWaiting(now: Date())
        guard stillUnknown || awaitsPosition else { return }
        // The same exclusion the third-party path needs applies here. The Hub
        // refuses these addresses itself, so asking it about the LAN is a round
        // trip that cannot succeed -- and on an Agent-only install, or between
        // daily fetches, it is the reason the Hub is woken at all.
        let pending = ((try? store.pendingCountryAddresses(limit: 200)) ?? [])
            .filter { !NonPublicAddress.isNonPublic($0) }
        let isFresh = pace.hasFresh(pending: pending, now: Date()) || awaitsPosition
        guard !pending.isEmpty || awaitsPosition else { return }
        let credential = await credentialStore.loadDetached()
        // Without a Hub no position is coming.
        if credential == nil { positions = GeoPositionWait() }
        if pending.isEmpty, preferences.cursor == nil, askedForCursor { return }
        // Asking often is only cheap when the Hub answers with what moved.
        let asksOften = isFresh && preferences.cursor != nil
        if asksOften, credential != nil { askAgainSoon() }
        guard preferences.shouldFetchOnDemand(
            now: Date(), hasHub: credential != nil, hasUnknownAddresses: true,
            interval: asksOften
                ? GeoOnDemandPace.freshInterval : GeoCachePreferences.onDemandInterval
        ) else { return }
        preferences.lastOnDemandAt = Date()
        if preferences.cursor == nil { askedForCursor = true }
        await refreshWhatMoved(credential: credential)
        if let unplaced = try? store.addressesWithoutPosition(among: positions.addresses) {
            positions.keep(unplaced)
        }

        guard source.usesThirdParty else { return }
        // Only an address with no country at all is worth sending outside. One
        // that merely lacks a position waits for the Hub.
        guard !pending.isEmpty else { return }
        // The short gap above is for the Hub, which is the reader's own. A
        // third party keeps the gap it always had.
        if let last = lastThirdPartyAt, last <= Date(),
           Date().timeIntervalSince(last) < GeoCachePreferences.onDemandInterval { return }
        lastThirdPartyAt = Date()
        // Whatever the Hub still cannot name. This is the only path that sends
        // a watched address out of the network, and it runs only because
        // someone chose it in settings.
        let day = GeoCachePreferences.day(for: Date())
        let budget = preferences.thirdPartyBudget(
            on: day,
            limit: ThirdPartyGeoLookup.dailyBudget,
            perRun: ThirdPartyGeoLookup.batchSize
        )
        guard budget > 0 else { return }
        // This is the boundary a watched address crosses on its way out of the
        // network, so the filter is applied again here rather than trusted from
        // the read above. A private address reaching this line is the bug that
        // spent 400 of one Mac's 500 daily requests on its own LAN.
        let remaining = ((try? store.pendingCountryAddresses(limit: budget)) ?? [])
            .filter { !NonPublicAddress.isNonPublic($0) }
        guard !remaining.isEmpty else { return }
        preferences.recordThirdPartySpend(remaining.count, on: day)
        refreshRemainingBudget()
        do {
            let located = try await ThirdPartyGeoLookup(
                transport: URLSessionThirdPartyGeoTransport()
            ).locate(remaining, budget: budget)
            // Whatever was asked about and did not come back placed. Recording
            // it is what stops the next run re-sending the same head of the
            // queue: these addresses are read newest-first, so an address the
            // service cannot place would otherwise be asked about every run
            // until it stops being contacted.
            let placed = Set(located.map(\.ip))
            let unplaced = remaining.filter { !placed.contains($0) }
            try? store.recordCountryLookupFailures(unplaced)
            guard !located.isEmpty else { return }
            try store.addGeoLocations(located.map {
                GeoLocation(
                    ip: $0.ip, latitude: $0.latitude, longitude: $0.longitude,
                    countryCode: $0.countryCode, city: $0.city
                )
            })
            status = .updated(count: located.count, at: Date())
        } catch {
            // Nobody asked for this lookup, so nobody is waiting to read that
            // it failed. The free tier carries no availability guarantee, and
            // a banner that appears on its own and stays is how 0.5.68
            // greeted its first user.
            //
            // The attempt is still recorded. The budget was already spent, and
            // a service that is down answers no faster on the next run, so
            // retrying immediately is what turned one outage into a day with no
            // lookups left.
            try? store.recordCountryLookupFailures(remaining)
            NSLog("EgressView: third-party location lookup failed: %@", String(describing: error))
        }
    }

    /// The Hub usually needs a few seconds after this Mac's report to place a
    /// new address, so the first ask tends to come too early. Without this, a
    /// Mac that then goes quiet would not ask again. It ends by itself:
    /// addresses stop counting as new after `GeoOnDemandPace.freshFor`.
    private func askAgainSoon() {
        guard followUp == nil else { return }
        followUp = Task { [weak self] in
            try? await Task.sleep(for: .seconds(GeoOnDemandPace.freshInterval + 1))
            guard let self, !Task.isCancelled else { return }
            self.followUp = nil
            await self.resolveNewDestinations()
        }
    }

    /// Takes only the locations that moved since the last ask, or the whole
    /// list when the Hub cannot say what moved.
    ///
    /// `afterWholeList` is the ask that follows a full download. It must not
    /// start another one, or a Hub that keeps refusing the cursor would have
    /// this Mac downloading megabytes in a loop.
    private func refreshWhatMoved(
        credential: AgentCredential?, afterWholeList: Bool = false
    ) async {
        guard let store, let credential, let cursor = preferences.cursor else {
            await refresh()
            return
        }
        do {
            switch try await makeFetcher(credential).fetchChanges(since: cursor) {
            case .startOver:
                preferences.cursor = nil
                if !afterWholeList { await refresh() }
            case let .changed(entries, removed, next):
                // The whole list may have arrived while this was asked, with a
                // cursor of its own. This answer does not continue from that.
                guard preferences.cursor == cursor else { return }
                if !entries.isEmpty || !removed.isEmpty {
                    try store.addGeoLocations(entries, removing: removed)
                    // What is held is no longer the list that tag names.
                    preferences.etag = nil
                    status = .updated(count: try store.geoLocationCount(), at: Date())
                } else if case .failed = status {
                    status = .unchanged(at: Date())
                }
                preferences.cursor = next
            }
        } catch {
            status = .failed(Self.describe(error))
        }
    }

    private func makeFetcher(_ credential: AgentCredential) -> GeoCacheFetcher {
        GeoCacheFetcher(
            hubURL: credential.hubURL,
            token: credential.token,
            userAgent: "EgressViewAgent/\(agentVersion)",
            transport: URLSessionGeoCacheTransport()
        )
    }

    /// The settings screen calls this directly. Someone who has just enrolled,
    /// or who wants to know why the map is empty, should not have to wait for a
    /// timer to find out.
    func refresh() async {
        guard let store else { return }
        guard let credential = await credentialStore.loadDetached() else {
            status = .unavailableWithoutHub
            return
        }
        status = .fetching
        do {
            switch try await makeFetcher(credential).fetch(knownETag: preferences.etag) {
            case let .unchanged(cursor):
                preferences.cursor = cursor
                preferences.lastFetchedAt = Date()
                status = .unchanged(at: Date())
            case let .updated(entries, etag, cursor):
                try store.replaceGeoLocations(entries)
                preferences.etag = etag
                preferences.cursor = cursor
                preferences.lastFetchedAt = Date()
                status = .updated(count: entries.count, at: Date())
                // The Hub may have built that list minutes ago; what it has
                // placed since is the part someone is waiting for.
                if cursor != nil {
                    await refreshWhatMoved(credential: credential, afterWholeList: true)
                }
            }
        } catch {
            // The stored tag is kept: a failed fetch is not evidence that what
            // we already hold is wrong.
            status = .failed(Self.describe(error))
        }
    }

    /// Phrased for someone deciding what to do about it.
    static func describe(_ error: any Error) -> String {
        switch error {
        case GeoCacheFetchError.insecureURL:
            return L("The Hub address is not HTTPS, so locations were not requested.")
        case let GeoCacheFetchError.httpStatus(code) where code == 401 || code == 403:
            return L("The Hub refused the request. Re-enrol this Mac to fetch locations.")
        case let GeoCacheFetchError.httpStatus(code):
            return L("The Hub returned HTTP %lld.", code)
        case let GeoCacheFetchError.unsupportedSchemaVersion(version):
            return L("This Hub sends location data this agent does not understand (version %lld).", version)
        case let GeoCacheFetchError.transport(reason):
            return L("Could not reach the Hub: %@", reason)
        case let failure as ThirdPartyGeoLookup.Failure:
            switch failure {
            case let .httpStatus(code):
                return L("The location service returned HTTP %lld.", code)
            case .malformedResponse:
                return L("The location service sent a reply this agent does not understand.")
            }
        default:
            // An NSError's description is a paragraph of keys and pointers.
            // Someone reading a settings screen needs a sentence and a verb.
            let reason = (error as NSError).localizedDescription
            return L("Could not fetch locations: %@", reason)
        }
    }
}
