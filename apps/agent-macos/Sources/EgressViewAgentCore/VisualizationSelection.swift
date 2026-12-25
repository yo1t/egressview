import Foundation

/// How wide a window the charts are showing.
public enum TimeScale: String, Equatable, Sendable, CaseIterable {
    case hour
    case sixHours
    case day
    case week
    case month

    public var duration: TimeInterval {
        switch self {
        case .hour: return 3_600
        case .sixHours: return 6 * 3_600
        case .day: return 86_400
        case .week: return 7 * 86_400
        case .month: return 30 * 86_400
        }
    }

    /// How often the network tab re-reads while traffic is arriving and the
    /// tab is in front.
    ///
    /// Measured 2026-09-18 against a copy of one Mac's store (596,535
    /// observations, 223,545 folded hours, 186 MB), page cache warm:
    ///
    /// | period | one refresh |
    /// |---|---|
    /// | hour | **4.3 ms** |
    /// | day | **25.9 ms** |
    /// | week | **151.7 ms** |
    ///
    /// A single interval therefore cannot be right for all of them: one second
    /// on a week is 15% of a core, held for as long as someone leaves the tab
    /// open, and the answer barely moves -- a week's totals do not visibly
    /// change in a second. One second on an hour is 0.4%, and that is the view
    /// where "what is happening right now" is the question.
    ///
    /// So the pace follows the period. Every case stays under about 1% of a
    /// core.
    public var liveFollowInterval: TimeInterval {
        switch self {
        case .hour: return 1
        case .sixHours, .day: return 3
        case .week, .month: return 5
        }
    }

    /// How often the network tab re-reads, by arrivals or by its timer.
    ///
    /// The same pace as above except for the month. Measured 2026-12-25 on a
    /// copy of one Mac's store (511 MB): a month's refresh is 1.3 s of CPU
    /// without the threat matching, which is cached for five minutes. Every
    /// five seconds that is a quarter of a core for as long as the tab is in
    /// front, to redraw thirty days that look the same half a minute later.
    ///
    /// Apart from `liveFollowInterval` because the log filtered to one app
    /// uses that, and is cheap enough to follow a month closely.
    public var networkFollowInterval: TimeInterval {
        self == .month ? 30 : liveFollowInterval
    }

    public var retentionDaysRequired: Int {
        switch self {
        case .hour, .sixHours, .day: return 1
        case .week: return 7
        case .month: return 30
        }
    }
}

/// The period and metric that the sankey, the globe map and the timeline all
/// read from.
///
/// One place holds it on purpose. Three charts each keeping their own period
/// will drift apart, and the moment they do, "which app caused that spike, and
/// where was it going" stops being answerable — the user would have to select
/// the same window three times, so they simply will not.
public struct VisualizationSelection: Equatable, Sendable {
    /// Enough points to show a shape, few enough that a month costs the same
    /// as an hour to draw.
    public static let bucketCount = 60

    public let scale: TimeScale
    public let metric: TrafficMetric
    /// End of the window. Held explicitly so a selection stays put while the
    /// user compares charts, instead of sliding with the clock.
    public let end: Date

    public init(scale: TimeScale = .day, metric: TrafficMetric = .sessions, end: Date = Date()) {
        self.scale = scale
        self.metric = metric
        self.end = end
    }

    public var start: Date { end.addingTimeInterval(-scale.duration) }
    public var bucketDuration: TimeInterval { scale.duration / Double(Self.bucketCount) }

    /// The scales that the stored history can actually cover.
    ///
    /// Offering a month to someone keeping one day of history would draw
    /// twenty-nine empty buckets and call it their traffic.
    public static func availableScales(retention: ObservationRetention) -> [TimeScale] {
        TimeScale.allCases.filter { $0.retentionDaysRequired <= retention.retentionDays }
    }

    /// The metrics worth offering.
    ///
    /// Byte counts arrive only when a flow closes, so a history with none
    /// measured yet must not offer a view that would be blank in every bucket.
    public static func availableMetrics(hasMeasuredBytes: Bool) -> [TrafficMetric] {
        hasMeasuredBytes ? TrafficMetric.allCases : [.sessions]
    }

    /// Keeps the selection inside what the history can answer. Both values are
    /// corrected together so the charts never show a scale the data cannot
    /// fill, nor a metric it cannot measure.
    public func clamped(
        retention: ObservationRetention,
        hasMeasuredBytes: Bool
    ) -> VisualizationSelection {
        let scales = Self.availableScales(retention: retention)
        let metrics = Self.availableMetrics(hasMeasuredBytes: hasMeasuredBytes)
        return VisualizationSelection(
            scale: scales.contains(scale) ? scale : (scales.last ?? .hour),
            metric: metrics.contains(metric) ? metric : .sessions,
            end: end
        )
    }

    /// Narrows to a range the user dragged out on the timeline, keeping the
    /// metric. The charts follow the selection; the selection does not reset
    /// what the user was looking at.
    public func selecting(from: Date, to: Date) -> VisualizationSelection {
        let span = max(60, to.timeIntervalSince(from))
        let scale = TimeScale.allCases.min {
            abs($0.duration - span) < abs($1.duration - span)
        } ?? scale
        return VisualizationSelection(scale: scale, metric: metric, end: to)
    }
}
