import EgressViewAgentUI
import AppKit
import EgressViewAgentCore
import SwiftUI

// The state behind the observation window: what period is selected, what has
// been loaded for it, and what is still being loaded.

struct AgentPeriodSummary: Equatable {
    var sessionCount = 0
    var applicationCount = 0
    var destinationCount = 0
    var bytesIn: UInt64 = 0
    var bytesOut: UInt64 = 0
    var observationsWithoutBytes = 0
    var outboundAnomalyCount = 0
    /// The newest few, with what was kept about each, for the tile's popover.
    var outboundAnomalies: [OutboundAnomalyRecord] = []
    /// How many of this period's destinations arrived with a name (P3-162).
    var destinationNames = DestinationNameCoverage.empty
    /// What this Mac usually sends, over all it has learned rather than this
    /// period (P3-192 phase 1). Nil when it could not be read.
    var outboundBaseline: OutboundBaselineSummary?
    /// The period these numbers are for, so a tile counting something kept
    /// elsewhere (the honeypot attempts) counts the same period.
    var periodStart = Date.distantPast
    var periodEnd = Date.distantPast
}

/// What one line of the connection log stands for (P3-107 stage 3).
enum AgentLogView: String, CaseIterable, Identifiable {
    /// One connection: first seen to end, with what it carried.
    case connections
    /// One thing that happened: a connection opened, or one ended.
    case events

    var id: String { rawValue }

    var title: String {
        switch self {
        case .connections: return L("Per connection")
        case .events: return L("Opens and ends")
        }
    }
}

struct AgentObservationRow: Identifiable {
    let id: String
    let observation: ConnectionObservation
    /// Set when the row is one event rather than one connection.
    var event: ConnectionLogEvent? = nil
    let countryCode: String?
    /// LAN, loopback or CGNAT for those destinations (P3-174). Held, like
    /// destinationText, so the column, its menu and its filter agree.
    let networkName: String?
    /// What the destination column shows. Held rather than recomputed so that
    /// sorting, filtering and display can never disagree about it.
    let destinationText: String

    /// When this flow was first seen, and when it was last seen.
    ///
    /// Both, because the row is an aggregate that keeps being updated while
    /// the traffic continues. With one time column the log could not say
    /// whether a row was a moment or an hour (P3-107).
    ///
    /// Neither is when the connection opened or closed. The agent samples the
    /// socket table rather than watching connections start and end, so these
    /// are the first and last samples that found this flow.
    var firstObservedAt: Date { observation.firstObservedAt }
    var lastObservedAt: Date { observation.lastObservedAt }
    /// When the event happened. For a connection row, its last observation.
    var eventAt: Date { event == .opened ? firstObservedAt : lastObservedAt }
    var eventText: String {
        switch event {
        case .opened: return L("Opened")
        case .ended: return L("Ended")
        case nil: return ""
        }
    }

    /// The same connection, as one of the things that happened to it.
    func asEvent(_ kind: ConnectionLogEvent) -> AgentObservationRow {
        var row = AgentObservationRow(
            id: id + (kind == .opened ? "|opened" : "|ended"),
            observation: observation, countryCode: countryCode,
            networkName: networkName, destinationText: destinationText
        )
        row.event = kind
        return row
    }
    /// Has the agent not seen this connection end?
    ///
    /// Judged by whether byte counts have arrived, which happens with the
    /// close report and only then -- not by how recent the last observation
    /// is. A flow is reported twice, at open and at close, and nothing moves
    /// its last-observed time in between.
    var isOpen: Bool { ConnectionLogActivity.isOpen(observation) }
    /// Its own column, and its own value.
    ///
    /// This started as a word appended to the last-observed time. One cell
    /// holding a timestamp and a state is two facts in one value: it sorts by
    /// neither, and anything that copies the table out -- a selection, a
    /// spreadsheet, a later export -- carries the pair as a single string.
    /// Says what is known, which is less than "this connection is alive".
    ///
    /// Measured on a Mac 2026-09-12: about one close report in ten never
    /// arrives, so a row can carry this permanently after the connection has
    /// finished -- 56,708 of them across fifteen days. The rule is still
    /// right; the word "still running" was not, and neither OS can honestly
    /// claim a connection is alive at this instant (P3-108).
    var activityText: String { isOpen ? L("end not seen") : "" }
    var application: String {
        observation.processName.isEmpty ? "PID \(observation.processID)" : observation.processName
    }
    /// What the country column, its menu and its filter all go by: the
    /// network first -- a LAN address has no country, whatever a table might
    /// say -- then the country.
    var countryKey: String? { networkName ?? countryCode }
    var countryName: String {
        if let networkName { return networkName }
        guard let countryCode else { return L("Unknown") }
        return Locale.current.localizedString(forRegionCode: countryCode) ?? countryCode
    }
    var port: Int { Int(observation.remotePort) }
    var protocolName: String { observation.networkProtocol.rawValue.uppercased() }
    var sourceName: String {
        observation.collector == .networkExtension ? L("Network") : L("Lightweight")
    }
    /// Unmeasured sorts as -1 so it groups at one end rather than mixing in
    /// with connections that really did move no data.
    var bytesSort: Int64 {
        guard observation.bytesIn != nil || observation.bytesOut != nil else { return -1 }
        return Int64(clamping: (observation.bytesIn ?? 0) + (observation.bytesOut ?? 0))
    }
    var bytesText: String {
        // An opening carries no data volume by its nature; saying "not
        // measured" beside it would suggest something went unmeasured.
        if event == .opened { return "" }
        return bytesSort < 0
            ? L("Not measured")
            : ByteCountFormatter.string(fromByteCount: bytesSort, countStyle: .binary)
    }
}

enum AgentMainSelectionChange: Equatable {
    case tab
    case scale
    case metric
    case destinationGrouping
}

