import EgressViewAgentUI
import EgressViewAgentCore
import Foundation

enum AgentAIProvider: String, CaseIterable, Identifiable {
    case ollama
    case anthropic
    case openAI = "openai"
    case bedrock

    var id: String { rawValue }
    var title: String {
        switch self {
        case .ollama: "Ollama"
        case .anthropic: "Anthropic"
        case .openAI: "OpenAI"
        case .bedrock: "Amazon Bedrock"
        }
    }
}

@MainActor
final class AgentOllamaController: ObservableObject {
    private enum StatusState {
        case checking
        case connected(String)
        case stopped
        case analyzing
        case completed(String)
        case invalidQuestion
        case questionSaveFailed(String)
        case newConversation
        case chooseAModel
        case noModelsInstalled
        case messageDeleted
        case historyCleared
        case deleteFailed(String)
        case configurationChanged
        case modelUnavailable(String)
        case historyUnavailable
        case invalidEndpoint
        case invalidModel
        case contextTooLarge
        case responseTooLarge
        case invalidResponse
        case httpStatus(Int)
        case emptyResponse
        case timedOut
        case cannotConnect
        case requestFailed(String)
    }

    private enum Keys {
        static let endpoint = "agentOllamaEndpoint"
        static let model = "agentOllamaModel"
        static let enabled = "agentOllamaEnabled"
        static let provider = "agentAIProvider"
        static let anthropicModel = "agentAnthropicModel"
        static let anthropicEnabled = "agentAnthropicEnabled"
        static let anthropicConsent = "agentAnthropicCloudConsent"
        static let openAIModel = "agentOpenAIModel"
        static let openAIEnabled = "agentOpenAIEnabled"
        static let openAIConsent = "agentOpenAICloudConsent"
        // Bedrock: only non-secret choices live in defaults. The sign-in
        // itself is in Keychain (AgentAWSSSOSession).
        static let bedrockStartURL = "agentBedrockStartURL"
        static let bedrockSSORegion = "agentBedrockSSORegion"
        static let bedrockAccountID = "agentBedrockAccountID"
        static let bedrockRoleName = "agentBedrockRoleName"
        static let bedrockRegion = "agentBedrockRegion"
        static let bedrockModel = "agentBedrockModel"
        static let bedrockEnabled = "agentBedrockEnabled"
        static let bedrockConsent = "agentBedrockCloudConsent"
        static let bedrockFirstAnswers = "agentBedrockFirstAnswers"
    }

    @Published private(set) var endpoint: String
    @Published private(set) var model: String
    @Published private(set) var isEnabled: Bool
    @Published private(set) var isRunning = false
    @Published private var statusState: StatusState?
    @Published private(set) var availableModels: [String] = []
    @Published private(set) var messages: [AgentAIConversationMessage] = []
    @Published private(set) var activeConversationID: UUID?
    @Published private(set) var provider: AgentAIProvider
    @Published private(set) var anthropicModel: String
    @Published private(set) var anthropicEnabled: Bool
    @Published private(set) var anthropicStatus: String?
    @Published private(set) var openAIModel: String
    @Published private(set) var openAIEnabled: Bool
    @Published private(set) var openAIStatus: String?
    @Published var bedrockStartURL: String
    @Published var bedrockSSORegion: String
    @Published private(set) var bedrockAccountID: String
    @Published private(set) var bedrockRoleName: String
    @Published private(set) var bedrockRegion: String
    @Published private(set) var bedrockModel: String
    @Published private(set) var bedrockEnabled: Bool
    @Published private(set) var bedrockStatus: String?
    @Published private(set) var bedrockSignedIn = false
    /// Shown while waiting for the person to approve the sign-in in the
    /// browser, so they can check it is the same code AWS shows.
    @Published private(set) var bedrockUserCode: String?
    /// A question that could not be sent because the AWS sign-in had ended,
    /// so the insights screen can put it back in the box after signing in.
    @Published private(set) var bedrockQuestionAwaitingSignIn: String?
    /// Why the last sign-in did not finish, for the badge it was started from.
    @Published private(set) var bedrockSignInFailure: String?
    @Published private(set) var bedrockVerificationURL: URL?
    @Published private(set) var bedrockAccounts: [AgentAWSAccount] = []
    @Published private(set) var bedrockRoles: [String] = []
    @Published private(set) var bedrockModels: [String] = []
    @Published private(set) var bedrockProfiles: Set<String> = []

    private let defaults: UserDefaults
    private let client: AgentOllamaClient
    private let anthropicClient: AgentAnthropicClient
    private let openAIClient: AgentOpenAIClient
    private let bedrockClient: AgentBedrockClient
    private let bedrockSession: AgentAWSSSOSession
    private let apiKeyStore: any AgentAPIKeyStoring
    private let historyStore: AgentAIConversationStore?
    private var inferenceTask: Task<Void, Never>?
    private var usageMessages: [AgentAIConversationMessage] = []

    init(
        defaults: UserDefaults = .standard,
        client: AgentOllamaClient = AgentOllamaClient(),
        anthropicClient: AgentAnthropicClient = AgentAnthropicClient(),
        openAIClient: AgentOpenAIClient = AgentOpenAIClient(),
        bedrockClient: AgentBedrockClient = AgentBedrockClient(),
        bedrockSession: AgentAWSSSOSession = AgentAWSSSOSession(),
        apiKeyStore: any AgentAPIKeyStoring = KeychainAgentAPIKeyStore(),
        historyStore: AgentAIConversationStore? = try? AgentAIConversationStore()
    ) {
        self.defaults = defaults
        self.client = client
        self.anthropicClient = anthropicClient
        self.openAIClient = openAIClient
        self.bedrockClient = bedrockClient
        self.bedrockSession = bedrockSession
        self.apiKeyStore = apiKeyStore
        self.historyStore = historyStore
        endpoint = defaults.string(forKey: Keys.endpoint) ?? AgentOllamaConfiguration.defaultEndpoint
        model = defaults.string(forKey: Keys.model) ?? ""
        isEnabled = defaults.bool(forKey: Keys.enabled)
        provider = AgentAIProvider(rawValue: defaults.string(forKey: Keys.provider) ?? "") ?? .ollama
        anthropicModel = defaults.string(forKey: Keys.anthropicModel) ?? AgentAnthropicConfiguration.models[0]
        anthropicEnabled = defaults.bool(forKey: Keys.anthropicEnabled)
        openAIModel = defaults.string(forKey: Keys.openAIModel) ?? AgentOpenAIConfiguration.models[0]
        openAIEnabled = defaults.bool(forKey: Keys.openAIEnabled)
        bedrockStartURL = defaults.string(forKey: Keys.bedrockStartURL) ?? ""
        bedrockSSORegion = defaults.string(forKey: Keys.bedrockSSORegion) ?? "us-east-1"
        bedrockAccountID = defaults.string(forKey: Keys.bedrockAccountID) ?? ""
        bedrockRoleName = defaults.string(forKey: Keys.bedrockRoleName) ?? ""
        bedrockRegion = defaults.string(forKey: Keys.bedrockRegion) ?? "us-east-1"
        bedrockModel = defaults.string(forKey: Keys.bedrockModel) ?? ""
        bedrockEnabled = defaults.bool(forKey: Keys.bedrockEnabled)
        // Confirmed against Keychain by refreshBedrockAssignments().
        bedrockSignedIn = defaults.string(forKey: Keys.bedrockStartURL) != nil
        restoreHistory()
    }

    deinit { inferenceTask?.cancel() }

    /// The models Ollama reported, plus whatever is configured.
    ///
    /// The configured name is kept even when it is not in the reported list.
    /// Dropping it would silently change which model the next question goes
    /// to, and the person would have no way to see that it happened.
    ///
    /// One definition, used by the insights screen and by Settings > AI, so
    /// the two cannot offer different lists.
    var modelChoices: [String] {
        var names = availableModels
        let configured = model.trimmingCharacters(in: .whitespaces)
        if !configured.isEmpty, !names.contains(configured) {
            names.insert(configured, at: 0)
        }
        return names
    }

