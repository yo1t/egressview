import AppKit
import SwiftUI
import XCTest
@testable import EgressViewAgentUI

/// The switch beside the globe's title stays inside its card, in both languages.
@MainActor
final class AgentGlobeHeaderTests: XCTestCase {
    private var previous: String?

    override func setUp() {
        super.setUp()
        previous = UserDefaults.standard.string(forKey: AgentLanguage.defaultsKey)
        AgentStrings.resourceDirectoryOverride = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()   // EgressViewAgentCoreTests
            .deletingLastPathComponent()   // Tests
            .deletingLastPathComponent()   // agent-macos
            .appendingPathComponent("Xcode/Host")
    }

    override func tearDown() {
        UserDefaults.standard.set(previous, forKey: AgentLanguage.defaultsKey)
        super.tearDown()
    }

    private func segmentedControl(in view: NSView) -> NSSegmentedControl? {
        if let control = view as? NSSegmentedControl { return control }
        return view.subviews.lazy.compactMap { self.segmentedControl(in: $0) }.first
    }

    /// What the words take, with the 12 points macOS puts either side of each.
    private func room(for control: NSSegmentedControl) throws -> CGFloat {
        let font = try XCTUnwrap(control.font)
        return (0..<control.segmentCount).reduce(0) { total, index in
            total + ((control.label(forSegment: index) ?? "") as NSString)
                .size(withAttributes: [.font: font]).width + 24
        }
    }

    func testTheSwitchFitsItsWordsAndTheCard() throws {
        // From the narrowest globe card, less its padding, to a wide one.
        for language in [AgentLanguage.english, .japanese] {
            UserDefaults.standard.set(language.rawValue, forKey: AgentLanguage.defaultsKey)
            for width in stride(from: CGFloat(240), through: 620, by: 20) {
                let host = NSHostingView(rootView: AgentGlobeHeader(countryView: .constant(.globe)).frame(width: width))
                host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: host.fittingSize.height))
                host.layoutSubtreeIfNeeded()
                let control = try XCTUnwrap(segmentedControl(in: host))
                // What is drawn: before macOS 26 the frame is 2 points wider on each side.
                let drawn = control.alignmentRect(forFrame: control.frame)
                let place = try XCTUnwrap(control.superview).convert(drawn, to: host)
                let words = try room(for: control)
                let here = "\(language.rawValue) \(width): \(place), words take \(words)"
                XCTAssertGreaterThan(words, 100, here)
                XCTAssertGreaterThanOrEqual(place.minX, -0.5, here)
                XCTAssertLessThanOrEqual(place.maxX, width + 0.5, here)
                XCTAssertGreaterThanOrEqual(place.width + 0.5, words, here)
            }
        }
    }
}
