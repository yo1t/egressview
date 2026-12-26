import SwiftUI

/// Across the top of every tab while a newer version is ready to install.
public struct AgentUpdateBanner: View {
    private let version: String
    private let running: String
    private let openInstaller: () -> Void
    private let dismiss: () -> Void

    public init(
        version: String, running: String, openInstaller: @escaping () -> Void, dismiss: @escaping () -> Void
    ) {
        self.version = version
        self.running = running
        self.openInstaller = openInstaller
        self.dismiss = dismiss
    }

    public var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "arrow.down.circle.fill").foregroundStyle(.tint).accessibilityHidden(true)
            Text(L("Version %1$@ of EgressView Agent is ready to install. This Mac has %2$@.", version, running))
            Text(L("Monitoring stops briefly while it installs."))
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer(minLength: 8)
            Button(L("Open installer"), action: openInstaller)
                .buttonStyle(.borderedProminent)
            Button(L("Dismiss"), action: dismiss)
                .help(L("Hides this until a newer version comes. The menu and Settings still offer this one."))
        }
        .font(.callout)
        .controlSize(.small)
        .padding(.horizontal, 22)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.accentColor.opacity(0.1))
        .accessibilityElement(children: .contain)
    }
}
