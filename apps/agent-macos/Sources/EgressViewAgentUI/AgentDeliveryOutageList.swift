import EgressViewAgentCore
import SwiftUI

/// When delivery to the Hub stood still, newest first: from when to when, why,
/// and what became of the records that were waiting.
public struct AgentDeliveryOutageList: View {
    private static let shown = 6
    private let outages: [AgentDeliveryOutage]

    public init(outages: [AgentDeliveryOutage]) { self.outages = outages }

    public var body: some View {
        if outages.isEmpty {
            Text(L("No stop of five minutes or more has been recorded."))
                .font(.callout).foregroundStyle(.secondary)
        } else {
            ForEach(Array(outages.suffix(Self.shown).reversed().enumerated()), id: \.offset) { _, outage in
                VStack(alignment: .leading, spacing: 2) {
                    Text(Self.period(outage)).font(.callout).monospacedDigit()
                    Text(Self.detail(outage)).font(.callout).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
            Text(L("Stops of five minutes or more. What was waiting is sent once the Hub answers again."))
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    static func period(_ outage: AgentDeliveryOutage, now: Date = Date()) -> String {
        let formatter = DateComponentsFormatter()
        var calendar = Calendar.current
        calendar.locale = AgentStrings.dateLocale
        formatter.calendar = calendar
        formatter.unitsStyle = .short
        formatter.allowedUnits = [.day, .hour, .minute]
        formatter.maximumUnitCount = 2
        let length = formatter.string(from: outage.duration(now: now)) ?? ""
        let start = when(outage.startedAt)
        guard let end = outage.endedAt else { return L("%@ – still stopped (%@)", start, length) }
        let sameDay = Calendar.current.isDate(end, inSameDayAs: outage.startedAt)
        return L("%@ – %@ (%@)", start, when(end, timeOnly: sameDay), length)
    }

    static func detail(_ outage: AgentDeliveryOutage) -> String {
        var parts = [cause(outage.cause), L("up to %lld waiting", outage.peakWaiting)]
        if outage.lost > 0 { parts.append(L("%lld never reached the Hub", outage.lost)) }
        if outage.turnedOff { parts.append(L("ended when you turned delivery off")) }
        return parts.joined(separator: " · ")
    }

    private static func when(_ date: Date, timeOnly: Bool = false) -> String {
        let formatter = DateFormatter()
        formatter.locale = AgentStrings.dateLocale
        formatter.setLocalizedDateFormatFromTemplate(timeOnly ? "jmm" : "MMMdjmm")
        return formatter.string(from: date)
    }

    static func cause(_ cause: AgentDeliveryOutage.Cause) -> String {
        switch cause {
        case .noNetwork: return L("This Mac had no network")
        case .noAnswer: return L("The Hub did not answer")
        case .hubError: return L("The Hub had an error")
        case .authorization: return L("The Hub did not accept this Mac's enrollment")
        case .rateLimited: return L("The Hub asked this Mac to send less often")
        case .refused: return L("The Hub refused what was sent")
        case .incompatible: return L("The Hub and this app are too far apart in version")
        case .clockOff: return L("This Mac's clock was off")
        case .notStored: return L("This Mac could not store what was waiting")
        }
    }
}
