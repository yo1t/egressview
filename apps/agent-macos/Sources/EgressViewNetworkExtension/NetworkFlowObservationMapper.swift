import CLibProcBridge
import EgressViewAgentCore
import Foundation
import NetworkExtension

public struct SocketFlowMetadata: Equatable, Sendable {
    public let networkProtocol: InternetProtocol
    public let localAddress: String
    public let localPort: UInt16
    public let remoteAddress: String
    public let remotePort: UInt16
    public let processID: Int32
    public let processName: String
    public let bundleID: String?
    /// Non-nil only for flows created through Network.framework or
    /// NSURLSession. A BSD-socket flow simply has no name to report, and it is
    /// left absent rather than guessed at.
    public let remoteHostname: String?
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
        remoteHostname: String? = nil,
        remoteHostnameSource: HostnameSource? = nil
    ) {
        self.networkProtocol = networkProtocol
        self.localAddress = localAddress
        self.localPort = localPort
        self.remoteAddress = remoteAddress
        self.remotePort = remotePort
        self.processID = processID
        self.processName = processName
        self.bundleID = bundleID
        self.remoteHostname = remoteHostname
        self.remoteHostnameSource = remoteHostnameSource
    }

    /// Whether the system had chosen this flow's local address and port when
    /// the metadata was read.
    ///
    /// Read when a flow is created, an outbound TCP flow has neither yet: on
    /// one Mac on 2026-09-27, 93% of TCP flows were recorded from 0.0.0.0:0
    /// and never corrected. The Hub matches an agent's flow to the router's by
    /// the address it left from, so those flows could not be matched, and
    /// several connections opened at once could not be told apart (P3-174
    /// follow-up).
    public var hasLocalEndpoint: Bool {
        localPort != 0 && !ConnectionObservation.unspecifiedAddresses.contains(localAddress)
    }

    /// This metadata with another reading's local address and port.
    public func withLocalEndpoint(of other: SocketFlowMetadata) -> SocketFlowMetadata {
        SocketFlowMetadata(
            networkProtocol: networkProtocol, localAddress: other.localAddress, localPort: other.localPort,
            remoteAddress: remoteAddress, remotePort: remotePort, processID: processID,
            processName: processName, bundleID: bundleID, remoteHostname: remoteHostname,
            remoteHostnameSource: remoteHostnameSource
        )
    }

    /// This metadata with another reading's application.
    func withApplication(of other: SocketFlowMetadata) -> SocketFlowMetadata {
        SocketFlowMetadata(
            networkProtocol: networkProtocol, localAddress: localAddress, localPort: localPort,
            remoteAddress: remoteAddress, remotePort: remotePort, processID: other.processID,
            processName: other.processName, bundleID: other.bundleID, remoteHostname: remoteHostname,
            remoteHostnameSource: remoteHostnameSource
        )
    }
}

public struct NetworkFlowObservationMapper: Sendable {
    public init() {}

    public func map(
        _ metadata: SocketFlowMetadata,
        observedAt: Date = Date(),
        flowID: UUID? = nil
    ) -> ConnectionObservation {
        ConnectionObservation(
            networkProtocol: metadata.networkProtocol,
            localAddress: metadata.localAddress,
            localPort: metadata.localPort,
            remoteAddress: metadata.remoteAddress,
            remotePort: metadata.remotePort,
            processID: metadata.processID,
            processName: metadata.processName,
            bundleID: metadata.bundleID,
            firstObservedAt: observedAt,
            lastObservedAt: observedAt,
            bytesIn: nil,
            bytesOut: nil,
            collector: .networkExtension,
            confidence: .exact,
            remoteHostname: metadata.remoteHostname,
            remoteHostnameSource: metadata.remoteHostnameSource,
            flowID: flowID
        )
    }
}

public struct NetworkExtensionFlowAdapter {
    public init() {}

    public func metadata(from flow: NEFilterSocketFlow) -> SocketFlowMetadata? {
        guard case let .success(metadata) = metadataResult(from: flow) else { return nil }
        return metadata
    }

    public enum MetadataResult {
        case success(SocketFlowMetadata)
        case nonOutbound
        case unsupportedProtocol
        case missingLocalEndpoint
        case missingRemoteEndpoint
    }

    public func metadataResult(from flow: NEFilterSocketFlow) -> MetadataResult {
        guard flow.direction == .outbound else { return .nonOutbound }
        guard let networkProtocol = InternetProtocol(socketProtocol: flow.socketProtocol) else {
            return .unsupportedProtocol
        }
        guard let local = endpointParts(flow.localEndpoint) else { return .missingLocalEndpoint }
        guard let remote = endpointParts(flow.remoteEndpoint) else { return .missingRemoteEndpoint }

        let processID = processID(from: flow.sourceProcessAuditToken ?? flow.sourceAppAuditToken)
        return .success(SocketFlowMetadata(
            networkProtocol: networkProtocol,
            localAddress: local.address,
            localPort: local.port,
            remoteAddress: remote.address,
            remotePort: remote.port,
            processID: processID,
            processName: processName(for: processID, remotePort: remote.port),
            remoteHostname: normalizedHostname(flow.remoteHostname),
            remoteHostnameSource: .system
        ))
    }

