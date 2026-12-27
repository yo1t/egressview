import EgressViewAgentCore
import Foundation
import XCTest
@testable import EgressViewAgentUI

/// P3-225: requests from the internet, and whether this Mac is on it directly.
final class InternetArrivalsTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000 / 120 * 120)

    // Documentation ranges count as non-public, so the senders are others.
    private func arrive(
        _ counter: inout InternetArrivalCounter, from source: String = "8.8.8.8", port sourcePort: UInt16 = 40_000,
        local: String = "9.9.9.9", to port: UInt16 = 22, _ networkProtocol: InternetProtocol = .tcp, at offset: TimeInterval = 1
    ) {
        counter.record(networkProtocol: networkProtocol, sourceAddress: source, sourcePort: sourcePort,
                       destinationAddress: local, destinationPort: port, at: start.addingTimeInterval(offset))
    }

    func testインターネットからの要求だけを数え_LANとCGNATとUDPは数えない() {
        var counter = InternetArrivalCounter()
        arrive(&counter)
        arrive(&counter, from: "1.1.1.1", to: 3389)
        for source in ["192.168.1.7", "10.0.0.4", "100.64.3.2", "169.254.1.1", "9.9.9.9"] { arrive(&counter, from: source) }
        arrive(&counter, from: "8.8.4.4", .udp)
        let hour = counter.lastHour(now: start.addingTimeInterval(60))
        XCTAssertEqual([hour.requests, hour.sources, hour.decoyRequests], [2, 2, 1])
        XCTAssertEqual(hour.decoyPorts, [.init(port: 3389, requests: 1)])
        XCTAssertEqual(hour.otherPorts, [.init(port: 22, requests: 1)])
        XCTAssertEqual(hour.lastLocalAddress, "9.9.9.9")
    }

    func test返事が無くて送り直された要求は_1件と数える() {
        var counter = InternetArrivalCounter()
        for offset in [1.0, 2, 4, 8, 119, 121] { arrive(&counter, at: offset) }
        XCTAssertEqual(counter.lastHour(now: start.addingTimeInterval(130)).requests, 1)
        arrive(&counter, port: 40_001, at: 131)
        XCTAssertEqual(counter.lastHour(now: start.addingTimeInterval(132)).requests, 2)
    }

    func testIPv6で同じ家の機器はインターネットからと数えない() {
        let local = "2400:1234:5678:9a01::10"
        XCTAssertFalse(InternetArrivalCounter.isFromInternet("2400:1234:5678:9a01::20", to: local))
        XCTAssertFalse(InternetArrivalCounter.isFromInternet("2400:1234:5678:9aff::20", to: local), "同じ家の別の区画")
        XCTAssertTrue(InternetArrivalCounter.isFromInternet("2400:1234:5678:9b01::20", to: local))
        XCTAssertFalse(InternetArrivalCounter.isFromInternet("fe80::1%en0", to: local))
        XCTAssertFalse(InternetArrivalCounter.isFromInternet("not-an-address", to: local))
    }

    func test1時間より前は忘れる() {
        var counter = InternetArrivalCounter()
        arrive(&counter)
        XCTAssertEqual(counter.lastHour(now: start.addingTimeInterval(3_500)).requests, 1)
        let later = counter.lastHour(now: start.addingTimeInterval(3_700))
        XCTAssertEqual(later.requests, 0)
        XCTAssertNil(later.lastAt)
        XCTAssertNil(later.lastLocalAddress)
    }

    func test大量に来ても上限で止まり_少なくともと示す() {
        var counter = InternetArrivalCounter()
        for n in 0..<6_000 { arrive(&counter, from: "8.\(n / 65_536).\(n / 256 % 256).\(n % 256)", to: UInt16(1 + n % 40_000)) }
        let hour = counter.lastHour(now: start.addingTimeInterval(60))
        XCTAssertTrue(hour.isAtLeast)
        XCTAssertEqual(hour.requests, 4_096)
        XCTAssertEqual(hour.sources, 1_024)
        XCTAssertEqual(hour.otherPorts.count, 5)
        XCTAssertEqual(hour.decoyPorts.map(\.port), [23, 2323, 3389], "おとりポートは順位によらず残す")
    }

    func test公開のIPv4アドレスが付いているときだけ直接とみなす() {
        func direct(_ interface: String, _ address: String) -> Bool {
            InternetReach.isDirect([.init(interface: "en0", address: "fe80::1%en0"), .init(interface: interface, address: address)])
        }
        XCTAssertTrue(direct("en0", "9.9.9.9"))
        XCTAssertFalse(direct("en0", "172.20.10.2"), "テザリング")
        XCTAssertFalse(direct("en0", "100.64.0.9"), "CGNAT")
        XCTAssertFalse(direct("en0", "2400:1234:5678:9a01::10"), "IPv6は家の中でも公開のアドレス")
        XCTAssertFalse(direct("utun3", "9.9.9.9"), "VPN")
    }

    func testこのMacのアドレスを読める() {
        XCTAssertTrue(InternetReach.localAddresses().allSatisfy {
            !$0.interface.isEmpty && InternetReach.network(of: $0.address) != nil && $0.address != "127.0.0.1"
        })
    }

    func testお知らせはネットワークごとに1回で_前のネットワークに届いた分は知らせない() throws {
        let arrivals = InternetArrivals(requests: 1, sources: 1, lastAt: start, lastLocalAddress: "2400:1:2:3::a")
        let here = [InternetReach.LocalAddress(interface: "en0", address: "2400:1:2:3::b")]
        var notices = InternetArrivalNotices()
        XCTAssertNil(notices.due(arrivals, current: [.init(interface: "en0", address: "192.168.1.5")]), "つなぎ替えた後")
        XCTAssertNil(notices.due(InternetArrivals(requests: 0, sources: 0), current: here))
        let network = try XCTUnwrap(notices.due(arrivals, current: here), "一時アドレスが変わっても同じネットワーク")
        notices.settle(network)
        let restored = try JSONDecoder().decode(InternetArrivalNotices.self, from: JSONEncoder().encode(notices))
        XCTAssertNil(restored.due(arrivals, current: here))
        let elsewhere = InternetArrivals(requests: 1, sources: 1, lastLocalAddress: "9.9.9.9")
        XCTAssertNotNil(restored.due(elsewhere, current: [.init(interface: "en0", address: "9.9.9.9")]))
    }

    @MainActor
    func testモデルは_ふつうの回線では何も出さず_オフと古い答えでも出さない() throws {
        let name = "internet-arrivals-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let watch = AgentDecoyWatchModel(defaults: defaults)
        watch.checkAddresses([.init(interface: "en0", address: "192.168.1.5"), .init(interface: "en0", address: "2400::1")])
        watch.record(InternetArrivals(requests: 0, sources: 0), now: start)
        XCTAssertNil(watch.internet)
        let here = [InternetReach.LocalAddress(interface: "en0", address: "9.9.9.9")]
        watch.checkAddresses(here)
        XCTAssertEqual(watch.internet?.hasArrivals, false)
        watch.record(InternetArrivals(requests: 4, sources: 2, lastAt: start, lastLocalAddress: "9.9.9.9"), now: start)
        XCTAssertEqual(watch.internet?.hasArrivals, true)
        XCTAssertEqual(watch.dueInternetNotice(current: here)?.arrivals.requests, 4)
        watch.isEnabled = false
        XCTAssertNil(watch.internet)
        XCTAssertNil(watch.dueInternetNotice(current: here))
        watch.isEnabled = true
        watch.record(InternetArrivals(requests: 4, sources: 2, lastLocalAddress: "9.9.9.9"), now: start)
        watch.settleInternetNotice(try XCTUnwrap(watch.dueInternetNotice(current: here)).network)
        XCTAssertNil(AgentDecoyWatchModel(defaults: defaults).dueInternetNotice(current: here))
        watch.refresh(now: start.addingTimeInterval(200))
        XCTAssertNil(watch.internet?.arrivals, "答えが古くなったら、届いていないとは言わない")
    }
}