    var status: String? {
        switch provider {
        case .ollama: statusState.map(localized)
        case .anthropic: anthropicStatus
        case .openAI: openAIStatus
        case .bedrock: bedrockStatus
        }
    }

    var isCurrentProviderEnabled: Bool {
        switch provider {
        case .ollama: isEnabled
        case .anthropic: anthropicEnabled
        case .openAI: openAIEnabled
        case .bedrock: bedrockEnabled
        }
    }

    var currentModel: String {
        switch provider {
        case .ollama: model
        case .anthropic: anthropicModel
        case .openAI: openAIModel
        case .bedrock: bedrockModel
        }
    }

    var currentModelChoices: [String] {
        switch provider {
        case .ollama: modelChoices
        case .anthropic: AgentAnthropicConfiguration.models
        case .openAI: AgentOpenAIConfiguration.models
        case .bedrock: bedrockModelChoices
        }
    }

    /// What Bedrock listed for the Region, plus the configured model, which
    /// may have been typed (an ARN, or a model the role cannot list).
    var bedrockModelChoices: [String] {
        var names = bedrockModels
        if !bedrockModel.isEmpty, !names.contains(bedrockModel) { names.insert(bedrockModel, at: 0) }
        return names
    }

    var currentProviderTitle: String { provider.title }

    var sendsToCloud: Bool { provider != .ollama }

    var monthlyUsage: (input: Int, output: Int, cost: Double?) {
        let calendar = Calendar.current
        let now = Date()
        let rows = usageMessages.filter {
            $0.role == .assistant && calendar.isDate($0.createdAt, equalTo: now, toGranularity: .month)
        }
        let billable = rows.filter {
            $0.provider != AgentAIProvider.ollama.rawValue && ($0.inputTokens != nil || $0.outputTokens != nil)
        }
        let costs = billable.compactMap(\.estimatedCostUSD)
        return (
            rows.compactMap(\.inputTokens).reduce(0, +),
            rows.compactMap(\.outputTokens).reduce(0, +),
            costs.count == billable.count
                ? costs.reduce(0, +) : nil
        )
    }

    /// The status, but only when something is wrong.
    ///
    /// Success does not need announcing. Choosing a model from a list already
    /// shows the choice; adding "connected to Ollama, model X is available"
    /// under it said the same thing again, every time, and put a message on
    /// screen that the person had to read to discover it was nothing.
    ///
    /// Failures still need saying, so this is what the insights screen shows.
    /// Settings > AI shows the full status: that is where a person goes to
    /// change something and wants to see it took effect.
    var problem: String? {
        if provider == .anthropic {
            return anthropicEnabled ? nil : anthropicStatus
        }
        if provider == .openAI {
            return openAIEnabled ? nil : openAIStatus
        }
        if provider == .bedrock {
            if bedrockNeedsSignIn { return L("The AWS sign-in has ended. Sign in again.") }
            return bedrockEnabled ? nil : bedrockStatus
        }
        guard let statusState else { return nil }
        switch statusState {
        case .checking, .connected, .stopped, .analyzing, .completed,
             .newConversation, .chooseAModel, .configurationChanged,
             .messageDeleted, .historyCleared:
            return nil
        case .invalidQuestion, .questionSaveFailed, .modelUnavailable,
             .noModelsInstalled, .historyUnavailable, .invalidEndpoint,
             .invalidModel, .contextTooLarge, .responseTooLarge,
             .invalidResponse, .httpStatus, .emptyResponse, .timedOut,
             .cannotConnect, .requestFailed, .deleteFailed:
            return localized(statusState)
        }
    }

    /// What Bedrock is being asked while it is not ready yet: under way, not
    /// a problem.
    var bedrockProgress: String? {
        provider == .bedrock && isRunning && !bedrockEnabled && !bedrockNeedsSignIn ? bedrockStatus : nil
    }

    func selectProvider(_ value: AgentAIProvider) {
        guard provider != value, !isRunning else { return }
        provider = value
        defaults.set(value.rawValue, forKey: Keys.provider)
        activeConversationID = nil
    }

    func selectCurrentModel(_ value: String) {
        switch provider {
        case .ollama:
            selectModel(value)
        case .anthropic:
            guard AgentAnthropicConfiguration.models.contains(value), value != anthropicModel else { return }
            anthropicModel = value
            defaults.set(value, forKey: Keys.anthropicModel)
            anthropicEnabled = false
            defaults.set(false, forKey: Keys.anthropicEnabled)
            anthropicStatus = L("Save and test again after changing the model.")
        case .openAI:
            guard AgentOpenAIConfiguration.models.contains(value), value != openAIModel else { return }
            openAIModel = value
            defaults.set(value, forKey: Keys.openAIModel)
            openAIEnabled = false
            defaults.set(false, forKey: Keys.openAIEnabled)
            openAIStatus = L("Save and test again after changing the model.")
        case .bedrock:
            guard !isRunning, value != bedrockModel else { return }
            setBedrockModel(value)
            retestBedrockIfConsented()
        }
    }

