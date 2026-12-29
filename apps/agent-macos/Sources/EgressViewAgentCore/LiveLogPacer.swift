import Foundation

/// How often the connection log may re-read the store while following traffic.
///
/// Connections arrive in bursts -- a page load is dozens of flows inside a
/// second -- and the log must not read once per arrival. It must also not
/// simply read faster: the screen that replaced itself on a short timer is
/// the thing P3-106 turned into an outage on Windows, where frequent polling
/// of an expensive answer took the IPC listener down with it.
///
/// So arrivals are collapsed into at most one read per interval. The decision
/// lives here, apart from the window, because the alternative is a pair of
/// mutable variables inside a view model where the only way to ask whether
/// they are right is to watch a screen and count.
public struct LiveLogPacer {
    /// One second, the pace of the live screen.
    ///
    /// Connections arrive less often, every `drainInterval`, so this adds no
    /// reads while following; it only keeps resuming a paused log from waiting
    /// for that long. It is not set by what reading costs -- measured
    /// 2026-09-12, a 500-row page with its country lookup is 0.72 ms against a
    /// 20,000-row store, which is not what should decide this.
    public static let defaultInterval: TimeInterval = FullMonitoringXPC.pollInterval

    /// How often to read again something that took `seconds` to read.
    ///
    /// `usual`, unless that would keep a core busy for more than 2.5% of the
    /// time. Measured 2026-12-29 on a copy of one Mac's store (1.6 million
    /// rows, release build), a filtered log takes from 1 ms to 0.7 s: an
    /// application that is hardly there 32 ms over thirty days, a destination
    /// 0.26 s, a country 0.7 s. No fixed interval suits all of them.
    public static func interval(usual: TimeInterval, afterReadTaking seconds: TimeInterval) -> TimeInterval {
        [usual, 10].first { $0 >= usual && seconds <= $0 * 0.025 } ?? max(usual, 30)
    }

    private let interval: TimeInterval
    private var isScheduled = false
    private var lastRefreshAt: Date

    public init(
        interval: TimeInterval = LiveLogPacer.defaultInterval,
        lastRefreshAt: Date = .distantPast
    ) {
        self.interval = max(0, interval)
        self.lastRefreshAt = lastRefreshAt
    }

    /// How long to wait before reading, or `nil` when a read is already
    /// pending.
    ///
    /// `nil` is the answer for every arrival in a burst after the first. A
    /// hundred connections in one second are one read, not a hundred queued
    /// ones.
    public mutating func schedule(now: Date = Date()) -> TimeInterval? {
        guard !isScheduled else { return nil }
        isScheduled = true
        return max(0, interval - now.timeIntervalSince(lastRefreshAt))
    }

    /// The scheduled read happened.
    public mutating func refreshed(at moment: Date = Date()) {
        isScheduled = false
        lastRefreshAt = moment
    }

    /// The same rows were read for another reason: a timer, a button, a changed
    /// period. The next read counts from here; a pending one stays pending.
    public mutating func readElsewhere(at moment: Date = Date()) {
        lastRefreshAt = max(lastRefreshAt, moment)
    }

    /// Whether a timer should read now. Not while a read is already coming,
    /// and not sooner than arrivals would be allowed to.
    ///
    /// A second early counts as due, so that a timer landing just short of the
    /// interval does not wait for its next tick.
    public func isTimerReadDue(now: Date = Date()) -> Bool {
        !isScheduled && now.timeIntervalSince(lastRefreshAt) >= interval - 1
    }

    /// The scheduled read was abandoned -- the tab changed, the window closed,
    /// or the reader paused it.
    ///
    /// Without this the pacer would believe a read is forever pending and
    /// never schedule another, which is how a live screen quietly stops being
    /// live.
    public mutating func cancelled() {
        isScheduled = false
    }
}
