import Foundation
import Network

public struct AgentDeliveryQueueStatus: Equatable, Sendable {
    /// Everything waiting for the Hub, what is set aside included.
    public let pendingCount: Int
    /// The part of it that did not fit in the queue and waits beside it.
    public let setAsideCount: Int
    public let contractRejectedCount: Int
    /// How many failed each rule, so a report can say which one.
    public let contractRejectionReasons: [String: Int]
    public let queueOverflowCount: Int
    /// How many observations were given up on after the Hub refused a batch
    /// down to one. Separate from the rejections caught before sending: these
    /// passed this agent's own checks and the Hub still would not take them,
    /// which is the only way to find out that the two disagree.
    public let abandonedCount: Int
    /// How many times a refused batch was halved. Not a loss -- it is how the
    /// one observation the Hub objects to is found without discarding the 199
    /// travelling with it.
    public let splitCount: Int
    public let legacyUnclassifiedCount: Int
    public let oldestPendingAt: Date?
    public let lastAcknowledgedAt: Date?
    /// Set when a saved queue could not be read at startup and was reset.
    /// Whatever it held never reached the Hub, so this has to be visible: the
    /// symptom is otherwise missing data with no error anywhere.
    public let unreadableStateResetAt: Date?
    /// LAN-probe summaries waiting for an upload, acknowledged by the Hub, and
    /// given up on (P3-191).
    public let inboundProbesPending: Int
    public let inboundProbesSent: Int
    public let inboundProbesDropped: Int

    public init(
        pendingCount: Int,
        contractRejectedCount: Int,
        contractRejectionReasons: [String: Int] = [:],
        queueOverflowCount: Int,
        abandonedCount: Int = 0,
        splitCount: Int = 0,
        legacyUnclassifiedCount: Int,
        oldestPendingAt: Date?,
        lastAcknowledgedAt: Date?,
        unreadableStateResetAt: Date? = nil,
        inboundProbesPending: Int = 0,
        inboundProbesSent: Int = 0,
        inboundProbesDropped: Int = 0,
        setAsideCount: Int = 0
    ) {
        self.pendingCount = pendingCount
        self.setAsideCount = setAsideCount
        self.contractRejectedCount = contractRejectedCount
        self.contractRejectionReasons = contractRejectionReasons
        self.queueOverflowCount = queueOverflowCount
        self.abandonedCount = abandonedCount
        self.splitCount = splitCount
        self.legacyUnclassifiedCount = legacyUnclassifiedCount
        self.oldestPendingAt = oldestPendingAt
        self.lastAcknowledgedAt = lastAcknowledgedAt
        self.unreadableStateResetAt = unreadableStateResetAt
        self.inboundProbesPending = inboundProbesPending
        self.inboundProbesSent = inboundProbesSent
        self.inboundProbesDropped = inboundProbesDropped
    }

    public var droppedCount: Int {
        contractRejectedCount + queueOverflowCount + abandonedCount + legacyUnclassifiedCount
    }
}

public final class AgentDeliveryQueue: @unchecked Sendable {
    private struct PendingObservation: Codable {
        let observationID: UUID
        var observation: ConnectionObservation
        let queuedAt: Date
    }

    /// A flow whose opening report the Hub has taken, and the id it was
    /// taken under.
    private struct SentOpening: Codable {
        let flowID: UUID
        let observationID: UUID
        /// When the time the flow was open started. Optional so queue files
        /// written before it still load; such an entry matches as it used to.
        var startedAt: Date?
    }

    private struct ActiveBatch: Codable {
        let batchID: UUID
        let observationIDs: [UUID]
        /// Inbound-probe summaries travelling with this batch (P3-191). Absent
        /// in a state file written before them.
        var inboundProbes: [InboundProbeSummary]? = nil
    }

    private struct State: Codable {
        var pending: [PendingObservation] = []
        /// Inbound-probe summaries waiting for an upload to ride with (P3-191).
        var pendingInboundProbes: [InboundProbeSummary]?
        var droppedInboundProbes: Int?
        var sentInboundProbes: Int?
        var activeBatch: ActiveBatch?
        // Written by Agent 0.2.0 and earlier. Its two causes cannot be safely
        // reconstructed, so preserve it as an explicitly unclassified total.
        var droppedCount = 0
        var contractRejectedCount: Int?
        // Optional for compatibility with queue files written before this
        // counter existed. Missing data means "not classified", not corrupt.
        var contractRejectionReasons: [String: Int]?
        var queueOverflowCount: Int?
        var abandonedCount: Int?
        var splitCount: Int?
        var lastAcknowledgedAt: Date?
        /// Flows the Hub has an opening row for, oldest first, so that their
        /// closing report can complete that row (P3-170). Optional so queue
        /// files written before it still load.
        var sentOpenings: [SentOpening]?
        /// Names the change log that continues this file. Absent in a file
        /// written by an agent that had no log, so a log left beside one is
        /// never replayed onto a state it does not belong to.
        var logID: UUID?
    }