    func saveAndTestAnthropic(apiKey: String, consent: Bool) {
        guard !isRunning else { return }
        guard consent else {
            anthropicEnabled = false
            anthropicStatus = L("Confirm that bounded network metadata will be sent to Anthropic.")
            return
        }
        let entered = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if entered.isEmpty && !anthropicEnabled {
            anthropicEnabled = false
            anthropicStatus = L("Enter an Anthropic API key.")
            return
        }
        do { _ = try AgentAnthropicConfiguration(model: anthropicModel) } catch {
            anthropicEnabled = false
            anthropicStatus = L("Select a supported Claude model.")
            return
        }
        isRunning = true
        anthropicStatus = L("Checking Anthropic...")
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                let candidate = entered.isEmpty
                    ? try await apiKeyStore.loadDetached(provider: AgentAIProvider.anthropic.rawValue)
                    : entered
                guard let candidate, !candidate.isEmpty else { throw AgentAnthropicError.invalidAPIKey }
                try await anthropicClient.validate(apiKey: candidate, model: anthropicModel)
                try Task.checkCancellation()
                try await apiKeyStore.saveDetached(candidate, provider: AgentAIProvider.anthropic.rawValue)
                defaults.set(anthropicModel, forKey: Keys.anthropicModel)
                defaults.set(true, forKey: Keys.anthropicConsent)
                defaults.set(true, forKey: Keys.anthropicEnabled)
                anthropicEnabled = true
                anthropicStatus = L("Connected to Anthropic. Model %@ is ready.", anthropicModel)
            } catch {
                anthropicEnabled = false
                defaults.set(false, forKey: Keys.anthropicEnabled)
                anthropicStatus = anthropicCloudError(error)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    func saveAndTestOpenAI(apiKey: String, consent: Bool) {
        guard !isRunning else { return }
        guard consent else {
            openAIEnabled = false
            openAIStatus = L("Confirm that bounded network metadata will be sent to OpenAI.")
            return
        }
        let entered = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if entered.isEmpty && !openAIEnabled {
            openAIEnabled = false
            openAIStatus = L("Enter an OpenAI API key.")
            return
        }
        do { _ = try AgentOpenAIConfiguration(model: openAIModel) } catch {
            openAIEnabled = false
            openAIStatus = L("Select a supported OpenAI model.")
            return
        }
        isRunning = true
        openAIStatus = L("Checking OpenAI...")
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                let candidate = entered.isEmpty
                    ? try await apiKeyStore.loadDetached(provider: AgentAIProvider.openAI.rawValue)
                    : entered
                guard let candidate, !candidate.isEmpty else { throw AgentOpenAIError.invalidAPIKey }
                try await openAIClient.validate(apiKey: candidate, model: openAIModel)
                try Task.checkCancellation()
                try await apiKeyStore.saveDetached(candidate, provider: AgentAIProvider.openAI.rawValue)
                defaults.set(openAIModel, forKey: Keys.openAIModel)
                defaults.set(true, forKey: Keys.openAIConsent)
                defaults.set(true, forKey: Keys.openAIEnabled)
                openAIEnabled = true
                openAIStatus = L("Connected to OpenAI. Model %@ is ready.", openAIModel)
            } catch {
                openAIEnabled = false
                defaults.set(false, forKey: Keys.openAIEnabled)
                openAIStatus = cloudError(error)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    func setEndpoint(_ value: String) {
        guard endpoint != value else { return }
        endpoint = value
        invalidateConfiguration()
    }

    func setModel(_ value: String) {
        guard model != value else { return }
        model = value
        invalidateConfiguration()
    }

    /// Choosing a model from a list is the person saying they want that one.
    ///
    /// `setModel` alone switches AI off and waits to be told to check again,
    /// which is right for an endpoint typed a character at a time -- it must
    /// not connect on every keystroke. A model is picked in one action from a
    /// list Ollama itself reported, so making the person then press Save and
    /// test left AI switched off with a message explaining that they had
    /// changed something they had just deliberately changed.
    func selectModel(_ name: String) {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != model, !isRunning else { return }
        setModel(name)
        saveAndTest()
    }

    func saveAndTest() {
        guard !isRunning else { return }
        let configuration: AgentOllamaConfiguration
        do {
            configuration = try AgentOllamaConfiguration(endpoint: endpoint, model: model)
        } catch AgentOllamaError.invalidModel {
            // No model chosen yet. Ask Ollama what it has rather than
            // refusing: the person cannot pick from a list they were never
            // shown, and listing needs no model.
            listModelsForChoosing()
            return
        } catch {
            statusState = state(for: error)
            setEnabled(false)
            return
        }
        isRunning = true
        statusState = .checking
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                let models = try await client.availableModels(configuration: configuration)
                try Task.checkCancellation()
                availableModels = models
                guard AgentOllamaClient.isModel(configuration.model, availableIn: models) else {
                    throw AgentOllamaControllerError.modelUnavailable(configuration.model)
                }
                defaults.set(endpoint, forKey: Keys.endpoint)
                defaults.set(model, forKey: Keys.model)
                setEnabled(true)
                statusState = .connected(configuration.model)
            } catch is CancellationError {
                statusState = .stopped
            } catch {
                setEnabled(false)
                statusState = state(for: error)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    /// Fetch the list so the person has something to choose from.
    ///
    /// Started by pressing Save and test, so this is not the app reaching for
    /// Ollama on its own. It enables nothing: a model still has to be chosen
    /// and confirmed.
    private func listModelsForChoosing() {
        guard let url = try? AgentOllamaConfiguration.validatedEndpoint(endpoint) else {
            statusState = .invalidEndpoint
            setEnabled(false)
            return
        }
        isRunning = true
        statusState = .checking
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                availableModels = try await client.availableModels(endpoint: url)
                statusState = availableModels.isEmpty ? .noModelsInstalled : .chooseAModel
            } catch {
                statusState = state(for: error)
            }
            setEnabled(false)
            isRunning = false
            inferenceTask = nil
        }
    }

    /// Ask Ollama which models it has, without making it a whole ceremony.
    ///
    /// Only when AI is already enabled -- that is, the person has set an
    /// endpoint and confirmed the connection at least once. A Mac with no
    /// Ollama installed must not have something reaching for it because a
    /// screen was opened (P3-20: "no connection attempt on a Mac where it was
    /// never set up").
    ///
    /// Read-only and quiet: it lists models, changes no setting, and leaves
    /// the status line alone so it cannot overwrite the result of something
    /// the person actually did.
    ///
    /// - Parameter userInitiated: pass true when the person pressed something.
    ///   The `isEnabled` guard exists so that opening a screen cannot probe a
    ///   Mac that never set Ollama up; pressing a button is not that. Without
    ///   this, a model installed while the screen was open stayed invisible
    ///   until the screen was closed and opened again.
    func refreshAvailableModels(userInitiated: Bool = false) {
        guard userInitiated || isEnabled, !isRunning else { return }
        guard let url = try? AgentOllamaConfiguration.validatedEndpoint(endpoint) else { return }
        Task { [weak self] in
            guard let self else { return }
            guard let models = try? await client.availableModels(endpoint: url) else { return }
            availableModels = models
        }
    }

    func analyze(snapshot: AgentLocalInsightSnapshot, question: String) {
        if provider == .bedrock {
            analyzeBedrock(snapshot: snapshot, question: question)
            return
        }
        if provider == .anthropic {
            analyzeAnthropic(snapshot: snapshot, question: question)
            return
        }
        if provider == .openAI {
            analyzeOpenAI(snapshot: snapshot, question: question)
            return
        }
        guard isEnabled, !isRunning else { return }
        let configuration: AgentOllamaConfiguration
        do {
            configuration = try AgentOllamaConfiguration(endpoint: endpoint, model: model)
        } catch {
            statusState = state(for: error)
            setEnabled(false)
            return
        }
        let cleanQuestion = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanQuestion.isEmpty, cleanQuestion.count <= 2_000 else {
            statusState = .invalidQuestion
            return
        }
        let conversationID = activeConversationID ?? UUID()
        let requestID = UUID()
        let conversationMessages = messages.filter {
            $0.conversationID == conversationID && $0.provider == AgentAIProvider.ollama.rawValue
        }
        let completedRequests = Set(conversationMessages.compactMap { message in
            message.role == .assistant && message.status == .complete ? message.requestID : nil
        })
        // A failed request has a durable user record and a failed assistant
        // record. Do not silently resend that old question on the next turn.
        let prior = conversationMessages.filter { completedRequests.contains($0.requestID) }
        let user = AgentAIConversationMessage(
            conversationID: conversationID, requestID: requestID,
            role: .user, body: cleanQuestion, model: configuration.model
        )
        do {
            try append(user)
        } catch {
            statusState = .questionSaveFailed(error.localizedDescription)
            return
        }
        activeConversationID = conversationID
        isRunning = true
        statusState = .analyzing
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                let reply = try await client.chat(
                    configuration: configuration,
                    context: snapshot.context,
                    history: prior,
                    question: cleanQuestion
                )
                try Task.checkCancellation()
                let answer = AgentAIEvidenceReader.read(reply.text, question: cleanQuestion, context: snapshot.context)
                try append(AgentAIConversationMessage(
                    conversationID: conversationID, requestID: requestID,
                    role: .assistant, body: answer.text, model: configuration.model,
                    inputTokens: reply.inputTokens, outputTokens: reply.outputTokens,
                    evidence: answer.evidence, verdict: answer.verdict
                ))
                statusState = .completed(configuration.model)
            } catch {
                let cancelled = isCancellation(error)
                let detail = cancelled ? "cancelled" : String(describing: type(of: error))
                try? append(AgentAIConversationMessage(
                    conversationID: conversationID, requestID: requestID,
                    role: .assistant,
                    body: cancelled ? L("Request stopped by the user.") : localized(error),
                    model: configuration.model, status: .failed, errorCode: detail
                ))
                statusState = cancelled ? .stopped : state(for: error)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    func removeAnthropicConfiguration() {
        guard !isRunning else { return }
        isRunning = true
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await apiKeyStore.deleteDetached(provider: AgentAIProvider.anthropic.rawValue)
                anthropicEnabled = false
                defaults.set(false, forKey: Keys.anthropicEnabled)
                defaults.set(false, forKey: Keys.anthropicConsent)
                anthropicStatus = L("Anthropic API key removed from Keychain.")
            } catch {
                anthropicStatus = L("Could not remove the Anthropic API key: %@", error.localizedDescription)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    private func analyzeAnthropic(snapshot: AgentLocalInsightSnapshot, question: String) {
        guard anthropicEnabled, defaults.bool(forKey: Keys.anthropicConsent), !isRunning else { return }
        let cleanQuestion = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanQuestion.isEmpty, cleanQuestion.count <= 2_000 else {
            anthropicStatus = L("Enter a question of 2,000 characters or fewer.")
            return
        }
        let configuration: AgentAnthropicConfiguration
        do { configuration = try AgentAnthropicConfiguration(model: anthropicModel) } catch {
            anthropicStatus = L("Select a supported Claude model.")
            return
        }
        let conversationID = activeConversationID ?? UUID()
        let requestID = UUID()
        let conversationMessages = messages.filter {
            $0.conversationID == conversationID && $0.provider == AgentAIProvider.anthropic.rawValue
        }
        let completedRequests = Set(conversationMessages.compactMap {
            $0.role == .assistant && $0.status == .complete ? $0.requestID : nil
        })
        let prior = conversationMessages.filter { completedRequests.contains($0.requestID) }
        do {
            try append(AgentAIConversationMessage(
                conversationID: conversationID,
                requestID: requestID,
                role: .user,
                body: cleanQuestion,
                provider: AgentAIProvider.anthropic.rawValue,
                model: configuration.model
            ))
        } catch {
            anthropicStatus = L("Could not save the question: %@", error.localizedDescription)
            return
        }
        activeConversationID = conversationID
        isRunning = true
        anthropicStatus = L("Anthropic is analyzing the bounded preview...")
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                guard let apiKey = try await apiKeyStore.loadDetached(
                    provider: AgentAIProvider.anthropic.rawValue
                ) else { throw AgentAnthropicError.invalidAPIKey }
                let reply = try await anthropicClient.chat(
                    configuration: configuration,
                    apiKey: apiKey,
                    context: snapshot.context,
                    history: prior,
                    question: cleanQuestion
                )
                try Task.checkCancellation()
                let answer = AgentAIEvidenceReader.read(reply.text, question: cleanQuestion, context: snapshot.context)
                try append(AgentAIConversationMessage(
                    conversationID: conversationID,
                    requestID: requestID,
                    role: .assistant,
                    body: answer.text,
                    provider: AgentAIProvider.anthropic.rawValue,
                    model: configuration.model,
                    inputTokens: reply.inputTokens,
                    outputTokens: reply.outputTokens,
                    estimatedCostUSD: reply.estimatedCostUSD,
                    pricingVersion: AgentAIPriceCatalog.version,
                    evidence: answer.evidence, verdict: answer.verdict
                ))
                anthropicStatus = L("Analysis completed with %@.", configuration.model)
            } catch {
                let cancelled = isCancellation(error)
                if let cloud = error as? AgentAnthropicError,
                   cloud == .invalidAPIKey || cloud == .httpStatus(401) {
                    anthropicEnabled = false
                    defaults.set(false, forKey: Keys.anthropicEnabled)
                }
                try? append(AgentAIConversationMessage(
                    conversationID: conversationID,
                    requestID: requestID,
                    role: .assistant,
                    body: cancelled ? L("Request stopped by the user.") : anthropicCloudError(error),
                    provider: AgentAIProvider.anthropic.rawValue,
                    model: configuration.model,
                    status: .failed,
                    errorCode: cancelled ? "cancelled" : String(describing: type(of: error))
                ))
                anthropicStatus = cancelled ? L("Anthropic request stopped.") : anthropicCloudError(error)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    func removeOpenAIConfiguration() {
        guard !isRunning else { return }
        isRunning = true
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await apiKeyStore.deleteDetached(provider: AgentAIProvider.openAI.rawValue)
                openAIEnabled = false
                defaults.set(false, forKey: Keys.openAIEnabled)
                defaults.set(false, forKey: Keys.openAIConsent)
                openAIStatus = L("OpenAI API key removed from Keychain.")
            } catch {
                openAIStatus = L("Could not remove the OpenAI API key: %@", error.localizedDescription)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    private func analyzeOpenAI(snapshot: AgentLocalInsightSnapshot, question: String) {
        guard openAIEnabled, defaults.bool(forKey: Keys.openAIConsent), !isRunning else { return }
        let cleanQuestion = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanQuestion.isEmpty, cleanQuestion.count <= 2_000 else {
            openAIStatus = L("Enter a question of 2,000 characters or fewer.")
            return
        }
        let configuration: AgentOpenAIConfiguration
        do { configuration = try AgentOpenAIConfiguration(model: openAIModel) } catch {
            openAIStatus = L("Select a supported OpenAI model.")
            return
        }
        let conversationID = activeConversationID ?? UUID()
        let requestID = UUID()
        let conversationMessages = messages.filter {
            $0.conversationID == conversationID && $0.provider == AgentAIProvider.openAI.rawValue
        }
        let completedRequests = Set(conversationMessages.compactMap {
            $0.role == .assistant && $0.status == .complete ? $0.requestID : nil
        })
        let prior = conversationMessages.filter { completedRequests.contains($0.requestID) }
        do {
            try append(AgentAIConversationMessage(
                conversationID: conversationID, requestID: requestID, role: .user,
                body: cleanQuestion, provider: AgentAIProvider.openAI.rawValue, model: configuration.model
            ))
        } catch {
            openAIStatus = L("Could not save the question: %@", error.localizedDescription)
            return
        }
        activeConversationID = conversationID
        isRunning = true
        openAIStatus = L("OpenAI is analyzing the bounded preview...")
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                guard let apiKey = try await apiKeyStore.loadDetached(
                    provider: AgentAIProvider.openAI.rawValue
                ) else { throw AgentOpenAIError.invalidAPIKey }
                let reply = try await openAIClient.chat(
                    configuration: configuration, apiKey: apiKey,
                    context: snapshot.context, history: prior, question: cleanQuestion
                )
                try Task.checkCancellation()
                let answer = AgentAIEvidenceReader.read(reply.text, question: cleanQuestion, context: snapshot.context)
                try append(AgentAIConversationMessage(
                    conversationID: conversationID, requestID: requestID, role: .assistant,
                    body: answer.text, provider: AgentAIProvider.openAI.rawValue, model: configuration.model,
                    inputTokens: reply.inputTokens, outputTokens: reply.outputTokens,
                    estimatedCostUSD: reply.estimatedCostUSD, pricingVersion: AgentAIPriceCatalog.version,
                    evidence: answer.evidence, verdict: answer.verdict
                ))
                openAIStatus = L("Analysis completed with %@.", configuration.model)
            } catch {
                let cancelled = isCancellation(error)
                if let cloud = error as? AgentOpenAIError {
                    if cloud == .invalidAPIKey || cloud == .httpStatus(401) {
                        openAIEnabled = false
                        defaults.set(false, forKey: Keys.openAIEnabled)
                    }
                }
                try? append(AgentAIConversationMessage(
                    conversationID: conversationID, requestID: requestID, role: .assistant,
                    body: cancelled ? L("Request stopped by the user.") : cloudError(error),
                    provider: AgentAIProvider.openAI.rawValue, model: configuration.model,
                    status: .failed, errorCode: cancelled ? "cancelled" : String(describing: type(of: error))
                ))
                openAIStatus = cancelled ? L("OpenAI request stopped.") : cloudError(error)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    func stop() {
        inferenceTask?.cancel()
    }

    // MARK: - Amazon Bedrock (IAM Identity Center sign-in)

    /// Sign in through the browser. `open` shows AWS's own page, where the
    /// person signs in and approves the code shown here; EgressView never
    /// sees their password.
    ///
    /// `resume` is the insights screen signing in again after the sign-in
    /// ended: the account, role and model are already chosen, so the person
    /// goes straight back to asking instead of through the setup steps.
    func signInToBedrock(resume: Bool = false, open: @escaping (URL) -> Void) {
        guard !isRunning else { return }
        let configuration: AgentAWSSSOConfiguration
        do {
            configuration = try AgentAWSSSOConfiguration(startURL: bedrockStartURL, region: bedrockSSORegion)
        } catch {
            bedrockStatus = bedrockError(error)
            return
        }
        isRunning = true
        bedrockSignInFailure = nil
        bedrockStatus = L("Opening the AWS sign-in page...")
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                let authorization = try await bedrockSession.beginSignIn(configuration: configuration)
                let url = authorization.verificationURIComplete ?? authorization.verificationURI
                bedrockUserCode = authorization.userCode
                bedrockVerificationURL = url
                bedrockStatus = L("In the browser, confirm that the code is %@ and allow access.", authorization.userCode)
                open(url)
                let session = bedrockSession
                try await withTaskCancellationHandler {
                    try await session.completeSignIn()
                } onCancel: { [session] in
                    Task { await session.cancelSignIn() }
                }
                defaults.set(configuration.startURL.absoluteString, forKey: Keys.bedrockStartURL)
                defaults.set(configuration.region, forKey: Keys.bedrockSSORegion)
                bedrockStartURL = configuration.startURL.absoluteString
                // Most organizations run Bedrock where Identity Center is.
                if defaults.string(forKey: Keys.bedrockRegion) == nil {
                    bedrockRegion = configuration.region
                    defaults.set(configuration.region, forKey: Keys.bedrockRegion)
                }
                bedrockSignedIn = true
                if resume, !bedrockAccountID.isEmpty, !bedrockRoleName.isEmpty {
                    try await resumeBedrockAfterSignIn()
                    await loadBedrockModelsIfMissing()
                    return
                }
                bedrockStatus = L("Signed in to AWS. Choose the account and role to use for Bedrock.")
                bedrockAccounts = try await bedrockSession.accounts()
                let savedAccount = bedrockAccountID
                if !savedAccount.isEmpty, bedrockAccounts.contains(where: { $0.accountID == savedAccount }) {
                    bedrockRoles = try await bedrockSession.roles(accountID: bedrockAccountID)
                } else if bedrockAccounts.count == 1 {
                    try await chooseBedrockAccount(bedrockAccounts[0].accountID)
                }
            } catch {
                bedrockStatus = isCancellation(error) ? L("AWS sign-in stopped.") : bedrockError(error)
                if !isCancellation(error) { bedrockSignInFailure = bedrockStatus }
            }
            finishBedrockSignIn()
            // Listing models is a setup step; the insights screen is past it.
            if !resume { listBedrockModelsIfReady() }
        }
    }

    private func finishBedrockSignIn() {
        bedrockUserCode = nil
        bedrockVerificationURL = nil
        isRunning = false
        inferenceTask = nil
    }

    /// After signing in again from the insights screen. Bedrock stayed on
    /// when the sign-in ended, so asking works at once. If an older version
    /// turned it off, test the saved choices again the way Save and test
    /// does, but only when the person had already agreed to send data.
    private func resumeBedrockAfterSignIn() async throws {
        defer { finishBedrockSignIn() }
        bedrockAccounts = try await bedrockSession.accounts()
        guard !bedrockEnabled else {
            bedrockStatus = L("Signed in to AWS again. You can ask now.")
            return
        }
        guard defaults.bool(forKey: Keys.bedrockConsent),
              let configuration = try? AgentBedrockConfiguration(region: bedrockRegion, model: bedrockModel) else {
            bedrockStatus = L("Signed in to AWS again. Finish the setup in Settings > AI.")
            return
        }
        bedrockStatus = L("Checking Amazon Bedrock...")
        try await withBedrockCredentials { credentials in
            try await self.bedrockClient.validate(configuration: configuration, credentials: credentials)
        }
        defaults.set(true, forKey: Keys.bedrockEnabled)
        bedrockEnabled = true
        bedrockAnswered(configuration.model)
        bedrockStatus = L("Signed in to AWS again. You can ask now.")
    }

    /// Shown with "ready" while AWS may still go back on its first answer.
    var bedrockFirstUseNote: String? {
        guard provider == .bedrock, bedrockEnabled,
              bedrockFirstUse.mayStillBeRefused(accountID: bedrockAccountID, model: bedrockModel, at: Date())
        else { return nil }
        return L("You have just started using this model. AWS may refuse questions for up to 15 minutes, until the model is fully enabled in your account.")
    }

    private var bedrockFirstUse: AgentBedrockFirstUse {
        get { AgentBedrockFirstUse(firstAnswers: defaults.dictionary(forKey: Keys.bedrockFirstAnswers) as? [String: Double] ?? [:]) }
        set { defaults.set(newValue.firstAnswers, forKey: Keys.bedrockFirstAnswers) }
    }

    private func bedrockAnswered(_ model: String) {
        bedrockFirstUse.answered(accountID: bedrockAccountID, model: model, at: Date())
    }

    private func bedrockRefused(_ model: String, _ error: Error) {
        guard case .modelNotEnabled? = error as? AgentBedrockError else { return }
        bedrockFirstUse.refused(accountID: bedrockAccountID, model: model)
    }

    /// True when Bedrock was set up and agreed to, but the sign-in has
    /// ended. The insights screen then offers to sign in again in place.
    /// Not after Sign out: that removes the agreement too.
    var bedrockNeedsSignIn: Bool {
        provider == .bedrock && !bedrockSignedIn
            && !bedrockStartURL.isEmpty && !bedrockAccountID.isEmpty && !bedrockRoleName.isEmpty
            && defaults.bool(forKey: Keys.bedrockConsent)
    }

    /// Ask AWS quietly whether the stored sign-in still works, so the
    /// insights screen can offer to sign in before a question fails. A
    /// network failure says nothing about the sign-in and changes nothing.
    func checkBedrockSignIn() {
        guard provider == .bedrock, !isRunning, !bedrockStartURL.isEmpty else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                guard try await bedrockSession.signedInConfiguration() != nil else {
                    bedrockSignedIn = false
                    return
                }
                _ = try await bedrockSession.accounts()
                bedrockSignedIn = true
                await loadBedrockModelsIfMissing()
            } catch AgentAWSSSOError.signInRequired {
                bedrockSignedIn = false
            } catch {}
        }
    }

    /// The list is not kept between launches, and only Settings > AI used to
    /// read it, so the insights screen offered the saved model and no other.
    /// Quiet: without the list the saved model still works, and Settings says
    /// why it could not be read.
    private func loadBedrockModelsIfMissing() async {
        let region = bedrockRegion, account = bedrockAccountID, role = bedrockRoleName
        guard bedrockModels.isEmpty, !isRunning, !account.isEmpty, !role.isEmpty,
              AgentAWSRegion.isValid(region) else { return }
        guard let catalog = try? await withBedrockCredentials({ credentials in
            try await self.bedrockClient.catalog(region: region, credentials: credentials)
        }) else { return }
        // The choice may have changed while AWS answered.
        guard region == bedrockRegion, account == bedrockAccountID, role == bedrockRoleName else { return }
        bedrockModels = catalog.models
        bedrockProfiles = catalog.inferenceProfiles
    }

    func takeBedrockQuestionAwaitingSignIn() -> String? {
        defer { bedrockQuestionAwaitingSignIn = nil }
        return bedrockQuestionAwaitingSignIn
    }

    /// Re-read accounts and roles from the stored sign-in, e.g. when the
    /// settings screen opens. Quiet: no status unless it fails.
    func refreshBedrockAssignments() {
        guard !isRunning, !bedrockStartURL.isEmpty else { return }
        Task { [weak self] in
            guard let self else { return }
            guard (try? await bedrockSession.signedInConfiguration()) != nil else {
                bedrockSignedIn = false
                return
            }
            do {
                bedrockAccounts = try await bedrockSession.accounts()
                bedrockSignedIn = true
                if !bedrockAccountID.isEmpty {
                    bedrockRoles = try await bedrockSession.roles(accountID: bedrockAccountID)
                }
                if bedrockModels.isEmpty { listBedrockModelsIfReady() }
            } catch AgentAWSSSOError.signInRequired {
                bedrockSignedIn = false
                bedrockStatus = L("The AWS sign-in has ended. Sign in again.")
            } catch {
                bedrockStatus = bedrockError(error)
            }
        }
    }

    func selectBedrockAccount(_ accountID: String) {
        guard !isRunning, accountID != bedrockAccountID else { return }
        isRunning = true
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do { try await chooseBedrockAccount(accountID) } catch { bedrockStatus = bedrockError(error) }
            isRunning = false
            inferenceTask = nil
            listBedrockModelsIfReady()
        }
    }

    private func chooseBedrockAccount(_ accountID: String) async throws {
        bedrockAccountID = accountID
        defaults.set(accountID, forKey: Keys.bedrockAccountID)
        bedrockChoiceChanged()
        bedrockRoles = try await bedrockSession.roles(accountID: accountID)
        if !bedrockRoles.contains(bedrockRoleName) {
            setBedrockRole(bedrockRoles.count == 1 ? bedrockRoles[0] : "")
        }
    }

    func selectBedrockRole(_ roleName: String) {
        guard !isRunning, roleName != bedrockRoleName else { return }
        setBedrockRole(roleName)
        bedrockModels = []
        bedrockProfiles = []
        bedrockChoiceChanged()
        listBedrockModelsIfReady()
    }

    private func setBedrockRole(_ roleName: String) {
        bedrockRoleName = roleName
        defaults.set(roleName, forKey: Keys.bedrockRoleName)
    }

    /// From the Insights tab: change the Region and be ready to ask again,
    /// without a trip to Settings for a test already agreed to.
    func switchBedrockRegion(_ region: String) {
        selectBedrockRegion(region) { [weak self] in
            guard let self else { return }
            // An empty list means it could not be read; the test then says why.
            if !bedrockModels.isEmpty, !bedrockModel.isEmpty {
                guard let model = AgentBedrockCatalog.counterpart(of: bedrockModel, in: bedrockModels) else {
                    disableBedrock(L("This model is not offered in %@. Choose another model.", bedrockRegion))
                    return
                }
                setBedrockModel(model)
            }
            retestBedrockIfConsented()
        }
    }

    /// Only when sending to Bedrock was agreed to in Settings.
    private func retestBedrockIfConsented() {
        guard defaults.bool(forKey: Keys.bedrockConsent) else { return }
        saveAndTestBedrock(consent: true)
    }

    func selectBedrockRegion(_ region: String, afterListing: (() -> Void)? = nil) {
        let clean = region.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isRunning, clean != bedrockRegion else { return }
        bedrockRegion = clean
        defaults.set(clean, forKey: Keys.bedrockRegion)
        bedrockModels = []
        bedrockProfiles = []
        bedrockChoiceChanged()
        listBedrockModelsIfReady(then: afterListing)
    }

    func setBedrockModel(_ model: String) {
        let clean = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean != bedrockModel else { return }
        bedrockModel = clean
        defaults.set(clean, forKey: Keys.bedrockModel)
        bedrockChoiceChanged()
    }

    /// List the Region's models with the chosen role. Needs
    /// bedrock:ListFoundationModels; a model id can still be typed without it.
    func refreshBedrockModels(then: (() -> Void)? = nil) {
        guard !isRunning, !bedrockAccountID.isEmpty, !bedrockRoleName.isEmpty else { return }
        guard AgentAWSRegion.isValid(bedrockRegion) else {
            bedrockStatus = L("Enter a valid AWS Region such as us-east-1.")
            return
        }
        isRunning = true
        bedrockStatus = L("Listing Bedrock models in %@...", bedrockRegion)
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                let catalog = try await withBedrockCredentials { credentials in
                    try await self.bedrockClient.catalog(region: self.bedrockRegion, credentials: credentials)
                }
                bedrockModels = catalog.models
                bedrockProfiles = catalog.inferenceProfiles
                chooseDefaultBedrockModel()
                bedrockStatus = catalog.models.isEmpty
                    ? L("No text models are available to this role in %@.", bedrockRegion)
                    : L("Choose a model, check the box below, and press Save and test.")
            } catch {
                bedrockStatus = bedrockError(error)
            }
            isRunning = false
            inferenceTask = nil
            if !Task.isCancelled { then?() }
        }
    }

    func saveAndTestBedrock(consent: Bool) {
        guard !isRunning else { return }
        guard consent else {
            disableBedrock(L("Confirm that bounded network metadata will be sent to Amazon Bedrock."))
            return
        }
        guard !bedrockAccountID.isEmpty, !bedrockRoleName.isEmpty else {
            disableBedrock(L("Sign in to AWS and choose an account and role."))
            return
        }
        let configuration: AgentBedrockConfiguration
        do {
            configuration = try AgentBedrockConfiguration(region: bedrockRegion, model: bedrockModel)
        } catch {
            disableBedrock(bedrockError(error))
            return
        }
        isRunning = true
        bedrockStatus = L("Checking Amazon Bedrock...")
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await withBedrockCredentials { credentials in
                    try await self.bedrockClient.validate(configuration: configuration, credentials: credentials)
                }
                try Task.checkCancellation()
                defaults.set(true, forKey: Keys.bedrockConsent)
                defaults.set(true, forKey: Keys.bedrockEnabled)
                bedrockEnabled = true
                bedrockAnswered(configuration.model)
                bedrockStatus = [L("Connected to Amazon Bedrock. Model %@ is ready.", configuration.model), bedrockFirstUseNote]
                    .compactMap { $0 }.joined(separator: "\n")
            } catch {
                bedrockRefused(configuration.model, error)
                disableBedrock(bedrockError(error))
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    /// Sign out: delete the Keychain item and forget everything in memory.
    func signOutOfBedrock() {
        guard !isRunning else { return }
        isRunning = true
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await bedrockSession.signOut()
                defaults.set(false, forKey: Keys.bedrockConsent)
                defaults.removeObject(forKey: Keys.bedrockFirstAnswers)
                disableBedrock(L("Signed out of AWS. The sign-in was removed from Keychain."))
                bedrockSignedIn = false
                bedrockAccounts = []
                bedrockRoles = []
            } catch {
                bedrockStatus = L("Could not remove the AWS sign-in: %@", error.localizedDescription)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    private func disableBedrock(_ status: String) {
        bedrockEnabled = false
        defaults.set(false, forKey: Keys.bedrockEnabled)
        bedrockStatus = status
    }

    /// A choice changed. Turn Bedrock off until it is tested again, but say
    /// so only if it was on: during first setup the message is just noise.
    private func bedrockChoiceChanged() {
        guard bedrockEnabled else { return }
        disableBedrock(L("Save and test again after changing the account, role, Region or model."))
    }

    /// Fill step 1 and 2 from an AWS CLI profile. The account and role are
    /// remembered so they are chosen as soon as the sign-in lists them.
    func applyBedrockCLIProfile(_ profile: AgentAWSCLIConfig.Profile) {
        guard !isRunning, !bedrockSignedIn else { return }
        bedrockStartURL = profile.startURL
        bedrockSSORegion = profile.ssoRegion
        bedrockAccountID = profile.accountID
        defaults.set(profile.accountID, forKey: Keys.bedrockAccountID)
        setBedrockRole(profile.roleName)
        bedrockStatus = L("Read profile %@. Press Sign in with AWS.", profile.name)
    }

    /// Whether the sign-in button can be pressed, and the hint shown when not.
    var bedrockSignInBlocker: String? {
        if bedrockStartURL.trimmingCharacters(in: .whitespaces).isEmpty {
            return L("Enter your AWS access portal URL to sign in.")
        }
        if (try? AgentAWSSSOConfiguration(startURL: bedrockStartURL, region: bedrockSSORegion)) == nil {
            return L("Enter the AWS access portal URL, such as https://d-xxxxxxxxxx.awsapps.com/start.")
        }
        return nil
    }

    /// Pick a model so the person does not have to, when none is set yet.
    /// Prefers models known to answer this kind of question well.
    private func chooseDefaultBedrockModel() {
        // A typed id (an ARN, a model the role cannot list) is kept.
        guard bedrockModel.isEmpty else { return }
        for preferred in ["claude-sonnet", "ergo", "nova-pro", "claude"] {
            if let match = bedrockModels.first(where: { $0.contains(preferred) }) {
                setBedrockModel(match)
                return
            }
        }
        if let first = bedrockModels.first { setBedrockModel(first) }
    }

    /// List models as soon as an account and role are known, so choosing a
    /// model is the only step left.
    private func listBedrockModelsIfReady(then: (() -> Void)? = nil) {
        guard !isRunning, !bedrockAccountID.isEmpty, !bedrockRoleName.isEmpty else { return }
        refreshBedrockModels(then: then)
    }

    /// Run `body` with role credentials; when AWS says they expired, fetch
    /// fresh ones once and try again.
    private func withBedrockCredentials<T>(
        _ body: @escaping (AgentAWSCredentials) async throws -> T
    ) async throws -> T {
        let account = bedrockAccountID, role = bedrockRoleName
        let credentials = try await bedrockSession.credentials(accountID: account, roleName: role)
        do {
            return try await body(credentials)
        } catch AgentBedrockError.credentialsExpired {
            await bedrockSession.dropCachedCredentials()
            let fresh = try await bedrockSession.credentials(accountID: account, roleName: role)
            return try await body(fresh)
        }
    }

    private func analyzeBedrock(snapshot: AgentLocalInsightSnapshot, question: String) {
        guard bedrockEnabled, defaults.bool(forKey: Keys.bedrockConsent), !isRunning else { return }
        let cleanQuestion = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanQuestion.isEmpty, cleanQuestion.count <= 2_000 else {
            bedrockStatus = L("Enter a question of 2,000 characters or fewer.")
            return
        }
        let configuration: AgentBedrockConfiguration
        do { configuration = try AgentBedrockConfiguration(region: bedrockRegion, model: bedrockModel) } catch {
            bedrockStatus = bedrockError(error)
            return
        }
        let conversationID = activeConversationID ?? UUID()
        let requestID = UUID()
        let conversationMessages = messages.filter {
            $0.conversationID == conversationID && $0.provider == AgentAIProvider.bedrock.rawValue
        }
        let completedRequests = Set(conversationMessages.compactMap {
            $0.role == .assistant && $0.status == .complete ? $0.requestID : nil
        })
        let prior = conversationMessages.filter { completedRequests.contains($0.requestID) }
        do {
            try append(AgentAIConversationMessage(
                conversationID: conversationID, requestID: requestID, role: .user,
                body: cleanQuestion, provider: AgentAIProvider.bedrock.rawValue, model: configuration.model
            ))
        } catch {
            bedrockStatus = L("Could not save the question: %@", error.localizedDescription)
            return
        }
        activeConversationID = conversationID
        isRunning = true
        bedrockStatus = L("Amazon Bedrock is analyzing the bounded preview...")
        inferenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                let reply = try await withBedrockCredentials { credentials in
                    try await self.bedrockClient.chat(
                        configuration: configuration, credentials: credentials,
                        context: snapshot.context, history: prior, question: cleanQuestion
                    )
                }
                try Task.checkCancellation()
                let answer = AgentAIEvidenceReader.read(reply.text, question: cleanQuestion, context: snapshot.context)
                try append(AgentAIConversationMessage(
                    conversationID: conversationID, requestID: requestID, role: .assistant,
                    body: answer.text, provider: AgentAIProvider.bedrock.rawValue, model: configuration.model,
                    inputTokens: reply.inputTokens, outputTokens: reply.outputTokens,
                    estimatedCostUSD: reply.estimatedCostUSD, pricingVersion: AgentAIPriceCatalog.version,
                    evidence: answer.evidence, verdict: answer.verdict
                ))
                bedrockStatus = L("Analysis completed with %@.", configuration.model)
            } catch {
                let cancelled = isCancellation(error)
                if case .modelNotEnabled? = error as? AgentBedrockError {
                    // The test had passed, so asking again stays possible,
                    // but "ready" must not stand there without the note.
                    bedrockRefused(configuration.model, error)
                    bedrockAnswered(configuration.model)
                }
                // The sign-in ended (it lasts hours, not forever). Keep
                // Bedrock on and keep the question, so signing in again on
                // the insights screen is the only step before asking again.
                if let sso = error as? AgentAWSSSOError, sso == .signInRequired {
                    bedrockSignedIn = false
                    bedrockQuestionAwaitingSignIn = cleanQuestion
                }
                try? append(AgentAIConversationMessage(
                    conversationID: conversationID, requestID: requestID, role: .assistant,
                    body: cancelled ? L("Request stopped by the user.") : bedrockError(error),
                    provider: AgentAIProvider.bedrock.rawValue, model: configuration.model,
                    status: .failed, errorCode: cancelled ? "cancelled" : String(describing: type(of: error))
                ))
                bedrockStatus = cancelled ? L("Amazon Bedrock request stopped.") : bedrockError(error)
            }
            isRunning = false
            inferenceTask = nil
        }
    }

    private func bedrockError(_ error: Error) -> String {
        if isCancellation(error) { return L("Amazon Bedrock request stopped.") }
        if let urlError = error as? URLError, urlError.code == .timedOut {
            return L("Amazon Bedrock did not respond in time.")
        }
        if let error = error as? AgentAWSSSOError {
            switch error {
            case .invalidStartURL: return L("Enter the AWS access portal URL, such as https://d-xxxxxxxxxx.awsapps.com/start.")
            case .invalidRegion: return L("Enter a valid AWS Region such as us-east-1.")
            case .signInRequired: return L("The AWS sign-in has ended. Sign in again.")
            case .signInExpired: return L("The code expired before it was approved. Sign in again.")
            case .signInDenied: return L("The sign-in was denied in the browser.")
            case .signInTimedOut: return L("The sign-in was not approved in time. Sign in again.")
            case .accessDenied: return L("AWS did not allow this account and role. Choose another role or ask your administrator.")
            case .invalidResponse, .responseTooLarge: return L("AWS returned a response EgressView could not read.")
            case .http(let status, _): return L("AWS sign-in failed (HTTP %lld).", status)
            }
        }
        if let error = error as? AgentBedrockError {
            switch error {
            case .invalidRegion: return L("Enter a valid AWS Region such as us-east-1.")
            case .invalidModel: return L("Choose a model, or enter a model or inference profile id.")
            case .invalidQuestion: return L("Enter a question of 2,000 characters or fewer.")
            case .contextTooLarge: return L("The bounded preview is too large to analyze safely.")
            case .responseTooLarge: return L("Amazon Bedrock returned more than the 2 MB safety limit.")
            case .invalidResponse: return L("Amazon Bedrock returned a response EgressView could not read.")
            case .emptyResponse: return L("Amazon Bedrock returned an empty answer.")
            case .outputLimitReached(let tokens):
                return L("The model used its whole output limit (%lld tokens) before writing an answer.", tokens)
            case .accessDenied(let reason):
                return reason.isEmpty
                    ? L("Amazon Bedrock refused access. The role needs bedrock:InvokeModel for this model.")
                    : L("Amazon Bedrock refused access: %@", reason)
            case .modelNotEnabled(let reason):
                return L("This model is not enabled in your AWS account yet. Ask your AWS administrator to open it in the Model catalog of the Bedrock console and use it once in the playground. Your role needs no extra permissions. It can take up to 15 minutes before you can use it here.\n\nAWS said: %@", reason)
            case .rejected(let reason):
                return reason.isEmpty
                    ? L("Amazon Bedrock rejected the model or Region.")
                    : L("Amazon Bedrock rejected the request: %@", reason)
            case .throttled: return L("Amazon Bedrock throttled the request. Try again later.")
            case .credentialsExpired: return L("The AWS sign-in has ended. Sign in again.")
            case .httpStatus(let status): return L("Amazon Bedrock returned HTTP %lld.", status)
            }
        }
        return L("Amazon Bedrock request failed: %@", error.localizedDescription)
    }

    func newConversation() {
        guard !isRunning else { return }
        activeConversationID = nil
        statusState = .newConversation
    }

    /// Delete one message, from the screen and from the file.
    ///
    /// Not blocked while a request is running: the person may want an answer
    /// gone precisely because they are looking at it.
    func deleteMessage(_ id: UUID) {
        guard let historyStore else {
            statusState = .historyUnavailable
            return
        }
        do {
            try historyStore.delete(ids: [id])
            reloadAfterDeletion()
            statusState = .messageDeleted
        } catch {
            statusState = .deleteFailed(error.localizedDescription)
        }
    }

    /// Delete every conversation. The confirmation belongs to the view; by the
    /// time this runs the person has already been asked.
    func deleteAllHistory() {
        guard let historyStore else {
            statusState = .historyUnavailable
            return
        }
        do {
            try historyStore.deleteAll()
            reloadAfterDeletion()
            statusState = .historyCleared
        } catch {
            statusState = .deleteFailed(error.localizedDescription)
        }
    }

    /// Re-read rather than mutate in place, so what the screen shows is what
    /// the file now holds.
    private func reloadAfterDeletion() {
        usageMessages = (try? historyStore?.messages(limit: 50_000)) ?? []
        messages = Array(usageMessages.suffix(500))
        if let active = activeConversationID,
           !messages.contains(where: { $0.conversationID == active }) {
            activeConversationID = nil
        }
    }

    var activeMessages: [AgentAIConversationMessage] {
        guard let activeConversationID else { return [] }
        return messages.filter {
            $0.conversationID == activeConversationID && $0.provider == provider.rawValue
        }
    }

    private func append(_ message: AgentAIConversationMessage) throws {
        guard let historyStore else { throw AgentOllamaControllerError.historyUnavailable }
        try historyStore.append(message)
        messages.append(message)
        if messages.count > 500 { messages.removeFirst(messages.count - 500) }
        usageMessages.append(message)
    }

    private func restoreHistory() {
        guard let restored = try? historyStore?.messages(limit: 50_000) else { return }
        usageMessages = restored
        messages = Array(restored.suffix(500))
        activeConversationID = messages.last(where: { $0.provider == provider.rawValue })?.conversationID
    }

    private func invalidateConfiguration() {
        setEnabled(false)
        availableModels = []
        activeConversationID = nil
        statusState = .configurationChanged
    }

    private func setEnabled(_ value: Bool) {
        isEnabled = value
        defaults.set(value, forKey: Keys.enabled)
    }

    private func state(for error: Error) -> StatusState {
        if let error = error as? AgentOllamaControllerError {
            switch error {
            case .modelUnavailable(let name): return .modelUnavailable(name)
            case .historyUnavailable: return .historyUnavailable
            }
        }
        if isCancellation(error) { return .stopped }
        if let error = error as? AgentOllamaError {
            switch error {
            case .invalidEndpoint: return .invalidEndpoint
            case .invalidModel: return .invalidModel
            case .invalidQuestion: return .invalidQuestion
            case .contextTooLarge: return .contextTooLarge
            case .responseTooLarge: return .responseTooLarge
            case .invalidResponse: return .invalidResponse
            case .httpStatus(let status): return .httpStatus(status)
            case .emptyResponse: return .emptyResponse
            }
        }
        if let urlError = error as? URLError {
            if urlError.code == .timedOut { return .timedOut }
            if urlError.code == .cannotConnectToHost || urlError.code == .networkConnectionLost {
                return .cannotConnect
            }
        }
        return .requestFailed(error.localizedDescription)
    }

    private func localized(_ error: Error) -> String {
        localized(state(for: error))
    }

    private func localized(_ state: StatusState) -> String {
        switch state {
        case .checking: return L("Checking Ollama on this Mac...")
        case .connected(let model): return L("Connected to Ollama. Model %@ is ready.", model)
        case .stopped: return L("Ollama request stopped.")
        case .analyzing: return L("Ollama is analyzing the bounded preview...")
        case .completed(let model): return L("Analysis completed locally with %@.", model)
        case .invalidQuestion: return L("Enter a question of 2,000 characters or fewer.")
        case .questionSaveFailed(let detail): return L("Could not save the question: %@", detail)
        case .newConversation: return L("New conversation ready.")
        case .chooseAModel: return L("Choose one of the models Ollama has installed.")
        case .noModelsInstalled: return L("Ollama answered, but no model is installed. Pull one with: ollama pull qwen3:8b")
        case .messageDeleted: return L("Deleted. It no longer appears in this conversation.")
        case .historyCleared: return L("All AI conversations were deleted.")
        case .deleteFailed(let reason): return L("Could not delete the history: %@", reason)
        case .configurationChanged: return L("Save and test again after changing the endpoint or model.")
        case .modelUnavailable(let name): return L("Model %@ is not installed in Ollama.", name)
        case .historyUnavailable: return L("Local AI conversation history is unavailable.")
        case .invalidEndpoint: return L("Use the local endpoint http://127.0.0.1:11434.")
        case .invalidModel: return L("Enter an installed Ollama model.")
        case .contextTooLarge: return L("The bounded preview is too large to analyze safely.")
        case .responseTooLarge: return L("Ollama returned more than the 1 MB safety limit.")
        case .invalidResponse: return L("Ollama returned a response EgressView could not read.")
        case .httpStatus(let status): return L("Ollama returned HTTP %lld.", status)
        case .emptyResponse: return L("Ollama returned an empty answer.")
        case .timedOut:
            return L("Ollama did not respond within 30 seconds. The model may still be loading; wait a moment and try again.")
        case .cannotConnect:
            return L("Could not connect to Ollama on this Mac. Start Ollama and try again.")
        case .requestFailed(let detail): return L("Ollama request failed: %@", detail)
        }
    }

    private func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        return (error as? URLError)?.code == .cancelled
    }

    private func cloudError(_ error: Error) -> String {
        if isCancellation(error) { return L("OpenAI request stopped.") }
        if let urlError = error as? URLError, urlError.code == .timedOut {
            return L("OpenAI did not respond within 30 seconds.")
        }
        if let error = error as? AgentOpenAIError {
            switch error {
            case .invalidAPIKey: return L("Enter a valid OpenAI API key.")
            case .invalidModel: return L("Select a supported OpenAI model.")
            case .invalidQuestion: return L("Enter a question of 2,000 characters or fewer.")
            case .contextTooLarge: return L("The bounded preview is too large to analyze safely.")
            case .responseTooLarge: return L("OpenAI returned more than the 1 MB safety limit.")
            case .invalidResponse: return L("OpenAI returned a response EgressView could not read.")
            case .httpStatus(let status): return L("OpenAI returned HTTP %lld.", status)
            case .emptyResponse: return L("OpenAI returned an empty answer.")
            }
        }
        return L("OpenAI request failed: %@", error.localizedDescription)
    }

    private func anthropicCloudError(_ error: Error) -> String {
        if isCancellation(error) { return L("Anthropic request stopped.") }
        if let urlError = error as? URLError, urlError.code == .timedOut {
            return L("Anthropic did not respond within 30 seconds.")
        }
        if let error = error as? AgentAnthropicError {
            switch error {
            case .invalidAPIKey: return L("Enter a valid Anthropic API key.")
            case .invalidModel: return L("Select a supported Claude model.")
            case .invalidQuestion: return L("Enter a question of 2,000 characters or fewer.")
            case .contextTooLarge: return L("The bounded preview is too large to analyze safely.")
            case .responseTooLarge: return L("Anthropic returned more than the 1 MB safety limit.")
            case .invalidResponse: return L("Anthropic returned a response EgressView could not read.")
            case .httpStatus(let status): return L("Anthropic returned HTTP %lld.", status)
            case .emptyResponse: return L("Anthropic returned an empty answer.")
            }
        }
        return L("Anthropic request failed: %@", error.localizedDescription)
    }
}

