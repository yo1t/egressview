import SwiftUI

/// The badge at the top right of the Insights tab once the AWS sign-in has
/// ended. A click opens AWS's own page. The code to compare is shown here too:
/// the person approves in the browser only what matches it, and the place that
/// also shows it is further down the tab, out of sight.
public struct AgentAWSSignInBadge: View {
    let userCode: String?
    let isRunning: Bool
    let failure: String?
    let canSignIn: Bool
    let signIn: () -> Void
    let openAgain: () -> Void
    let cancel: () -> Void
    @State private var isHovered = false

    public init(
        userCode: String?, isRunning: Bool, failure: String?, canSignIn: Bool,
        signIn: @escaping () -> Void, openAgain: @escaping () -> Void, cancel: @escaping () -> Void
    ) {
        self.userCode = userCode
        self.isRunning = isRunning
        self.failure = failure
        self.canSignIn = canSignIn
        self.signIn = signIn
        self.openAgain = openAgain
        self.cancel = cancel
    }

    public var body: some View {
        Group {
            if let userCode { approving(userCode) } else { ended }
        }
        .frame(maxWidth: 380, alignment: .trailing)
    }

    private var ended: some View {
        Button(action: signIn) {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: failure ?? L("The AWS sign-in has ended."))
                        .font(.callout.weight(.semibold))
                        .fixedSize(horizontal: false, vertical: true)
                    Text(isRunning ? L("Signing in...") : L("Click to sign in in the browser"))
                        .font(.caption).underline(!isRunning)
                }
                if isRunning {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.up.forward.square")
                }
            }
            .foregroundStyle(.orange)
            .multilineTextAlignment(.leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(background)
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .disabled(isRunning || !canSignIn)
        .onHover { isHovered = $0 }
        .help(L("AWS's own page opens in the browser. EgressView never sees your password."))
    }

    private func approving(_ code: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L("A browser window opened. Check that it shows this code, then allow access."))
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            Text(verbatim: code)
                .font(.system(.title3, design: .monospaced).weight(.semibold))
                .textSelection(.enabled)
            HStack {
                Button(L("Open the sign-in page again"), action: openAgain)
                Button(L("Cancel sign-in"), action: cancel)
            }
            .controlSize(.small)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(background)
    }

    private var background: some View {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(Color.orange.opacity(isHovered && !isRunning ? 0.22 : 0.12))
    }
}
