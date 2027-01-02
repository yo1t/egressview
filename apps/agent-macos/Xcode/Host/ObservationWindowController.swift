import EgressViewAgentUI
import AppKit
import EgressViewAgentCore
import SwiftUI


enum AgentMainTab: String, CaseIterable, Identifiable {
    /// What is happening on the network, and whether the agent is in a state to
    /// know. These were two tabs, and separating them meant the charts could be
    /// read without ever seeing that collection had stopped -- which is exactly
    /// how an outage went unnoticed for hours.
    case network
    /// A deterministic local summary, and questions about it to an AI the
    /// person chose. What the tab shows is what a question carries.
    case insights
    /// Its own tab. The log wants the whole window -- rows are long and there
    /// are hundreds of them -- and sharing the screen with the charts left both
    /// too short to read.
    case log
    /// Its own tab rather than a badge somewhere. If a destination on a threat
    /// feed was reached, that is not a detail of another view.
    case threats
    /// A local audit of what the agent tried to bring to the user's attention.
    /// Settings control delivery; this tab answers "what changed?".
    case notifications

    var id: String { rawValue }

    var title: String {
        switch self {
        case .network: return L("Network status")
        case .insights: return L("Insights")
        case .threats: return L("Threats")
        case .log: return L("Connection log")
        case .notifications: return L("Notification history")
        }
    }
}

// The period lives in `VisualizationSelection` so the table, the timeline and
// the sankey cannot drift apart. Three views each holding their own window
// would make "which app caused that spike, and where was it going"
// unanswerable.
extension DestinationGrouping: @retroactive Identifiable {
    public var id: String { rawValue }

    var title: String {
        self == .name ? L("Name") : L("IP address")
    }
}

extension TrafficMetric: @retroactive Identifiable {
    public var id: String { rawValue }

    var title: String {
        self == .sessions ? L("Connections") : L("Data volume")
    }
}

struct AgentMainView: View {
    @ObservedObject var model: AgentMainViewModel
    @ObservedObject var updates: AgentUpdateController
    let openInstaller: () -> Void
    @ObservedObject private var language = AgentLanguageSettings.shared
    @ObservedObject private var notifications = AgentUserNotifier.shared
    @ObservedObject private var decoyWatch = AgentDecoyWatchModel.shared

    /// What the Pickers write. The model is updated from it, not by them.
    ///
    /// A `@State` write does not publish, so the Picker's own write cannot be
    /// a publish from within a view update. See `AgentMainViewModel.adopt(_:)`
    /// for what was measured.
    @State private var selection = AgentMainSelection(
        tab: .network, scale: .hour, metric: .sessions, grouping: .name
    )
    /// Where the Insights tab should scroll to when it opens, set by a tile
    /// that sends the reader there for one card.
    @State private var insightScrollTarget: String?
    /// Set by the Monitored tile: the timeline is where the gaps are drawn.
    @State private var flashesTimeline = false
    /// Rows chosen in the connection log, to copy.
    @State private var logSelection = Set<AgentObservationRow.ID>()
    /// The notice whose contents are being muted.
    @State private var mutingEntry: AgentNotificationHistoryEntry?
    @State private var showsEndedMutes = false