    /// One saved change: a line of the log beside the state file.
    ///
    /// The state file used to be rewritten whole at every change. Most of it
    /// is `sentOpenings`, which fills up to 4,096 entries and stays there, so
    /// a few hundred bytes of news cost 600 KB of writing, about once a
    /// second: 34 GB in 16 hours on a Mac in ordinary use (2026-12-16).
    private struct Change: Codable {
        /// Opening ids a closing report has used.
        var takenOpenings: [UUID]?
        /// Entries brought back from beside the queue, to the front of it.
        var restored: [PendingObservation]?
        /// Entries added or changed, as they are now, in queue order.
        var upserted: [PendingObservation]?
        /// Entries the Hub has taken. Replaying it remembers their openings
        /// the way the acknowledgement did.
        var delivered: [UUID]?
        /// Entries given up on.
        var removed: [UUID]?
        var activeBatchChanged: Bool?
        var probesChanged: Bool?
        /// Every counter as it is now. The batch and the waiting summaries
        /// are here only when the flags above say they changed.
        var counters = State()
    }

    private let fileURL: URL
    private let logURL: URL
    /// What has happened since the last save.
    private var change = Change()
    private var log: FileHandle?
    private var logBytes = 0
    private var stateFileBytes = 0
    /// Whether the next save has to write the whole state: at the first save
    /// after a start, and after a save that failed, whose changes may be
    /// missing from the log.
    private var needsStateFile = true
    /// The log is folded into the state file once it is larger than this and
    /// than the state file. The second condition keeps the cost in proportion
    /// when a Hub is unreachable and the queue itself is megabytes long.
    static let minimumLogBytesToFold = 1_048_576
    private let maximumPending: Int
    private let lock = NSLock()
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private var state: State
    private var unreadableStateResetAt: Date?
    /// What the queue has no room for.
    private let spill: AgentDeliverySpill
    /// Whether the Hub completes a stored row when its id comes back with
    /// byte counts. Told by the sender after every capability answer; until
    /// then, and for a Hub that does not, every report gets its own id.
    private var hubCompletesObservations = false
    /// Whether it also does so from a report without byte counts (P3-177).
    private var hubCompletesUnmeasuredClosings = false
    /// How many opening ids are remembered. A flow's closing report comes
    /// within seconds for almost every flow; a long one whose opening has
    /// been forgotten simply gets its own row, as it did before.
    public static let defaultSentOpeningLimit = 4_096
    private let sentOpeningLimit: Int
    /// How many wait beside a full queue before the oldest are lost.
    public static let defaultSpillCapacity = 200_000

