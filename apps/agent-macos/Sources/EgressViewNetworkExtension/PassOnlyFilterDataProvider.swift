import EgressViewAgentCore
import NetworkExtension

public struct PassOnlyFlowPolicy: Sendable {
    /// Whether the user has asked for destination names to be read from the
    /// TLS handshake. **Off unless they turn it on.**
    public let readsServerName: Bool

    public init(readsServerName: Bool = false) {
        self.readsServerName = readsServerName
    }

    /// Still false when server names are read. The opt-in path reads protocol
    /// metadata in the opening handshake, never encrypted application content.
    public var readsApplicationContent: Bool { false }

    public var decision: FlowDecision {
        readsServerName ? .allowAndReadServerName : .allowAndReportMetadata
    }
}

public enum FlowDecision: Equatable, Sendable {
    case allowAndReportMetadata
    /// Peek at the first outbound bytes, take the server name out of the TLS
    /// ClientHello if it is there, then stop looking at this flow.
    case allowAndReadServerName
}

/// Aggregate-only events used to decide whether QUIC Initial decoding is worth
/// implementing. The event intentionally cannot carry packet bytes or identity.
public enum QUICFeasibilityEvent: Equatable, Sendable {
    case udp443Flow
    case outboundCallback(
        offset: Int,
        byteCount: Int,
        classification: QUICInitialCandidate
    )
    /// What became of a QUIC Initial once its handshake bytes were gathered.
    /// Separated from the candidate count because "recognised as an Initial"
    /// and "a name came out of it" were the same number until they were not:
    /// on 2026-08-24 the first was 172 and the second was 0.
    case assembly(QUICInitial.Assembler.Outcome)
}

open class PassOnlyFilterDataProvider: NEFilterDataProvider {
    /// Read per flow, not once at startup.
    ///
    /// It used to be captured in `init()`, and the extension is created when it
    /// launches -- so turning the setting on did nothing at all until the
    /// extension happened to restart, while the settings screen said it applied
    /// to new connections. Measured: the setting was written one minute after
    /// the extension started, and not one name was read in the five minutes
    /// after that.
    private let fixedPolicy: PassOnlyFlowPolicy?
    private let preferences = ServerNamePreferences()

    open var readsServerName: Bool { preferences.isEnabled }

    private var policy: PassOnlyFlowPolicy {
        fixedPolicy ?? PassOnlyFlowPolicy(readsServerName: readsServerName)
    }
    private let adapter = NetworkExtensionFlowAdapter()
    private let mapper = NetworkFlowObservationMapper()
    private var openFlows = OpenFlowRegistry()
    /// One QUIC reassembly per flow, held only while its first flight is still
    /// arriving. Bounded in both directions: each assembler stops after a few
    /// datagrams, and the store drops the flow as soon as a name is found or
    /// the flow is allowed through.
    private var quicAssemblers = QUICInitialAssemblerStore()
    private var recentlyClosed = RecentlyClosedFlows()
    private let lock = NSLock()

    public override init() {
        fixedPolicy = nil
        super.init()
    }

    /// For tests, and for a provider that wants to state the policy outright.
    public init(policy: PassOnlyFlowPolicy) {
        fixedPolicy = policy
        super.init()
    }

    open override func handleNewFlow(_ flow: NEFilterFlow) -> NEFilterNewFlowVerdict {
        let decision = policy.decision
        didRecordFlowCapture(.newFlow)
        if let socketFlow = flow as? NEFilterSocketFlow {
            switch adapter.metadataResult(from: socketFlow) {
            case let .success(metadata):
                let observedAt = Date()
                lock.withLock {
                    openFlows.register(
                        flowID: socketFlow.identifier,
                        metadata: metadata,
                        startedAt: observedAt
                    )
                }
                didRecordFlowCapture(.registeredFlow)
                if decision == .allowAndReportMetadata {
                    emit(mapper.map(metadata, observedAt: observedAt, flowID: socketFlow.identifier))
                }
                if decision == .allowAndReadServerName,
                   metadata.networkProtocol == .udp, metadata.remotePort == 443 {
                    didObserveQUICFeasibility(.udp443Flow)
                }
            case .nonOutbound: didRecordFlowCapture(.nonOutbound)
            case .unsupportedProtocol: didRecordFlowCapture(.unsupportedProtocol)
            case .missingLocalEndpoint: didRecordFlowCapture(.missingLocalEndpoint)
            case .missingRemoteEndpoint: didRecordFlowCapture(.missingRemoteEndpoint)
            }
        } else {
            didRecordFlowCapture(.nonSocket)
        }
        switch decision {
        case .allowAndReportMetadata:
            let verdict = NEFilterNewFlowVerdict.allow()
            // Asking for reports is what makes the closing byte counts arrive.
            // The verdict stays `.allow()`, so the flow's data never enters this
            // process: the system counts the bytes, we only receive the totals.
            verdict.shouldReport = true
            return verdict
        case .allowAndReadServerName:
            // Outbound only, and only the opening bytes: a ClientHello is a few
            // hundred bytes and arrives first. Nothing inbound is looked at at
            // all.
            let verdict = NEFilterNewFlowVerdict.filterDataVerdict(
                withFilterInbound: false,
                peekInboundBytes: 0,
                filterOutbound: true,
                peekOutboundBytes: TLSClientHello.maximumInterestingBytes
            )
            verdict.shouldReport = true
            return verdict
        }
    }

