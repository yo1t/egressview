import Foundation

/// How many TCP connection requests reached this Mac from the internet in the
/// last hour (P3-225). Counts and port numbers, and no sender's address.
///
/// A request that arrived is a fact whatever kind of address this Mac has. It
/// does not say that anything answered.
public struct InternetArrivals: Codable, Equatable, Sendable {
    public struct Port: Codable, Equatable, Sendable {
        public let port: UInt16
        public let requests: Int

        public init(port: UInt16, requests: Int) {
            self.port = port
            self.requests = requests
        }
    }

    public let requests: Int
    public let sources: Int
    /// More came than is kept, so both numbers are the least there were.
    public let isAtLeast: Bool
    /// Every decoy port that was tried, then the other ports tried most.
    public let decoyPorts: [Port]
    public let otherPorts: [Port]
    public let lastAt: Date?
    /// This Mac's address the newest request was sent to. Tells a request on
    /// the present network from one on the network before it.
    public let lastLocalAddress: String?

    public init(
        requests: Int, sources: Int, isAtLeast: Bool = false, decoyPorts: [Port] = [], otherPorts: [Port] = [],
        lastAt: Date? = nil, lastLocalAddress: String? = nil
    ) {
        self.requests = requests
        self.sources = sources
        self.isAtLeast = isAtLeast
        self.decoyPorts = decoyPorts
        self.otherPorts = otherPorts
        self.lastAt = lastAt
        self.lastLocalAddress = lastLocalAddress
    }

    public var decoyRequests: Int { decoyPorts.reduce(0) { $0 + $1.requests } }
}

/// Keeps the last hour of requests from the internet, in memory only.
///
/// TCP only: a UDP datagram from the internet cannot be told from an answer to
/// one this Mac sent. A Mac directly on the internet is tried without pause by
/// whoever scans it, so everything here has a limit.
public struct InternetArrivalCounter: Sendable {
    static let bucketSeconds = 120
    static let keptBuckets = 30
    static let maxRequestsPerBucket = 4096
    static let maxSourcesPerBucket = 1024
    static let shownOtherPorts = 5

    fileprivate struct Bucket {
        /// A request nobody answers is sent again several times; by sender and
        /// both ports it is the same one.
        var seen = Set<Int>()
        var sources = Set<String>()
        var ports: [UInt16: Int] = [:]
        var isFull = false
    }

    private var buckets: [Int: Bucket] = [:]
    private var last: (at: Date, localAddress: String)?

    public init() {}

    /// Whether the sender is on the internet, as seen from this Mac.
    ///
    /// Devices in one home talk to each other from public IPv6 addresses, so
    /// an address that shares this Mac's /56 is taken for the same site: that
    /// is the most a home line is usually given.
    public static func isFromInternet(_ source: String, to local: String) -> Bool {
        guard source != local, !NonPublicAddress.isNonPublic(source) else { return false }
        let from = source.split(separator: "%", maxSplits: 1).first.map(String.init) ?? source
        if NonPublicAddress.ipv4ToUInt32(from) != nil { return true }
        guard let hex = NonPublicAddress.ipv6ToHex(from) else { return false }
        let own = local.split(separator: "%", maxSplits: 1).first.map(String.init) ?? local
        guard let ownHex = NonPublicAddress.ipv6ToHex(own) else { return true }
        return !NonPublicAddress.sharesPrefix(hex, ownHex, bits: 56)
    }

    /// Takes what `InboundProbeCounter.counts` let through.
    public mutating func record(
        networkProtocol: InternetProtocol, sourceAddress: String, sourcePort: UInt16,
        destinationAddress: String, destinationPort: UInt16, at time: Date
    ) {
        guard networkProtocol == .tcp, !InboundProbeCounter.isMulticastOrBroadcast(destinationAddress),
              Self.isFromInternet(sourceAddress, to: destinationAddress) else { return }
        let number = Int(time.timeIntervalSince1970) / Self.bucketSeconds
        if buckets[number] == nil { forget(before: number - Self.keptBuckets + 1) }
        var hasher = Hasher()
        hasher.combine(sourceAddress)
        hasher.combine(sourcePort)
        hasher.combine(destinationPort)
        let request = hasher.finalize()
        guard buckets[number]?.seen.contains(request) != true,
              buckets[number - 1]?.seen.contains(request) != true else { return }
        last = (time, destinationAddress)
        // In place: a copy of the sets for every packet would be the cost here.
        buckets[number, default: Bucket()].add(request, from: sourceAddress, to: destinationPort)
    }