    var body: some View {
        VStack(spacing: 0) {
            header
                .id(language.language.rawValue)
            Divider()
            if let version = updates.announcedVersion {
                AgentUpdateBanner(
                    version: version, running: updates.runningVersion,
                    openInstaller: openInstaller, dismiss: { updates.dismissNotice() }
                )
                .id(language.language.rawValue)
                Divider()
            }
            Group {
                switch model.selectedTab {
                case .network: analysisView
                case .insights: insightsView
                case .threats: threatsView
                case .log: logView
                case .notifications: notificationHistoryView
                }
            }
            .id(language.language.rawValue)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(minWidth: AgentWindowMetrics.minimumWidth, minHeight: AgentWindowMetrics.minimumHeight)
        .background(Color(nsColor: .windowBackgroundColor))
        // Any text can be selected and copied. What a click opens has a
        // copy menu instead.
        .textSelection(.enabled)
        .environment(\.locale, language.language.locale)
        // The two directions, kept next to each other so neither is added
        // without the other. Outward goes through a Task, which leaves the
        // update the Picker's write started; inward carries the model's own
        // corrections back (it resets `metric` when one is unavailable).
        .onAppear { selection = model.selection }
        .onChange(of: selection) { new in
            Task { @MainActor in model.adopt(new) }
        }
        .onChange(of: model.selection) { selection = $0 }
    }

    /// The app's own icon, read from its bundle.
    ///
    /// Not `NSApplication.shared.applicationIconImage`: that asks Launch
    /// Services, and the installer opens the app the moment it has replaced
    /// the bundle -- before Launch Services has registered the new one. The
    /// answer at that moment was the "cannot open" placeholder, a circle with
    /// a line through it, and the window kept showing it for as long as the
    /// app ran. Seen on 0.5.87 after an update, while Finder showed the right
    /// icon for the same bundle.
    private static let appIcon: NSImage =
        NSImage(named: "AppIcon")
        ?? Bundle.main.image(forResource: "AppIcon")
        ?? NSApplication.shared.applicationIconImage

    private var header: some View {
        VStack(spacing: 12) {
            HStack(spacing: 18) {
                Image(nsImage: Self.appIcon)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: 34, height: 34)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("EgressView Agent")
                        .font(.title2.weight(.semibold))
                    Text(L("Outbound connections observed on this Mac"))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                AgentDecoyBadge(
                    state: decoyWatch.state, attempts: decoyWatch.log.attempts, unseen: decoyWatch.unseen,
                    internet: decoyWatch.internet,
                    onSeen: { decoyWatch.markSeen($0) }
                )
                AgentMonitoringBadge(state: model.monitoring.badge, detail: model.monitoring.label)
                Group {
                    if model.selectedTab == .notifications {
                        Text(L("All local notification history"))
                            .foregroundStyle(.secondary)
                            .frame(width: 190, alignment: .trailing)
                    } else {
                        Picker(L("Period"), selection: $selection.scale) {
                            ForEach(TimeScale.allCases) { scale in
                                Text(scale.title).tag(scale)
                            }
                        }
                        .frame(width: 150)
                    }
                }
                Button {
                    if model.selectedTab == .notifications {
                        notifications.refreshAuthorizationStatus()
                    } else {
                        model.refresh()
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .help(L("Refresh"))
                .disabled(model.isRefreshing)
            }

            Picker(L("View"), selection: $selection.tab) {
                ForEach(AgentMainTab.allCases) { tab in
                    Text(tab.title).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 760)
        }
        .padding(.horizontal, 22)
        .padding(.vertical, 14)
    }

    private var analysisView: some View {
        // Opened out, the country map is the whole window: the period picker
        // and the metric choice govern the charts underneath, and neither
        // applies to a map of all-time history (P3-109).
        if model.isCountryAtlasExpanded {
            return AnyView(
                AgentCountryAtlasView(
                    atlas: model.atlas,
                    visitedCountryCodes: model.globe.visitedCountryCodes,
                    countryHistory: model.globe.countryHistory,
                    glow: model.countryGlow,
                    now: model.glowNow,
                    onCollapse: { model.collapseCountryAtlas() }
                )
            )
        }
        return AnyView(collapsedAnalysisView)
    }

    private var collapsedAnalysisView: some View {
        VStack(spacing: 0) {
            analysisControls
            errorBanner
            GeometryReader { proxy in
                let metrics = AnalysisLayout(size: proxy.size)
                VStack(spacing: 14) {
                    HStack(alignment: .top, spacing: 14) {
                        AgentGlobeChart(
                            model: model.globe,
                            atlas: model.atlas,
                            isOnScreen: model.isWindowVisible && model.selectedTab == .network,
                            onExpandCountries: { model.expandCountryAtlas() }
                        )
                            .frame(width: metrics.globeWidth, height: metrics.topHeight)
                        AgentOverviewPanel(
                            summary: model.summary,
                            coverage: model.coverage,
                            monitoringStatus: model.monitoringStatus,
                            storage: model.storage,
                            threats: model.threats,
                            outboundCandidates: model.outboundCandidates,
                            usesRolledUpHistory: model.usesRolledUpHistory,
                            openThreats: { selection.tab = .threats },
                            openInsights: { selection.tab = .insights },
                            openHoneypots: {
                                insightScrollTarget = AgentInsightPanel.honeypotsID
                                selection.tab = .insights
                            },
                            openLog: { selection.tab = .log },
                            showGaps: { flashesTimeline = true }
                        )
                        .frame(maxWidth: .infinity)
                        .frame(height: metrics.topHeight)
                    }
                    // One HStack, one height: the sankey and the timeline line
                    // up top and bottom at every window size because they are
                    // given the same box, not because two numbers happen to
                    // agree.
                    HStack(alignment: .top, spacing: 14) {
                        AgentSankeyChart(model: model.sankey)
                            .frame(width: metrics.sankeyWidth)
                        AgentTimelineChart(
                            model: model.timeline, scale: model.scale,
                            sleepPeriods: model.sleepPeriods,
                            monitoringGaps: model.coverage.gaps
                        )
                            .frame(maxWidth: .infinity)
                            .modifier(AgentFlashOutline(isOn: $flashesTimeline))
                    }
                    .frame(height: metrics.middleHeight)
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 18)
            }
        }
    }

    private var threatsView: some View {
        VStack(spacing: 0) {
            analysisControls
            errorBanner
            AgentThreatPanel(report: model.threats, scale: model.scale)
                .padding(.horizontal, 20)
                .padding(.bottom, 18)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var insightsView: some View {
        VStack(spacing: 0) {
            errorBanner
            AgentInsightPanel(
                snapshot: model.localInsights,
                monitoringStatus: model.monitoringStatus,
                isRefreshing: model.isRefreshing,
                outboundCandidates: model.outboundCandidates,
                outboundCandidateJudgments: model.outboundCandidateJudgments,
                outboundCandidateActions: model.outboundCandidateActions,
                askedPeriodSnapshot: { [model] from, to in await model.insightSnapshot(from: from, to: to) },
                ollama: model.ollama,
                dailyChanges: model.dailyChanges,
                openLog: { [model] application in model.showInLog(application: application) },
                openEvidence: { [model] quote in model.showInLog(quote) },
                scrollTarget: $insightScrollTarget
            )
            .padding(.horizontal, 20)
            .padding(.bottom, 18)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var logView: some View {
        VStack(spacing: 0) {
            if let quote = model.logEvidence {
                errorBanner
                // In place of the shared controls and the traffic of right
                // now: neither is about the time this record is.
                AgentAIEvidenceLogHeader(
                    quote: quote, found: model.logEvidenceFound,
                    back: {
                        insightScrollTarget = AgentInsightPanel.exchangeID(quote.requestID)
                        selection.tab = .insights
                    },
                    showAll: { model.showWholeLog() }
                )
                .padding(.horizontal, 20)
                .padding(.vertical, 12)
            } else {
                analysisControls
                errorBanner
                AgentAppTrafficPanel(model: .shared, chosen: model.logFilter.chosenApplication) { model.logFilter.choose($0) }
                    .padding(.horizontal, 20)
                    .padding(.bottom, 12)
            }
            connectionTable
                .padding(.horizontal, 20)
                .padding(.bottom, 18)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    /// Drawn again each minute, so a mute that ran out leaves the list.
    private var notificationHistoryView: some View {
        TimelineView(.everyMinute) { _ in notificationHistory(now: Date()) }
            .sheet(item: $mutingEntry) { entry in
                notifications.muting.sheet(entry.muteChoices(notifications.mutes, now: Date())) { mutingEntry = nil }
            }
    }

    private func notificationHistory(now: Date) -> some View {
        let muted = notifications.mutes.active(at: now)
        return ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .top, spacing: 14) {
                    notificationSummaryCard(
                        L("Notifications today"),
                        value: "\(notifications.sentToday)",
                        detail: L("After category and cooldown checks"),
                        tint: .blue
                    )
                    notificationSummaryCard(
                        L("Suppressed today"),
                        value: "\(notifications.suppressedToday)",
                        detail: L("Daily limit only; duplicates are not counted"),
                        tint: notifications.suppressedToday > 0 ? .orange : .teal
                    )
                    notificationSummaryCard(
                        L("Muted notices"),
                        value: "\(muted.count)",
                        detail: muted.first.map { L("Next to end: %@", AgentMuteText.moment($0.expiresAt)) }
                            ?? L("You can mute one from its row below, from a match in the Threats tab, or from the Honeypots card on Insights"),
                        tint: .gray
                    )
                    notificationSummaryCard(
                        L("macOS permission"),
                        value: notificationPermissionTitle,
                        detail: notificationPermissionDetail,
                        tint: notificationPermissionColor
                    )
                }
                // Cards side by side share the height of the tallest.
                .fixedSize(horizontal: false, vertical: true)

                AgentMutedNoticesPanel(
                    mutes: notifications.mutes, now: now, showsEnded: $showsEndedMutes,
                    restore: { notifications.unmute($0) }
                )

                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(L("Notification history")).font(.title2.bold())
                        Text(L("Notification choices and the daily limit can be changed in Settings > Notifications."))
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Text(L("Newest first · up to %lld local entries, %lld of them threat-information updates", AgentNotificationHistoryPolicy.capacity, AgentNotificationHistoryPolicy.threatIntelChangeCapacity))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                if notifications.history.isEmpty {
                    VStack(spacing: 12) {
                        Image(systemName: "bell.slash")
                            .font(.system(size: 36))
                            .foregroundStyle(.secondary)
                        Text(L("No notifications have been attempted yet."))
                            .font(.headline)
                        Text(L("Events disabled in Settings and events suppressed by cooldown are not added here."))
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, minHeight: 260)
                    .background(Color.teal.opacity(0.06), in: RoundedRectangle(cornerRadius: 14))
                    .overlay {
                        RoundedRectangle(cornerRadius: 14)
                            .stroke(Color.teal.opacity(0.16), lineWidth: 1)
                    }
                } else {
                    LazyVStack(spacing: 10) {
                        ForEach(notifications.history) { entry in
                            notificationHistoryRow(entry, now: now)
                                .agentHoverPopover {
                                    AgentNotificationDetailView(
                                        entry: entry, kindTitle: notificationKindTitle(entry.kind)
                                    )
                                }
                        }
                    }
                }
            }
            .padding(20)
        }
    }

    private func notificationSummaryCard(
        _ title: String, value: String, detail: String, tint: Color
    ) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(tint)
            Text(value).font(.title2.bold()).foregroundStyle(.primary)
            Text(detail).font(.caption2).foregroundStyle(.secondary)
        }
        .padding(16)
        .frame(maxWidth: .infinity, minHeight: 104, maxHeight: .infinity, alignment: .topLeading)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
        .overlay {
            RoundedRectangle(cornerRadius: 12)
                .stroke(tint.opacity(0.20), lineWidth: 1)
        }
    }

    private func notificationHistoryRow(_ entry: AgentNotificationHistoryEntry, now: Date) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: notificationSymbol(entry.kind))
                .font(.title3)
                .foregroundStyle(notificationColor(entry.kind))
                .frame(width: 28, height: 28)
                .background(notificationColor(entry.kind).opacity(0.12), in: Circle())
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text(notificationKindTitle(entry.kind))
                        .font(.caption.bold())
                        .foregroundStyle(notificationColor(entry.kind))
                    Text(entry.title).font(.headline)
                    Spacer()
                    Text(DateFormatter.localizedString(
                        from: entry.date, dateStyle: .short, timeStyle: .medium
                    ))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                Text(entry.body).font(.callout).textSelection(.enabled)
                HStack {
                    Label(entry.deliveryText, systemImage: entry.deliverySymbol)
                        .font(.caption)
                        .foregroundStyle(entry.deliveryNeedsAttention ? Color.orange : Color.secondary)
                    Spacer()
                    if entry.muteChoices(notifications.mutes, now: now).isEmpty {
                        if let obstacle = entry.muteObstacle {
                            Text(obstacle).font(.caption).foregroundStyle(.secondary)
                        }
                    } else {
                        Button { mutingEntry = entry } label: {
                            Label(L("Mute for a time…"), systemImage: "bell.slash")
                        }
                        .controlSize(.small)
                    }
                }
            }
        }
        .padding(15)
        .background(notificationColor(entry.kind).opacity(0.065), in: RoundedRectangle(cornerRadius: 12))
        .overlay {
            RoundedRectangle(cornerRadius: 12)
                .stroke(notificationColor(entry.kind).opacity(0.16), lineWidth: 1)
        }
    }

