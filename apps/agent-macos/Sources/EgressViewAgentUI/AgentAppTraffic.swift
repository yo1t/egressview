import EgressViewAgentCore
import SwiftUI

/// The last half hour of traffic by application, as the extension reports it
/// every second. In memory only: it starts again with the app.
@MainActor
public final class AgentAppTrafficModel: ObservableObject {
    public static let shared = AgentAppTrafficModel()

    /// Why there is nothing to draw.
    public enum Availability: Equatable, Sendable {
        case counting
        case waiting
        case countingOff
        case monitoringOff
    }

    @Published public private(set) var history: AppTrafficHistory
    @Published public private(set) var now: Date
    @Published private var monitoringActive = false
    @Published private var countingEnabled = false
    private var lastReportAt: Date?

    /// Two missed answers are not yet a stop; ten seconds without one is.
    private static let reportStaleAfter: TimeInterval = 10

    public init(history: AppTrafficHistory = AppTrafficHistory(), now: Date = Date()) {
        self.history = history
        self.now = now
    }

    public func availability(at now: Date) -> Availability {
        if !monitoringActive { return .monitoringOff }
        if !countingEnabled { return .countingOff }
        guard let lastReportAt, now.timeIntervalSince(lastReportAt) < Self.reportStaleAfter else { return .waiting }
        return .counting
    }

    public func update(monitoringActive: Bool, countingEnabled: Bool, now: Date = Date()) {
        if self.monitoringActive != monitoringActive { self.monitoringActive = monitoringActive }
        if self.countingEnabled != countingEnabled { self.countingEnabled = countingEnabled }
        self.now = now
    }

    public func record(_ report: AppTrafficReport, now: Date = Date()) {
        history.record(report, at: now)
        lastReportAt = now
        self.now = now
    }
}

/// The ten applications with the most traffic in the last half hour, each with
/// its own line. One chart with ten lines would need ten colours nobody can
/// tell apart, and the largest would flatten the other nine.
public struct AgentAppTrafficPanel: View {
    @ObservedObject var model: AgentAppTrafficModel
    @AppStorage("appTrafficPanelCollapsed") private var collapsed = false
    @AppStorage("appTrafficMeasure") private var measure = AppTrafficMeasure.bytes

    let chosen: String?
    let onChoose: (String) -> Void

    /// `chosen` is the application the log below is narrowed to, and
    /// `onChoose` is told which one was clicked, that one included.
    public init(model: AgentAppTrafficModel, chosen: String?, onChoose: @escaping (String) -> Void) {
        self.model = model
        self.chosen = chosen
        self.onChoose = onChoose
    }

    public var body: some View {
        // Moves on even when no report arrives, so that a stop is said rather
        // than left looking like a quiet network.
        TimelineView(.periodic(from: .now, by: 5)) { timeline in
            let now = max(timeline.date, model.now)
            AgentAppTrafficView(
                history: model.history, now: now, availability: model.availability(at: now),
                measure: $measure, collapsed: $collapsed, chosen: chosen, onChoose: onChoose
            )
        }
    }
}

public struct AgentAppTrafficView: View {
    let history: AppTrafficHistory
    let now: Date
    let availability: AgentAppTrafficModel.Availability
    @Binding var measure: AppTrafficMeasure
    @Binding var collapsed: Bool
    let chosen: String?
    let onChoose: (String) -> Void
    @State private var pointed: Pointed?

    struct Pointed: Equatable {
        let application: String
        let step: Int
    }