/// The four choices the toolbar Pickers write.
///
/// Held as one value so the view keeps one `@State` rather than four, and so a
/// fifth choice cannot be half-wired: it has to be added to `adopt(_:)` for the
/// selection to reach the model at all.
struct AgentMainSelection: Equatable {
    var tab: AgentMainTab
    var scale: TimeScale
    var metric: TrafficMetric
    var grouping: DestinationGrouping
}

@MainActor
final class AgentMainViewModel: ObservableObject {
    @Published var selectedTab = AgentMainTab.network
    @Published var scale = TimeScale.hour
    @Published var metric = TrafficMetric.sessions
    @Published var destinationGrouping = DestinationGrouping.name
    @Published private(set) var availableMetrics: [TrafficMetric] = [.sessions]
    @Published private(set) var sankey = SankeyAggregator().aggregate([], metric: .sessions)
    @Published private(set) var globe = GlobeAggregator().aggregate(
        placed: [], unplacedSessions: 0, unplacedBytes: 0, metric: .sessions, hasLocationData: false
    )
    /// Loaded once. The outlines never change, and re-reading 100 KB on every
    /// refresh would spend the user's battery on a constant.
    let atlas = try? WorldAtlas.bundled()
    @Published private(set) var timeline = TimelineAggregator().aggregate(
        [], selection: VisualizationSelection()
    )
    /// Whether the country map has been opened out (P3-109).
    ///
    /// It fills the window's content, below the tabs -- the window itself is
    /// not resized. Growing an app's window on its own moves the reader's
    /// furniture around to show them a map, and leaves them to put it back.
    @Published private(set) var isCountryAtlasExpanded = false
    /// Countries reached in the last few seconds, fading (P3-109).
    @Published private(set) var countryGlow = CountryGlow()
    /// The moment the map is drawn at, advanced while anything is fading.
    @Published private(set) var glowNow = Date()
    private var glowTimer: PeriodicWork?
    private var glowEndWork: DispatchWorkItem?

    /// Fifteen frames a second while something is fading, and none at all
    /// otherwise.
    ///
    /// Not every frame the display can give: the Windows globe span itself at
    /// full rate over a still image and took 1.11 CPU cores with it (P3-16).
    /// A fade has nowhere near that much to say.
    private static let glowFramesPerSecond: Double = 15

    func expandCountryAtlas() { isCountryAtlasExpanded = true }
    func collapseCountryAtlas() {
        isCountryAtlasExpanded = false
        // Nothing is watching the map, so nothing should be lit when it is
        // opened again: an old glow would say traffic just happened.
        glowEndWork?.cancel()
        stopGlowAnimation()
        countryGlow = CountryGlow()
    }

    @Published private(set) var observationRows: [AgentObservationRow] = []
    /// The same period read as openings and endings, newest first.
    @Published private(set) var eventRows: [AgentObservationRow] = []
    /// Kept apart from the filter and the pause, which both views share:
    /// switching must not reset what the reader has set up (P3-107).
    @Published var logView = AgentLogView.connections
    @Published var eventSort = [KeyPathComparator(\AgentObservationRow.eventAt, order: .reverse)]

    /// The rows of the view being shown, before filtering.
    var logSourceRows: [AgentObservationRow] {
        logView == .connections ? observationRows : eventRows
    }
    /// Whether the log is following new connections, and what it has to say
    /// about its own currency.
    ///
    /// The screen states this rather than leaving it to be inferred. A table
    /// that has quietly stopped updating looks exactly like a quiet network,
    /// and the second reading is the dangerous one (P3-95, P3-107).
    @Published var logIsPaused = false
    @Published private(set) var logUpdatedAt: Date?
    /// Counted, not collected. While paused nothing is read from the store --
    /// pausing the screen and carrying on in the background would spend the
    /// battery on rows nobody is going to see.
    @Published private(set) var logPendingArrivals = 0

    /// The filter narrows what is read, not only what is shown, so a change of
    /// it reads again -- also while paused, because it was asked for. The rows
    /// behind an AI answer's record are its own and are not read again.
    @Published var logFilter = ConnectionLogFilter() {
        didSet {
            guard logFilter != oldValue, selectedTab == .log, logEvidence == nil else { return }
            requestRefresh(selectionChanged: true)
        }
    }
    /// The filter the rows were read for. Until it is the current one, the rows
    /// are another filter's newest 500, and "none" would not be true yet.
    private var logRowsFilter = ConnectionLogFilter()
    var isSearchingLog: Bool { logEvidence == nil && logRowsFilter != logFilter }
    /// One record of an AI answer, which the log shows instead of the shared
    /// period until the reader goes back or on (P3-219).
    @Published private(set) var logEvidence: AgentAIQuote?
    @Published private(set) var logEvidenceFound: AgentAIEvidenceConnections?
    /// Newest activity first. The question the log is opened with is "what is
    /// happening now", so the rows that are still moving are the ones at the
    /// top; first-seen ordering would bury them under whatever started
    /// earliest and is long finished.
    @Published var logSort = [KeyPathComparator(\AgentObservationRow.lastObservedAt, order: .reverse)]

    /// The rows after filtering and sorting, which is what the table shows and
    /// what the count beside it must therefore report.
    ///
    /// Cached rather than recomputed. SwiftUI reads this several times per
    /// layout pass, and filtering then sorting 500 rows on each read is work
    /// that only changes when the rows, the filter or the sort do.
    private var cachedVisibleRows: [AgentObservationRow] = []
    private var visibleRowsKey: Int = -1
    /// A new read can hold other rows with the same count and the same first one.
    private var rowsRevision = 0