    private var notificationPermissionTitle: String {
        switch notifications.permissionState {
        case .unknown: return L("Not requested")
        case .allowed: return L("Allowed")
        case .denied: return L("Disabled")
        }
    }

    private var notificationPermissionDetail: String {
        switch notifications.permissionState {
        case .unknown: return L("Requested only when needed")
        case .allowed: return L("Focus may still delay display")
        case .denied: return L("Enable it in System Settings")
        }
    }

    private var notificationPermissionColor: Color {
        switch notifications.permissionState {
        case .unknown: return .blue
        case .allowed: return .green
        case .denied: return .orange
        }
    }

    private func notificationKindTitle(_ kind: AgentNotificationKind) -> String {
        switch kind {
        case .threat: return L("Threat")
        case .monitoring: return L("Monitoring")
        case .hubDelivery: return L("Hub delivery")
        case .threatIntelChange: return L("Threat information")
        case .outboundAnomaly: return L("Outbound anomaly")
        case .recovery: return L("Recovery")
        case .newVersion: return L("New version")
        }
    }

    private func notificationSymbol(_ kind: AgentNotificationKind) -> String {
        switch kind {
        case .threat: return "exclamationmark.shield"
        case .monitoring: return "waveform.path.ecg"
        case .hubDelivery: return "arrow.up.circle"
        case .threatIntelChange: return "shield.lefthalf.filled"
        case .outboundAnomaly: return "arrow.up.right.circle"
        case .recovery: return "checkmark.circle"
        case .newVersion: return "arrow.down.circle"
        }
    }

    private func notificationColor(_ kind: AgentNotificationKind) -> Color {
        switch kind {
        case .threat: return .red
        case .monitoring: return .orange
        case .hubDelivery: return .blue
        case .threatIntelChange: return .teal
        case .outboundAnomaly: return .orange
        case .recovery: return .green
        case .newVersion: return .accentColor
        }
    }