    /// Whether these opening bytes are worth trying to assemble a QUIC name
    /// from.
    ///
    /// Version 2 is included because its Initial keys derive the same way; a
    /// version this does not know would be decrypted with the wrong salt and
    /// reported as malformed, which is a worse answer than not looking.
    ///
    /// Deliberately not a rule about `offset`. Until 2026-08-24 it was, and
    /// that was the defect: a ClientHello arriving in two Initial packets was
    /// read only as far as the first, and 172 recognised Initials produced no
    /// name at all. Where the reading stops is the assembler's bound, not a
    /// test on the byte offset.
    static func shouldAssembleQUICName(_ classification: QUICInitialCandidate?) -> Bool {
        classification == .version1 || classification == .version2
    }

    open override func handleOutboundData(
        from flow: NEFilterFlow,
        readBytesStartOffset offset: Int,
        readBytes: Data
    ) -> NEFilterDataVerdict {
        guard let socketFlow = flow as? NEFilterSocketFlow else {
            return .allow()
        }
        didRecordFlowCapture(.outboundCallback)
        var classification: QUICInitialCandidate?
        var isQUICCandidate = false
        let current = adapter.metadata(from: socketFlow)
        // The first outbound bytes come after the connection is made, so the
        // local address and port the flow was created without are known now.
        // Taken before the opening observation below is built from them.
        if let current {
            lock.withLock { openFlows.noteLocalEndpoint(flowID: socketFlow.identifier, from: current) }
        }
        if let metadata = current,
           metadata.networkProtocol == .udp, metadata.remotePort == 443 {
            let seen = QUICInitialProbe.classify(readBytes)
            classification = seen
            isQUICCandidate = Self.shouldAssembleQUICName(seen)
            didObserveQUICFeasibility(.outboundCallback(
                offset: offset,
                byteCount: readBytes.count,
                classification: seen
            ))
        }

        var name = TLSClientHello.serverName(in: readBytes)
        var wantsMoreDatagrams = false
        if name == nil, isQUICCandidate {
            // A ClientHello too big for one Initial arrives in two. Measured
            // 2026-08-24: 172 v1 Initial candidates on this Mac produced not
            // one name, because this returned after the first datagram and the
            // handshake stopped mid-extension.
            let outcome = lock.withLock {
                quicAssemblers.accept(datagram: readBytes, flowID: socketFlow.identifier.uuidString)
            }
            switch outcome {
            case .name(let found): name = found
            case .needsMore: wantsMoreDatagrams = true
            case .notInitial: break
            }
            didObserveQUICFeasibility(.assembly(outcome))
        }
        var lateName: ConnectionObservation?
        if let name {
            lock.withLock {
                lateName = openFlows.noteServerName(name, flowID: socketFlow.identifier)
                quicAssemblers.finish(flowID: socketFlow.identifier.uuidString)
            }
        }
        // A name that arrived after the flow was already reported has to be
        // sent on its own, or nothing carries it until the flow closes -- and
        // about one flow in ten never does (P3-114).
        if let lateName { emit(lateName) }
        let opening = lock.withLock {
            openFlows.openingObservation(
                flowID: socketFlow.identifier,
                observedAt: Date()
            )
        }
        if let opening { emit(opening) }
        if wantsMoreDatagrams {
            // Pass everything seen so far and ask for the next datagram. The
            // bound lives in the assembler; this cannot wait forever, and it
            // never holds bytes back -- `passBytes` releases them all.
            return NEFilterDataVerdict(
                passBytes: readBytes.count,
                peekBytes: TLSClientHello.maximumInterestingBytes
            )
        }
        // Otherwise this flow is done being looked at: the name is found, or
        // the client is not going to say one in a form this can read.
        lock.withLock { quicAssemblers.finish(flowID: socketFlow.identifier.uuidString) }
        return .allow()
    }

