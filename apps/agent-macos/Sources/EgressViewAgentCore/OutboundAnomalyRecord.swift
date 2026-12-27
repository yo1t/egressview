import Foundation

/// One application or destination and what it sent in an anomalous window.
public struct OutboundContributor: Codable, Equatable, Sendable {
    public let name: String
    public let bytesOut: UInt64

    public init(name: String, bytesOut: UInt64) {
        self.name = name
        self.bytesOut = bytesOut
    }
}

/// What one application sent to one destination in an anomalous window, keyed
/// as the baseline keys them.
public struct OutboundPair: Codable, Equatable, Sendable {
    public let application: String
    public let destination: String
    public let bytesOut: UInt64

    public init(application: String, destination: String, bytesOut: UInt64) {
        self.application = application
        self.destination = destination
        self.bytesOut = bytesOut
    }
}

/// What was kept about a window the detector flagged, so it can be explained
/// later rather than only counted.
///
/// The breakdown is written when the anomaly is found, because that is the
/// only time it can be: the window's individual connections age out of the
/// store, and the usual level it was compared with is not kept anywhere else.
/// Windows flagged before this was recorded have no breakdown, and say so.
public struct OutboundAnomalyRecord: Codable, Equatable, Sendable, Identifiable {
    public let kind: OutboundAnomalyKind
    public let windowStart: Date
    public let windowLength: TimeInterval
    public let bytesOut: UInt64
    public let applicationCount: Int
    public let destinationCount: Int
    public let breakdown: Breakdown?

    public var id: Date { windowStart }
    public var windowEnd: Date { windowStart.addingTimeInterval(windowLength) }

    public struct Breakdown: Codable, Equatable, Sendable {
        /// The median of the windows it was compared with.
        public let usualBytesOut: UInt64
        public let applications: [OutboundContributor]
        public let destinations: [OutboundContributor]
        /// Destinations that sent anything, of which `destinations` is the top.
        public let sendingDestinationCount: Int
        /// The pairs that sent most, so a mute can take its own share out.
        /// Nil in breakdowns written before 0.5.182.
        public let pairs: [OutboundPair]?

        public init(
            usualBytesOut: UInt64, applications: [OutboundContributor],
            destinations: [OutboundContributor], sendingDestinationCount: Int,
            pairs: [OutboundPair]? = nil
        ) {
            self.usualBytesOut = usualBytesOut
            self.applications = applications
            self.destinations = destinations
            self.sendingDestinationCount = sendingDestinationCount
            self.pairs = pairs
        }
    }

    public init(
        kind: OutboundAnomalyKind, windowStart: Date, windowLength: TimeInterval = 900,
        bytesOut: UInt64, applicationCount: Int, destinationCount: Int,
        breakdown: Breakdown?
    ) {
        self.kind = kind
        self.windowStart = windowStart
        self.windowLength = windowLength
        self.bytesOut = bytesOut
        self.applicationCount = applicationCount
        self.destinationCount = destinationCount
        self.breakdown = breakdown
    }

    /// Whether what the detector called spread was mostly one to three large
    /// transfers. Two uploads of the same size at once are enough for that,
    /// because it counts every application that sent anything at all.
    ///
    /// Worked out from what was kept, never stored, so it holds for earlier
    /// records too. The Windows Agent has the same rule.
    public var isFewLargeTransfers: Bool {
        guard kind == .distributedTransfer, bytesOut > 0, let pairs = breakdown?.pairs else { return false }
        let sent = Dictionary(grouping: pairs) {
            [$0.application.lowercased(), $0.destination.lowercased()]
        }.values.map { $0.reduce(0.0) { $0 + Double($1.bytesOut) } }
        let total = Double(bytesOut)
        let large = sent.filter { $0 * 10 >= total }
        return (1...3).contains(large.count) && large.reduce(0, +) * 10 >= total * 8
    }

    /// Traffic truly spread over many destinations is always told.
    public var canBeMuted: Bool { kind == .largeTransfer || isFewLargeTransfers }
}
