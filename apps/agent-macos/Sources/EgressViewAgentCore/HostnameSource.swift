import Foundation

/// How a connection's destination name was learned (P3-227).
///
/// Kept in this Mac's history and shown there. Never sent to the Hub and not in
/// an exported CSV file, which is what the Windows agent does with its own.
public enum HostnameSource: String, Codable, Sendable, CaseIterable {
    /// macOS gave it: the application asked the system to connect to a name.
    case system
    /// Read from the connection's first message, where the application said it.
    case connection
    /// There is a name, and nothing says how it was learned. Rows written
    /// before this was kept. Never stored: the column is empty instead.
    case unknown

    /// A kind this build does not know is `unknown`, so one word from a newer
    /// version cannot make a whole batch or queue unreadable.
    public init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}