    @ViewBuilder
    private var errorBanner: some View {
        if let notice = model.storageNotice {
            HStack(alignment: .top, spacing: 8) {
                Label(notice, systemImage: "exclamationmark.circle.fill")
                    .foregroundStyle(.orange)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button(L("Dismiss")) { model.dismissStorageNotice() }
                    .controlSize(.small)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
            .padding(.horizontal, 20)
            .padding(.bottom, 10)
        }
        if let error = model.errorMessage {
            Label(error, systemImage: "exclamationmark.triangle.fill")
                .foregroundStyle(.red)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                .padding(.horizontal, 20)
                .padding(.bottom, 10)
        }
    }

    private var analysisControls: some View {
        HStack(spacing: 16) {
            metricPicker
                .disabled(model.selectedTab != .network)
                .help(model.selectedTab == .network
                      ? L("Whether the charts are sized by connection count or by data volume")
                      : L("The measure sizes the marks on the charts. This tab lists every row either way."))
            destinationGroupingPicker
                // The threats table always shows the name when one was
                // recorded, and the detail shows the address alongside it, so
                // there is nothing for this to change. Disabled rather than
                // hidden, so the controls do not move between tabs.
                .disabled(model.selectedTab == .threats)
                .help(model.selectedTab == .threats
                      ? L("Threats show the name and the address together, so there is nothing to choose between.")
                      : L("A name groups a service together; an address shows how far its traffic is spread."))
            Spacer()
            Button {
                model.exportCSV()
            } label: {
                Label(L("Export CSV..."), systemImage: "square.and.arrow.up")
            }
            .help(L("Saves every connection in the selected period as a CSV file"))
            if let url = model.exportedFileURL {
                Button {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                } label: {
                    Label(L("Saved: %@", url.lastPathComponent), systemImage: "checkmark.circle")
                }
                .buttonStyle(.link)
                .help(L("Show the file in the Finder"))
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 14)
        .padding(.bottom, 10)
    }

    /// Proportions for the analysis tab, derived from the window rather than
    /// fixed, so the panels grow with it instead of leaving the extra space
    /// blank or forcing the log off the bottom.
    private struct AnalysisLayout {
        let topHeight: CGFloat
        let middleHeight: CGFloat
        let globeWidth: CGFloat
        let sankeyWidth: CGFloat

        init(size: CGSize) {
            let width = max(size.width, 1)
            // Spacing comes off the top before anything is shared out, so the
            // rows can never add up to more than the window holds. Proportions
            // with no lower bound: a minimum would keep the top row's size on a
            // short window and squeeze the row below it to nothing.
            let height = max(size.height - 32, 1)
            topHeight = height * 0.52
            middleHeight = height * 0.48
            // Almost square. One Japanese character of extra width keeps the
            // metric subtitle on one line without materially shrinking the
            // overview panel beside it.
            globeWidth = min(topHeight + 14, width * 0.5)
            // The name columns either side are a fixed width, so narrowing the
            // card takes width off the diagram and not off the names -- which
            // is the intent: the ribbons had more room than they needed once
            // the names moved out of the canvas.
            sankeyWidth = min(max(width * 0.48, 336), width - 340)
        }
    }

    @ViewBuilder
    private var metricPicker: some View {
        // Offered only when both views can say something. A picker whose other
        // option is always blank is worse than no picker.
        if model.availableMetrics.count > 1 {
            Picker(L("Measure"), selection: $selection.metric) {
                ForEach(model.availableMetrics) { metric in
                    Text(metric.title).tag(metric)
                }
            }
            .pickerStyle(.segmented)
            .frame(width: 300)
        }
    }

    private var destinationGroupingPicker: some View {
        Picker(L("Destinations by"), selection: $selection.grouping) {
            ForEach(DestinationGrouping.allCases) { grouping in
                Text(grouping.title).tag(grouping)
            }
        }
        .pickerStyle(.segmented)
        .frame(width: 300)
    }

    private var connectionTable: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text(L("Connection activity"))
                        .font(.title2.weight(.semibold))
                    // Says what a row is. On Windows the log can also show each
                    // observation; this agent is told of a connection only when
                    // it opens and when it closes, and both are this one row, so
                    // there is no per-observation view to offer and no reason
                    // to borrow the word (P3-107 stage 3, decided 2026-09-27).
                    Text(model.logEvidence != nil
                         ? L("The newest 500 at most of the connections behind this record.")
                         : model.logView == .connections
                         ? L("Each row is one connection, from when it was first seen to when it ended. Showing the newest 500 in the shared period.")
                         : L("Each row is a connection opening or ending, newest first. Showing the newest 500 in the shared period."))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .help(L("A connection that macOS opens again under the same identity is a new row each time."))
                }
                Spacer()
                // The count reports what is on screen. Reporting the unfiltered
                // total beside a filtered table would make the filter look
                // broken.
                // A filter reads the whole period, so its count is of what
                // matched, up to the 500 the table holds. A record's rows are
                // read once and filtered here.
                Text(!model.logFilter.isActive
                     ? L("%lld shown", model.logSourceRows.count)
                     : model.logEvidence != nil
                     ? L("%1$lld of %2$lld shown", model.visibleRows.count, model.logSourceRows.count)
                     : model.isSearchingLog
                     ? L("Searching this period…")
                     : model.visibleRows.count >= 500
                     ? L("Newest %lld that match", model.visibleRows.count)
                     : L("%lld match in this period", model.visibleRows.count))
                    .foregroundStyle(.secondary)
                if model.logFilter.isActive {
                    Button(L("Clear filters")) { model.logFilter = ConnectionLogFilter() }
                }
                // Says what the table is doing. A table that has quietly
                // stopped updating looks exactly like a quiet network, and the
                // second reading is the dangerous one (P3-107).
                if model.logEvidence == nil {
                    Text(liveStateText)
                        .font(.caption)
                        .foregroundStyle(model.logIsPaused ? .orange : .secondary)
                    Button(model.logIsPaused ? L("Resume") : L("Pause")) {
                        model.setLogPaused(!model.logIsPaused)
                    }
                    .help(L("Stops the table moving while you read it. Nothing is collected differently; only this screen stops updating."))
                }
            }
            HStack {
                // Named by what a line is, not A and B. The filter and the
                // pause carry across, so switching costs nothing to try.
                Picker(L("Show"), selection: $model.logView) {
                    ForEach(AgentLogView.allCases) { view in Text(view.title).tag(view) }
                }
                .pickerStyle(.segmented)
                .frame(width: 280)
                Spacer()
            }
            AgentLogFilterBar(model: model)
            if model.logView == .events {
                eventTable
            } else {
            Table(model.visibleRows, selection: $logSelection, sortOrder: $model.logSort) {
                TableColumn(L("First seen"), value: \.firstObservedAt) { row in
                    Text(Self.observedFormatter.string(from: row.firstObservedAt))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
                .width(min: 140, ideal: 160)
                TableColumn(L("Last seen"), value: \.lastObservedAt) { row in
                    Text(Self.observedFormatter.string(from: row.lastObservedAt))
                        .monospacedDigit()
                }
                .width(min: 140, ideal: 160)
                // Its own column, not a word beside the time. A cell holding
                // "12:34:56 still running" is two facts in one value: it sorts
                // by neither, and anything that copies the table out carries
                // the pair as a single string. Without the column at all, a
                // connection that finished and one still running look
                // identical, which is what P3-107 is about.
                TableColumn(L("State"), value: \.activityText) { row in
                    Text(row.activityText)
                        .font(.caption)
                        .foregroundStyle(.tint)
                        .help(row.isOpen
                              ? L("The agent has not recorded this connection ending, so it may still be running or its ending may not have been reported. Data volume is measured at the end, which is why this row has none yet.")
                              : "")
                }
                .width(min: 90, ideal: 110)
                TableColumn(L("Application"), value: \.application) { row in
                    Text(row.application)
                }
                .width(min: 130, ideal: 180)
                TableColumn(L("Destination"), value: \.destinationText) { row in
                    AgentLogDestinationCell(
                        row.destinationText, origin: AgentNameOriginText.sentence(row.observation)
                    )
                }
                .width(min: 180, ideal: 280)
                TableColumn(L("Country"), value: \.countryName) { row in
                    Text(row.countryName)
                        .foregroundStyle(row.countryKey == nil ? .secondary : .primary)
                }
                .width(min: 90, ideal: 120)
                TableColumn(L("Data volume"), value: \.bytesSort) { row in
                    Text(row.bytesText)
                        .monospacedDigit()
                        .foregroundStyle(row.bytesSort < 0 ? .secondary : .primary)
                }
                .width(min: 90, ideal: 110)
                TableColumn(L("Protocol"), value: \.protocolName) { row in
                    Text(row.protocolName)
                }
                .width(70)
                TableColumn(L("Port"), value: \.port) { row in
                    Text(String(row.port))
                        .monospacedDigit()
                }
                .width(60)
                TableColumn(L("Collection method"), value: \.sourceName) { row in
                    Text(row.sourceName)
                }
                .width(100)
            }
            .modifier(copiesLogRows)
            .frame(maxHeight: .infinity)
            }
            AgentLogNameOriginLine(
                selected: logSelection.isEmpty
                    ? [] : model.visibleRows.filter { logSelection.contains($0.id) }.map(\.observation)
            )
        }
        .padding(16)
        .agentSection()
    }

    /// The same connections as things that happened: each opening, and each
    /// ending the agent was told of, in the order they happened (P3-107).
    private var eventTable: some View {
        Table(model.visibleRows, selection: $logSelection, sortOrder: $model.eventSort) {
            TableColumn(L("Time"), value: \.eventAt) { row in
                Text(Self.observedFormatter.string(from: row.eventAt))
                    .monospacedDigit()
            }
            .width(min: 140, ideal: 160)
            TableColumn(L("Event"), value: \.eventText) { row in
                Text(row.eventText)
                    .foregroundStyle(row.event == .ended ? .secondary : .primary)
            }
            .width(min: 60, ideal: 70)
            TableColumn(L("Application"), value: \.application) { row in
                Text(row.application)
            }
            .width(min: 130, ideal: 180)
            TableColumn(L("Destination"), value: \.destinationText) { row in
                AgentLogDestinationCell(
                    row.destinationText, origin: AgentNameOriginText.sentence(row.observation)
                )
            }
            .width(min: 180, ideal: 280)
            TableColumn(L("Country"), value: \.countryName) { row in
                Text(row.countryName)
                    .foregroundStyle(row.countryKey == nil ? .secondary : .primary)
            }
            .width(min: 90, ideal: 120)
            TableColumn(L("Data volume"), value: \.bytesSort) { row in
                Text(row.bytesText)
                    .monospacedDigit()
            }
            .width(min: 90, ideal: 110)
            TableColumn(L("Protocol"), value: \.protocolName) { row in
                Text(row.protocolName)
            }
            .width(70)
            TableColumn(L("Port"), value: \.port) { row in
                Text(String(row.port))
                    .monospacedDigit()
            }
            .width(60)
        }
        .modifier(copiesLogRows)
        .frame(maxHeight: .infinity)
    }

    private var copiesLogRows: AgentRowCopy<AgentObservationRow> {
        AgentRowCopy(rows: model.visibleRows, selection: logSelection) { row in
            let times = row.event == nil
                ? [Self.observedFormatter.string(from: row.firstObservedAt),
                   Self.observedFormatter.string(from: row.lastObservedAt), row.activityText]
                : [Self.observedFormatter.string(from: row.eventAt), row.eventText]
            return times + [row.application, row.destinationText, row.countryName, row.bytesText,
                            row.protocolName, String(row.port)]
                + (row.event == nil ? [row.sourceName] : [])
        }
    }

    /// What the log is doing, in words.
    ///
    /// Three states, and none of them is silence: following, following but
    /// nothing has arrived yet, or stopped by the reader with a count of what
    /// it has not shown them.
    private var liveStateText: String {
        if model.logIsPaused {
            return model.logPendingArrivals > 0
                ? L("Paused -- %lld new", model.logPendingArrivals)
                : L("Paused")
        }
        guard let updated = model.logUpdatedAt else { return L("Live") }
        return L("Live -- updated %@", Self.liveFormatter.string(from: updated))
    }

    /// Time only. The date is in the rows; this is about the last few seconds.
    private static let liveFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .none
        formatter.timeStyle = .medium
        return formatter
    }()

    /// Date and time to the second. A bare time made two rows a day apart look
    /// like two rows a minute apart.
    private static let observedFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .medium
        return formatter
    }()

}

