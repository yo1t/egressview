import EgressViewAgentCore
@testable import EgressViewNetworkExtension
import XCTest

final class NetworkFlowObservationMapperTests: XCTestCase {
    func testMapsMetadataWithoutInventingByteCounts() {
        let observedAt = Date(timeIntervalSince1970: 200)
        let metadata = SocketFlowMetadata(
            networkProtocol: .udp,
            localAddress: "2001:db8::10",
            localPort: 51_000,
            remoteAddress: "2606:4700:4700::1111",
            remotePort: 443,
            processID: 42,
            processName: "browser",
            bundleID: "com.example.browser"
        )

        let observation = NetworkFlowObservationMapper().map(metadata, observedAt: observedAt)

        XCTAssertEqual(observation.networkProtocol, .udp)
        XCTAssertEqual(observation.remoteAddress, "2606:4700:4700::1111")
        XCTAssertEqual(observation.processID, 42)
        XCTAssertEqual(observation.bundleID, "com.example.browser")
        XCTAssertEqual(observation.collector, .networkExtension)
        XCTAssertEqual(observation.confidence, .exact)
        XCTAssertNil(observation.bytesIn)
        XCTAssertNil(observation.bytesOut)
        XCTAssertEqual(observation.firstObservedAt, observedAt)
        XCTAssertEqual(observation.lastObservedAt, observedAt)
    }

    func testAFlowWithoutAnOwnerIsNamedOnlyForFileSharing() {
        for port: UInt16 in [445, 139, 2049] {
            XCTAssertEqual(NetworkExtensionFlowAdapter.nameWithoutOwner(remotePort: port), "macOS (file sharing)")
        }
        // An empty owner is not proof of the kernel: nothing else may look
        // like a part of macOS.
        for port: UInt16 in [0, 22, 80, 443, 3389, 8445] {
            XCTAssertEqual(NetworkExtensionFlowAdapter.nameWithoutOwner(remotePort: port), "unknown")
        }
    }
}