    /// The same metadata for an outbound flow whose local endpoint the system
    /// never chose, with the local side written as unspecified (0.0.0.0:0 or
    /// [::]:0) -- for a closing report only.
    ///
    /// A connection attempt that fails at once (nothing listening, no route)
    /// ends before it is given a local port, and its close used to be dropped
    /// as "source not known". On 2026-10-15, 18 of 40 such attempts to LAN
    /// addresses left no record at all, so a program probing the LAN was
    /// counted at half its size (P3-191). Destination, port and program are
    /// known; only the local side is not, and it is recorded as not known.
    public func metadataWithoutLocalEndpoint(from flow: NEFilterSocketFlow) -> SocketFlowMetadata? {
        guard flow.direction == .outbound,
              let networkProtocol = InternetProtocol(socketProtocol: flow.socketProtocol),
              endpointParts(flow.localEndpoint) == nil,
              let remote = endpointParts(flow.remoteEndpoint)
        else { return nil }
        let processID = processID(from: flow.sourceProcessAuditToken ?? flow.sourceAppAuditToken)
        return SocketFlowMetadata(
            networkProtocol: networkProtocol,
            localAddress: Self.unspecifiedAddress(like: remote.address),
            localPort: 0,
            remoteAddress: remote.address,
            remotePort: remote.port,
            processID: processID,
            processName: processName(for: processID, remotePort: remote.port),
            remoteHostname: normalizedHostname(flow.remoteHostname),
            remoteHostnameSource: .system
        )
    }

    /// The unspecified address of the same family as `address`.
    static func unspecifiedAddress(like address: String) -> String {
        address.contains(":") ? "::" : "0.0.0.0"
    }

    /// Keeps only a plain host name. An empty or oversized value is dropped
    /// rather than stored: a name nobody can read is not better than the IP
    /// address the screen already shows.
    func normalizedHostnameForTesting(_ value: String?) -> String? {
        normalizedHostname(value)
    }

    private func normalizedHostname(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty, trimmed.count <= 253,
              !trimmed.contains(where: { $0.isWhitespace || $0.isNewline })
        else {
            return nil
        }
        return trimmed
    }

    private func endpointParts(_ endpoint: NWEndpoint?) -> (address: String, port: UInt16)? {
        guard let host = endpoint as? NWHostEndpoint,
              let port = UInt16(host.port)
        else {
            return nil
        }
        return (host.hostname, port)
    }

    private func processID(from data: Data?) -> Int32 {
        guard let data else { return 0 }
        return data.withUnsafeBytes { buffer in
            egv_audit_token_pid(buffer.bindMemory(to: UInt8.self).baseAddress, buffer.count)
        }
    }

    /// What a flow that came without an owner is recorded as.
    ///
    /// macOS mounts file shares from inside the kernel, which is process 0,
    /// and for process 0 it fills in no audit token (`content_filter.c` in
    /// Apple's published xnu source). One Mac's Time Machine backups, over
    /// 100 GB a day, were therefore listed as "unknown" above every app; all
    /// 188 such flows in two weeks went to port 445 (2026-12-20).
    ///
    /// The token is just as empty when the owner could not be looked up, so
    /// an empty one does not prove it was the kernel. Only the ports of the
    /// file sharing the kernel does itself get a name, and everything else
    /// stays "unknown" rather than looking like a part of macOS.
    static func nameWithoutOwner(remotePort: UInt16) -> String {
        kernelFileSharingPorts.contains(remotePort) ? "macOS (file sharing)" : "unknown"
    }

    /// SMB, SMB over NetBIOS, and NFS.
    private static let kernelFileSharingPorts: Set<UInt16> = [445, 139, 2049]

    private func processName(for processID: Int32, remotePort: UInt16) -> String {
        guard processID > 0 else { return Self.nameWithoutOwner(remotePort: remotePort) }
        var output = [CChar](repeating: 0, count: Int(EGV_PROCESS_NAME_LENGTH))
        let length = egv_process_name(processID, &output, Int32(output.count))
        return length > 0 ? String(cString: output) : "pid-\(processID)"
    }
}

private extension InternetProtocol {
    init?(socketProtocol: Int32) {
        switch socketProtocol {
        case IPPROTO_TCP:
            self = .tcp
        case IPPROTO_UDP:
            self = .udp
        default:
            return nil
        }
    }
}