    /// The hour up to `now`.
    public mutating func lastHour(now: Date) -> InternetArrivals {
        forget(before: Int(now.timeIntervalSince1970) / Self.bucketSeconds - Self.keptBuckets + 1)
        var sources = Set<String>()
        var ports: [UInt16: Int] = [:]
        for bucket in buckets.values {
            sources.formUnion(bucket.sources)
            ports.merge(bucket.ports, uniquingKeysWith: +)
        }
        let ranked = ports.map { InternetArrivals.Port(port: $0.key, requests: $0.value) }
            .sorted { ($1.requests, $0.port) < ($0.requests, $1.port) }
        let isDecoy = { (entry: InternetArrivals.Port) in InboundProbeCounter.decoyPorts.contains(entry.port) }
        return InternetArrivals(
            requests: ports.values.reduce(0, +), sources: sources.count,
            isAtLeast: buckets.values.contains(where: \.isFull),
            decoyPorts: ranked.filter(isDecoy),
            otherPorts: Array(ranked.filter { !isDecoy($0) }.prefix(Self.shownOtherPorts)),
            lastAt: buckets.isEmpty ? nil : last?.at, lastLocalAddress: buckets.isEmpty ? nil : last?.localAddress
        )
    }

    private mutating func forget(before number: Int) {
        buckets = buckets.filter { $0.key >= number }
    }
}

private extension InternetArrivalCounter.Bucket {
    mutating func add(_ request: Int, from source: String, to port: UInt16) {
        guard seen.count < InternetArrivalCounter.maxRequestsPerBucket else {
            isFull = true
            return
        }
        seen.insert(request)
        ports[port, default: 0] += 1
        if sources.count < InternetArrivalCounter.maxSourcesPerBucket || sources.contains(source) {
            sources.insert(source)
        } else {
            isFull = true
        }
    }
}

/// What this Mac's own addresses say about its place on the internet.
public enum InternetReach {
    public struct LocalAddress: Equatable, Sendable {
        public let interface: String
        public let address: String

        public init(interface: String, address: String) {
            self.interface = interface
            self.address = address
        }
    }

    /// Whether a network interface carries a public IPv4 address itself.
    ///
    /// Not for IPv6: behind a home router every device has a public one. Not
    /// for a VPN's virtual interface (utun, ipsec), whose address belongs to
    /// the far end.
    public static func isDirect(_ addresses: [LocalAddress]) -> Bool {
        addresses.contains {
            $0.interface.hasPrefix("en") && NonPublicAddress.ipv4ToUInt32($0.address) != nil
                && !NonPublicAddress.isNonPublic($0.address)
        }
    }

    /// The network an address of this Mac is on, for telling the person once
    /// on each. Nil for what is not an address.
    public static func network(of address: String) -> String? {
        let bare = address.split(separator: "%", maxSplits: 1).first.map(String.init) ?? address
        if NonPublicAddress.ipv4ToUInt32(bare) != nil {
            return bare.split(separator: ".").prefix(3).joined(separator: ".")
        }
        return NonPublicAddress.ipv6ToHex(bare).map { String($0.prefix(16)) }
    }

    /// The addresses of the interfaces that are up, loopback left out.
    public static func localAddresses() -> [LocalAddress] {
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0 else { return [] }
        defer { freeifaddrs(first) }
        return sequence(first: first, next: { $0?.pointee.ifa_next }).compactMap { entry in
            guard let entry = entry?.pointee, let address = entry.ifa_addr,
                  Int32(entry.ifa_flags) & (IFF_UP | IFF_RUNNING) == IFF_UP | IFF_RUNNING,
                  Int32(entry.ifa_flags) & IFF_LOOPBACK == 0,
                  [AF_INET, AF_INET6].contains(Int32(address.pointee.sa_family)) else { return nil }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count),
                              nil, 0, NI_NUMERICHOST) == 0 else { return nil }
            let text = String(decoding: host.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self)
            return LocalAddress(interface: String(cString: entry.ifa_name), address: text)
        }
    }
}

/// The networks the person was already told about.
public struct InternetArrivalNotices: Codable, Equatable, Sendable {
    static let capacity = 50
    /// Newest last.
    private var told: [String] = []

    public init() {}

    /// The network to tell about now. A request to an address this Mac no
    /// longer has came on the network before this one, and is not news here.
    public func due(_ arrivals: InternetArrivals?, current: [InternetReach.LocalAddress]) -> String? {
        guard let arrivals, arrivals.requests > 0, let local = arrivals.lastLocalAddress,
              let network = InternetReach.network(of: local), !told.contains(network),
              current.contains(where: { InternetReach.network(of: $0.address) == network }) else { return nil }
        return network
    }

    public mutating func settle(_ network: String) {
        told = Array((told.filter { $0 != network } + [network]).suffix(Self.capacity))
    }
}