    public init(
        fileURL: URL, maximumPending: Int = 10_000,
        sentOpeningLimit: Int = AgentDeliveryQueue.defaultSentOpeningLimit,
        spillCapacity: Int = AgentDeliveryQueue.defaultSpillCapacity
    ) throws {
        self.fileURL = fileURL
        self.spill = AgentDeliverySpill(fileURL: Self.spillURL(for: fileURL), capacity: spillCapacity)
        self.logURL = Self.logURL(for: fileURL)
        self.maximumPending = max(1, maximumPending)
        self.sentOpeningLimit = max(1, sentOpeningLimit)
        // Milliseconds, not whole seconds: `.iso8601` dropped the fraction,
        // so after a restart a saved opening no longer matched its closing
        // report, and a saved pending report no longer matched a later report
        // of the same flow. Files written that way still load.
        encoder.dateEncodingStrategy = .custom { date, encoder in
            var container = encoder.singleValueContainer()
            try container.encode(QueueTimestamp.string(from: date))
        }
        encoder.outputFormatting = [.sortedKeys]
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let text = try container.decode(String.self)
            guard let date = QueueTimestamp.date(from: text) else {
                throw DecodingError.dataCorruptedError(
                    in: container, debugDescription: "Not an ISO 8601 date: \(text)"
                )
            }
            return date
        }
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            state = State()
            return
        }
        do {
            state = try decoder.decode(State.self, from: Data(contentsOf: fileURL))
        } catch {
            // A saved queue that cannot be read must not stop the agent from
            // collecting. Refusing to start would turn one lost buffer into an
            // agent that delivers nothing until someone notices -- and nobody
            // notices, because the symptom is missing data rather than an
            // error. Start empty and report it instead.
            //
            // Agents built before 2026-08-14 wrote this file with a protection
            // class that leaves it unreadable afterwards, so existing installs
            // reach this path once. Its contents cannot be recovered: changing
            // the attribute afterwards does not make the bytes readable.
            state = State()
            unreadableStateResetAt = Date()
            try? FileManager.default.removeItem(at: fileURL)
            try? FileManager.default.removeItem(at: logURL)
            return
        }
        replayLog()
        // In both places if the app stopped while moving them.
        if spill.count > 0 { try spill.remove(state.pending.map(\.observationID)) {} }
        var reasons: [ContractRejection: Int] = [:]
        let invalidIDs = Set(state.pending.compactMap { entry -> UUID? in
            guard let reason = Self.contractRejection(entry.observation) else { return nil }
            reasons[reason, default: 0] += 1
            return entry.observationID
        })
        if !invalidIDs.isEmpty {
            state.pending.removeAll { invalidIDs.contains($0.observationID) }
            if state.activeBatch?.observationIDs.contains(where: invalidIDs.contains) == true {
                state.activeBatch = nil
            }
            state.contractRejectedCount = (state.contractRejectedCount ?? 0) + invalidIDs.count
            // Counts per rule, not the observations themselves.
            var reasonCounts = state.contractRejectionReasons ?? [:]
            for (reason, count) in reasons {
                reasonCounts[reason.rawValue, default: 0] += count
            }
            state.contractRejectionReasons = reasonCounts
            try persist()
        }
    }

    public convenience init(fileManager: FileManager = .default) throws {
        guard let containerURL = fileManager.containerURL(
            forSecurityApplicationGroupIdentifier: ObservationJournal.appGroupIdentifier
        ) else {
            throw ObservationJournalError.appGroupUnavailable
        }
        try self.init(fileURL: containerURL.appendingPathComponent("pending-ingest.json"))
    }

    public static func removePersistedQueue(fileManager: FileManager = .default) throws {
        guard let containerURL = fileManager.containerURL(
            forSecurityApplicationGroupIdentifier: ObservationJournal.appGroupIdentifier
        ) else {
            throw ObservationJournalError.appGroupUnavailable
        }
        try removePersistedQueue(at: containerURL.appendingPathComponent("pending-ingest.json"))
    }

    static func removePersistedQueue(at fileURL: URL, fileManager: FileManager = .default) throws {
        let outages = fileURL.deletingLastPathComponent().appendingPathComponent(AgentDeliveryOutageLog.fileName)
        for url in AgentDeliverySpill.files(for: spillURL(for: fileURL)) + [outages, logURL(for: fileURL), fileURL]
        where fileManager.fileExists(atPath: url.path) {
            try fileManager.removeItem(at: url)
        }
    }

    public func enqueue(_ observations: [ConnectionObservation], queuedAt: Date = Date()) throws {
        guard !observations.isEmpty else { return }
        try lock.withLock {
            var deliverable: [ConnectionObservation] = []
            deliverable.reserveCapacity(observations.count)
            for observation in observations {
                guard let reason = Self.contractRejection(observation) else {
                    deliverable.append(observation)
                    continue
                }
                // The rule it failed, not the observation. A count on its own
                // says something was discarded and leaves the reader to go
                // read this function to find out what -- which is what
                // `contractRejectedCount = 4` cost on 2026-08-24.
                var reasonCounts = state.contractRejectionReasons ?? [:]
                reasonCounts[reason.rawValue, default: 0] += 1
                state.contractRejectionReasons = reasonCounts
            }
            state.contractRejectedCount = (state.contractRejectedCount ?? 0)
                + observations.count - deliverable.count
            let activeIDs = Set(state.activeBatch?.observationIDs ?? [])
            var changedIDs = Set<UUID>()
            for observation in deliverable {
                let identity = observation.deliveryIdentity
                if let index = state.pending.lastIndex(where: {
                    !activeIDs.contains($0.observationID) && $0.observation.deliveryIdentity == identity
                }) ?? openingAwaitingClose(for: observation, excluding: activeIDs) {
                    // A later report of the same flow completes the earlier
                    // one rather than replacing it: a closing report that
                    // carries no name must not erase the name found at the
                    // opening. Without a flow the tuple can join two
                    // different connections, so there the newer one is taken
                    // whole, as it always was.
                    let existing = state.pending[index].observation
                    state.pending[index].observation = observation.flowID == nil
                        ? observation
                        : existing.merging(observation)
                    changedIDs.insert(state.pending[index].observationID)
                } else {
                    let observationID = takeOpeningID(for: observation) ?? UUID()
                    state.pending.append(PendingObservation(
                        observationID: observationID,
                        observation: observation,
                        queuedAt: queuedAt
                    ))
                    changedIDs.insert(observationID)
                }
            }
            trimToLimit()
            change.upserted = state.pending.filter { changedIDs.contains($0.observationID) }
            try persist()
        }
    }

    /// A queued opening that this closing report completes although their
    /// starts differ.
    ///
    /// A closing report whose flow the extension no longer remembered -- it
    /// restarted, as it does on every update, while the flow was open -- says
    /// the flow started when it closed. It still ends the latest time that
    /// flow opened, the same rule the local history applies.
    private func openingAwaitingClose(
        for observation: ConnectionObservation, excluding activeIDs: Set<UUID>
    ) -> Int? {
        guard observation.startIsUnknown, let flowID = observation.flowID else { return nil }
        return state.pending.lastIndex(where: {
            !activeIDs.contains($0.observationID)
                && $0.observation.flowID == flowID
                && !$0.observation.hasByteCounts
                && $0.observation.firstObservedAt < observation.firstObservedAt
        })
    }

    /// - Parameter schemaVersion: what the Hub said it accepts, or the
    ///   agent's current version when it has not been asked (P3-7).
    public func prepareBatch(
        limit: Int,
        sentAt: Date,
        metadata: AgentIngestMetadata,
        schemaVersion: Int = AgentIngestEnvelope.currentSchemaVersion,
        // Defaults to false so a caller that has not negotiated cannot send
        // the field by omission (P3-14 stage 2).
        includeHostname: Bool = false,
        // Only after the Hub has said `inboundProbes: true` (P3-191).
        includeInboundProbes: Bool = false,
        // Only after the Hub has said `decoyProbes: true` (P3-208).
        includeDecoyProbes: Bool = false
    ) throws -> AgentIngestEnvelope? {
        try lock.withLock {
            try discardStampedAfter(sentAt.addingTimeInterval(AgentIngestSender.hubFutureBound))
            try discardLastSeenBefore(sentAt.addingTimeInterval(-AgentIngestSender.hubRetentionBound))
            if state.activeBatch == nil { try bringBack(max(1, min(200, limit))) }
            guard !state.pending.isEmpty else { return nil }
            let active: ActiveBatch
            if let existing = state.activeBatch {
                active = existing
            } else {
                var probes: [InboundProbeSummary]?
                // A Hub that does not take decoy reports never will from this
                // queue; they are let go rather than crowding out real probes.
                if includeInboundProbes, !includeDecoyProbes {
                    state.pendingInboundProbes?.removeAll(where: \.isDecoyOnly)
                    change.probesChanged = true
                }
                if includeInboundProbes, let waiting = state.pendingInboundProbes, !waiting.isEmpty {
                    probes = Array(waiting.prefix(Self.inboundProbesPerBatch))
                    state.pendingInboundProbes = Array(waiting.dropFirst(Self.inboundProbesPerBatch))
                    change.probesChanged = true
                }
                active = ActiveBatch(
                    batchID: UUID(),
                    observationIDs: state.pending.prefix(max(1, min(200, limit))).map(\.observationID),
                    inboundProbes: probes
                )
                state.activeBatch = active
                change.activeBatchChanged = true
                try persist()
            }
            let byID = Dictionary(uniqueKeysWithValues: state.pending.map { ($0.observationID, $0.observation) })
            let observations = active.observationIDs.compactMap { id in
                byID[id].map {
                    AgentIngestObservation(
                        observationId: id, observation: $0, includeHostname: includeHostname
                    )
                }
            }
            guard observations.count == active.observationIDs.count else {
                throw AgentDeliveryQueueError.corruptActiveBatch
            }
            return AgentIngestEnvelope(
                schemaVersion: schemaVersion,
                batchId: active.batchID,
                sentAt: sentAt,
                agent: metadata,
                observations: observations,
                inboundProbes: includeInboundProbes && active.inboundProbes?.isEmpty == false
                    ? active.inboundProbes : nil
            )
        }
    }

    /// Drops what was stamped later than `limit`, counted under its rule.
    ///
    /// Checked when a batch is about to go rather than when an observation
    /// arrives: while the clock is wrong, its observations look current to it,
    /// and only once it has been corrected do the ones it stamped look like
    /// what they are. Sent, each would be refused and halved down to alone
    /// before being given up on -- a dozen requests apiece (P3-148,
    /// 2026-10-29). Caller holds the lock.
    private func discardStampedAfter(_ limit: Date) throws {
        try discard(as: .stampedInFuture, setAside: spill.removeLastSeen(after: limit)) {
            $0.firstObservedAt > limit || $0.lastObservedAt > limit
        }
    }

    /// Drops what was last seen before `limit`, counted under its rule.
    ///
    /// The Hub keeps seven days and refuses a batch holding anything older
    /// with 422. A computer that was off or asleep for longer comes back with
    /// such observations at the front of its queue; refused, each would be
    /// found by halving -- eight requests apiece, one at a time -- while
    /// everything behind it waited. A Windows PC off for nine days had 290 of
    /// them among 9,509 queued; delivery stopped and the queue filled up and
    /// overflowed (2026-11-15). Caller holds the lock.
    private func discardLastSeenBefore(_ limit: Date) throws {
        try discard(as: .outsideHubRetention, setAside: spill.removeLastSeen(before: limit)) { $0.lastObservedAt < limit }
    }

    private func discard(
        as reason: ContractRejection, setAside: Int, where matches: (ConnectionObservation) -> Bool
    ) throws {
        let late = Set(state.pending.compactMap { entry -> UUID? in
            matches(entry.observation) ? entry.observationID : nil
        })
        guard !late.isEmpty || setAside > 0 else { return }
        state.pending.removeAll { late.contains($0.observationID) }
        change.removed = Array(late)
        if state.activeBatch?.observationIDs.contains(where: late.contains) == true {
            // A batch is re-sent as it was, so one that held any of them
            // would keep being refused. Its other observations go back to
            // waiting and are batched again, and so do the summaries riding
            // with it.
            if let probes = state.activeBatch?.inboundProbes, !probes.isEmpty {
                state.pendingInboundProbes = probes + (state.pendingInboundProbes ?? [])
                change.probesChanged = true
            }
            state.activeBatch = nil
            change.activeBatchChanged = true
        }
        state.contractRejectedCount = (state.contractRejectedCount ?? 0) + late.count + setAside
        var reasonCounts = state.contractRejectionReasons ?? [:]
        reasonCounts[reason.rawValue, default: 0] += late.count + setAside
        state.contractRejectionReasons = reasonCounts
        try persist()
    }

    /// What happened to a batch the Hub would not take.
    public enum RejectionOutcome: Equatable, Sendable {
        /// The batch was halved; the next attempt sends this many.
        case split(remaining: Int)
        /// One observation was left and the Hub still refused it, so it was
        /// given up on. Everything that travelled with it has been delivered.
        case abandoned(observationID: UUID)
        /// The rejection named a batch that is not the one in flight, so
        /// nothing was changed. A late reply to a batch already acknowledged
        /// must not cut the batch that replaced it.
        case ignored
    }

    /// Halve a batch the Hub refused, and give up only on the one observation
    /// that survives to the end.
    ///
    /// On Windows this exact situation stopped delivery for three hours and
    /// threw away 42,545 observations: one record in roughly 300 broke the
    /// Hub's contract, and every batch carrying one was refused whole while
    /// the unacknowledged batch was re-sent forever (P3-148). Eight halvings
    /// take 200 observations down to one, so at most one is lost instead of
    /// the 199 travelling with it.
    ///
    /// This agent screens observations before they are queued, so the poison
    /// it knows about never reaches here. This is for the kind it does not
    /// know about -- a Hub whose schema has grown stricter than the agent's
    /// copy of it, which is precisely the case nobody can screen for in
    /// advance.
    public func recordRejection(batchID: UUID) throws -> RejectionOutcome {
        try lock.withLock {
            guard let active = state.activeBatch, active.batchID == batchID else {
                return .ignored
            }
            // Summaries that travelled with a refused batch are not sent again:
            // they are best-effort, and one the Hub cannot read must not keep
            // costing the observations it is attached to (P3-191).
            if let probes = active.inboundProbes, !probes.isEmpty {
                state.droppedInboundProbes = (state.droppedInboundProbes ?? 0) + probes.count
            }
            change.activeBatchChanged = true
            guard active.observationIDs.count > 1 else {
                let abandoned = active.observationIDs
                state.pending.removeAll { abandoned.contains($0.observationID) }
                change.removed = abandoned
                state.activeBatch = nil
                state.abandonedCount = (state.abandonedCount ?? 0) + abandoned.count
                try persist()
                // `first` is safe: the guard above is `count > 1`, and an
                // empty batch cannot be prepared.
                return .abandoned(observationID: abandoned[0])
            }
            let keep = Array(active.observationIDs.prefix(active.observationIDs.count / 2))
            // A new id, because the half is a different batch. Reusing the id
            // would let a late acknowledgement of the whole batch clear
            // observations that were never sent.
            state.activeBatch = ActiveBatch(batchID: UUID(), observationIDs: keep)
            state.splitCount = (state.splitCount ?? 0) + 1
            try persist()
            return .split(remaining: keep.count)
        }
    }

    /// How many inbound-probe summaries ride with one upload; the Hub accepts 50.
    static let inboundProbesPerBatch = 50
    /// How many wait for an upload at most; the oldest go first.
    static let maximumPendingInboundProbes = 500

    /// Summaries of LAN senders probing this Mac, to go with the next uploads
    /// to a Hub that accepts them (P3-191).
    public func enqueueInboundProbes(_ probes: [InboundProbeSummary]) throws {
        guard !probes.isEmpty else { return }
        try lock.withLock {
            var waiting = (state.pendingInboundProbes ?? []) + probes
            if waiting.count > Self.maximumPendingInboundProbes {
                let excess = waiting.count - Self.maximumPendingInboundProbes
                waiting.removeFirst(excess)
                state.droppedInboundProbes = (state.droppedInboundProbes ?? 0) + excess
            }
            state.pendingInboundProbes = waiting
            change.probesChanged = true
            try persist()
        }
    }

    public var pendingInboundProbeCount: Int {
        lock.withLock { (state.pendingInboundProbes?.count ?? 0) + (state.activeBatch?.inboundProbes?.count ?? 0) }
    }

    public func acknowledge(batchID: UUID, at date: Date = Date()) throws {
        try lock.withLock {
            guard let active = state.activeBatch, active.batchID == batchID else {
                throw AgentDeliveryQueueError.unexpectedAcknowledgement
            }
            let acknowledged = Set(active.observationIDs)
            if let probes = active.inboundProbes, !probes.isEmpty {
                state.sentInboundProbes = (state.sentInboundProbes ?? 0) + probes.count
            }
            removeDelivered(acknowledged)
            change.delivered = active.observationIDs
            state.activeBatch = nil
            change.activeBatchChanged = true
            state.lastAcknowledgedAt = date
            try persist()
        }
    }

    /// Told by the sender whether the Hub completes a stored observation from
    /// a report under the same id (P3-170).
    public func setHubCompletesObservations(_ value: Bool) {
        lock.withLock { hubCompletesObservations = value }
    }

    /// Told by the sender whether the Hub completes a stored opening from a
    /// closing report without byte counts (P3-177).
    public func setHubCompletesUnmeasuredClosings(_ value: Bool) {
        lock.withLock { hubCompletesUnmeasuredClosings = value }
    }

    /// The id of this flow's opening report, if the Hub has it and will
    /// complete it from this report. Used once: a second report with counts
    /// gets its own id rather than two pending entries sharing one.
    private func takeOpeningID(for observation: ConnectionObservation) -> UUID? {
        // A report without counts takes the id too when the Hub completes
        // from one: macOS reports no counts for many flows, and sent under a
        // new id their closing report became a second row of the same flow --
        // 1.1-2.1% of this Mac's rows at the Hub from 2026-10-04 (P3-177).
        // Its acknowledgement remembers the id again (it still has no
        // counts), so a later report with counts completes the same row.
        guard hubCompletesObservations,
              observation.bytesIn != nil || observation.bytesOut != nil || hubCompletesUnmeasuredClosings,
              let flowID = observation.flowID,
              // The opening of this same time the flow was open. A flow id
              // macOS reuses has one opening per time, and a closing report
              // must not complete an earlier time's row: on 2026-09-27 a
              // socket that reopened only to receive (so made no opening
              // report) borrowed the last time's id, and the Hub folded 23
              // times into older rows in half an hour. A report with no known
              // start still takes the latest one, as the local history does.
              let index = state.sentOpenings?.lastIndex(where: {
                  $0.flowID == flowID
                      && (observation.startIsUnknown || $0.startedAt == nil
                          || $0.startedAt.map(QueueTimestamp.milliseconds) == observation.episodeKey)
              }),
              let observationID = state.sentOpenings?[index].observationID,
              !state.pending.contains(where: { $0.observationID == observationID })
        else { return nil }
        state.sentOpenings?.remove(at: index)
        change.takenOpenings = (change.takenOpenings ?? []) + [observationID]
        return observationID
    }

    /// Takes what the Hub has acknowledged off the queue. Shared with the
    /// replay of the log, so a restart ends with the same openings.
    private func removeDelivered(_ ids: Set<UUID>) {
        rememberOpenings(state.pending.filter { ids.contains($0.observationID) })
        state.pending.removeAll { ids.contains($0.observationID) }
    }

    /// Remembers the flows whose opening report the Hub has just taken without
    /// byte counts, so their closing report can complete that row.
    private func rememberOpenings(_ entries: [PendingObservation]) {
        var openings = state.sentOpenings ?? []
        for entry in entries {
            guard let flowID = entry.observation.flowID else { continue }
            openings.removeAll { $0.flowID == flowID }
            let hasByteCounts = entry.observation.bytesIn != nil || entry.observation.bytesOut != nil
            if !hasByteCounts {
                openings.append(SentOpening(
                    flowID: flowID, observationID: entry.observationID,
                    startedAt: entry.observation.firstObservedAt
                ))
            }
        }
        if openings.count > sentOpeningLimit {
            openings.removeFirst(openings.count - sentOpeningLimit)
        }
        state.sentOpenings = openings.isEmpty ? nil : openings
    }

    public func status() -> AgentDeliveryQueueStatus {
        lock.withLock {
            AgentDeliveryQueueStatus(
                pendingCount: state.pending.count + spill.count,
                contractRejectedCount: state.contractRejectedCount ?? 0,
                contractRejectionReasons: state.contractRejectionReasons ?? [:],
                queueOverflowCount: state.queueOverflowCount ?? 0,
                abandonedCount: state.abandonedCount ?? 0,
                splitCount: state.splitCount ?? 0,
                legacyUnclassifiedCount: state.droppedCount,
                oldestPendingAt: (state.pending.map(\.queuedAt) + [spill.oldestQueuedAt].compactMap { $0 }).min(),
                lastAcknowledgedAt: state.lastAcknowledgedAt,
                unreadableStateResetAt: unreadableStateResetAt,
                inboundProbesPending: (state.pendingInboundProbes?.count ?? 0)
                    + (state.activeBatch?.inboundProbes?.count ?? 0),
                inboundProbesSent: state.sentInboundProbes ?? 0,
                inboundProbesDropped: state.droppedInboundProbes ?? 0,
                setAsideCount: spill.count
            )
        }
    }

    /// Moves the oldest past the limit beside the queue. Only what does not
    /// fit there either is lost, and counted.
    private func trimToLimit() {
        let activeIDs = Set(state.activeBatch?.observationIDs ?? [])
        // The batch in flight is not counted: it may have been brought back
        // from beside a full queue, and would push as many out again.
        let overflow = state.pending.count - activeIDs.count - maximumPending
        guard overflow > 0 else { return }
        var remaining = overflow
        var moved: [PendingObservation] = []
        state.pending = state.pending.filter { entry in
            guard remaining > 0, !activeIDs.contains(entry.observationID) else { return true }
            remaining -= 1
            moved.append(entry)
            return false
        }
        let rows = moved.compactMap { entry in
            (try? encoder.encode(entry)).map {
                AgentDeliverySpill.Row(
                    id: entry.observationID, identity: entry.observation.deliveryIdentity,
                    queuedAt: entry.queuedAt, lastObservedAt: entry.observation.lastObservedAt, data: $0
                )
            }
        }
        let lost = moved.count - rows.count + spill.add(rows) { older, newer in
            guard var first = try? decoder.decode(PendingObservation.self, from: older),
                  let second = try? decoder.decode(PendingObservation.self, from: newer) else { return nil }
            first.observation = Self.completing(first.observation, with: second.observation)
            return try? encoder.encode(first)
        }
        if lost > 0 { state.queueOverflowCount = (state.queueOverflowCount ?? 0) + lost }
        change.removed = moved.map(\.observationID)
    }

    /// The rule for two reports of one flow, as when they meet in the queue.
    private static func completing(
        _ earlier: ConnectionObservation, with later: ConnectionObservation
    ) -> ConnectionObservation {
        later.flowID == nil ? later : earlier.merging(later)
    }

    /// Brings the oldest ones set aside back to the front, as many as the
    /// batch about to be made takes: they go before what came after them, and
    /// an opening before the report that closes it. Caller holds the lock and
    /// there is no batch in flight.
    private func bringBack(_ limit: Int) throws {
        guard spill.count > 0 else { return }
        let rows = spill.oldest(limit)
        guard !rows.isEmpty else { return }
        var waiting: [String: PendingObservation] = [:]
        for entry in state.pending { waiting[entry.observation.deliveryIdentity] = entry }
        let known = Set(state.pending.map(\.observationID))
        var restored: [PendingObservation] = []
        var joined = Set<UUID>()
        for row in rows where !known.contains(row.id) {
            guard var entry = try? decoder.decode(PendingObservation.self, from: row.data) else {
                state.queueOverflowCount = (state.queueOverflowCount ?? 0) + 1
                continue
            }
            if let reason = Self.contractRejection(entry.observation) {
                state.contractRejectedCount = (state.contractRejectedCount ?? 0) + 1
                var reasonCounts = state.contractRejectionReasons ?? [:]
                reasonCounts[reason.rawValue, default: 0] += 1
                state.contractRejectionReasons = reasonCounts
                continue
            }
            // A later report of the same flow is still in the queue: the two
            // go as one, in the earlier one's turn.
            if let later = waiting[entry.observation.deliveryIdentity] {
                entry.observation = Self.completing(entry.observation, with: later.observation)
                joined.insert(later.observationID)
            }
            restored.append(entry)
        }
        state.pending.removeAll { joined.contains($0.observationID) }
        state.pending.insert(contentsOf: restored, at: 0)
        change.restored = restored
        change.removed = Array(joined)
        try spill.remove(rows.map(\.id)) { try persist() }
    }

    /// Saves what has changed: a line on the log, or the whole state when the
    /// log cannot carry it or has grown enough to be folded away. Caller holds
    /// the lock.
    private func persist() throws {
        var saved = change
        change = Change()
        guard !needsStateFile, let log else { return try writeStateFile() }
        saved.counters = state
        saved.counters.pending = []
        saved.counters.sentOpenings = nil
        saved.counters.logID = nil
        if saved.activeBatchChanged != true { saved.counters.activeBatch = nil }
        if saved.probesChanged != true { saved.counters.pendingInboundProbes = nil }
        if saved.upserted?.isEmpty == true { saved.upserted = nil }
        if saved.restored?.isEmpty == true { saved.restored = nil }
        if saved.removed?.isEmpty == true { saved.removed = nil }
        // Until the line is on disk, only a whole state can be trusted to hold
        // this change.
        needsStateFile = true
        var line = try encoder.encode(saved)
        line.append(Self.newline)
        do {
            try log.write(contentsOf: line)
        } catch {
            // The log ends in part of a line now, which a restart ignores.
            return try writeStateFile()
        }
        needsStateFile = false
        logBytes += line.count
        if logBytes > max(Self.minimumLogBytesToFold, stateFileBytes) {
            // The change is already saved; a failure here is retried as part
            // of the next save.
            needsStateFile = true
            try? writeStateFile()
        }
    }

    private static let newline = UInt8(ascii: "\n")

    private static func logURL(for fileURL: URL) -> URL {
        fileURL.appendingPathExtension("log")
    }

    private static func spillURL(for fileURL: URL) -> URL {
        fileURL.deletingPathExtension().appendingPathExtension("spill.sqlite")
    }

    /// The state as it would be saved, without the name of its log, so a test
    /// can tell that a restart ends with exactly what was there before.
    func encodedState() throws -> Data {
        try lock.withLock {
            var copy = state
            copy.logID = nil
            return try encoder.encode(copy)
        }
    }

    /// Applies the changes saved after the state file was written.
    private func replayLog() {
        guard let logID = state.logID, let data = try? Data(contentsOf: logURL) else { return }
        // What follows the last newline is a line whose writing was cut short.
        guard let end = data.lastIndex(of: Self.newline) else { return }
        var lines = data[..<end].split(separator: Self.newline).makeIterator()
        // The log of an earlier state file: that file was replaced and the
        // agent stopped before the log was. The new file already has it all.
        guard let first = lines.next(), first.elementsEqual(Data(logID.uuidString.utf8)) else { return }
        var positions = positionsOfPending()
        while let line = lines.next() {
            // Later lines build on this one, so nothing after it can be used.
            guard let change = try? decoder.decode(Change.self, from: Data(line)) else { return }
            if let taken = change.takenOpenings {
                state.sentOpenings?.removeAll { taken.contains($0.observationID) }
            }
            if let restored = change.restored {
                state.pending.insert(contentsOf: restored, at: 0)
                positions = positionsOfPending()
            }
            for entry in change.upserted ?? [] {
                if let position = positions[entry.observationID] {
                    state.pending[position] = entry
                } else {
                    positions[entry.observationID] = state.pending.count
                    state.pending.append(entry)
                }
            }
            if let delivered = change.delivered { removeDelivered(Set(delivered)) }
            if let removed = change.removed.map(Set.init) {
                state.pending.removeAll { removed.contains($0.observationID) }
            }
            if change.delivered != nil || change.removed != nil { positions = positionsOfPending() }
            var next = change.counters
            next.pending = state.pending
            next.sentOpenings = state.sentOpenings
            next.logID = state.logID
            if change.activeBatchChanged != true { next.activeBatch = state.activeBatch }
            if change.probesChanged != true { next.pendingInboundProbes = state.pendingInboundProbes }
            state = next
        }
    }

    private func positionsOfPending() -> [UUID: Int] {
        Dictionary(
            state.pending.enumerated().map { ($0.element.observationID, $0.offset) },
            uniquingKeysWith: { _, last in last }
        )
    }

    /// Writes the whole state and starts a new log after it.
    private func writeStateFile() throws {
        needsStateFile = true
        let directory = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        // A new name for every state file, so the log of the one it replaces
        // cannot be mistaken for its own if the agent stops between the two.
        let logID = UUID()
        state.logID = logID
        let data = try encoder.encode(state)
        // The queue must survive a restart, so protection has to allow reading
        // once the user has logged in. `.completeFileProtectionUnlessOpen`,
        // used until 2026-08-14, leaves the file unreadable afterwards and
        // silently discards everything that had not reached the Hub.
        try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        stateFileBytes = data.count
        startLog(logID)
    }

    /// Without a log the state file is still complete, so a failure here only
    /// means that the next save writes the whole state again.
    private func startLog(_ logID: UUID) {
        try? log?.close()
        log = nil
        let head = Data(logID.uuidString.utf8) + [Self.newline]
        do {
            try head.write(to: logURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: logURL.path)
            let handle = try FileHandle(forWritingTo: logURL)
            try handle.seekToEnd()
            log = handle
            logBytes = head.count
            needsStateFile = false
        } catch {
            return
        }
    }

    /// Which rule an observation failed, if any.
    ///
    /// The count alone said four observations were discarded and nothing said
    /// why -- on 2026-08-24 that number had been 4 for days and the only way
    /// to find out what it meant was to read this function. A rule name is not
    /// the observation: it carries no address, no process and no time, so
    /// keeping it costs nothing anyone would object to.
    public enum ContractRejection: String, Codable, Equatable, Sendable {
        case remotePortZero
        case localAddressNotAnIP
        case remoteAddressNotAnIP
        case processNameUnusable
        case bundleIDUnusable
        case timesReversed
        /// Stamped more than a day after the moment it was about to be sent.
        /// Only a clock that was wrong when it was recorded does this, and the
        /// Hub refuses it (P3-148).
        case stampedInFuture
        /// Last seen more than the Hub keeps before the moment it was about to
        /// be sent: the computer was off or asleep for over a week. The Hub
        /// refuses it with 422.
        case outsideHubRetention
    }

    static func contractRejection(_ observation: ConnectionObservation) -> ContractRejection? {
        if observation.remotePort <= 0 { return .remotePortZero }
        if !isIPAddress(observation.localAddress) { return .localAddressNotAnIP }
        if !isIPAddress(observation.remoteAddress) { return .remoteAddressNotAnIP }
        if !isSafeText(observation.processName, maximumLength: 256) { return .processNameUnusable }
        if let bundleID = observation.bundleID, !isSafeText(bundleID, maximumLength: 255) {
            return .bundleIDUnusable
        }
        if observation.firstObservedAt > observation.lastObservedAt { return .timesReversed }
        return nil
    }

    private static func isIPAddress(_ value: String) -> Bool {
        IPv4Address(value) != nil || IPv6Address(value) != nil
    }

    private static func isSafeText(_ value: String, maximumLength: Int) -> Bool {
        !value.isEmpty
            && value.count <= maximumLength
            && value.unicodeScalars.allSatisfy { !CharacterSet.controlCharacters.contains($0) }
    }
}

