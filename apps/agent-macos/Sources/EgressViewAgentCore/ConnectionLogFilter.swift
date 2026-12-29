import Foundation

/// Which rows of the connection log to show.
///
/// One value per column, because the questions asked of this table are
/// per-column ones: what did Safari do, what went to Ireland, what is still
/// open. A single search box cannot express "UDP to port 443" at all.
public struct ConnectionLogFilter: Equatable, Hashable, Sendable {
    /// Whether a row's data volume was ever measured.
    public enum Volume: String, CaseIterable, Hashable, Sendable {
        case any
        case measured
        case unmeasured
    }

    public var application = "" {
        didSet { if application != chosenApplication { chosenApplication = nil } }
    }
    /// The application picked in the chart above the log, as long as the
    /// filter is still the one that put there. Typing the same name is not
    /// picking it: only a picked one keeps its row in the chart.
    public private(set) var chosenApplication: String?
    public var destination = ""
    /// ISO country code, or "LAN", "loopback" or "CGNAT" (P3-174), or nil for
    /// every country. isUnplacedCountryOnly is distinct: it means "rows with
    /// neither a country nor one of those networks".
    public var country: String?
    public var isUnplacedCountryOnly = false
    public var networkProtocol: InternetProtocol?
    public var port = ""
    public var collector: CollectorKind?
    public var volume: Volume = .any

    public init() {}

    /// Picks an application in the chart, or lets go of the one picked.
    public mutating func choose(_ name: String) {
        let next = chosenApplication == name ? nil : name
        chosenApplication = next
        application = next ?? ""
    }

    /// Whether a row of this process passes the application filter. A process
    /// macOS did not name goes by its number, as the log shows it.
    ///
    /// A picked application is that one only: picking "codex" must not list
    /// "codex-helper" too. Typed text is looked for anywhere in the name.
    public func matchesApplication(processName: String, processID: Int32) -> Bool {
        if application.isEmpty { return true }
        let name = processName.isEmpty ? "PID \(processID)" : processName
        return chosenApplication.map { $0 == name } ?? name.localizedCaseInsensitiveContains(application)
    }

    public var isActive: Bool {
        self != ConnectionLogFilter()
    }

    /// What the destination column shows for one end of a connection.
    public static func destinationText(
        hostname: String?, address: String, grouping: DestinationGrouping
    ) -> String {
        if grouping == .name, let hostname, !hostname.isEmpty { return hostname }
        return address.contains(":") ? "[\(address)]" : address
    }

    public func matchesDestination(_ text: String) -> Bool {
        destination.isEmpty || text.localizedCaseInsensitiveContains(destination)
    }

    /// `key` is what the country column goes by: the network's name for an
    /// address with none, then the country, then nothing.
    public func matchesCountry(_ key: String?) -> Bool {
        if isUnplacedCountryOnly { return key == nil }
        return country == nil || key == country
    }

    /// Whether matching needs the country of a destination looked up.
    var asksForCountry: Bool { country != nil || isUnplacedCountryOnly }

    /// `destinationText` is what the row actually shows, so filtering matches
    /// what the user can see. Typing a hostname must not fail because the row
    /// is stored by address.
    public func matches(
        _ observation: ConnectionObservation,
        destinationText: String,
        countryCode: String?
    ) -> Bool {
        guard matchesApplication(processName: observation.processName, processID: observation.processID)
        else { return false }
        guard matchesDestination(destinationText), matchesCountry(countryCode) else { return false }
        if let networkProtocol, observation.networkProtocol != networkProtocol {
            return false
        }
        if !port.isEmpty, !String(observation.remotePort).hasPrefix(port) {
            return false
        }
        if let collector, observation.collector != collector {
            return false
        }
        switch volume {
        case .any:
            break
        case .measured:
            if observation.bytesIn == nil && observation.bytesOut == nil { return false }
        case .unmeasured:
            if observation.bytesIn != nil || observation.bytesOut != nil { return false }
        }
        return true
    }
}
