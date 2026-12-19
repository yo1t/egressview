import Foundation

/// What a Hub says it can accept, and which schema version to send it.
///
/// Without this the agent sends `currentSchemaVersion` and finds out from a
/// 400 whether the Hub understood it (P3-7). That works while there is one
/// version; it stops working the moment a newer agent meets an older Hub,
/// because the refusal arrives per batch and says nothing the agent can act on
/// until someone reads a log.
public struct AgentHubCapabilities: Sendable, Equatable, Decodable {
    public let schemaVersions: [Int]
    public let maxObservationsPerBatch: Int?
    public let maxBodyBytes: Int?
    public let requestsPerMinute: Int?
    public let compression: [String]?
    /// Optional observation fields this Hub reads. Absent on every Hub built
    /// before they existed, which is why absence must mean "send nothing
    /// extra" rather than "unspecified, so try" (P3-14 stage 2).
    public let observationFields: [String]?
    /// Whether this Hub completes a stored observation when the same id comes
    /// back with byte counts (P3-170). Absent on every Hub built before it,
    /// and absence means no: such a Hub drops the second report as a
    /// duplicate.
    public let observationUpdates: Bool?
    /// Whether this Hub also completes the stored opening from a closing
    /// report without byte counts -- its end time and local address, the
    /// counts left empty (P3-177). Absent, such a report is dropped as a
    /// duplicate, so it is sent under its own id instead.
    public let unmeasuredClosings: Bool?
    /// Whether this Hub stores summaries of LAN senders probing this Mac
    /// (P3-191). Absent, they are not sent.
    public let inboundProbes: Bool?
    /// Whether this Hub also takes a sender that reached only a decoy port
    /// (P3-208). Absent, only probes of five ports or more are sent.
    public let decoyProbes: Bool?
    /// Optional fields about this computer the Hub reads in `agent`
    /// (P3-199). Absent on older Hubs, and absence means send none.
    public let agentFields: [String]?

    public init(
        schemaVersions: [Int],
        maxObservationsPerBatch: Int? = nil,
        maxBodyBytes: Int? = nil,
        requestsPerMinute: Int? = nil,
        compression: [String]? = nil,
        observationFields: [String]? = nil,
        observationUpdates: Bool? = nil,
        unmeasuredClosings: Bool? = nil,
        inboundProbes: Bool? = nil,
        decoyProbes: Bool? = nil,
        agentFields: [String]? = nil
    ) {
        self.schemaVersions = schemaVersions
        self.maxObservationsPerBatch = maxObservationsPerBatch
        self.maxBodyBytes = maxBodyBytes
        self.requestsPerMinute = requestsPerMinute
        self.compression = compression
        self.observationFields = observationFields
        self.observationUpdates = observationUpdates
        self.unmeasuredClosings = unmeasuredClosings
        self.inboundProbes = inboundProbes
        self.decoyProbes = decoyProbes
        self.agentFields = agentFields
    }
}

/// Chooses the schema version to send.
///
/// **A Hub that cannot be asked is not a Hub that refuses.** Capability
/// discovery failing -- a 404 from a Hub too old to have the endpoint, a 401
/// from one this agent is not enrolled with, no network at all -- means only
/// that the answer is unknown. Every such Hub still accepts version 1, so the
/// agent keeps sending and records the miss.
///
/// Deciding otherwise would mean stopping delivery on a configuration that
/// works, and telling the user about something they cannot act on. A warning
/// nobody can act on is what makes the ones that matter go unread
/// (2026-08-13 decision, carried here from the spec).
public enum AgentCapabilityNegotiation {
    /// Versions this agent can produce, newest first.
    public static let supportedByAgent: [Int] = [AgentIngestEnvelope.currentSchemaVersion]

    /// Whether this Hub said it reads the name the Mac connected to.
    ///
    /// False for a Hub that answered nothing, answered an older shape, or
    /// listed other fields and not this one. The agent has no way to learn
    /// this except by being told, and guessing wrong rejects the whole batch.
    /// Whether a flow's closing report may be sent under the id of its opening
    /// report, for the Hub to complete that row (P3-170). Only when the Hub
    /// said so: anything less, and the counts are dropped as a duplicate.
    public static func completesObservations(capabilities: AgentHubCapabilities?) -> Bool {
        capabilities?.observationUpdates == true
    }

    /// Whether a closing report without byte counts may be sent under its
    /// opening's id (P3-177). Needs both answers: completing at all, and
    /// completing without counts.
    public static func completesUnmeasuredClosings(capabilities: AgentHubCapabilities?) -> Bool {
        completesObservations(capabilities: capabilities) && capabilities?.unmeasuredClosings == true
    }

    public static func acceptsInboundProbes(capabilities: AgentHubCapabilities?) -> Bool {
        capabilities?.inboundProbes == true
    }

    public static func acceptsDecoyProbes(capabilities: AgentHubCapabilities?) -> Bool {
        acceptsInboundProbes(capabilities: capabilities) && capabilities?.decoyProbes == true
    }

    /// Whether this Hub reads the maker and model of this computer. Both
    /// must be listed: they travel together.
    public static func acceptsHardware(capabilities: AgentHubCapabilities?) -> Bool {
        guard let fields = capabilities?.agentFields else { return false }
        return fields.contains("manufacturer") && fields.contains("model")
    }

    public static func acceptsRemoteHostname(capabilities: AgentHubCapabilities?) -> Bool {
        capabilities?.observationFields?.contains("remoteHostname") ?? false
    }

    public enum Outcome: Sendable, Equatable {
        /// A version both sides speak. The highest one, so a Hub that has
        /// learned a newer format is used for it.
        case agreed(schemaVersion: Int)
        /// The Hub answered, and there is no version in common. This is the one
        /// case where retrying is pointless and the user has something to do.
        case incompatible(hubVersions: [Int], agentVersions: [Int])
        /// The Hub could not be asked. Send what has always worked.
        case unknown(fallbackSchemaVersion: Int)
    }

    /// - Parameter capabilities: nil when the capability request failed for any
    ///   reason. The reason is for the log, not for this decision.
    public static func decide(
        capabilities: AgentHubCapabilities?,
        agentVersions: [Int] = supportedByAgent
    ) -> Outcome {
        guard let capabilities else {
            return .unknown(fallbackSchemaVersion: agentVersions.min() ?? AgentIngestEnvelope.currentSchemaVersion)
        }
        let shared = Set(capabilities.schemaVersions).intersection(agentVersions)
        guard let best = shared.max() else {
            return .incompatible(
                hubVersions: capabilities.schemaVersions.sorted(),
                agentVersions: agentVersions.sorted()
            )
        }
        return .agreed(schemaVersion: best)
    }

    /// Whether the user should be told.
    ///
    /// Only when delivery has actually stopped. `unknown` never qualifies: the
    /// batches are still being accepted.
    public static func needsUserAttention(_ outcome: Outcome) -> Bool {
        if case .incompatible = outcome { return true }
        return false
    }

    /// How many observations may go in one batch, given what the Hub said.
    ///
    /// The agent's own limit still applies. A Hub is allowed to accept more
    /// than this agent is willing to send in one go; it is not allowed to make
    /// it send more.
    public static func batchSize(
        capabilities: AgentHubCapabilities?,
        agentLimit: Int
    ) -> Int {
        guard let hubLimit = capabilities?.maxObservationsPerBatch, hubLimit > 0 else {
            return agentLimit
        }
        return min(agentLimit, hubLimit)
    }
}