private enum AgentOllamaControllerError: Error {
    case modelUnavailable(String)
    case historyUnavailable
}

/// How Regions are offered in Settings and on the Insights tab.
extension AgentAWSRegion {
    static func choices(including current: String) -> [String] {
        var regions = common
        if !current.isEmpty, !regions.contains(current) { regions.insert(current, at: 0) }
        return regions
    }

    static func title(_ region: String) -> String {
        let names: [String: String] = [
            "us-east-1": L("US East (N. Virginia)"), "us-east-2": L("US East (Ohio)"),
            "us-west-2": L("US West (Oregon)"), "ca-central-1": L("Canada (Central)"),
            "sa-east-1": L("South America (São Paulo)"), "eu-west-1": L("Europe (Ireland)"),
            "eu-west-2": L("Europe (London)"), "eu-west-3": L("Europe (Paris)"),
            "eu-central-1": L("Europe (Frankfurt)"), "eu-north-1": L("Europe (Stockholm)"),
            "ap-northeast-1": L("Asia Pacific (Tokyo)"), "ap-northeast-2": L("Asia Pacific (Seoul)"),
            "ap-northeast-3": L("Asia Pacific (Osaka)"), "ap-southeast-1": L("Asia Pacific (Singapore)"),
            "ap-southeast-2": L("Asia Pacific (Sydney)"), "ap-south-1": L("Asia Pacific (Mumbai)"),
        ]
        guard let name = names[region] else { return region }
        return "\(name) · \(region)"
    }
}
