import Foundation

@objc public protocol FullMonitoringXPCProtocol {
    func drainObservations(withReply reply: @escaping (Data) -> Void)
    /// Hands over the batch in flight, or a new one, and releases the batch
    /// the app says it has stored. The reply carries the batch's number, to be
    /// acknowledged on the next request (P3-181). Host and Extension of one
    /// build are the only pair that can connect, because the service name
    /// carries the build number; the method without acknowledgement stays for
    /// anything that still calls it.
    @objc optional func drainObservations(
        acknowledging acknowledgement: Int64,
        withReply reply: @escaping (Int64, Data) -> Void
    )
    /// Optional so a new Host can keep collecting from the previous extension
    /// while macOS is still completing an update.
    @objc optional func readQUICFeasibilityDiagnostics(withReply reply: @escaping (Data) -> Void)
    /// Summaries of LAN senders probing this Mac, for windows that have ended
    /// (P3-191). Each is handed over once. Optional, so a Host can talk to an
    /// extension built before it.
    @objc optional func drainInboundProbes(withReply reply: @escaping (Data) -> Void)
    /// Connection requests from the internet in the last hour (P3-225). Empty
    /// while the packet filter is not running.
    @objc optional func readInternetArrivals(withReply reply: @escaping (Data) -> Void)
    /// What each application sent and received since the last call. Empty
    /// while headers are not being counted.
    @objc optional func drainAppTraffic(withReply reply: @escaping (Data) -> Void)
    /// Aggregate capture counts for diagnosing missing short-lived flows.
    @objc optional func readFlowCaptureDiagnostics(withReply reply: @escaping (Data) -> Void)
    /// Synchronizes the explicit user opt-in without relying on preferences
    /// containers, which are not shared between a user app and a system daemon.
    @objc optional func setReadsServerName(_ enabled: Bool, withReply reply: @escaping () -> Void)
}

public enum FullMonitoringXPC {
    /// How often the app talks to the Extension. The chart above the log is
    /// live at this pace.
    public static let pollInterval: TimeInterval = 1

    /// How often the app collects, and stores, the connections the Extension
    /// has gathered. The connection log cannot show one sooner than this.
    /// Longer than a poll so that fewer commits rewrite the same database
    /// pages -- see `ObservationDrainSchedule` (P3-211).
    public static let drainInterval: TimeInterval = 5

    // NetworkExtension requires this name to begin with an App Group
    // entitlement. The build suffix is also required: launchd retains the old
    // provider's endpoint while a System Extension update is being completed,
    // so reusing one fixed name can leave the new provider unable to register
    // until macOS restarts.
    public static let machServiceName: String = {
        guard let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
              !build.isEmpty, build.allSatisfy(\.isNumber) else {
            preconditionFailure("The Agent bundle needs a numeric CFBundleVersion for XPC")
        }
        return machServiceName(forBuild: build)
    }()

    public static func machServiceName(forBuild build: String) -> String {
        "group.com.egressview.agent.xpc.\(build)"
    }
    public static let hostBundleIdentifier = "com.egressview.agent.macos"

    public static func encoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }

    public static func decoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }
}