/// A filter per column, because the questions asked of this table are
/// per-column ones. A single search box cannot express "UDP to port 443".
///
/// The observed time has no filter: the period picker above already governs it,
/// and a second control for the same thing invites the two to disagree.
struct AgentLogFilterBar: View {
    @ObservedObject var model: AgentMainViewModel

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { controls }
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) { textFilters }
                HStack(spacing: 8) { menuFilters }
            }
        }
        .controlSize(.small)
        .font(.caption)
    }

    @ViewBuilder
    private var controls: some View {
        textFilters
        menuFilters
    }

    @ViewBuilder
    private var textFilters: some View {
        field(L("Application"), text: $model.logFilter.application, width: 140)
        field(L("Destination"), text: $model.logFilter.destination, width: 170)
        field(L("Port"), text: $model.logFilter.port, width: 70)
    }

    @ViewBuilder
    private var menuFilters: some View {
        Picker(L("Country"), selection: countryBinding) {
            Text(L("Country: any")).tag(CountryChoice.any)
            Text(L("Unknown")).tag(CountryChoice.unplaced)
            Divider()
            ForEach(model.availableCountries, id: \.code) { entry in
                Text(entry.name).tag(CountryChoice.code(entry.code))
            }
            if !model.availableNetworks.isEmpty {
                Divider()
                ForEach(model.availableNetworks, id: \.self) { name in
                    Text(name).tag(CountryChoice.code(name))
                }
            }
        }
        .labelsHidden()
        .frame(width: 130)

        Picker(L("Protocol"), selection: $model.logFilter.networkProtocol) {
            Text(L("Protocol: any")).tag(InternetProtocol?.none)
            ForEach(InternetProtocol.allCases, id: \.self) { value in
                Text(value.rawValue.uppercased()).tag(InternetProtocol?.some(value))
            }
        }
        .labelsHidden()
        .frame(width: 110)

        Picker(L("Data volume"), selection: $model.logFilter.volume) {
            Text(L("Volume: any")).tag(ConnectionLogFilter.Volume.any)
            Text(L("Measured")).tag(ConnectionLogFilter.Volume.measured)
            Text(L("Not measured")).tag(ConnectionLogFilter.Volume.unmeasured)
        }
        .labelsHidden()
        .frame(width: 130)

        Picker(L("Collection method"), selection: $model.logFilter.collector) {
            Text(L("Source: any")).tag(CollectorKind?.none)
            Text(L("Network")).tag(CollectorKind?.some(.networkExtension))
            Text(L("Lightweight")).tag(CollectorKind?.some(.libproc))
        }
        .labelsHidden()
        .frame(width: 120)
    }

    private func field(_ placeholder: String, text: Binding<String>, width: CGFloat) -> some View {
        TextField(placeholder, text: text)
            .textFieldStyle(.roundedBorder)
            .frame(width: width)
    }

    /// "Unknown" is a real answer people look for, so it is a choice rather
    /// than the absence of one.
    private enum CountryChoice: Hashable {
        case any
        case unplaced
        case code(String)
    }

    private var countryBinding: Binding<CountryChoice> {
        Binding(
            get: {
                if model.logFilter.isUnplacedCountryOnly { return .unplaced }
                if let code = model.logFilter.country { return .code(code) }
                return .any
            },
            set: { choice in
                switch choice {
                case .any:
                    model.logFilter.country = nil
                    model.logFilter.isUnplacedCountryOnly = false
                case .unplaced:
                    model.logFilter.country = nil
                    model.logFilter.isUnplacedCountryOnly = true
                case .code(let code):
                    model.logFilter.country = code
                    model.logFilter.isUnplacedCountryOnly = false
                }
            }
        )
    }
}

