import Foundation

public enum InternetProtocol: String, Codable, Sendable, CaseIterable, Hashable {
    case tcp
    case udp
}

public enum CollectorKind: String, Codable, Sendable, CaseIterable, Hashable {
    case networkExtension = "network-extension"
    case libproc
}

public enum ObservationConfidence: String, Codable, Sendable {
    case exact
    case sampled
}

public struct ConnectionObservation: Codable, Equatable, Sendable {
    public let networkProtocol: InternetProtocol
    public let localAddress: String
    public let localPort: UInt16
    public let remoteAddress: String
    public let remotePort: UInt16
    public let processID: Int32
    public let processName: String
    public let bundleID: String?
    public let firstObservedAt: Date
    public let lastObservedAt: Date
    public let bytesIn: UInt64?
    public let bytesOut: UInt64?
    public let collector: CollectorKind
    public let confidence: ObservationConfidence
    /// Identifies one Network Extension flow from its opening observation to
    /// its closing byte-count report. Local-only and never sent to the Hub.
    public let flowID: UUID?
    /// The name the application itself asked for, when the system knows it.
    ///
    /// Local only. It is deliberately absent from `AgentIngestObservation`:
    /// the shipped Hub's ingest schema is `.strict()` and would reject the
    /// whole batch. Sending it needs P3-7's agent-side negotiation first.
    public let remoteHostname: String?
    /// How that name was learned. Nil without a name, and for a name recorded
    /// before this was kept. Local only, like `flowID`.
    public let remoteHostnameSource: HostnameSource?

    public init(
        networkProtocol: InternetProtocol,
        localAddress: String,
        localPort: UInt16,
        remoteAddress: String,
        remotePort: UInt16,
        processID: Int32,
        processName: String,
        bundleID: String? = nil,
        firstObservedAt: Date,
        lastObservedAt: Date,
        bytesIn: UInt64? = nil,
        bytesOut: UInt64? = nil,
        collector: CollectorKind,
        confidence: ObservationConfidence,
        remoteHostname: String? = nil,
        remoteHostnameSource: HostnameSource? = nil,
        flowID: UUID? = nil
    ) {
        self.networkProtocol = networkProtocol
        self.localAddress = localAddress
        self.localPort = localPort
        self.remoteAddress = remoteAddress
        self.remotePort = remotePort
        self.processID = processID
        self.processName = processName
        self.bundleID = bundleID
        self.firstObservedAt = firstObservedAt
        self.lastObservedAt = lastObservedAt
        self.bytesIn = bytesIn
        self.bytesOut = bytesOut
        self.collector = collector
        self.confidence = confidence
        self.remoteHostname = remoteHostname
        self.remoteHostnameSource = remoteHostname == nil || remoteHostnameSource == .unknown
            ? nil : remoteHostnameSource
        self.flowID = flowID
    }

    public var stableKey: String {
        [
            networkProtocol.rawValue,
            localAddress,
            String(localPort),
            remoteAddress,
            String(remotePort),
            String(processID),
        ].joined(separator: "|")
    }

    /// What makes two observations the same thing to deliver to the Hub.
    ///
    /// The Network Extension's flow UUID when there is one: the opening, the
    /// name found later and the closing byte counts all carry it, and a
    /// different flow never does. `stableKey` treats two flows as one whenever
    /// the protocol, both endpoints and the PID match -- which a process that
    /// opens several short connections to one server does all the time -- and
    /// the second then replaced the first before either reached the Hub
    /// (P3-164). The tuple remains the identity only for observations without
    /// a flow, which is what the socket-table collector produces.
    ///
    /// Local only. It keys the queue and is never part of what is sent.
    ///
    /// The flow's start is part of it. macOS reuses one flow id for a UDP
    /// socket that opens and closes again and again -- one rapportd socket
    /// did so every minute on 2026-09-27 -- and each time is its own
    /// connection with its own byte counts. Every report of one of those
    /// times carries the start the extension recorded for it.
    public var deliveryIdentity: String {
        flowID.map { "flow|\($0.uuidString)|\(episodeKey)" } ?? stableKey
    }

    /// The start of this time the flow was open, in milliseconds.
    var episodeKey: Int64 {
        Int64((firstObservedAt.timeIntervalSince1970 * 1_000).rounded())
    }

    /// Whether this report carries byte counts, which only a closing report
    /// does.
    var hasByteCounts: Bool { bytesIn != nil || bytesOut != nil }

    /// A closing report whose flow the extension did not remember.
    ///
    /// It then says the flow started when it ended, so the two times are the
    /// same. A closing report for a time the extension did see starts earlier.
    /// Only such a report may complete an earlier open row: on 2026-09-27 the
    /// rule applied to every closing report, and a UDP socket that opened again
    /// to receive only -- so no opening report was made for that time -- had
    /// its ending folded into an older open row (46 rows in 80 minutes).
    var startIsUnknown: Bool { hasByteCounts && firstObservedAt == lastObservedAt }

    /// Addresses that stand for "not chosen yet" rather than for this Mac.
    public static let unspecifiedAddresses: Set<String> = ["0.0.0.0", "::", ""]

    /// Whether this observation says which local address and port the flow
    /// left from. Many do not: the extension first sees a flow before the
    /// system has chosen them.
    public var hasLocalEndpoint: Bool {
        localPort != 0 && !Self.unspecifiedAddresses.contains(localAddress)
    }

    func named(_ name: String, source: HostnameSource?) -> ConnectionObservation {
        ConnectionObservation(
            networkProtocol: networkProtocol, localAddress: localAddress, localPort: localPort,
            remoteAddress: remoteAddress, remotePort: remotePort,
            processID: processID, processName: processName, bundleID: bundleID,
            firstObservedAt: firstObservedAt, lastObservedAt: lastObservedAt,
            bytesIn: bytesIn, bytesOut: bytesOut, collector: collector, confidence: confidence,
            remoteHostname: name, remoteHostnameSource: source, flowID: flowID
        )
    }

    /// The source belongs to the name that is kept. The same name said again
    /// without one does not erase what was known of it.
    private func mergedHostnameSource(_ newer: ConnectionObservation) -> HostnameSource? {
        guard let name = newer.remoteHostname else { return remoteHostnameSource }
        return newer.remoteHostnameSource ?? (name == remoteHostname ? remoteHostnameSource : nil)
    }

    func merging(_ newer: ConnectionObservation) -> ConnectionObservation {
        // A later report may know the local endpoint an earlier one did not.
        let endpointFromNewer = !hasLocalEndpoint && newer.hasLocalEndpoint
        return ConnectionObservation(
            networkProtocol: networkProtocol,
            localAddress: endpointFromNewer ? newer.localAddress : localAddress,
            localPort: endpointFromNewer ? newer.localPort : localPort,
            remoteAddress: remoteAddress,
            remotePort: remotePort,
            processID: processID,
            processName: newer.processName,
            bundleID: newer.bundleID ?? bundleID,
            firstObservedAt: min(firstObservedAt, newer.firstObservedAt),
            lastObservedAt: max(lastObservedAt, newer.lastObservedAt),
            bytesIn: newer.bytesIn ?? bytesIn,
            bytesOut: newer.bytesOut ?? bytesOut,
            collector: newer.collector,
            confidence: newer.confidence,
            // A later flow that the system could not name must not erase a
            // name an earlier one carried.
            remoteHostname: newer.remoteHostname ?? remoteHostname,
            remoteHostnameSource: mergedHostnameSource(newer),
            flowID: newer.flowID ?? flowID
        )
    }
}