/// How the delivery queue writes times to its file: ISO 8601 with
/// milliseconds, e.g. `2026-11-18T01:02:03.250Z`.
///
/// Milliseconds are what the queue matches reports of a flow by (see
/// `ConnectionObservation.episodeKey`), so a time read back must give the same
/// millisecond as the time written. Writing the millisecond as an integer and
/// reading it back the same way guarantees that, which a formatter's
/// fractional-second rounding does not promise. Whole-second times, written by
/// agents before this, are read as they were.
enum QueueTimestamp {
    private static let wholeSeconds: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    /// The time in milliseconds since 1970, rounded the way `episodeKey` is.
    static func milliseconds(_ date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1_000).rounded())
    }

    static func string(from date: Date) -> String {
        let total = milliseconds(date)
        // Floor division, so a time before 1970 still gets a 0-999 fraction.
        let seconds = total >= 0 ? total / 1_000 : -((-total + 999) / 1_000)
        let fraction = total - seconds * 1_000
        let whole = wholeSeconds.string(from: Date(timeIntervalSince1970: TimeInterval(seconds)))
        // `.withInternetDateTime` in UTC always ends in "Z".
        return String(whole.dropLast()) + String(format: ".%03lldZ", fraction)
    }

    static func date(from text: String) -> Date? {
        guard let dot = text.firstIndex(of: ".") else {
            return wholeSeconds.date(from: text)
        }
        let afterDot = text[text.index(after: dot)...]
        let digits = afterDot.prefix(while: { $0.isASCII && $0.isNumber })
        guard !digits.isEmpty,
              let base = wholeSeconds.date(from: String(text[..<dot]) + afterDot.dropFirst(digits.count))
        else { return nil }
        // Only milliseconds are kept, which is all this type writes.
        let padded = String((digits + "000").prefix(3))
        guard let fraction = Int64(padded) else { return nil }
        let total = Int64(base.timeIntervalSince1970) * 1_000 + fraction
        return Date(timeIntervalSince1970: TimeInterval(total) / 1_000)
    }
}

public enum AgentDeliveryQueueError: Error, Equatable {
    case corruptActiveBatch
    case unexpectedAcknowledgement
}

private extension NSLock {
    func withLock<T>(_ operation: () throws -> T) rethrows -> T {
        lock()
        defer { unlock() }
        return try operation()
    }
}