/// The top-right panel: how much was seen, and how much of it can be trusted.
/// Lets content scroll when its box is too small for it, and otherwise leaves
/// it exactly as it was -- no scroll bars, no bounce, no change in layout.
struct AgentFitsOrScrolls: ViewModifier {
    @ViewBuilder
    func body(content: Content) -> some View {
        let scroller = ScrollView(.vertical) {
            content.frame(maxWidth: .infinity, alignment: .leading)
        }
        // Ventura is still supported, and the "do not bounce when it already
        // fits" behaviour arrived in 13.3. Without it the panel is still
        // whole; it just rubber-bands when there is nothing to scroll to.
        if #available(macOS 13.3, *) {
            scroller.scrollBounceBehavior(.basedOnSize)
        } else {
            scroller
        }
    }
}

struct AgentOverviewPanel: View {
    let summary: AgentPeriodSummary
    let coverage: CoverageSummary
    let monitoringStatus: String
    let storage: ObservationStoreStatistics?
    let threats: ThreatReport
    let outboundCandidates: OutboundCandidateReport?
    /// Whether this period leans on hours whose individual records have aged
    /// out. The store answered this and the view model published it; nothing
    /// displayed it, so the connection log for an old period looked empty for
    /// no stated reason. Found on 2026-08-24 while splitting this file.
    let usesRolledUpHistory: Bool
    /// The threat tile is where the eye lands on a match; the list is a tab
    /// away, so the tile takes the reader there.
    let openThreats: () -> Void
    /// The candidates are listed in Insights, so the anomaly tile goes there.
    let openInsights: () -> Void
    /// The honeypot card is in Insights too, below the fold.
    let openHoneypots: () -> Void
    /// The counting tiles go to the rows they count. The log shares this
    /// tab's period, so what opens is the same period.
    let openLog: () -> Void
    /// The gaps are drawn on the timeline beside this panel.
    let showGaps: () -> Void
    @ObservedObject private var decoyWatch = AgentDecoyWatchModel.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L("This period at a glance"))
                .font(.title3.weight(.semibold))

            // Collection state sits with the numbers it produced. It used to
            // live on a separate tab, which meant the charts could be read
            // without ever seeing that collection had stopped.
            VStack(alignment: .leading, spacing: 4) {
                Label(monitoringStatus, systemImage: "dot.radiowaves.left.and.right")
                    .font(.callout.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
                if let storage {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text(storageDescription(storage))
                            Spacer(minLength: 8)
                            if let startedAt = storage.monitoringStartedAt {
                                Text(monitoringStartDescription(startedAt))
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(storageDescription(storage))
                            if let startedAt = storage.monitoringStartedAt {
                                Text(monitoringStartDescription(startedAt))
                            }
                        }
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
            }

            LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 130), spacing: 10)],
                alignment: .leading,
                spacing: 10
            ) {
                logLink(tile(L("Connections"), summary.sessionCount.formatted(),
                     "point.3.connected.trianglepath.dotted"))
                logLink(tile(L("Applications"), summary.applicationCount.formatted(), "app.dashed"))
                logLink(tile(L("Destinations"), summary.destinationCount.formatted(), "network"))
                logLink(tile(L("Received"), trafficValue(summary.bytesIn), "arrow.down.circle"))
                logLink(tile(L("Sent"), trafficValue(summary.bytesOut), "arrow.up.circle"))
                Button(action: openInsights) {
                    tile(
                        L("Outbound anomalies"), summary.outboundAnomalyCount.formatted(),
                        summary.outboundAnomalyCount > 0
                            ? "exclamationmark.arrow.triangle.2.circlepath" : "checkmark.shield"
                    )
                    .contentShape(Rectangle())
                    .agentHoverPopover {
                        AgentOutboundAnomalyList(
                            records: summary.outboundAnomalies, total: summary.outboundAnomalyCount,
                            usual: summary.outboundBaseline, candidates: outboundCandidates
                        )
                    }
                }
                .buttonStyle(.plain)
                .onHover { inside in
                    if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
                }
                .accessibilityHint(L("Open the Insights tab"))
                link(L("Show the unwatched times on the timeline"), showGaps) {
                    tile(L("Monitored"), "\(Int((coverage.share * 100).rounded()))%", "clock.badge.checkmark")
                        .agentHoverPopover { AgentCoverageGapList(coverage: coverage) }
                }
                // In the ordinary style whatever the value. A low share is a
                // fact about the traffic -- browsers resolving over DoH,
                // connections to literal addresses -- not a fault, and
                // colouring it as one would teach the reader to ignore colour.
                tile(
                    L("Destination names"),
                    summary.destinationNames.share.map { "\(Int(($0 * 100).rounded()))%" } ?? "—",
                    "tag"
                )
                // Nothing to open: there is no list behind this number. The
                // reason a share is low is what a reader needs, so it is here.
                .agentHoverPopover(isEnabled: destinationNamesNote != nil) {
                    Text(destinationNamesNote?.full ?? "")
                        .font(.callout)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(width: 340, alignment: .leading)
                }
                // A dash, not a zero, when nothing checked. Zero is an answer
                // and this would not be one.
                Button(action: openThreats) {
                    tile(
                        L("Threats"),
                        threats.wasChecked ? threats.destinationCount.formatted() : "—",
                        threats.wasChecked && threats.destinationCount > 0
                            ? "exclamationmark.triangle.fill" : "shield"
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .onHover { inside in
                    if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
                }
                .help(L("Open the Threats tab"))
                .accessibilityHint(L("Open the Threats tab"))
                link(L("Open the honeypot card in the Insights tab"), openHoneypots) {
                    tile(L("Honeypots"), honeypotValue, honeypotSymbol)
                        .agentHoverPopover {
                            AgentDecoyPeriodDetail(
                                state: decoyWatch.state, attempts: honeypotAttempts,
                                mayHaveDropped: decoyWatch.log.mayHaveDropped(from: summary.periodStart)
                            )
                        }
                }
            }

            Spacer(minLength: 0)

            // No threat intelligence here on purpose. This agent classifies
            // nothing on its own, and a panel that looked like a verdict would
            // be inventing one.
            AgentRolledUpHistoryNote(applies: usesRolledUpHistory)

            if let note = destinationNamesNote {
                // Short on screen, whole on hover. The panel has a fixed
                // height beside the globe, and a paragraph here pushed the
                // privacy line below it off the bottom.
                Label(note.short, systemImage: "tag")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(note.full)
                    .accessibilityHint(note.full)
            }

            VStack(alignment: .leading, spacing: 5) {
                Label(
                    L("Packet contents are never collected."),
                    systemImage: "lock"
                )
                if !threats.wasChecked {
                    Label(AgentThreatPanel.reason(threats.availability), systemImage: "info.circle")
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        // The row gives this panel a fixed height so it lines up with the
        // globe beside it. On a narrow window the tiles wrap onto more rows
        // and the content needs more than that -- and what fell off the
        // bottom was "Packet contents are never collected.", the one line on
        // this screen that makes a promise (seen 2026-09-13, P3-109).
        //
        // Scrolling only when it does not fit: the height contract with the
        // globe is kept, and nothing is silently cut.
        .modifier(AgentFitsOrScrolls())
        .agentSection()
    }

    /// The counts behind the destination-name tile, and why the chart under
    /// it can look like addresses when most destinations have a name.
    ///
    /// Both shares, because the chart is ordered by connections and the two
    /// can be nothing alike: 93% by destination and 11% by connection on the
    /// Windows machine this card was first built for. The destinations that
    /// resolve are the majority; the ones that do not -- devices on the local
    /// network, broadcast, multicast -- make most of the connections.
    ///
    /// It says the count is by address because the Destinations tile beside
    /// it is not: with destinations shown by name it counts names, and on the
    /// screen that prompted this the tile read 255 while this said 248, with
    /// nothing to say which was right. Both are.
    private var destinationNamesNote: (short: String, full: String)? {
        let names = summary.destinationNames
        guard names.total > 0 else { return nil }
        let byConnections = names.connectionShare.map { "\(Int(($0 * 100).rounded()))%" }
        let short = byConnections.map {
            L("Destinations without a name are shown as addresses. Counted by connections: %@.", $0)
        } ?? L("Destinations without a name are shown as addresses.")
        let full = L(
            "Counted by IP address, %lld of %lld destinations have a name; the rest are shown as IP addresses. The Destinations tile counts names while destinations are shown by name, so its number can differ. The chart is ordered by connections, and destinations that rarely have a name, such as devices on your network, broadcast and multicast, tend to make the most connections. So it can look like mostly addresses even when most destinations have a name.",
            names.named, names.total
        )
        return (short, full)
    }

    private func storageDescription(_ statistics: ObservationStoreStatistics) -> String {
        let size = ByteCountFormatter.string(fromByteCount: statistics.fileSizeBytes, countStyle: .file)
        return L(
            "%lld recent records · %lld hourly totals · %@ on disk",
            statistics.rawCount,
            statistics.rolledUpCount,
            size
        )
    }

    private static let monitoringStartFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy/MM/dd HH:mm"
        return formatter
    }()

    private func monitoringStartDescription(_ date: Date) -> String {
        L("Monitoring started: %@", Self.monitoringStartFormatter.string(from: date))
    }

    private func trafficValue(_ bytes: UInt64) -> String {
        let value = ByteCountFormatter.string(
            fromByteCount: Int64(clamping: bytes), countStyle: .binary
        )
        // A close report carries the byte counters. If even one close report
        // is missing, the measured total is a lower bound rather than an exact
        // zero for that flow.
        return summary.observationsWithoutBytes > 0 ? "≥ \(value)" : value
    }

    /// The honeypot attempts in this period. Kept by the app, not the
    /// database, so counted here for the panel's period.
    private var honeypotAttempts: [DecoyAttempt] {
        guard decoyWatch.isEnabled else { return [] }
        return decoyWatch.log.attempts(from: summary.periodStart, to: summary.periodEnd)
    }

    private var honeypotValue: String {
        decoyWatch.glance(from: summary.periodStart, to: summary.periodEnd).count ?? "—"
    }

    private var honeypotSymbol: String {
        if !honeypotAttempts.isEmpty { return "exclamationmark.shield.fill" }
        return decoyWatch.state == .watching ? "checkmark.shield" : "shield.slash"
    }

    /// The tiles that open the connection log.
    private func logLink(_ content: some View) -> some View {
        link(L("Open the Connection log tab"), openLog) { content }
            .help(L("Open the Connection log tab for this period"))
    }

    private func link<Content: View>(
        _ hint: String, _ action: @escaping () -> Void, @ViewBuilder _ content: () -> Content
    ) -> some View {
        Button(action: action) { content().contentShape(Rectangle()) }
            .buttonStyle(.plain)
            .onHover { inside in
                if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
            }
            .accessibilityHint(hint)
    }

    private func tile(_ title: String, _ value: String, _ symbol: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(title, systemImage: symbol)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Text(value)
                .font(.system(size: 24, weight: .semibold, design: .rounded))
                .contentTransition(.numericText())
                .lineLimit(1)
                .minimumScaleFactor(0.6)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.primary.opacity(0.05))
        )
        .agentCopyMenu { AgentClipboard.lines([title, value]) }
    }
}

