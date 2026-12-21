import Foundation

/// Which polls of the Extension also ask for its connections.
///
/// The app talks to the Extension every second, for the live chart above the
/// log. Storing connections that often rewrote the same few database pages on
/// every commit: of 291 pages written in 46 commits on one Mac, 61 were
/// different ones (2026-12-22, P3-211). Asking every few seconds instead puts
/// the same connections into fewer commits. They wait in the Extension, which
/// keeps each batch until the app says it is stored, and not in this app,
/// where quitting would lose them.
public struct ObservationDrainSchedule: Sendable {
    private let pollsPerDrain: Int
    private var pollsUntilDrain = 0

    public init(
        pollInterval: TimeInterval = FullMonitoringXPC.pollInterval,
        drainInterval: TimeInterval = FullMonitoringXPC.drainInterval
    ) {
        pollsPerDrain = max(1, Int((drainInterval / max(pollInterval, 0.001)).rounded()))
    }

    /// Call once per poll. True when this one should ask for connections.
    ///
    /// Until the first connections have come through, every poll asks, so
    /// that starting and reconnecting are shown as working without a wait.
    public mutating func poll(hasReceivedObservations: Bool) -> Bool {
        guard hasReceivedObservations, pollsUntilDrain > 0 else {
            pollsUntilDrain = pollsPerDrain - 1
            return true
        }
        pollsUntilDrain -= 1
        return false
    }
}
