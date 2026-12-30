import Foundation
import os

public struct AgentIngestAcknowledgement: Decodable, Equatable, Sendable {
    public let batchId: UUID
    public let accepted: Int
    public let duplicate: Int
    public let rejected: Int
    public let replayed: Bool
    /// Changes whenever the Hub's administrator answers one of this Mac's
    /// candidates (P3-194 stage 2). Absent from a Hub that cannot.
    public let outboundAnswersVersion: Int?
    /// Changes whenever a mute shared with this Mac changes on the Hub
    /// (P3-216 C2-S). Absent from a Hub that does not share them.
    public let notificationMutesVersion: Int64?
}

public protocol AgentIngestTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionAgentIngestTransport: AgentIngestTransport {
    private let session: URLSession

    public init(timeout: TimeInterval = 20) {
        session = makeAgentEphemeralSession(timeout: timeout)
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse else {
            throw AgentIngestSenderError.invalidResponse
        }
        return (data, response)
    }
}

public struct AgentRetryPolicy: Equatable, Sendable {
    public let initialDelay: TimeInterval
    public let maximumDelay: TimeInterval

    public init(initialDelay: TimeInterval = 5, maximumDelay: TimeInterval = 15 * 60) {
        self.initialDelay = initialDelay
        self.maximumDelay = maximumDelay
    }

    public func delay(failureCount: Int, randomUnit: Double) -> TimeInterval {
        let exponent = min(max(0, failureCount - 1), 20)
        let ceiling = min(maximumDelay, initialDelay * pow(2, Double(exponent)))
        return ceiling * min(1, max(0, randomUnit))
    }
}

public enum AgentIngestSenderState: Equatable, Sendable {
    case off
    case paused
    case waitingForNetwork
    case idle
    case sending
    case retryScheduled(Date)
    case authorizationRequired
    case failed(AgentIngestFailure)
}

/// Why delivery stopped, for the app to put in the person's language.
///
/// It used to be an English sentence, which the app showed as it was: on a
/// Japanese screen the one message that says "nothing will be sent until you
/// update" was the one message in English (P3-7, 2026-10-25).
public enum AgentIngestFailure: Equatable, Sendable {
    /// The queue on disk could not be written.
    case queueNotStored
    /// The Hub answered and accepts no schema version this agent sends.
    case hubIncompatible(hubVersions: [Int], agentVersions: [Int])
    /// The Hub refused the batch with a status a retry will not change.
    case rejected(statusCode: Int)
    /// The Hub refused observations for their times, and its own clock says
    /// this Mac's is wrong by this many seconds -- positive when the Mac is
    /// ahead. Nothing is cut or given up on: every observation carries this
    /// clock's time, so halving would throw them away one at a time (P3-148).
    case clockOff(seconds: Int)

    /// Whether the Hub only accepts versions newer than any this agent sends,
    /// so it is the agent that needs updating rather than the Hub.
    public var hubIsNewer: Bool {
        guard case let .hubIncompatible(hubVersions, agentVersions) = self,
              let hubOldest = hubVersions.min(), let agentNewest = agentVersions.max() else { return false }
        return hubOldest > agentNewest
    }
}

/// The last time delivery did not go through, for the diagnostics report.
///
/// The app shows the current state; the report needs what happened, because
/// by the time someone exports it the state may already be a retry countdown
/// that names no status at all (P3-148, 2026-10-29).
public struct AgentDeliveryFailureRecord: Equatable, Sendable {
    public let at: Date
    /// Nil when no HTTP answer came back.
    public let statusCode: Int?
    /// A short English phrase for the report. No address, host or process.
    public let what: String

    public init(at: Date, statusCode: Int?, what: String) {
        self.at = at
        self.statusCode = statusCode
        self.what = what
    }
}