/// The smallest the window may be made.
///
/// Measured, not chosen. At the old 900x620 two things were cut off: the
/// globe's speed controls ran off the leading edge of the card that holds
/// them, and "Packet contents are never collected." fell out of the bottom of
/// the summary card. The user resized the window until nothing was clipped,
/// and that size was read back from the window server: 1169x765 on
/// 2026-09-13.
///
/// The layout no longer breaks below this -- the controls fold and the
/// summary scrolls -- so this is where the window is *comfortable*, not where
/// it stops working. It fits a 13-inch built-in display (1372x892 points,
/// less the menu bar).
enum AgentWindowMetrics {
    static let minimumWidth: CGFloat = 1170
    static let minimumHeight: CGFloat = 765
}

final class ObservationWindowController: NSWindowController, NSWindowDelegate {
    private static let retentionDefaultsKey = "localHistoryRetentionDays"

    static var configuredRetentionDays: Int {
        get {
            let value = UserDefaults.standard.integer(forKey: retentionDefaultsKey)
            return ObservationRetention.allowedRetentionDays.contains(value) ? value : 30
        }
        set {
            guard ObservationRetention.allowedRetentionDays.contains(newValue) else { return }
            UserDefaults.standard.set(newValue, forKey: retentionDefaultsKey)
        }
    }

