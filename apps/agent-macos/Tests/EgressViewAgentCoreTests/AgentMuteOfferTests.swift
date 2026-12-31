import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

/// Muting from the Threats tab and the honeypot card (P3-216 C2-S).
@MainActor
final class AgentMuteOfferTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_798_000_000)

    private func finding(
        app: String = "sync", hostname: String? = "files.example.net", confidence: ThreatIndicator.Confidence = .high
    ) -> ThreatFinding {
        let indicator = ThreatIndicator(kind: .domain, value: "example.net", source: "ThreatFox", tag: "test", confidence: confidence)
        return ThreatFinding(
            candidate: ThreatCandidate(
                address: "192.0.2.10", hostname: hostname, processName: app, sessionCount: 3,
                lastObservedAt: now, firstObservedAt: now
            ),
            match: ThreatMatch(indicator: indicator, matchedValue: "example.net")
        )
    }

    private func muting(_ mutes: NotificationMuteList) -> AgentMuting {
        AgentMuting(mutes: mutes, sendsToHub: true, mute: { _, _, _ in true }, unmute: { _ in })
    }

    private func shown(_ finding: ThreatFinding, _ mutes: NotificationMuteList = .init()) -> AgentMuteOffer.Shown {
        AgentMuteOffer(
            .threat(finding, mutes: mutes, now: now), muting: muting(mutes), isTold: finding.confidence == .high, now: now
        ) { _ in }.shown
    }

    func testAMatchIsOfferedAsTheNoticeWouldBe() throws {
        XCTAssertEqual(shown(finding()), .offered)
        XCTAssertEqual(shown(finding(confidence: .low)), .notTold)
        XCTAssertEqual(shown(finding(app: "unknown")), .unknownApplication)

        // Muting what is offered holds back exactly the notice of that match.
        var mutes = NotificationMuteList()
        let subject = try XCTUnwrap(AgentMuteChoice.threat(finding(), mutes: mutes, now: now).subject)
        let mute = try XCTUnwrap(mutes.add(subject, days: 1, now: now))
        let report = ThreatReport(
            findings: [finding(), finding(app: "other")], availability: .checked(indicatorCount: 1, fetchedAt: nil)
        )
        let planner = ThreatNotificationPlanner()
        XCTAssertEqual(planner.held(report, since: now, now: now, mutes: mutes).map(\.finding.candidate.processName), ["sync"])
        XCTAssertEqual(shown(finding(), mutes), .muted(mute))
        XCTAssertEqual(shown(finding(app: "other"), mutes), .offered)
        // One already muted can be taken back, whatever its confidence.
        XCTAssertEqual(shown(finding(confidence: .low), mutes), .muted(mute))
        XCTAssertTrue(mutes.remove(id: mute.id, now: now))
        XCTAssertEqual(shown(finding(), mutes), .offered)
    }

    func testEachDeviceIsOfferedOnceWithAllItTried() throws {
        let attempts = [
            DecoyAttempt(at: now, sourceAddress: "192.0.2.20", ports: [23]),
            DecoyAttempt(at: now, sourceAddress: "192.0.2.21", ports: [3389]),
            DecoyAttempt(at: now, sourceAddress: "192.0.2.20", ports: [3389]),
        ]
        var mutes = NotificationMuteList()
        func offers() -> [AgentMuteChoice] {
            AgentDecoyMuteOffers(attempts: attempts, muting: muting(mutes), now: now) { _ in }.choices
        }
        XCTAssertEqual(offers().map(\.id), ["192.0.2.20", "192.0.2.21"])
        XCTAssertEqual(offers()[0].subject?.ports, [23, 3389])

        // Muted for one port only, a device that tried another is still offered.
        XCTAssertNotNil(mutes.add(try XCTUnwrap(NotificationMuteSubject(attempts[0])), days: 1, now: now))
        XCTAssertNil(offers()[0].obstacle)
        XCTAssertNotNil(mutes.add(try XCTUnwrap(offers()[0].subject), days: 1, now: now))
        XCTAssertEqual(offers()[0].obstacle, .alreadyMuted)
        XCTAssertNil(offers()[1].obstacle)
        XCTAssertEqual(mutes.mute(for: NotificationMuteSubject(attempts[2]), at: now) != nil, true)
    }

    func testTheHubIsMentionedOnlyForWhatItNotifiesAbout() throws {
        let threat = try XCTUnwrap(NotificationMuteSubject(finding()))
        let anomaly = try XCTUnwrap(NotificationMuteSubject(kind: .outboundAnomaly, application: "sync", destination: "files.example.net"))
        XCTAssertNotNil(AgentMuteText.missesHub(threat))
        XCTAssertNil(AgentMuteText.missesHub(anomaly))
    }
}
