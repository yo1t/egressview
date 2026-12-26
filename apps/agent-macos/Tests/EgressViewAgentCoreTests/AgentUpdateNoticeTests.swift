import AppKit
import SwiftUI
import XCTest
@testable import EgressViewAgentCore
@testable import EgressViewAgentUI

final class AgentUpdateNoticeTests: XCTestCase {
    func testOnlyANewerVersionIsAnnounced() {
        func announced(_ available: String?, dismissed: String? = nil) -> String? {
            AgentUpdateNotice.versionToAnnounce(available: available, running: "0.5.179", dismissed: dismissed)
        }
        XCTAssertEqual(announced("0.5.180"), "0.5.180")
        XCTAssertEqual(announced("0.6.0"), "0.6.0")
        // By number, not by letter.
        XCTAssertEqual(AgentUpdateNotice.versionToAnnounce(available: "0.5.10", running: "0.5.9", dismissed: nil), "0.5.10")
        for version in [nil, "0.5.179", "0.5.178", "not-a-version"] { XCTAssertNil(announced(version)) }
    }

    func testClosingTheNoticeHoldsUntilTheNextVersion() {
        XCTAssertNil(AgentUpdateNotice.versionToAnnounce(available: "0.5.180", running: "0.5.179", dismissed: "0.5.180"))
        XCTAssertEqual(
            AgentUpdateNotice.versionToAnnounce(available: "0.5.181", running: "0.5.179", dismissed: "0.5.180"), "0.5.181"
        )
    }

    func testAVersionIsNotifiedOnce() {
        func notified(_ available: String, dismissed: String? = nil, notified: String? = nil) -> String? {
            AgentUpdateNotice.versionToNotify(
                available: available, running: "0.5.179", dismissed: dismissed, notified: notified
            )
        }
        XCTAssertEqual(notified("0.5.180"), "0.5.180")
        XCTAssertNil(notified("0.5.180", notified: "0.5.180"))
        XCTAssertNil(notified("0.5.180", dismissed: "0.5.180"))
        XCTAssertNil(notified("0.5.179"))
        XCTAssertEqual(notified("0.5.181", notified: "0.5.180"), "0.5.181")
    }

    func testANewVersionIsToldOnADayAtItsLimit() {
        XCTAssertFalse(AgentNotificationKind.newVersion.countsTowardDailyLimit)
        XCTAssertFalse(AgentNotificationKind.monitoring.countsTowardDailyLimit)
        XCTAssertTrue(AgentNotificationKind.threat.countsTowardDailyLimit)
        var limiter = AgentNotificationLimiter()
        let now = Date()
        for index in 0..<5 { XCTAssertTrue(limiter.consume(key: "\(index)", now: now, dailyLimit: .five)) }
        XCTAssertFalse(limiter.consume(key: "threat", now: now, dailyLimit: .five))
        XCTAssertTrue(limiter.consume(
            key: "update-0.5.180", now: now, dailyLimit: .five,
            countsTowardDailyLimit: AgentNotificationKind.newVersion.countsTowardDailyLimit
        ))
    }

    @MainActor
    func testTheBannerStaysOnOneLineAtTheNarrowestWindow() {
        let banner = AgentUpdateBanner(version: "0.5.180", running: "0.5.179", openInstaller: {}, dismiss: {})
        let narrow = NSHostingView(rootView: banner.frame(width: 1170))
        let wide = NSHostingView(rootView: banner.frame(width: 2000))
        XCTAssertGreaterThan(narrow.fittingSize.height, 0)
        XCTAssertEqual(narrow.fittingSize.height, wide.fittingSize.height, accuracy: 0.5)
    }
}
