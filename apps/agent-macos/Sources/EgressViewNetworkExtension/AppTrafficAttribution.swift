import EgressViewAgentCore

/// Says which application a counted five-tuple belongs to.
public enum AppTrafficAttribution {
    private struct Remote: Hashable {
        let networkProtocol: InternetProtocol
        let address: String
        let port: UInt16
    }

    /// By the open flow with that very tuple. Failing that -- most TCP flows
    /// are first seen before macOS has chosen their local port -- by the flows
    /// to the same server that do not know theirs, and only when all of those
    /// belong to one application. Otherwise it is not known, and said so.
    public static func report(
        _ sample: PacketByteLedger.Sample, openFlows: [SocketFlowMetadata]
    ) -> AppTrafficReport {
        var report = AppTrafficReport(applications: sample.closed)
        guard !sample.open.isEmpty else { return report }
        var byTuple: [PacketTuple: String] = [:]
        var byRemote: [Remote: Set<String>] = [:]
        for flow in openFlows {
            let key = PacketByteLedger.key(flow)
            if flow.hasLocalEndpoint {
                byTuple[key] = flow.applicationName
            } else {
                byRemote[remote(of: key), default: []].insert(flow.applicationName)
            }
        }
        for (tuple, counts) in sample.open {
            if let application = byTuple[tuple] {
                report.applications[application, default: TrafficCounts()] += counts
            } else if let candidates = byRemote[remote(of: tuple)], candidates.count == 1, let only = candidates.first {
                report.applications[only, default: TrafficCounts()] += counts
            } else {
                report.unattributed += counts
            }
        }
        return report
    }

    private static func remote(of tuple: PacketTuple) -> Remote {
        Remote(networkProtocol: tuple.networkProtocol, address: tuple.destinationAddress, port: tuple.destinationPort)
    }
}

extension SocketFlowMetadata {
    /// As the connection log names it.
    var applicationName: String { processName.isEmpty ? "PID \(processID)" : processName }
}