    var visibleRows: [AgentObservationRow] {
        var hasher = Hasher()
        let source = logSourceRows
        let sort = logView == .connections ? logSort : eventSort
        hasher.combine(logView)
        hasher.combine(rowsRevision)
        hasher.combine(source.count)
        hasher.combine(source.first?.id)
        hasher.combine(logFilter)
        // The column as well as the direction: keyed on the direction alone,
        // sorting by another column the same way returned the old order.
        hasher.combine(sort.map { "\($0.keyPath)\($0.order)" }.joined())
        let key = hasher.finalize()
        if key == visibleRowsKey { return cachedVisibleRows }
        let rows = source.filter {
            logFilter.matches(
                $0.observation, destinationText: $0.destinationText, countryCode: $0.countryKey
            )
        }.sorted(using: sort)
        // Caching inside a getter needs the box to be mutable; the model is
        // MainActor-isolated, so this is not a race.
        let model = self
        model.cachedVisibleRows = rows
        model.visibleRowsKey = key
        return rows
    }

    /// Every country and network the period went to, not only those among the
    /// rows read: filtered to one country, the rows would offer only that one.
    @Published private(set) var periodCountryKeys: Set<String> = []
    /// What the last read of the log cost, which decides how soon to repeat it.
    private var logReadSeconds = 0.0
    private var periodCountryKeysReadAt: (scale: TimeScale, at: Date)?

    private var offeredCountryKeys: Set<String> {
        var keys = Set(observationRows.compactMap(\.countryKey))
        // A record's rows are all there is to choose from while it is shown.
        if logEvidence == nil { keys.formUnion(periodCountryKeys) }
        if let chosen = logFilter.country { keys.insert(chosen) }
        return keys
    }

    /// Countries actually present, so the menu never offers a choice that
    /// matches nothing.
    var availableCountries: [(code: String, name: String)] {
        return offeredCountryKeys.subtracting(NonPublicAddress.networkNames).map {
            (code: $0, name: Locale.current.localizedString(forRegionCode: $0) ?? $0)
        }.sorted { $0.name < $1.name }
    }

    /// LAN, loopback and CGNAT, those present, in a fixed order after the
    /// countries (P3-174).
    var availableNetworks: [String] {
        let present = offeredCountryKeys
        return NonPublicAddress.networkNames.filter(present.contains)
    }
    @Published private(set) var summary = AgentPeriodSummary()
    @Published private(set) var localInsights: AgentLocalInsightSnapshot?
    /// Worth a look against this Mac's usual level, over the last 14 days
    /// rather than the selected period (P3-192 phase 2). Nil when it could not
    /// be read.
    @Published private(set) var outboundCandidates: OutboundCandidateReport?
    /// "What was different today" on the Insights tab (P3-217).
    @Published private(set) var dailyChanges: DailyChangeReview?
    /// The person's answers to those candidates, by candidate ID (P3-194).
    @Published private(set) var outboundCandidateJudgments: [String: OutboundCandidateJudgment] = [:]
    let ollama: AgentOllamaController
    @Published private(set) var coverage = CoverageSummary(
        share: 1, firstCovered: nil, gaps: [], startedInsidePeriod: false
    )
    @Published private(set) var sleepPeriods: [DateInterval] = []
    /// True when the period reaches back into hours that were folded into
    /// totals, which changes what the charts can say about them.
    @Published private(set) var usesRolledUpHistory = false
    @Published private(set) var threats = ThreatReport(findings: [], availability: .notFetchedYet)
    /// Set by the app delegate from the controller that fetches indicators.
    var threatAvailability: ThreatIntelAvailability = .notFetchedYet
    @Published private(set) var storage: ObservationStoreStatistics?
    @Published private(set) var monitoring = AgentMonitoringStatus.paused
    var monitoringStatus: String { monitoring.label }
    @Published private(set) var errorMessage: String?
    /// Something the user is owed about the last launch. Not cleared by a
    /// refresh, which is what happened to it while it shared `errorMessage`.
    @Published private(set) var storageNotice: String?
    @Published private(set) var isRefreshing = false
    /// Set after a successful export so the screen can confirm it happened.
    /// A save that produces no visible change is indistinguishable from one
    /// that silently failed.
    @Published var exportedFileURL: URL?
    /// Set by the window controller. A hidden window is not worth querying for.
    ///
    /// Published because the globe reads it to decide whether to keep turning.
    /// As a plain property the change reached the query throttle but never the
    /// view, so the animation carried on behind a closed window.
    @Published var isWindowVisible = true
    private var ticksSinceRefresh = 0

    private let store: ObservationStore?
    private let loadQueue = DispatchQueue(label: "com.egressview.agent.main-window")
    private let refreshTimer = PeriodicWork()
    private let threatCandidateCache = ThreatCandidateRefreshCache()
    private var refreshCoordinator = LatestWinsRefreshCoordinator()

    private var hubAnswersObserver: NSObjectProtocol?

    init(store: ObservationStore?, ollama: AgentOllamaController) {
        self.store = store
        self.ollama = ollama
    }

