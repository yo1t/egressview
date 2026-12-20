import SwiftUI

/// Whether this Mac is being watched, beside the honeypot badge and on every
/// tab. The sentence under "This period at a glance" says the same, but only
/// on one of them.
public struct AgentMonitoringBadge: View {
    public enum State: CaseIterable, Sendable {
        /// Connections are being recorded.
        case active
        /// Asked for, and not yet known to be recording.
        case starting
        /// Not recording, or somebody has to do something first.
        case needsAttention
        /// The user switched it off.
        case paused
    }

    let state: State
    let detail: String

    /// `detail` is the full sentence, with what to do if anything has to be.
    public init(state: State, detail: String) {
        self.state = state
        self.detail = detail
    }

    public var body: some View {
        face
            .contentShape(Capsule())
            .agentHoverPopover { AgentMonitoringDetail(state: state, detail: detail) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(title)
            .accessibilityValue(detail)
    }

    /// The badge without the pointer's popover, which an offscreen renderer
    /// cannot draw.
    public var face: some View {
        Label {
            Text(title)
        } icon: {
            Image(systemName: symbol).foregroundStyle(tint)
        }
        .font(.callout)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .fixedSize()
        .background(tint.opacity(0.12), in: Capsule())
    }

    private var title: String {
        switch state {
        case .active: return L("Monitoring is on")
        case .starting: return L("Checking monitoring")
        case .needsAttention: return L("Needs attention")
        case .paused: return L("Monitoring paused")
        }
    }

    // A shape for each, so that the states differ without the colour.
    private var symbol: String {
        switch state {
        case .active: return "checkmark.circle.fill"
        case .starting: return "circle.dotted"
        case .needsAttention: return "exclamationmark.triangle.fill"
        case .paused: return "pause.circle.fill"
        }
    }

    private var tint: Color {
        switch state {
        case .active: return .green
        case .needsAttention: return .red
        case .starting, .paused: return .secondary
        }
    }
}

public struct AgentMonitoringDetail: View {
    let state: AgentMonitoringBadge.State
    let detail: String

    public init(state: AgentMonitoringBadge.State, detail: String) {
        self.state = state
        self.detail = detail
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L("Monitoring status")).font(.headline)
            Text(detail).font(.callout).fixedSize(horizontal: false, vertical: true)
            if let note {
                Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var note: String? {
        switch state {
        case .active:
            return L("Connections made by apps on this Mac are being recorded. If nothing is recorded for half an hour while this Mac is awake, this changes to \"Needs attention\".")
        case .paused:
            return L("Nothing is recorded while monitoring is paused. Choose \"Network monitoring\" from the EgressView icon in the menu bar to start it again.")
        case .starting, .needsAttention:
            return nil
        }
    }
}