    public init(
        history: AppTrafficHistory, now: Date, availability: AgentAppTrafficModel.Availability,
        measure: Binding<AppTrafficMeasure>, collapsed: Binding<Bool>,
        chosen: String? = nil, onChoose: @escaping (String) -> Void = { _ in }
    ) {
        self.history = history
        self.now = now
        self.availability = availability
        _measure = measure
        _collapsed = collapsed
        self.chosen = chosen
        self.onChoose = onChoose
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if !collapsed {
                let series = history.top(by: measure, at: now, keeping: chosen)
                if series.isEmpty {
                    Text(emptyText).font(.callout).foregroundStyle(.secondary)
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .top, spacing: 28) {
                            column(Array(series.prefix(5))).frame(minWidth: 430)
                            column(Array(series.dropFirst(5))).frame(minWidth: 430)
                        }
                        column(series)
                    }
                    footer(series)
                }
            }
        }
        .padding(12)
        .background(Color.secondary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
    }

    private var header: some View {
        HStack(spacing: 10) {
            Button { collapsed.toggle() } label: {
                HStack(spacing: 6) {
                    Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                        .font(.caption.weight(.semibold)).frame(width: 12)
                    Text(L("Top 10 apps in the last 30 minutes")).font(.headline)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(collapsed ? L("Collapsed") : L("Expanded"))
            if !collapsed {
                Text(L("Click an app to see only its connections below."))
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer()
            if !collapsed {
                Picker(L("Measure"), selection: $measure) {
                    Text(L("Data volume")).tag(AppTrafficMeasure.bytes)
                    Text(L("Packets")).tag(AppTrafficMeasure.packets)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .fixedSize()
            }
        }
    }

    private func column(_ series: [AppTrafficHistory.Series]) -> some View {
        Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
            if !series.isEmpty {
                GridRow {
                    Text(L("Application"))
                    Text(measure == .bytes ? L("Data volume every 5 seconds") : L("Packets every 5 seconds"))
                    Text(L("Data volume")).gridColumnAlignment(.trailing)
                    Text(L("Packets")).gridColumnAlignment(.trailing)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            ForEach(series) { item in
                let isChosen = item.application == chosen
                GridRow {
                    Button { onChoose(item.application) } label: {
                        HStack(spacing: 4) {
                            if isChosen { Image(systemName: "line.3.horizontal.decrease.circle.fill").foregroundStyle(Color.accentColor) }
                            Text(item.application).fontWeight(isChosen ? .semibold : .regular)
                                .lineLimit(1).truncationMode(.middle)
                        }
                        .frame(width: 130, height: 22, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(isChosen
                          ? L("%@: click to show every app in the log again.", item.application)
                          : L("%@: click to see only its connections in the log.", item.application))
                    .accessibilityLabel(item.application)
                    .accessibilityValue(L("%1$@, %2$@ packets", Self.bytes(item.total.bytes), item.total.packets.formatted()))
                    .accessibilityAddTraits(isChosen ? .isSelected : [])
                    .modifier(ChosenRow(isChosen: isChosen))
                    AgentAppTrafficLine(
                        values: item.steps.map(measure.value),
                        pointed: pointed?.application == item.application ? pointed?.step : nil
                    ) { step in
                        if let step {
                            pointed = Pointed(application: item.application, step: step)
                        } else if pointed?.application == item.application {
                            pointed = nil
                        }
                    }
                    .frame(minWidth: 110, maxWidth: .infinity)
                    .frame(height: 22)
                    .modifier(ChosenRow(isChosen: isChosen) { onChoose(item.application) })
                    Text(Self.bytes(item.total.bytes)).monospacedDigit()
                        .frame(width: 76, height: 22, alignment: .trailing)
                        .modifier(ChosenRow(isChosen: isChosen) { onChoose(item.application) })
                    Text(item.total.packets.formatted()).monospacedDigit()
                        .frame(width: 80, height: 22, alignment: .trailing)
                        .modifier(ChosenRow(isChosen: isChosen) { onChoose(item.application) })
                }
                .font(.callout)
            }
        }
    }

    /// What the pointer is on, or else what the figures are.
    private func footer(_ series: [AppTrafficHistory.Series]) -> some View {
        HStack(spacing: 14) {
            if let pointed, let item = series.first(where: { $0.application == pointed.application }),
               item.steps.indices.contains(pointed.step) {
                let counts = item.steps[pointed.step]
                Text(L(
                    "%1$@ at %2$@: in %3$@, out %4$@, %5$@ packets", item.application,
                    Self.time.string(from: AppTrafficHistory.time(ofStep: pointed.step, at: now)),
                    Self.bytes(counts.bytesIn), Self.bytes(counts.bytesOut), counts.packets.formatted()
                ))
                .foregroundStyle(.primary)
            } else {
                if availability != .counting {
                    Text(emptyText).foregroundStyle(.orange)
                } else if let since = history.firstRecordedAt,
                          now.timeIntervalSince(since) < Double(AppTrafficHistory.windowSeconds) {
                    Text(L("Counted since %@.", Self.time.string(from: since)))
                }
                Text(L("Each line is scaled to that app's own highest point."))
                let other = history.unattributed(at: now)
                if other.packets > 0 {
                    Text(L("Not tied to one app: %1$@, %2$@ packets", Self.bytes(other.bytes), other.packets.formatted()))
                        .help(L("Incoming connections, and moments when several apps talk to the same server before macOS says which connection is whose."))
                }
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }

    private var emptyText: String {
        switch availability {
        case .counting: return L("No app has sent or received anything yet.")
        case .waiting: return L("Waiting for the first figures from macOS.")
        case .countingOff:
            return L("To see this, turn on \"Count them from packet headers\" in Settings > Data Enrichment. It uses more CPU.")
        case .monitoringOff: return L("Not counting, because network monitoring is not running.")
        }
    }

    private static func bytes(_ value: UInt64) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(clamping: value), countStyle: .binary)
    }

    private static let time: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .none
        formatter.timeStyle = .medium
        return formatter
    }()
}

/// A cell of a row that can be clicked anywhere. The tints of neighbouring
/// cells meet halfway between the columns, so that they read as one row.
/// Without `onClick` the cell is the button itself, which is also the only
/// one VoiceOver stops at.
private struct ChosenRow: ViewModifier {
    let isChosen: Bool
    var onClick: (() -> Void)?

    func body(content: Content) -> some View {
        let tinted = content.background(
            Color.accentColor.opacity(isChosen ? 0.18 : 0).padding(.horizontal, -6).padding(.vertical, -2)
        )
        if let onClick {
            tinted.contentShape(Rectangle().inset(by: -2)).onTapGesture(perform: onClick).accessibilityHidden(true)
        } else {
            tinted
        }
    }
}

/// One application's half hour, oldest on the left.
struct AgentAppTrafficLine: View {
    let values: [UInt64]
    let pointed: Int?
    let onPoint: (Int?) -> Void

    var body: some View {
        Canvas { context, size in
            let baseline = size.height - 1
            var axis = Path()
            axis.move(to: CGPoint(x: 0, y: baseline))
            axis.addLine(to: CGPoint(x: size.width, y: baseline))
            context.stroke(axis, with: .color(.secondary.opacity(0.35)), lineWidth: 1)
            guard values.count > 1, let peak = values.max(), peak > 0 else { return }
            let across = size.width / CGFloat(values.count - 1)
            func point(_ index: Int) -> CGPoint {
                CGPoint(
                    x: CGFloat(index) * across,
                    y: baseline - CGFloat(Double(values[index]) / Double(peak)) * (baseline - 2)
                )
            }
            var line = Path()
            line.move(to: point(0))
            for index in values.indices.dropFirst() { line.addLine(to: point(index)) }
            var area = line
            area.addLine(to: CGPoint(x: size.width, y: baseline))
            area.addLine(to: CGPoint(x: 0, y: baseline))
            area.closeSubpath()
            context.fill(area, with: .color(.accentColor.opacity(0.12)))
            context.stroke(line, with: .color(.accentColor), style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
            if let pointed, values.indices.contains(pointed) {
                let at = point(pointed)
                var rule = Path()
                rule.move(to: CGPoint(x: at.x, y: 0))
                rule.addLine(to: CGPoint(x: at.x, y: baseline))
                context.stroke(rule, with: .color(.secondary), lineWidth: 1)
                let dot = CGRect(x: at.x - 3, y: at.y - 3, width: 6, height: 6)
                context.fill(Path(ellipseIn: dot), with: .color(.accentColor))
            }
        }
        .background(GeometryReader { area in
            Color.clear.contentShape(Rectangle()).onContinuousHover { phase in
                switch phase {
                case .active(let location):
                    let last = max(values.count - 1, 1)
                    let step = Int((location.x / max(area.size.width, 1) * CGFloat(last)).rounded())
                    onPoint(min(max(step, 0), last))
                case .ended: onPoint(nil)
                }
            }
        })
    }
}