    func start() {
        refresh()
        // Answers given on the Hub show as soon as they are taken in, not at
        // the next refresh.
        hubAnswersObserver = NotificationCenter.default.addObserver(
            forName: .outboundCandidateAnswersTakenFromHub, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let store = self.store else { return }
                self.outboundCandidateJudgments = (try? store.outboundCandidateJudgments()) ?? self.outboundCandidateJudgments
                self.refreshInsightCandidates()
            }
        }
        // The timer is the floor, not the mechanism. While the network tab is
        // in front it follows arrivals instead -- see `networkPacer` -- and
        // this remains for the case nothing arrives at all: an idle network
        // still has to move "the last hour" forward, and a tab that only
        // redrew on traffic would freeze on a quiet machine.
        //
        // Fifteen seconds, historically, because the tab was expensive: each
        // grouped scan over the 358,000-row observations table cost 200-260 ms
        // and the tab needed six of them, so one refresh was over a second of
        // SQLite work. `chart_hourly`, updated as observations arrive, took that
        // to 31 ms in 0.5.0, which is what makes following arrivals affordable
        // now.
        refreshTimer.start(every: 15) { [weak self] in
            Task { @MainActor in
                guard let self, self.isWindowVisible else { return }
                // Four times slower again when the app is not the one being
                // used: nobody is reading numbers they cannot see. Arrivals do
                // not drive a redraw then either, for the same reason.
                if !NSApp.isActive {
                    self.ticksSinceRefresh += 1
                    guard self.ticksSinceRefresh >= 4 else { return }
                }
                // A month is read less often than this timer ticks.
                if self.selectedTab == .network {
                    self.matchNetworkPacerToScale()
                    guard self.networkPacer.isTimerReadDue() else { return }
                }
                // A paused table stays as it is, and a slow filter is not
                // repeated sooner by the timer than by arrivals.
                if self.selectedTab == .log, self.logEvidence == nil {
                    guard !self.logIsPaused, self.liveLogPacer.isTimerReadDue() else { return }
                }
                self.ticksSinceRefresh = 0
                self.refresh()
            }
        }
    }

    func stop() {
        refreshTimer.stop()
        if let hubAnswersObserver { NotificationCenter.default.removeObserver(hubAnswersObserver) }
        hubAnswersObserver = nil
    }

    func setMonitoringStatus(_ value: AgentMonitoringStatus) {
        monitoring = value
    }

    func showStorageError(_ message: String) {
        errorMessage = message
    }

    func showStorageNotice(_ message: String) {
        storageNotice = message
    }

    func dismissStorageNotice() {
        storageNotice = nil
    }

    /// Writes the selected period to a CSV file the user picks.
    ///
    /// Exports the whole period, not the 500 rows the table shows: the table is
    /// capped so the window stays responsive, and silently exporting only what
    /// happened to be on screen would produce a file that looks complete and is
    /// not.
    func exportCSV() {
        guard let store else {
            errorMessage = L("Local history is unavailable because App Group access failed.")
            return
        }
        let selection = VisualizationSelection(scale: scale, metric: metric, end: Date())
        let panel = NSSavePanel()
        panel.nameFieldStringValue = ObservationCSV.suggestedFileName(
            from: selection.start, to: selection.end
        )
        panel.allowedContentTypes = [.commaSeparatedText]
        panel.message = coverage.isComplete
            ? L("Exports every connection recorded in the selected period.")
            : L("This period was only %lld%% monitored. The file contains what was recorded, which is less than everything that happened.",
                Int((coverage.share * 100).rounded()))

        // This app is an accessory (LSUIElement), so it is not the active
        // application and `runModal()` had nothing to put the panel in front
        // of: pressing the button did nothing at all, with no error anywhere.
        // As a sheet on the window the button was pressed in, there is always
        // something to attach to.
        guard let window = NSApp.keyWindow ?? NSApp.windows.first(where: \.isVisible) else {
            errorMessage = L("Could not open the save panel because no window is open.")
            return
        }
        NSApp.activate(ignoringOtherApps: true)
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self, response == .OK, let url = panel.url else { return }
            self.writeCSV(to: url, store: store, selection: selection)
        }
    }

    private func writeCSV(
        to url: URL, store: ObservationStore, selection: VisualizationSelection
    ) {
        do {
            let observations = try store.observations(
                since: selection.start, limit: Int.max
            ).filter { $0.lastObservedAt <= selection.end }
            try ObservationCSV.export(observations)
                .write(to: url, atomically: true, encoding: .utf8)
            errorMessage = nil
            exportedFileURL = url
        } catch {
            // Writing needs the user-selected-file entitlement; without it the
            // panel appears and the save fails. Saying nothing here would
            // repeat the original bug one step further along.
            errorMessage = L("Could not write the file: %@", error.localizedDescription)
        }
    }

    /// The destination as the user asked to see it.
    ///
    /// This ignored the "Destinations by" setting entirely and always printed
    /// the address, so choosing Name changed every chart and left the log
    /// looking as though the setting had not worked. Where no name was ever
    /// recorded the address is still shown: an empty cell would read as missing
    /// data rather than as a destination that was only ever an address.
    static func destinationText(
        _ observation: ConnectionObservation, grouping: DestinationGrouping
    ) -> String {
        ConnectionLogFilter.destinationText(
            hostname: observation.remoteHostname, address: observation.remoteAddress, grouping: grouping
        )
    }

    /// What the Pickers should currently show.
    var selection: AgentMainSelection {
        AgentMainSelection(
            tab: selectedTab, scale: scale, metric: metric, grouping: destinationGrouping
        )
    }

    /// Takes the view's selection and reports what changed.
    ///
    /// **Call this from outside a view update.** The Pickers write a `@State`
    /// value and this is reached from a `Task`, which is the whole point:
    /// measured 2026-09-01, writing these `@Published` properties from the
    /// Picker itself produced 72 `Publishing changes from within view updates`
    /// warnings for the same operations that produce none this way.
    ///
    /// The write has been tried in three places -- `didSet`, `onChange(of:)`,
    /// and the `Binding`'s own `set` -- and **all three run inside the update**.
    /// It is not the place that matters, it is that the Picker's write and the
    /// model's write happen in the same transaction.
    /// From a row of "What was different today": the log for that
    /// application over the last 24 hours, which covers all of today.
    func showInLog(application: String) {
        // Picked, not typed: this application only, not every name that
        // contains it.
        endLogEvidence()
        var filter = ConnectionLogFilter()
        filter.choose(application)
        logFilter = filter
        adopt(AgentMainSelection(tab: .log, scale: .day, metric: metric, grouping: destinationGrouping))
    }

    /// The log for exactly the time, application and destination of one
    /// record, however long ago.
    func showInLog(_ quote: AgentAIQuote) {
        guard quote.evidence.opensLog else { return }
        logFilter = ConnectionLogFilter()
        logEvidence = quote
        clearLogRows()
        adopt(AgentMainSelection(tab: .log, scale: scale, metric: metric, grouping: destinationGrouping))
    }

    /// Back to the shared period, on the log itself.
    func showWholeLog() {
        endLogEvidence()
        requestRefresh(selectionChanged: true)
    }

    /// Rows of another question must not stand under this one while it is read.
    private func clearLogRows() {
        logEvidenceFound = nil
        observationRows = []
        eventRows = []
        rowsRevision += 1
    }

    private func endLogEvidence() {
        guard logEvidence != nil else { return }
        logEvidence = nil
        clearLogRows()
    }

    func adopt(_ new: AgentMainSelection) {
        // Another tab or another period was asked for, so the record is done
        // with: the log must not come back narrowed to it later.
        if new.tab != .log || new.scale != scale { endLogEvidence() }
        var changes: [AgentMainSelectionChange] = []
        if new.tab != selectedTab {
            selectedTab = new.tab
            changes.append(.tab)
        }
        if new.scale != scale {
            scale = new.scale
            changes.append(.scale)
        }
        if new.metric != metric {
            metric = new.metric
            changes.append(.metric)
        }
        if new.grouping != destinationGrouping {
            destinationGrouping = new.grouping
            changes.append(.destinationGrouping)
        }
        for change in changes { selectionDidChange(change) }
    }

    func selectionDidChange(_ change: AgentMainSelectionChange) {
        // Opening the dedicated threat screen is an explicit request for
        // current results, so it bypasses the long-window screen cache. Keep
        // this in the model rather than exposing cache internals to the view.
        if change == .tab, selectedTab == .threats {
            threatCandidateCache.invalidate()
        }
        requestRefresh(selectionChanged: true)
    }

    /// Collapses a burst of arrivals into one read. Lives in the package so
    /// the rule can be asked questions without watching a screen.
    private var liveLogPacer = LiveLogPacer()
    private var liveLogInterval = LiveLogPacer.defaultInterval

    /// The same rule for the network tab, at its own pace.
    ///
    /// The log shows individual connections, so it is read as soon as some
    /// arrive, every few seconds with the Extension's drain. This tab shows
    /// totals and a chart of them, which nobody reads line by line, so a
    /// slower pace is not a worse screen. It is one read per interval either
    /// way; the interval is the only difference.
    /// Rebuilt when the period changes, because what a refresh costs depends
    /// on the period -- see `TimeScale.networkFollowInterval`.
    private var networkPacer = LiveLogPacer(interval: TimeScale.hour.networkFollowInterval)
    private var networkPacerScale = TimeScale.hour

    /// What the candidate list may ask for (P3-194). The connections are
    /// read off the main thread: a new pair's week is up to 168 hours of raw
    /// history.
    var outboundCandidateActions: AgentOutboundCandidateActions? {
        guard let store else { return nil }
        return AgentOutboundCandidateActions(
            loadDetail: { candidate in
                await Task.detached(priority: .userInitiated) {
                    try? store.outboundCandidateDetail(for: candidate)
                }.value
            },
            judge: { [weak self] candidate, verdict, note in
                self?.judge(candidate, verdict: verdict, note: note)
            },
            forgetAll: { [weak self] in
                guard let self, let store = self.store else { return }
                try? store.removeAllOutboundCandidateJudgments()
                self.outboundCandidateJudgments = (try? store.outboundCandidateJudgments()) ?? [:]
                self.refreshInsightCandidates()
                NotificationCenter.default.post(name: .outboundCandidateAnswersChanged, object: nil)
            }
        )
    }

    /// The bounded context for a period the question named ("この1週間"),
    /// which may differ from the window's period. Read off the main thread:
    /// a month is the slowest query the window itself allows.
    func insightSnapshot(from: Date, to: Date) async -> AgentLocalInsightSnapshot? {
        guard let store else { return nil }
        let candidates = outboundCandidates.map {
            AgentLocalInsightCandidateList(report: $0, judgments: outboundCandidateJudgments)
        }
        let today = dailyChanges
        let availability = threatAvailability
        return await Task.detached(priority: .userInitiated) { () -> AgentLocalInsightSnapshot? in
            let duration = to.timeIntervalSince(from)
            guard
                let current = try? store.appDestinationTotals(from: from, to: to, grouping: .name),
                let previous = try? store.appDestinationTotals(
                    from: from.addingTimeInterval(-duration), to: from, grouping: .name
                )
            else { return nil }
            // Left out when it could not be read, which the answer then says.
            let threats = try? ThreatReport.evaluate(
                candidates: store.destinationsForThreatMatching(from: from, to: to),
                matcher: ThreatMatcher(indicators: store.threatIndicators()), availability: availability
            )
            return try? AgentLocalInsightBuilder.build(
                current: current, previous: previous,
                periodStart: from, periodEnd: to, generatedAt: to,
                recordedFrom: (try? store.countsRecordedFrom()) ?? nil,
                candidates: candidates, today: today, threats: threats
            )
        }.value
    }

    /// What the AI would be given follows the answers at once.
    private func refreshInsightCandidates() {
        guard let snapshot = localInsights else { return }
        let list = outboundCandidates.map {
            AgentLocalInsightCandidateList(report: $0, judgments: outboundCandidateJudgments)
        }
        if let updated = try? snapshot.replacingCandidates(list) { localInsights = updated }
    }

    private func judge(_ candidate: OutboundCandidate, verdict: OutboundCandidateVerdict?, note: String) {
        guard let store else { return }
        do {
            try store.setOutboundCandidateJudgment(candidate, verdict: verdict, note: note)
            outboundCandidateJudgments = try store.outboundCandidateJudgments()
            refreshInsightCandidates()
            NotificationCenter.default.post(name: .outboundCandidateAnswersChanged, object: nil)
        } catch {
            // Left as it was: the row stays where it is, which is what the
            // person sees, rather than moving to "Checked" without being kept.
        }
    }

    /// New observations have been written to the store.
    ///
    /// Called from the collector's own delivery path rather than found by
    /// polling: the rows are already there by the time this runs, and asking
    /// the database every second whether anything changed would be work that
    /// is almost always wasted.
    func observationsArrived(_ observations: [ConnectionObservation]) {
        guard !observations.isEmpty, isWindowVisible else { return }
        lightUpCountries(for: observations)
        // Only the tab in front follows arrivals. The others are still served
        // by the timer, and reading for a screen nobody is looking at is the
        // work 0.4.x spent making the app the busiest process on the Mac.
        //
        // Nor while the app is in the background: a window that is visible
        // behind another app is not being read, and the timer already slows to
        // a quarter there. Following arrivals would undo that.
        guard NSApp.isActive else { return }
        switch selectedTab {
        case .log:
            guard !logIsPaused else {
                logPendingArrivals += observations.count
                return
            }
            scheduleLiveLogRefresh()
        case .network:
            scheduleNetworkRefresh()
        default:
            return
        }
    }

    private func matchNetworkPacerToScale() {
        if networkPacerScale != scale {
            // A week's refresh costs thirty-five times an hour's, so the pace
            // changes with the period rather than being one compromise for
            // all of them.
            networkPacerScale = scale
            networkPacer = LiveLogPacer(interval: scale.networkFollowInterval)
        }
    }

    private func scheduleNetworkRefresh() {
        matchNetworkPacerToScale()
        guard let delay = networkPacer.schedule() else { return }
        let scheduledScale = networkPacerScale
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            // Scheduled for a period no longer shown, by a pacer since replaced.
            guard self.networkPacerScale == scheduledScale else { return }
            // Re-checked on arrival at the deadline, not only when it was
            // scheduled: the tab and the window can both have changed while
            // waiting. Telling the pacer which of the two happened is what
            // keeps an abandoned read from looking pending forever, which is
            // how a live screen quietly stops being live.
            guard self.selectedTab == .network, self.isWindowVisible, NSApp.isActive else {
                self.networkPacer.cancelled()
                return
            }
            self.networkPacer.refreshed()
            self.refresh()
        }
    }

    /// Lights the countries these connections went to, on the expanded map.
    ///
    /// Only while that map is on screen. The addresses have to be turned into
    /// countries to know what to light, and doing that for every batch the
    /// collector delivers -- whatever the user is looking at -- would be a
    /// database read a second, for a picture nobody has open.
    private func lightUpCountries(for observations: [ConnectionObservation]) {
        guard isCountryAtlasExpanded, let store else { return }
        let addresses = observations.map(\.remoteAddress)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let codes = try? store.countryCodes(forAddresses: addresses), !codes.isEmpty
            else { return }
            DispatchQueue.main.async {
                guard let self, self.isCountryAtlasExpanded else { return }
                self.countryGlow.touch(Set(codes.values))
                self.startGlowAnimation()
                self.scheduleGlowEnd()
            }
        }
    }

    private func startGlowAnimation() {
        guard glowTimer == nil else { return }
        let timer = PeriodicWork()
        timer.start(every: 1 / Self.glowFramesPerSecond) { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.glowNow = Date()
            }
        }
        glowTimer = timer
    }

    /// One wake-up when the last light goes out, rather than a timer left
    /// running: the map animates only while something is fading, and this is
    /// what stops it.
    private func scheduleGlowEnd() {
        guard let endsAt = countryGlow.endsAt() else { return }
        let delay = max(0, endsAt.timeIntervalSinceNow) + 0.1
        glowEndWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.stopGlowAnimation()
            self.countryGlow.prune()
            self.glowNow = Date()
        }
        glowEndWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func stopGlowAnimation() {
        glowTimer?.stop()
        glowTimer = nil
    }

    /// Resumes, and catches up in one read.
    func setLogPaused(_ paused: Bool) {
        logIsPaused = paused
        guard !paused else { return }
        logPendingArrivals = 0
        scheduleLiveLogRefresh()
    }

    private func scheduleLiveLogRefresh() {
        // Its period is over; arrivals are not part of it.
        guard logEvidence == nil else { return }
        // The newest rows of all are read in a millisecond. What is hardly
        // there takes a look at the whole period.
        let interval = logFilter.isActive
            ? LiveLogPacer.interval(usual: scale.liveFollowInterval, afterReadTaking: logReadSeconds)
            : LiveLogPacer.defaultInterval
        if interval != liveLogInterval {
            liveLogInterval = interval
            liveLogPacer = LiveLogPacer(interval: interval, lastRefreshAt: Date())
        }
        guard let delay = liveLogPacer.schedule() else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            // Re-checked here, not only when it was scheduled: the tab, the
            // window and the pause button can all have changed while waiting.
            // Telling the pacer which of the two happened is what keeps a
            // cancelled read from looking like a pending one forever.
            guard !self.logIsPaused, self.selectedTab == .log, self.isWindowVisible else {
                self.liveLogPacer.cancelled()
                return
            }
            self.liveLogPacer.refreshed()
            self.refresh()
        }
    }

    func refresh() {
        // Read once. Its period does not move, so the timer has nothing to add.
        if selectedTab == .log, logEvidence != nil, logEvidenceFound != nil { return }
        requestRefresh(selectionChanged: false)
    }

    private func requestRefresh(selectionChanged: Bool) {
        // Notification history is held by AgentUserNotifier and publishes its
        // own changes. A tab change still advances the selection generation so
        // an in-flight result for another tab cannot overwrite this screen.
        if selectedTab == .notifications {
            if selectionChanged {
                _ = refreshCoordinator.selectionChanged(shouldRefresh: false)
            }
            return
        }
        guard let store else {
            errorMessage = L("Local history is unavailable because App Group access failed.")
            return
        }

        let token = selectionChanged
            ? refreshCoordinator.selectionChanged(shouldRefresh: true)
            : refreshCoordinator.requestRefresh()
        guard let token else { return }
        startRefresh(token, store: store)
    }

    private func startRefresh(
        _ token: LatestWinsRefreshCoordinator.Token,
        store: ObservationStore
    ) {
        isRefreshing = true
        if selectedTab == .network {
            // Whatever asked for it, so arrivals do not read again at once.
            matchNetworkPacerToScale()
            networkPacer.readElsewhere()
        } else if selectedTab == .log {
            liveLogPacer.readElsewhere()
        }
        let selection = VisualizationSelection(scale: scale, metric: metric, end: Date())
        let grouping = destinationGrouping
        let availability = threatAvailability
        let threatCandidateCache = threatCandidateCache
        let logFilter = logFilter
        let logEvidence = logEvidence
        let readsCountryKeys = selectedTab == .log && logEvidence == nil && !(periodCountryKeysReadAt.map {
            $0.scale == scale && Date().timeIntervalSince($0.at) < 300
        } ?? false)
        // Only what the visible tab shows. Every query here scans a range of a
        // 55 MB table and sorts it -- profiling put the app's CPU in SQLite,
        // not in drawing -- and running the log's and the threat tab's queries
        // while looking at the charts is work for a screen nobody is on.
        let tab = selectedTab
        loadQueue.async { [weak self] in
            let from = selection.start
            let to = selection.end
            let result = Result { () -> LoadedData in
                var data = LoadedData()
                data.storage = try store.statistics()

                data.usesRolledUpHistory = try store.periodUsesRolledUpHistory(from: from, to: to)
                if tab == .network {
                    let pairs = try store.appDestinationTotals(
                        from: from, to: to, grouping: grouping
                    )
                    // `pairs` already combines chart_hourly, the current
                    // partial hour and legacy rollups. Running hourlyRollup()
                    // as well scanned and sorted the same seven-day raw range
                    // only to derive these three numbers.
                    let traffic = try store.periodTrafficSummary(from: from, to: to)
                    data.summary = AgentPeriodSummary(
                        sessionCount: pairs.reduce(0) { $0 + $1.sessionCount },
                        applicationCount: Set(pairs.map(\.processName)).count,
                        destinationCount: Set(pairs.map(\.destination)).count,
                        bytesIn: traffic.bytesIn,
                        bytesOut: traffic.bytesOut,
                        observationsWithoutBytes: traffic.observationsWithoutBytes,
                        outboundAnomalyCount: try store.outboundAnomalyCount(from: from, to: to),
                        outboundAnomalies: try store.outboundAnomalies(from: from, to: to),
                        destinationNames: try store.destinationNameCoverage(from: from, to: to),
                        outboundBaseline: try? store.outboundBaselineSummary(),
                        periodStart: from,
                        periodEnd: to
                    )
                    let buckets = try store.appTimeline(
                        from: from, to: to, buckets: VisualizationSelection.bucketCount
                    )
                    // The byte view is offered only once something has actually
                    // been measured; otherwise every bar would be empty.
                    data.measuredBytes = pairs.contains { $0.bytes > 0 }
                    data.sankey = SankeyAggregator().aggregate(pairs, metric: selection.metric)
                    data.timeline = TimelineAggregator().aggregate(buckets, selection: selection)
                    let locations = try store.destinationLocations(from: from, to: to)
                    let countryHistory = try store.countryVisitSummaries()
                    // Told apart in any period longer than the hour itself.
                    let lastHour = selection.scale == .hour ? nil : try store.destinationLocations(
                        from: to.addingTimeInterval(-3_600), to: to
                    ).placed
                    data.globe = GlobeAggregator().aggregate(
                        placed: locations.placed,
                        unplacedSessions: locations.unplacedSessions,
                        unplacedBytes: locations.unplacedBytes,
                        metric: selection.metric,
                        hasLocationData: try store.geoLocationCount() > 0,
                        countryHistory: countryHistory,
                        placedInLastHour: lastHour
                    )
                    let sleeps = try store.sleepPeriods(from: from, to: to)
                    data.sleepPeriods = sleeps
                    data.coverage = CoverageCalculator.summarize(
                        sessions: try store.coverageSessions(from: from, to: to),
                        sleepPeriods: sleeps,
                        from: from, to: to
                    )
                }

                // The overview tile counts them and Insights lists them.
                if tab == .network || tab == .insights {
                    data.outboundCandidates = .some(try? store.outboundCandidates())
                    data.outboundCandidateJudgments = (try? store.outboundCandidateJudgments()) ?? [:]
                }

                // The threat count appears on the network tab too, and an AI
                // answer is given it -- but never for the log.
                if tab == .network || tab == .threats || tab == .insights {
                    let candidates = try threatCandidateCache.candidates(scale: selection.scale) {
                        try store.destinationsForThreatMatching(from: from, to: to)
                    }
                    data.threats = ThreatReport.evaluate(
                        candidates: candidates,
                        matcher: ThreatMatcher(indicators: try store.threatIndicators()),
                        availability: availability
                    )
                }

                if tab == .insights {
                    // Today, whatever period is chosen: the card is about today.
                    data.dailyChanges = .some(try? store.dailyChangeReview())
                    let current = try store.appDestinationTotals(
                        from: from, to: to, grouping: .name
                    )
                    let duration = to.timeIntervalSince(from)
                    let previousStart = from.addingTimeInterval(-duration)
                    let previous = try store.appDestinationTotals(
                        from: previousStart, to: from, grouping: .name
                    )
                    data.localInsights = try AgentLocalInsightBuilder.build(
                        current: current,
                        previous: previous,
                        periodStart: from,
                        periodEnd: to,
                        generatedAt: to,
                        recordedFrom: try store.countsRecordedFrom(),
                        candidates: (data.outboundCandidates ?? nil).map {
                            AgentLocalInsightCandidateList(
                                report: $0, judgments: data.outboundCandidateJudgments ?? [:]
                            )
                        },
                        today: data.dailyChanges ?? nil,
                        threats: data.threats
                    )
                }

                if tab == .log {
                    let found = try logEvidence.map { try store.evidenceConnections(for: $0.evidence, limit: 500) }
                    data.logEvidenceFound = found
                    let readStarted = DispatchTime.now().uptimeNanoseconds
                    let observations = try found?.rows
                        ?? store.observations(since: from, limit: 500, filter: logFilter, grouping: grouping)
                    data.logReadSeconds = Double(DispatchTime.now().uptimeNanoseconds - readStarted) / 1e9
                    if readsCountryKeys { data.countryKeys = try store.countryKeys(since: from) }
                    let countries = try store.countryCodes(
                        forAddresses: observations.map(\.remoteAddress)
                    )
                    let rows = observations.enumerated().map { index, observation in
                        AgentObservationRow(
                            // The flow, not its current state or its place in
                            // the list. An id containing the last-observed
                            // time and the row index changed on every reload,
                            // so every row was a new row: the table could not
                            // keep the reader's place, and a log that reloads
                            // as traffic arrives would have thrown the view
                            // away several times a minute (P3-107).
                            //
                            // With the start, because since 0.5.93 a flow id
                            // that macOS reuses has a row for each time it
                            // opened, and two rows sharing an id confuse the
                            // table about which is which.
                            id: observation.flowID.map {
                                "\($0.uuidString)|\(observation.firstObservedAt.timeIntervalSince1970)"
                            } ?? "\(observation.stableKey)|\(observation.firstObservedAt.timeIntervalSince1970)|\(index)",
                            observation: observation,
                            countryCode: countries[observation.remoteAddress],
                            networkName: NonPublicAddress.networkName(observation.remoteAddress),
                            destinationText: Self.destinationText(observation, grouping: grouping)
                        )
                    }
                    data.rows = rows
                    data.rowsFilter = logFilter
                    // Built from the same rows, so both views describe the same
                    // connections.
                    data.eventRows = ConnectionLogEvent.events(
                        from: observations, since: logEvidence?.evidence.periods.map(\.start).min() ?? from, limit: 500
                    ).map { rows[$0.index].asEvent($0.kind) }
                }
                return data
            }
            DispatchQueue.main.async {
                guard let self else { return }
                let completion = self.refreshCoordinator.complete(
                    token,
                    shouldContinue: self.selectedTab != .notifications
                )
                if completion.shouldApply {
                    switch result {
                    case .success(let data):
                        self.apply(data, tab: tab)
                        self.errorMessage = nil
                    case .failure(let error):
                        self.errorMessage = error.localizedDescription
                    }
                }
                if let next = completion.next {
                    self.startRefresh(next, store: store)
                } else {
                    self.isRefreshing = false
                }
            }
        }
    }

    /// Everything a refresh can produce. Only the fields the visible tab needs
    /// are filled in; the rest keep whatever they already held.
    private struct LoadedData {
        var summary: AgentPeriodSummary?
        var localInsights: AgentLocalInsightSnapshot?
        /// Outer nil: this tab did not read them. Inner nil: the read failed,
        /// which must clear the list rather than leave an old one standing.
        var outboundCandidates: OutboundCandidateReport??
        var outboundCandidateJudgments: [String: OutboundCandidateJudgment]?
        /// Same two levels of nil as `outboundCandidates`.
        var dailyChanges: DailyChangeReview??
        var sankey: SankeyModel?
        var timeline: TimelineModel?
        var globe: GlobeModel?
        var coverage: CoverageSummary?
        var sleepPeriods: [DateInterval]?
        var threats: ThreatReport?
        var rows: [AgentObservationRow]?
        var eventRows: [AgentObservationRow]?
        var rowsFilter: ConnectionLogFilter?
        var countryKeys: Set<String>?
        var logReadSeconds: Double?
        var logEvidenceFound: AgentAIEvidenceConnections?
        var storage: ObservationStoreStatistics?
        var measuredBytes: Bool?
        var usesRolledUpHistory: Bool?
    }

    private func apply(_ data: LoadedData, tab: AgentMainTab) {
        if let value = data.summary { summary = value }
        if let value = data.localInsights { localInsights = value }
        if let value = data.outboundCandidates { outboundCandidates = value }
        if let value = data.outboundCandidateJudgments { outboundCandidateJudgments = value }
        if let value = data.dailyChanges { dailyChanges = value }
        if let value = data.sankey { sankey = value }
        if let value = data.timeline { timeline = value }
        if let value = data.globe { globe = value }
        if let value = data.coverage { coverage = value }
        if let value = data.sleepPeriods { sleepPeriods = value }
        if let value = data.threats { threats = value }
        if let value = data.eventRows { eventRows = value }
        if let value = data.logReadSeconds { logReadSeconds = value }
        if let value = data.countryKeys {
            periodCountryKeys = value
            // Only applied while the selection is still the one it was read for.
            periodCountryKeysReadAt = (scale, Date())
        }
        if let value = data.rowsFilter { logRowsFilter = value }
        if let value = data.rows {
            observationRows = value
            logEvidenceFound = data.logEvidenceFound
            rowsRevision += 1
            logUpdatedAt = Date()
        }
        if let value = data.storage { storage = value }
        if let value = data.usesRolledUpHistory { usesRolledUpHistory = value }
        if let measured = data.measuredBytes {
            availableMetrics = VisualizationSelection.availableMetrics(hasMeasuredBytes: measured)
            if !availableMetrics.contains(metric) { metric = .sessions }
        }
    }

}