    /// Receives the counts the system kept for a flow.
    ///
    /// Statistics reports are deliberately ignored for now. Whether their
    /// counters are cumulative or per-interval is not documented and has not
    /// been measured here, and a byte count nobody has verified is worse than
    /// no byte count -- the user cannot tell a wrong number from a right one.
    open override func handle(_ report: NEFilterReport) {
        guard let socketFlow = report.flow as? NEFilterSocketFlow else { return }
        let kind = FlowReportKind(report.event)
        if kind == .flowClosed {
            didRecordFlowCapture(.closedReport)
            let first = lock.withLock {
                recentlyClosed.recordClose(socketFlow.identifier, at: MonotonicSeconds.now())
            }
            guard first else {
                // The same close again: recording it would overwrite the
                // first with whatever this one lacks.
                didRecordFlowCapture(.duplicateClose)
                return
            }
        }
        let described = adapter.metadataResult(from: socketFlow)
        var metadata: SocketFlowMetadata?
        if case let .success(value) = described { metadata = value }
        // A close the system never gave a local endpoint: an attempt that
        // failed at once. Recorded with the local side as not known, so a
        // program probing addresses that do not answer is counted (P3-191).
        if kind == .flowClosed, case .missingLocalEndpoint = described {
            metadata = adapter.metadataWithoutLocalEndpoint(from: socketFlow)
        }
        let reportedIn = UInt64(max(0, report.bytesInboundCount))
        let reportedOut = UInt64(max(0, report.bytesOutboundCount))
        let reportedZero = reportedIn == 0 && reportedOut == 0
        // Every closing flow settles its packet counts, used or not, so a later
        // flow on the same tuple starts from nothing. The registry's metadata
        // fills in a local endpoint the close report lacks.
        var packetCounts: (inbound: UInt64, outbound: UInt64)?
        if kind == .flowClosed {
            let known = metadata?.hasLocalEndpoint == true
                ? metadata
                : lock.withLock { openFlows.metadata(flowID: socketFlow.identifier) }
            if let known {
                packetCounts = packetByteCounts(
                    closing: known, reportedIn: reportedIn, reportedOut: reportedOut
                )
            }
        }
        let substitute = reportedZero ? packetCounts : nil
        let (wasRegistered, observation) = lock.withLock {
            let wasRegistered = openFlows.contains(flowID: socketFlow.identifier)
            let observation = openFlows.complete(
                flowID: socketFlow.identifier,
                kind: kind,
                bytesIn: substitute?.inbound ?? reportedIn,
                bytesOut: substitute?.outbound ?? reportedOut,
                metadata: metadata,
                reportedAt: Date()
            )
            return (wasRegistered, observation)
        }
        if kind == .flowClosed && !wasRegistered {
            didRecordFlowCapture(observation == nil ? .unregisteredCloseUnresolved : .unregisteredCloseRecovered)
            if observation == nil {
                switch described {
                case .nonOutbound: didRecordFlowCapture(.unresolvedCloseInbound)
                case .missingLocalEndpoint: didRecordFlowCapture(.unresolvedCloseMissingLocalEndpoint)
                case .missingRemoteEndpoint: didRecordFlowCapture(.unresolvedCloseMissingRemoteEndpoint)
                case .success, .unsupportedProtocol: break
                }
                // Whether the outbound flow that went unrecorded carried any
                // traffic, or was an attempt that never got through (P3-181).
                switch described {
                case .missingLocalEndpoint, .missingRemoteEndpoint:
                    if !reportedZero { didRecordFlowCapture(.unresolvedOutboundCloseWithBytes) }
                case .success, .nonOutbound, .unsupportedProtocol: break
                }
            }
        }
        if kind == .flowClosed {
            let counted = report.bytesInboundCount > 0 || report.bytesOutboundCount > 0
            didRecordFlowCapture(counted ? .closedWithBytes : .closedWithoutBytes)
            if !counted, let observation, observation.bytesIn == nil, observation.bytesOut == nil {
                didRecordFlowCapture(.zeroCloseRecordedAsUnmeasured)
            }
        }
        if let observation {
            emit(observation)
        }
    }

    /// Counts kept from packet headers for a closing flow (P3-183). Called on
    /// every close so the counts are settled either way; used only when the
    /// system's own report is zero both ways. The normal provider keeps none.
    open func packetByteCounts(
        closing metadata: SocketFlowMetadata, reportedIn: UInt64, reportedOut: UInt64
    ) -> (inbound: UInt64, outbound: UInt64)? {
        nil
    }

    /// The flows open now.
    public func openFlowMetadata() -> [SocketFlowMetadata] {
        lock.withLock { openFlows }.openMetadata
    }

    private func emit(_ observation: ConnectionObservation) {
        didRecordFlowCapture(.emittedObservation)
        didObserve(observation)
    }

    open func didRecordFlowCapture(_ stage: FlowCaptureDiagnostics.Stage) {
        // The host extension owns the aggregate counters.
    }

    open func didObserve(_ observation: ConnectionObservation) {
        // The host extension overrides this boundary to persist metadata locally.
    }

    open func didObserveQUICFeasibility(_ event: QUICFeasibilityEvent) {
        // The host extension overrides this with aggregate counters only.
    }
}

extension FlowReportKind {
    init(_ event: NEFilterReport.Event) {
        switch event {
        case .flowClosed:
            self = .flowClosed
        case .statistics:
            self = .statistics
        default:
            self = .other
        }
    }
}
