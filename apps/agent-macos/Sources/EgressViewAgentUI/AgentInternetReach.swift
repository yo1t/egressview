import EgressViewAgentCore
import SwiftUI

/// What there is to say about the internet beside the honeypot ports (P3-225).
///
/// Nothing on an ordinary network: a public IPv6 address alone is what every
/// device behind an IPv6 home router has.
public struct AgentInternetGlance: Equatable {
    let isDirect: Bool
    /// Nil when nothing is being counted, which is not the same as none.
    let arrivals: InternetArrivals?

    public init?(isDirect: Bool, arrivals: InternetArrivals?) {
        guard isDirect || (arrivals?.requests ?? 0) > 0 else { return nil }
        self.isDirect = isDirect
        self.arrivals = arrivals
    }

    var hasArrivals: Bool { (arrivals?.requests ?? 0) > 0 }

    var title: String {
        hasArrivals
            ? L("Connection requests are arriving from the internet")
            : L("This Mac is directly on the internet")
    }

    func explanation(isWatching: Bool) -> String {
        guard hasArrivals, let arrivals else {
            let address = L("An internet address belongs to this Mac itself.")
            let arrived = isWatching && arrivals != nil
                ? L("No connection request from outside has arrived in the last hour.")
                : L("Whether anything arrives from outside is not being counted.")
            return L("two.sentences", address, arrived)
        }
        return L(
            "two.sentences", Self.count(arrivals),
            isDirect
                ? L("A device directly on the internet is often tried at random.")
                : L("They got as far as this Mac, past any router.")
        )
    }

    public static func count(_ arrivals: InternetArrivals) -> String {
        let requests = number(arrivals.requests, atLeast: arrivals.isAtLeast)
        let sources = number(arrivals.sources, atLeast: arrivals.isAtLeast)
        guard let last = arrivals.lastAt else {
            return L("%@ in the last hour, from %@ address(es).", requests, sources)
        }
        return L("%@ in the last hour, from %@ address(es), the last at %@.", requests, sources,
                 DateFormatter.localizedString(from: last, dateStyle: .none, timeStyle: .short))
    }

    private static func number(_ value: Int, atLeast: Bool) -> String {
        atLeast ? "≥ \(value.formatted())" : value.formatted()
    }
}

/// The line at the foot of the honeypot card.
struct AgentInternetLine: View {
    let internet: AgentInternetGlance
    let isWatching: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "globe").foregroundStyle(tint)
            VStack(alignment: .leading, spacing: 2) {
                Text(internet.title).font(.callout.weight(.semibold)).foregroundStyle(tint)
                Text(internet.explanation(isWatching: isWatching)).font(.caption).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var tint: Color { internet.hasArrivals ? .orange : .primary }
}

/// The same, opened: which ports, what it does not say, and what to do.
public struct AgentInternetDetail: View {
    let internet: AgentInternetGlance
    let isWatching: Bool

    public init(internet: AgentInternetGlance, isWatching: Bool) {
        self.internet = internet
        self.isWatching = isWatching
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            AgentInternetLine(internet: internet, isWatching: isWatching)
            if internet.hasArrivals, let arrivals = internet.arrivals {
                AgentInternetPorts(arrivals: arrivals)
                note(L("These are requests that arrived. The count does not say whether anything answered, or was broken into. An app you opened to the outside gets them too."))
            }
            note(L("What you can do: turn on the macOS firewall, and turn off the sharing you do not use (screen sharing, file sharing, remote login) in System Settings."))
            note(L("Counted, not listed one by one, and never sent to your Hub or to AI."))
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}

/// Which ports were tried. Also what a notice about them keeps in the history.
public struct AgentInternetPorts: View {
    let arrivals: InternetArrivals

    public init(arrivals: InternetArrivals) { self.arrivals = arrivals }

    public var body: some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
            row(L("Honeypot ports"), arrivals.decoyRequests, Self.services(arrivals))
            row(L("Other ports"), arrivals.requests - arrivals.decoyRequests,
                arrivals.otherPorts.isEmpty ? ""
                    : "TCP " + arrivals.otherPorts.map { String($0.port) }.joined(separator: ", "))
        }
        .font(.caption)
    }

    private func row(_ name: String, _ count: Int, _ what: String) -> some View {
        GridRow {
            Text(name).foregroundStyle(.secondary)
            Text(count.formatted()).monospacedDigit().gridColumnAlignment(.trailing)
            Text(verbatim: what).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    static func services(_ arrivals: InternetArrivals) -> String {
        DecoyService.allCases.compactMap { service in
            let count = arrivals.decoyPorts.filter { service.ports.contains($0.port) }.reduce(0) { $0 + $1.requests }
            return count > 0 ? "\(AgentDecoyDetail.name(service)) \(count.formatted())" : nil
        }.joined(separator: ", ")
    }
}
