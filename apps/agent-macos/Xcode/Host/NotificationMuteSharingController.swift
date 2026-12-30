import EgressViewAgentCore
import EgressViewAgentUI
import Foundation
import os

/// Keeps the mutes of this Mac and those of the Hub the same, when the person
/// turned that on in Settings (P3-216 C2-S).
///
/// Asked for as soon as something changes here or a delivery reply says it
/// changed on the Hub, and every hour in case no reply came. Turning it off
/// keeps trying until the Hub has let go of what came from this Mac.
@MainActor
final class NotificationMuteSharingController: ObservableObject {
    static let shared = NotificationMuteSharingController()

    @Published private(set) var failure: String?
    @Published private var isEnrolled = true

    private let logger = Logger(subsystem: "com.egressview.agent.macos", category: "mute-sharing")
    private let delivery = AgentDeliveryPreferences()
    private let timer = PeriodicWork()
    private var credentialStore: (any AgentCredentialStoring)?
    private var userAgent = "EgressViewAgent/unknown"
    private var isRunning = false
    private var runAgain = false
    private var asksAgain = false
    private var failedAt: Date?

    private static let checkInterval: TimeInterval = 3_600
    /// Delivery replies come every few seconds; after a failure they do not
    /// try again for this long.
    private static let retryInterval: TimeInterval = 60

    private var holder: AgentUserNotifier { .shared }

    private init() {}

    func start(credentialStore: any AgentCredentialStoring, agentVersion: String) {
        self.credentialStore = credentialStore
        userAgent = "EgressViewAgent/\(agentVersion)"
        timer.start(every: Self.checkInterval, runNow: true) { [weak self] in
            MainActor.assumeIsolated { self?.sync(asks: true) }
        }
    }

    func stop() { timer.stop() }

    var isEnabled: Bool { holder.mutes.sharing.isEnabled }

    func setEnabled(_ enabled: Bool) {
        if enabled {
            holder.mutes.startSharing(now: Date())
        } else {
            holder.mutes.stopSharing(now: Date())
        }
        failure = nil
        failedAt = nil
        sync(asks: enabled)
    }

    /// What a delivery reply said about the mutes: nil from a Hub that does
    /// not share them.
    func hubMutesVersion(_ version: Int64?) {
        let sharing = holder.mutes.sharing
        // An old Hub is asked again every hour, not after every delivery.
        guard (sharing.isEnabled && version != nil) || sharing.owesOff else { return }
        if let failedAt, abs(Date().timeIntervalSince(failedAt)) < Self.retryInterval { return }
        let changed = version != sharing.appliedVersion
        if changed || sharing.owesOff || sharing.entries.contains(where: \.isPending) { sync(asks: sharing.isEnabled && changed) }
    }

    /// One exchange at a time; what comes up meanwhile runs once more after.
    func sync(asks: Bool) {
        guard !isRunning else {
            runAgain = true
            asksAgain = asksAgain || asks
            return
        }
        let sharing = holder.mutes.sharing
        guard sharing.isEnabled || sharing.owesOff else { return }
        isRunning = true
        Task { [weak self] in
            guard let self else { return }
            await self.run(asks: asks)
            self.isRunning = false
            guard self.runAgain else { return }
            let asks = self.asksAgain
            self.runAgain = false
            self.asksAgain = false
            self.sync(asks: asks)
        }
    }

    private func run(asks: Bool) async {
        guard let credentialStore else { return }
        guard let credential = await credentialStore.loadDetached() else {
            isEnrolled = false
            return
        }
        isEnrolled = true
        let client = NotificationMuteClient(hubURL: credential.hubURL, token: credential.token, userAgent: userAgent)
        do {
            try await NotificationMuteSync.run(client, holder: holder, asks: asks, mayShare: { [delivery] in delivery.isEnabled })
            failure = nil
            failedAt = nil
        } catch {
            failedAt = Date()
            failure = Self.describe(error)
            logger.error("sharing mutes failed: \(String(describing: error), privacy: .public)")
        }
    }

    private static func describe(_ error: Error) -> String {
        switch error as? NotificationMuteSyncError {
        case .hubTooOld: return L("Cannot be kept the same: the Hub is too old for this. Update the Hub.")
        case .insecureURL: return L("Not sent: the Hub address is not HTTPS.")
        case .httpStatus(let code): return L("Not sent: the Hub answered %lld.", code)
        default: return L("The Hub could not be reached. It is tried again when sending resumes, and every hour.")
        }
    }

    /// The last line of the setting, and whether something is wrong.
    func status(deliveryIsOn: Bool) -> (text: String, isProblem: Bool) {
        let mutes = holder.mutes, sharing = mutes.sharing
        if sharing.isEnabled {
            guard isEnrolled, deliveryIsOn else {
                return (L("Paused: sending to the Hub is off. Turn on \"Send observations to the enrolled Hub\" above."), true)
            }
            if let failure { return (failure, true) }
            guard let at = sharing.settledAt, !sharing.entries.contains(where: \.isPending) else {
                return (L("Waiting for the Hub."), false)
            }
            return (L("Last kept the same: %@", AgentMuteText.moment(at)), false)
        }
        if sharing.owesOff {
            return (L("The Hub has not been told yet that this is off. It is tried again until the Hub has taken it."), true)
        }
        guard deliveryIsOn else { return (L("To use this, turn on \"Send observations to the enrolled Hub\" above."), false) }
        let count = mutes.shareable(at: Date())
        return (count == 0 ? "" : L("Turning this on also sends the %lld muted now to the Hub.", count), false)
    }
}