    @MainActor private let model: AgentMainViewModel
    private let onClose: () -> Void

    @MainActor
    init(
        store: ObservationStore?,
        ollama: AgentOllamaController,
        updates: AgentUpdateController,
        openInstaller: @escaping () -> Void,
        onClose: @escaping () -> Void = {}
    ) {
        let model = AgentMainViewModel(store: store, ollama: ollama)
        self.model = model
        self.onClose = onClose
        let hostingController = NSHostingController(rootView: AgentMainView(
            model: model, updates: updates, openInstaller: openInstaller
        ))
        let window = NSWindow(contentViewController: hostingController)
        window.title = "EgressView Agent"
        window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
        // Bigger than before: the analysis tab now shows five panels at once,
        // and the old default made each of them too short to read.
        window.setContentSize(NSSize(width: 1180, height: 820))
        window.minSize = NSSize(
            width: AgentWindowMetrics.minimumWidth, height: AgentWindowMetrics.minimumHeight
        )
        super.init(window: window)
        window.delegate = self
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    @MainActor
    func show() {
        showWindow(nil)
        window?.center()
        window?.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)
        // Closing the window set this false and nothing set it back, so a
        // window opened a second time stayed on its initial snapshot.
        model.isWindowVisible = true
        model.start()
    }

    @MainActor
    func updateMonitoringStatus(_ status: AgentMonitoringStatus) {
        model.setMonitoringStatus(status)
    }

    /// New connections have been recorded. The log follows them if it is the
    /// screen being looked at.
    @MainActor
    func observationsArrived(_ observations: [ConnectionObservation]) {
        model.observationsArrived(observations)
    }

    @MainActor
    func showStorageError(_ message: String) {
        model.showStorageError(message)
    }

    func showStorageNotice(_ message: String) {
        model.showStorageNotice(message)
    }

    @MainActor
    /// Miniaturised counts as not visible. The window is still "loaded", but
    /// querying and redrawing for a dock icon is work spent on nobody.
    /// Whether anyone was in a position to look for threats. Held on the model
    /// so a period nobody checked is never presented as a clean one.
    func setThreatAvailability(_ availability: ThreatIntelAvailability) {
        model.threatAvailability = availability
        model.refresh()
    }

    func windowDidMiniaturize(_ notification: Notification) {
        model.isWindowVisible = false
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        model.isWindowVisible = true
        model.refresh()
    }

    func windowWillClose(_ notification: Notification) {
        model.isWindowVisible = false
        model.stop()
        // Released a turn later, not here. AppKit is still closing this window
        // when `windowWillClose` runs, and the callback drops the last
        // reference to the controller that owns it.
        DispatchQueue.main.async { [onClose] in onClose() }
    }
}

/// The Monitored tile's popover: when this period was not watched.
struct AgentCoverageGapList: View {
    static let shown = 5
    let coverage: CoverageSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if coverage.gaps.isEmpty {
                Text(L("Watched for the whole period.")).font(.callout.weight(.semibold))
            } else {
                Text(L("Not watched, longest first")).font(.callout.weight(.semibold))
                Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
                    ForEach(Array(coverage.gaps.prefix(Self.shown)), id: \.self) { gap in
                        GridRow {
                            Text(DateFormatter.localizedString(from: gap.start, dateStyle: .short, timeStyle: .short))
                            Text(Self.duration(gap.duration)).foregroundStyle(.secondary)
                        }
                    }
                }
                .font(.caption)
                if coverage.gaps.count > Self.shown {
                    note(L("%lld shorter one(s) are not listed.", coverage.gaps.count - Self.shown))
                }
                if coverage.asleep > 0 {
                    note(L("The Mac was asleep for %@ of this period; nothing runs then.", Self.duration(coverage.asleep)))
                }
                note(L("Click to show them on the timeline."))
            }
        }
        .frame(width: 300, alignment: .leading)
    }

    private static func duration(_ seconds: TimeInterval) -> String {
        let formatter = DateComponentsFormatter()
        formatter.allowedUnits = seconds >= 3_600 ? [.day, .hour, .minute] : [.minute, .second]
        formatter.unitsStyle = .abbreviated
        formatter.maximumUnitCount = 2
        return formatter.string(from: seconds) ?? ""
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}

/// A short outline around a view, to show where a click sent the reader.
struct AgentFlashOutline: ViewModifier {
    @Binding var isOn: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(Color.accentColor, lineWidth: 3)
                    .opacity(isOn ? 1 : 0)
                    .allowsHitTesting(false)
            )
            .onChange(of: isOn) { on in
                guard on else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) {
                    if reduceMotion { isOn = false } else { withAnimation(.easeOut(duration: 0.4)) { isOn = false } }
                }
            }
            .animation(reduceMotion ? nil : .easeIn(duration: 0.15), value: isOn)
    }
}