extension AgentIngestSenderState {
    /// English, for the diagnostics report; the app words it separately.
    public var diagnosticsDescription: String {
        switch self {
        case .off: return "off"
        case .paused: return "paused"
        case .waitingForNetwork: return "waiting for a network path"
        case .idle: return "idle"
        case .sending: return "sending"
        case .retryScheduled: return "retry scheduled"
        case .authorizationRequired: return "authorization required"
        case .failed(.queueNotStored): return "stopped: queue could not be stored"
        case let .failed(.hubIncompatible(hubVersions, agentVersions)):
            return "stopped: no shared schema version (Hub \(hubVersions), agent \(agentVersions))"
        case let .failed(.rejected(statusCode)): return "stopped: Hub refused with HTTP \(statusCode)"
        case let .failed(.clockOff(seconds)): return "held: this Mac's clock is off from the Hub's by \(seconds)s"
        }
    }

    public var nextRetryAt: Date? {
        if case let .retryScheduled(date) = self { return date }
        return nil
    }
}

public enum AgentIngestSenderError: Error, Equatable {
    case invalidResponse
    case invalidAcknowledgement
    case rejected(statusCode: Int)
}

public actor AgentIngestSender {
    public typealias StatusHandler = @Sendable (AgentIngestSenderState, AgentDeliveryQueueStatus) -> Void

    private let queue: AgentDeliveryQueue
    private let outages: AgentDeliveryOutageLog?
    private let credentialStore: any AgentCredentialStoring
    private let transport: any AgentIngestTransport
    private let metadata: AgentIngestMetadata
    private let retryPolicy: AgentRetryPolicy
    private let randomUnit: @Sendable () -> Double
    private let now: @Sendable () -> Date
    private let statusHandler: StatusHandler
    private let failureHandler: @Sendable (AgentDeliveryFailureRecord) -> Void
    /// Told what each accepted batch's reply said about the Hub's answers,
    /// nil when it said nothing.
    private let answersVersionHandler: @Sendable (Int?) -> Void
    private let mutesVersionHandler: @Sendable (Int64?) -> Void
    private var enabled = false
    private var connected = false
    private var failureCount = 0
    private var sendTask: Task<Void, Never>?
    private var currentState: AgentIngestSenderState = .off
    private var authorizationBlocked = false
    /// What the Hub said it can accept, once it has been asked (P3-7).
    ///
    /// Cached rather than fetched per batch: a Hub's version list changes when
    /// the Hub restarts, not between two batches a second apart. Nil means
    /// unasked or unanswerable, and both send version 1 -- every Hub accepts
    /// it, so an unanswered question must not stop delivery that works.
    private var hubCapabilities: AgentHubCapabilities?
    /// When the Hub was last asked what it accepts.
    ///
    /// Not a "have we asked" flag any more. The first version asked once per
    /// run and never again, on the reasoning that a Hub too old to answer
    /// would otherwise be asked before every batch forever. That is true and
    /// it also means a Hub that *gains* a capability is never noticed until
    /// the agent restarts -- which is exactly what happened the first time a
    /// Hub gained one (P3-14 stage 2). Asking again on a slow beat costs one
    /// request an hour and keeps the two in step.
    private var capabilitiesAskedAt: Date?
    private static let capabilitiesRefreshInterval: TimeInterval = 60 * 60
    /// Failed asks in a row since the last answer.
    private var capabilityFailures = 0
    /// The shortest gap between two batches when the queue is not full.
    ///
    /// Since 0.5.98 the app takes the extension's observations every second,
    /// and each arrival at an empty queue was sent at once: about a batch every
    /// two seconds of four rows each, at the Hub's limit of thirty a minute per
    /// agent. From 2026-09-28 the Hub refused 1,042-1,372 batches a day from
    /// one Mac with 429 (P3-186). Nothing was lost -- a refused batch is sent
    /// again -- but every Mac cost the Hub thirty requests a minute. Waiting
    /// this long after the last batch lets a few seconds of arrivals go as one.
    private let minimumSendSpacing: TimeInterval
    private var lastBatchSentAt: Date?

    /// How long to wait before asking again after `failures` failed asks.
    ///
    /// Starts at thirty seconds and doubles up to the hour. It used to be the
    /// hour from the first failure: on 2026-09-27 the ask made three seconds
    /// after an update failed, and for the next hour the agent treated the Hub
    /// as unable to complete a row or take a hostname -- 163 connections
    /// became two rows each and no names were sent (P3-179). A Hub too old to
    /// answer at all still reaches the hourly beat after seven asks.
    static func capabilityRetryInterval(afterFailures failures: Int) -> TimeInterval {
        guard failures > 0 else { return 0 }
        let doubled = 30 * pow(2, Double(min(failures, 16) - 1))
        return min(doubled, capabilitiesRefreshInterval)
    }

    private let logger = Logger(subsystem: "com.egressview.agent.macos", category: "hub-capabilities")

    public init(
        queue: AgentDeliveryQueue,
        outages: AgentDeliveryOutageLog? = nil,
        credentialStore: any AgentCredentialStoring = KeychainAgentCredentialStore(),
        transport: any AgentIngestTransport = URLSessionAgentIngestTransport(),
        metadata: AgentIngestMetadata,
        retryPolicy: AgentRetryPolicy = AgentRetryPolicy(),
        randomUnit: @escaping @Sendable () -> Double = { Double.random(in: 0 ... 1) },
        now: @escaping @Sendable () -> Date = { Date() },
        minimumSendSpacing: TimeInterval = 5,
        statusHandler: @escaping StatusHandler = { _, _ in },
        failureHandler: @escaping @Sendable (AgentDeliveryFailureRecord) -> Void = { _ in },
        answersVersionHandler: @escaping @Sendable (Int?) -> Void = { _ in },
        mutesVersionHandler: @escaping @Sendable (Int64?) -> Void = { _ in }
    ) {
        self.queue = queue
        self.outages = outages
        self.credentialStore = credentialStore
        self.transport = transport
        self.metadata = metadata
        self.retryPolicy = retryPolicy
        self.randomUnit = randomUnit
        self.now = now
        self.minimumSendSpacing = minimumSendSpacing
        self.statusHandler = statusHandler
        self.failureHandler = failureHandler
        self.answersVersionHandler = answersVersionHandler
        self.mutesVersionHandler = mutesVersionHandler
    }

    public func setEnabled(_ value: Bool) {
        if enabled, !value { outages?.ended(at: now(), turnedOff: true) }
        enabled = value
        if value {
            publish(connected ? .idle : .waitingForNetwork)
            triggerSend()
        } else {
            sendTask?.cancel()
            sendTask = nil
            publish(.off)
        }
    }

    public func pause() {
        if enabled { outages?.ended(at: now(), turnedOff: true) }
        enabled = false
        sendTask?.cancel()
        sendTask = nil
        publish(.paused)
    }

    /// Whether the Hub last asked takes decoy-port reports (P3-208). While it
    /// does and delivery is healthy, the Hub is the one to say so.
    public var hubAcceptsDecoyReports: Bool {
        AgentCapabilityNegotiation.acceptsDecoyProbes(capabilities: hubCapabilities)
    }

    /// LAN senders probing this Mac, to ride with the next uploads to a Hub
    /// that accepts them (P3-191). Never triggers a send of its own.
    public func enqueueInboundProbes(_ probes: [InboundProbeSummary]) {
        guard !probes.isEmpty else { return }
        do {
            try queue.enqueueInboundProbes(probes)
        } catch {
            logger.error("Could not queue inbound probes: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func enqueue(_ observations: [ConnectionObservation]) {
        do {
            try queue.enqueue(observations, queuedAt: now())
            if enabled { outages?.waiting(at: now(), queue: queue.status()) }
            if !enabled {
                publish(.off)
            } else if !connected {
                publish(.waitingForNetwork)
            } else if authorizationBlocked {
                publish(.authorizationRequired)
            } else {
                publish(sendTask == nil ? .idle : currentState)
            }
            triggerSend()
        } catch {
            recordFailure(statusCode: nil, "queue could not be stored", cause: .notStored)
            publish(.failed(.queueNotStored))
        }
    }

    public func setConnectivityAvailable(_ value: Bool) {
        connected = value
        guard enabled else { return }
        if value {
            failureCount = 0
            publish(.idle)
            triggerSend()
        } else {
            sendTask?.cancel()
            sendTask = nil
            outages?.failed(.noNetwork, at: now(), queue: queue.status())
            publish(.waitingForNetwork)
        }
    }

    public func sendNow() {
        guard enabled, !authorizationBlocked else { return }
        failureCount = 0
        sendTask?.cancel()
        sendTask = nil
        // Asked for by the person, so it goes now rather than with the next
        // few seconds of arrivals.
        triggerSend(immediately: true)
    }

    public func currentQueueStatus() -> AgentDeliveryQueueStatus {
        queue.status()
    }

    public func credentialDidChange() {
        authorizationBlocked = false
        failureCount = 0
        if enabled {
            publish(connected ? .idle : .waitingForNetwork)
            triggerSend()
        }
    }

    private func triggerSend(immediately: Bool = false) {
        guard enabled, connected, !authorizationBlocked, sendTask == nil else { return }
        let wait = immediately ? 0 : coalescingDelay()
        sendTask = Task { [weak self] in
            if wait > 0 {
                try? await Task.sleep(for: .seconds(wait))
                guard !Task.isCancelled else { return }
            }
            await self?.sendNextBatch()
        }
    }

    /// How long a batch waits for more arrivals before it goes. None for the
    /// first batch, and none once a full batch is waiting: that one is not
    /// made any larger by waiting.
    private func coalescingDelay() -> TimeInterval {
        guard let lastBatchSentAt, minimumSendSpacing > 0 else { return 0 }
        if queue.status().pendingCount >= Self.agentBatchLimit { return 0 }
        return max(0, minimumSendSpacing - now().timeIntervalSince(lastBatchSentAt))
    }

    private func sendNextBatch() async {
        // A cancelled attempt leaves everything alone. Whoever cancelled it
        // has already cleared `sendTask` and may have started the next one;
        // touching it from here, or scheduling a retry, ran a second attempt
        // beside that one and recorded the cancellation as a failure
        // (P3-148, 2026-10-29).
        guard !Task.isCancelled else { return }
        guard enabled, connected else {
            sendTask = nil
            return
        }
        do {
            guard let credential = try credentialStore.load() else {
                sendTask = nil
                authorizationBlocked = true
                publish(.authorizationRequired)
                return
            }
            let askedThisAttempt = await askCapabilities(credential: credential)
            let outcome = AgentCapabilityNegotiation.decide(capabilities: hubCapabilities)
            let schemaVersion: Int
            switch outcome {
            case let .agreed(version):
                schemaVersion = version
            case let .unknown(fallback):
                schemaVersion = fallback
            case let .incompatible(hubVersions, agentVersions):
                // Retrying is pointless and the user has something to do. This
                // is the one capability answer that stops delivery.
                sendTask = nil
                recordFailure(statusCode: nil, "no shared schema version", cause: .incompatible)
                publish(.failed(.hubIncompatible(hubVersions: hubVersions, agentVersions: agentVersions)))
                return
            }
            let limit = AgentCapabilityNegotiation.batchSize(
                capabilities: hubCapabilities, agentLimit: Self.agentBatchLimit
            )
            // Only after this Hub has said it reads the field. A Hub that
            // predates it never lists it, so the payload stays exactly what
            // the shipped strict schema accepts (P3-14 stage 2).
            let includeHostname = AgentCapabilityNegotiation
                .acceptsRemoteHostname(capabilities: hubCapabilities)
            queue.setHubCompletesObservations(
                AgentCapabilityNegotiation.completesObservations(capabilities: hubCapabilities)
            )
            queue.setHubCompletesUnmeasuredClosings(
                AgentCapabilityNegotiation.completesUnmeasuredClosings(capabilities: hubCapabilities)
            )
            logger.notice("hub-capabilities: includeHostname=\(includeHostname, privacy: .public)")
            guard let envelope = try queue.prepareBatch(
                limit: limit, sentAt: now(),
                metadata: metadata.includingHardware(
                    AgentCapabilityNegotiation.acceptsHardware(capabilities: hubCapabilities)
                ),
                schemaVersion: schemaVersion,
                includeHostname: includeHostname,
                includeInboundProbes: AgentCapabilityNegotiation.acceptsInboundProbes(capabilities: hubCapabilities),
                includeDecoyProbes: AgentCapabilityNegotiation.acceptsDecoyProbes(capabilities: hubCapabilities)
            ) else {
                sendTask = nil
                outages?.ended(at: now())
                publish(.idle)
                return
            }
            publish(.sending)
            lastBatchSentAt = now()
            let request = try makeRequest(credential: credential, envelope: envelope)
            let (data, response) = try await transport.send(request)
            guard !Task.isCancelled else { return }
            if response.statusCode == 401 || response.statusCode == 403 {
                recordFailure(statusCode: response.statusCode, "authorization refused")
                sendTask = nil
                authorizationBlocked = true
                publish(.authorizationRequired)
                return
            }
            if response.statusCode == 429 {
                recordFailure(statusCode: 429, "rate limited")
                let retryAfter = TimeInterval(response.value(forHTTPHeaderField: "Retry-After") ?? "")
                scheduleRetry(minimumDelay: retryAfter)
                return
            }
            guard response.statusCode == 200 else {
                if response.statusCode >= 500 {
                    recordFailure(statusCode: response.statusCode, "Hub error")
                    scheduleRetry()
                } else if Self.refusesThePayload(response.statusCode),
                          let skew = Self.clockSkew(
                              body: data, hubDate: response.value(forHTTPHeaderField: "Date"), now: now()
                          ) {
                    holdForClock(skew: skew, statusCode: response.statusCode)
                } else if Self.refusesThePayload(response.statusCode) {
                    if Self.refusesTheVersion(data) {
                        recordFailure(statusCode: response.statusCode, "schema version refused", cause: .incompatible)
                        // Not about any observation, so nothing is cut. The
                        // next attempt asks the Hub what it takes; if the
                        // answer shares no version, that path tells the user.
                        forgetCapabilities()
                        logger.notice("delivery-version-refused: asking the Hub again before retrying")
                        scheduleRetry()
                    } else if !askedThisAttempt {
                        // The payload was shaped by an answer kept from
                        // earlier, and the Hub may no longer be the one that
                        // gave it: restored from a backup, rolled back,
                        // replaced. The answer was kept for the whole run, so
                        // the agent went on sending a field that Hub had never
                        // heard of, every batch was refused and halved, and
                        // every observation was given up on in turn -- a
                        // batch of one on the first refusal. So the Hub is
                        // asked again and the same batch sent in the shape it
                        // now takes. Only a refusal of a payload shaped by a
                        // fresh answer is about the observations, and only
                        // that one cuts.
                        recordFailure(statusCode: response.statusCode, "batch refused; asking the Hub again")
                        forgetCapabilities()
                        logger.notice("delivery-refused: asking the Hub again before cutting the batch")
                        failureCount = 0
                        scheduleRetry(minimumDelay: 1)
                    } else {
                        try handleRefusal(of: envelope, statusCode: response.statusCode)
                    }
                } else {
                    recordFailure(statusCode: response.statusCode, "batch refused")
                    sendTask = nil
                    publish(.failed(.rejected(statusCode: response.statusCode)))
                }
                return
            }
            let acknowledgement = try JSONDecoder().decode(AgentIngestAcknowledgement.self, from: data)
            guard acknowledgement.batchId == envelope.batchId,
                  acknowledgement.rejected == 0,
                  acknowledgement.accepted + acknowledgement.duplicate == envelope.observations.count else {
                throw AgentIngestSenderError.invalidAcknowledgement
            }
            try queue.acknowledge(batchID: envelope.batchId, at: now())
            outages?.ended(at: now())
            answersVersionHandler(acknowledgement.outboundAnswersVersion)
            mutesVersionHandler(acknowledgement.notificationMutesVersion)
            failureCount = 0
            sendTask = nil
            publish(.idle)
            if queue.status().pendingCount > 0 {
                scheduleNextBatch()
            }
        } catch where Task.isCancelled {
            return
        } catch is CancellationError {
            sendTask = nil
            return
        } catch {
            recordFailure(statusCode: nil, Self.describeForDiagnostics(error), cause: Self.outageCause(error))
            scheduleRetry()
        }
    }

    /// The error's kind and code, never its message: a URLError's text can
    /// carry the URL, and the URL is the Hub's address.
    static func describeForDiagnostics(_ error: Error) -> String {
        if let urlError = error as? URLError { return "no answer (URLError \(urlError.code.rawValue))" }
        if let senderError = error as? AgentIngestSenderError { return "unusable answer (\(senderError))" }
        let nsError = error as NSError
        return "failed (\(nsError.domain) \(nsError.code))"
    }

    static func outageCause(_ error: Error) -> AgentDeliveryOutage.Cause {
        if error is URLError { return .noAnswer }
        return error is AgentIngestSenderError || error is DecodingError ? .hubError : .notStored
    }

    private func recordFailure(statusCode: Int?, _ what: String, cause: AgentDeliveryOutage.Cause? = nil) {
        outages?.failed(cause ?? .init(statusCode: statusCode), at: now(), queue: queue.status())
        failureHandler(AgentDeliveryFailureRecord(at: now(), statusCode: statusCode, what: what))
    }

    /// The Hub's bound on how far ahead an observation may be, mirrored for
    /// the queue's own check. The Hub refuses anything later with 422.
    static let hubFutureBound: TimeInterval = 24 * 60 * 60
    /// How far back an observation may have been last seen, mirrored for the
    /// queue's own check: the Hub keeps seven days and refuses anything older
    /// with 422 (`outside_retention`). An hour short of it, so a clock a little
    /// behind the Hub's, or a batch that takes a while to arrive, does not
    /// send one the Hub has just started to refuse.
    static let hubRetentionBound: TimeInterval = 7 * 24 * 60 * 60 - 60 * 60
    /// How far apart the two clocks must be before a time refusal is blamed
    /// on this Mac's clock rather than on the observations.
    static let clockSkewThreshold: TimeInterval = 60 * 60

    /// How far this Mac's clock is from the Hub's, when that is what a refusal
    /// is about.
    ///
    /// On 2026-10-29 a batch with timestamps two days ahead was refused and
    /// halved down to one observation at a time; with the whole clock ahead,
    /// every observation would be given up on that way, at about two a minute
    /// under the Hub's rate limit. The Hub names the reason per observation
    /// and dates its answer, so the two together say whose clock is wrong.
    /// Nil unless every reason is about time and the clocks disagree in the
    /// direction that explains it.
    static func clockSkew(body: Data, hubDate: String?, now: Date) -> TimeInterval? {
        struct Refusal: Decodable {
            struct Item: Decodable { let reason: String? }
            let rejected: [Item]?
        }
        guard let hubDate, let hubNow = httpDateFormatter.date(from: hubDate),
              let items = (try? JSONDecoder().decode(Refusal.self, from: body))?.rejected, !items.isEmpty else {
            return nil
        }
        let reasons = Set(items.map { $0.reason ?? "" })
        guard reasons.isSubset(of: ["future_timestamp", "outside_retention"]) else { return nil }
        let skew = now.timeIntervalSince(hubNow)
        if reasons.contains("future_timestamp"), skew >= clockSkewThreshold { return skew }
        if reasons.contains("outside_retention"), skew <= -clockSkewThreshold { return skew }
        return nil
    }

    private static let httpDateFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "GMT")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return formatter
    }()

    /// Keep everything and try again later, saying why in the meantime.
    ///
    /// Not `scheduleRetry`, which would replace the reason with a countdown,
    /// and not a stop, because correcting the clock is all it takes and
    /// nobody should have to come back and press anything.
    private func holdForClock(skew: TimeInterval, statusCode: Int) {
        let seconds = Int(skew.rounded())
        recordFailure(statusCode: statusCode, "refused for its times; this Mac's clock is off by \(seconds)s", cause: .clockOff)
        logger.notice("delivery-held-for-clock: status=\(statusCode, privacy: .public) skew=\(seconds, privacy: .public)s")
        failureCount += 1
        let delay = min(retryPolicy.maximumDelay,
                        max(60, retryPolicy.delay(failureCount: failureCount, randomUnit: randomUnit())))
        publish(.failed(.clockOff(seconds: seconds)))
        sendTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            await self?.sendNextBatch()
        }
    }

    /// How many observations this agent is willing to put in one batch.
    ///
    /// The Hub may accept more; that does not make sending more a good idea
    /// here, because the whole batch is held in memory and re-sent on failure.
    static let agentBatchLimit = 200

    /// Asks the Hub what it accepts, and asks again on a slow beat.
    ///
    /// A failure is not fatal -- every Hub still accepts version 1, so
    /// delivery continues -- but it is no longer permanent either. A Hub that
    /// was restarting, unreachable for a moment, or simply older than the
    /// capability being asked about will be asked again within the hour.
    ///
    /// Every outcome is recorded. The first version returned silently from
    /// four different places, so "the Hub does not offer it", "the request
    /// failed", "the answer would not decode" and "it was never asked" were
    /// one indistinguishable nothing from outside -- the same shape of blind
    /// spot that cost two nights on P3-84. `.notice` because `.info` is not
    /// kept in the log store, and `privacy: .public` because a status code and
    /// a field name are not the user's data.
    /// - Returns: whether the Hub was asked just now, whatever it answered.
    ///   False when an earlier answer, or an earlier failure to get one, was
    ///   reused.
    @discardableResult
    private func askCapabilities(credential: AgentCredential) async -> Bool {
        if let askedAt = capabilitiesAskedAt,
           hubCapabilities != nil
            || now().timeIntervalSince(askedAt) < Self.capabilityRetryInterval(afterFailures: capabilityFailures) {
            return false
        }
        capabilitiesAskedAt = now()
        // Counted as a failure until an answer is decoded below.
        capabilityFailures += 1

        guard AgentEnrollmentService.isAllowedHubURL(credential.hubURL) else {
            logger.notice("hub-capabilities: refused=hub-url-not-allowed")
            return true
        }
        var request = URLRequest(url: credential.hubURL.appendingPathComponent("api/agent/capabilities"))
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(credential.token)", forHTTPHeaderField: "Authorization")

        let result: (Data, HTTPURLResponse)
        do {
            result = try await transport.send(request)
        } catch {
            logger.notice("hub-capabilities: request failed, will ask again in \(Int(Self.capabilityRetryInterval(afterFailures: self.capabilityFailures)), privacy: .public)s")
            return true
        }
        guard result.1.statusCode == 200 else {
            logger.notice("hub-capabilities: status=\(result.1.statusCode, privacy: .public)")
            return true
        }
        guard let decoded = try? JSONDecoder().decode(AgentHubCapabilities.self, from: result.0) else {
            logger.notice("hub-capabilities: status=200 but the answer would not decode")
            return true
        }
        hubCapabilities = decoded
        capabilityFailures = 0
        let fields = decoded.observationFields?.joined(separator: ",") ?? "(none)"
        let versions = decoded.schemaVersions.map(String.init).joined(separator: ",")
        logger.notice(
            "hub-capabilities: status=200 versions=\(versions, privacy: .public) fields=\(fields, privacy: .public)"
        )
        return true
    }

    private func makeRequest(
        credential: AgentCredential,
        envelope: AgentIngestEnvelope
    ) throws -> URLRequest {
        guard AgentEnrollmentService.isAllowedHubURL(credential.hubURL) else {
            throw AgentIngestSenderError.rejected(statusCode: 0)
        }
        var request = URLRequest(url: credential.hubURL.appendingPathComponent("api/agent/ingest"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(credential.token)", forHTTPHeaderField: "Authorization")
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        request.httpBody = try encoder.encode(envelope)
        return request
    }

    /// Whether the status says something about what was sent, rather than
    /// about the request reaching the Hub at all.
    ///
    /// Only these split a batch. A 404 or a 405 is about the address, and
    /// halving the payload on one of those would abandon observations eight
    /// batches at a time over a misconfigured URL.
    static func refusesThePayload(_ statusCode: Int) -> Bool {
        statusCode == 400 || statusCode == 422
    }

    /// Whether a refusal is about the schema version rather than about what
    /// was in the batch. The Hub says so by name, and checks it before it
    /// reads a single observation (P3-7).
    static func refusesTheVersion(_ body: Data) -> Bool {
        struct Refusal: Decodable { let error: String? }
        return (try? JSONDecoder().decode(Refusal.self, from: body))?.error == "unsupported_schema_version"
    }

    /// Drops what the Hub said it accepts, so the next attempt asks again.
    private func forgetCapabilities() {
        hubCapabilities = nil
        capabilitiesAskedAt = nil
        capabilityFailures = 0
    }

    /// Halve the refused batch and try again promptly.
    ///
    /// The backoff is not extended. It exists to protect a Hub in trouble,
    /// and this Hub is answering -- it has said no to a payload that is about
    /// to change. On Windows, letting an eight-step bisection run at the
    /// 300-second ceiling filled the queue while it searched, and it
    /// overflowed from the other end (P3-148).
    private func handleRefusal(of envelope: AgentIngestEnvelope, statusCode: Int) throws {
        let outcome = try queue.recordRejection(batchID: envelope.batchId)
        switch outcome {
        case .split(let remaining):
            recordFailure(statusCode: statusCode, "batch refused; split to \(remaining)")
            logger.notice(
                "delivery-batch-split: status=\(statusCode, privacy: .public) remaining=\(remaining, privacy: .public)"
            )
        case .abandoned:
            recordFailure(statusCode: statusCode, "observation refused alone; given up")
            // The identifier is not logged: it names one of the user's own
            // connections. The count is in the delivery status.
            logger.notice(
                "delivery-observation-abandoned: status=\(statusCode, privacy: .public)"
            )
        case .ignored:
            // A reply about a batch that is no longer in flight. Nothing was
            // cut, and the next attempt sends whatever is current.
            logger.notice("delivery-rejection-ignored: not the batch in flight")
        }
        failureCount = 0
        scheduleRetry(minimumDelay: 1)
    }

    /// More is waiting after an accepted batch. That is delivery going well,
    /// so it is not published as a retry and not counted as a failure. It was
    /// both, which put "Hub unavailable" on the settings screen and
    /// `retry scheduled` in the report while the queue drained normally, and
    /// started the next real failure's backoff one step late (2026-10-31).
    private func scheduleNextBatch() {
        sendTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.drainSpacing))
            guard !Task.isCancelled else { return }
            await self?.sendNextBatch()
        }
    }

    /// Keeps a draining queue under the Hub's thirty requests a minute.
    static let drainSpacing: TimeInterval = 2.1

    private func scheduleRetry(minimumDelay: TimeInterval? = nil) {
        sendTask = nil
        guard enabled, connected else {
            publish(enabled ? .waitingForNetwork : .off)
            return
        }
        failureCount += 1
        let jittered = retryPolicy.delay(failureCount: failureCount, randomUnit: randomUnit())
        let delay = min(retryPolicy.maximumDelay, max(minimumDelay ?? 1, jittered))
        let retryAt = now().addingTimeInterval(delay)
        publish(.retryScheduled(retryAt))
        sendTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            await self?.sendNextBatch()
        }
    }

    private func publish(_ state: AgentIngestSenderState) {
        currentState = state
        statusHandler(state, queue.status())
    }
}
