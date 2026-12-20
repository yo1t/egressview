import EgressViewAgentUI
import AppKit
import EgressViewAgentCore
import Foundation

@MainActor
final class AgentUninstallController: ObservableObject {
    @Published var removeHistory = false
    @Published private(set) var isRunning = false
    @Published private(set) var needsManualHubRevocation = false
    @Published private(set) var isReadyToRemoveApplication = false
    @Published private(set) var status = L("Review what will be removed before continuing.")

    private let store: ObservationStore?
    private let monitoringController: AgentMonitoringController
    private let hubDelivery: HubDeliveryController
    private let launchController: LaunchAtLoginController
    private let credentialStore: any AgentCredentialStoring
    private let uninstallService: AgentUninstallService
    private let defaults: UserDefaults
    private let hubRevocationMarkerKey = "agentUninstallRevokedAgentID"
    private let onPreparedForRemoval: () -> Void

    init(
        store: ObservationStore?,
        monitoringController: AgentMonitoringController,
        hubDelivery: HubDeliveryController,
        launchController: LaunchAtLoginController,
        credentialStore: any AgentCredentialStoring = KeychainAgentCredentialStore(),
        defaults: UserDefaults = .standard,
        onPreparedForRemoval: @escaping () -> Void = {}
    ) {
        self.store = store
        self.monitoringController = monitoringController
        self.hubDelivery = hubDelivery
        self.launchController = launchController
        self.credentialStore = credentialStore
        self.uninstallService = AgentUninstallService(credentialStore: credentialStore)
        self.defaults = defaults
        self.onPreparedForRemoval = onPreparedForRemoval
    }

    func begin() {
        run(allowManualHubRevocation: false)
    }

    func continueWithoutHub() {
        run(allowManualHubRevocation: true)
    }

    /// The last step of uninstalling, done for the user rather than described
    /// to them. Moving a running app to Trash is allowed; quitting right after
    /// is what makes it final. If the move fails, Finder is the fallback.
    func moveApplicationToTrashAndQuit() {
        NSWorkspace.shared.recycle([Bundle.main.bundleURL]) { [weak self] _, error in
            DispatchQueue.main.async {
                if let error {
                    self?.status = L("Could not move the app to Trash: %@. Quit EgressView Agent and move it to Trash in Finder.", error.localizedDescription)
                    self?.revealApplication()
                } else {
                    NSApp.terminate(nil)
                }
            }
        }
    }

    func revealApplication() {
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }

    func refreshLocalization() {
        if !isRunning && !needsManualHubRevocation && !isReadyToRemoveApplication {
            status = L("Review what will be removed before continuing.")
        }
    }

    private func run(allowManualHubRevocation: Bool) {
        guard !isRunning else { return }
        isRunning = true
        needsManualHubRevocation = false
        isReadyToRemoveApplication = false
        status = L("Stopping Hub delivery...")

        Task {
            await hubDelivery.stopForUninstall()
            if !allowManualHubRevocation {
                status = L("Revoking this Mac at the Hub...")
                do {
                    if try await !hasRecordedHubRevocation() {
                        let revoked = try await uninstallService.revokeHubRegistration()
                        if revoked, let credential = try await credentialStore.loadDetachedThrowing() {
                            defaults.set(credential.agentID.uuidString, forKey: hubRevocationMarkerKey)
                        }
                    }
                } catch {
                    isRunning = false
                    needsManualHubRevocation = true
                    status = L("The Hub could not be reached or refused revocation. Retry, or continue locally and revoke this Mac from the Hub settings.")
                    return
                }
            }

            status = L("Removing the System Extension...")
            var extensionResult = await deactivateSystemExtension()
            // Refused for authorization (macOS 27): monitoring has already
            // stopped with the filter configuration removed, and the extension
            // goes when the app is deleted. Stopping here would leave the
            // login item, the Hub credential and the queue behind as well.
            var extensionLeavesWithApp = false
            if case .failure(let error) = extensionResult, SystemExtensionRemoval.isAuthorizationRefusal(error) {
                extensionLeavesWithApp = true
                extensionResult = .success(false)
            }
            switch extensionResult {
            case .failure(let error):
                isRunning = false
                status = L("System Extension removal failed: %@", error.localizedDescription)
                return
            case .success(let rebootRequired):
                do {
                    try launchController.disable()
                    try credentialStore.delete()
                    defaults.removeObject(forKey: hubRevocationMarkerKey)
                    try AgentDeliveryQueue.removePersistedQueue()
                    if removeHistory, let store {
                        _ = try store.removeAll()
                        // Or quitting would write it to disk again.
                        AgentAppTrafficModel.shared.forget(before: nil)
                    }
                    isRunning = false
                    isReadyToRemoveApplication = true
                    onPreparedForRemoval()
                    if extensionLeavesWithApp {
                        status = L("Monitoring has stopped and local cleanup is complete. macOS removes the network extension when the app is moved to Trash; restart the Mac afterwards to finish.")
                    } else {
                        status = rebootRequired
                            ? L("Local cleanup is complete. Move the app to Trash, then restart macOS to finish removing the System Extension.")
                            : L("Cleanup is complete. Move the app to Trash to finish uninstalling.")
                    }
                } catch {
                    isRunning = false
                    status = L("Local cleanup was incomplete: %@", error.localizedDescription)
                }
            }
        }
    }

    private func hasRecordedHubRevocation() async throws -> Bool {
        guard let credential = try await credentialStore.loadDetachedThrowing() else { return true }
        return defaults.string(forKey: hubRevocationMarkerKey) == credential.agentID.uuidString
    }

    private func deactivateSystemExtension() async -> Result<Bool, Error> {
        await withCheckedContinuation { continuation in
            monitoringController.prepareForUninstall { result in
                continuation.resume(returning: result)
            }
        }
    }
}
