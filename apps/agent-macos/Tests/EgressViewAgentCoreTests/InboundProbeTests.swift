import EgressViewNetworkExtension
import Foundation
import XCTest
@testable import EgressViewAgentCore

/// P3-191: a LAN device probing this Mac, counted from packet headers.
final class InboundProbeCounterTests: XCTestCase {
    private let windowStart = Date(timeIntervalSince1970: 1_800_000_000 / 120 * 120)

    private func syn(_ counter: inout InboundProbeCounter, from source: String = "192.168.1.77",
                     to port: UInt16, flags: UInt8 = 0x02, at offset: TimeInterval = 1) {
        counter.record(networkProtocol: .tcp, sourceAddress: source, sourcePort: 40_000, destinationAddress: "192.168.1.53",
                       destinationPort: port, tcpFlags: flags, at: windowStart.addingTimeInterval(offset))
    }

    func test1つの送り元が多くのポートへ接続要求を送ると_窓が終わったあとに1件の要約になる() {
        var counter = InboundProbeCounter()
        for port in UInt16(20)..<UInt16(45) { syn(&counter, to: port) }
        syn(&counter, to: 22)
        XCTAssertTrue(counter.takeCompleted(now: windowStart.addingTimeInterval(60)).isEmpty, "窓の途中では出さない")
        let summaries = counter.takeCompleted(now: windowStart.addingTimeInterval(121))
        XCTAssertEqual(summaries.count, 1)
        XCTAssertEqual(summaries[0].sourceAddress, "192.168.1.77")
        XCTAssertEqual(summaries[0].localAddress, "192.168.1.53")
        XCTAssertEqual(summaries[0].networkProtocol, .tcp)
        XCTAssertEqual(summaries[0].distinctPorts, 25)
        XCTAssertEqual(summaries[0].packets, 26)
        XCTAssertEqual(summaries[0].samplePorts, Array(UInt16(20)..<UInt16(30)))
        XCTAssertEqual(summaries[0].windowStart, windowStart)
        XCTAssertTrue(counter.takeCompleted(now: windowStart.addingTimeInterval(500)).isEmpty, "一度出したら忘れる")
    }

    func testACK付きのTCPやこちらの一時ポートに来たUDPは数えない() {
        XCTAssertFalse(InboundProbeCounter.counts(networkProtocol: .tcp, destinationPort: 80, tcpFlags: 0x12), "SYN-ACK")
        XCTAssertFalse(InboundProbeCounter.counts(networkProtocol: .tcp, destinationPort: 80, tcpFlags: 0x10), "ACK")
        XCTAssertFalse(InboundProbeCounter.counts(networkProtocol: .tcp, destinationPort: 80, tcpFlags: nil))
        XCTAssertTrue(InboundProbeCounter.counts(networkProtocol: .tcp, destinationPort: 49151, tcpFlags: 0x02))
        // Continuity and AirDrop connect to ports macOS picked in the
        // ephemeral range; seen as 8 a window every 2 minutes on 2026-10-17.
        XCTAssertFalse(InboundProbeCounter.counts(networkProtocol: .tcp, destinationPort: 60700, tcpFlags: 0x02), "一時ポート")
        XCTAssertTrue(InboundProbeCounter.counts(networkProtocol: .udp, destinationPort: 161, tcpFlags: nil))
        XCTAssertFalse(InboundProbeCounter.counts(networkProtocol: .udp, destinationPort: 55_000, tcpFlags: nil), "一時ポート")
    }

    func testLAN外の送り元やマルチキャストとブロードキャスト宛ては数えない() {
        var counter = InboundProbeCounter()
        for port in UInt16(20)..<UInt16(45) {
            syn(&counter, from: "198.51.100.9", to: port)
            counter.record(networkProtocol: .udp, sourceAddress: "192.168.1.77", sourcePort: 40_000, destinationAddress: "224.0.0.251",
                           destinationPort: port, tcpFlags: nil, at: windowStart.addingTimeInterval(1))
            counter.record(networkProtocol: .udp, sourceAddress: "192.168.1.77", sourcePort: 40_000, destinationAddress: "192.168.1.255",
                           destinationPort: port, tcpFlags: nil, at: windowStart.addingTimeInterval(1))
        }
        XCTAssertTrue(counter.takeCompleted(now: windowStart.addingTimeInterval(121)).isEmpty)
    }

    func test5ポート未満は報告しない() {
        var counter = InboundProbeCounter()
        for port in UInt16(40)..<UInt16(44) { syn(&counter, to: port) }
        XCTAssertTrue(counter.takeCompleted(now: windowStart.addingTimeInterval(121)).isEmpty)
    }

    /// P3-208: a port nobody should try is reported from a single request.
    func testおとりのポートへは1回のTCPの接続要求でも報告する() {
        var counter = InboundProbeCounter()
        syn(&counter, to: 3389)
        syn(&counter, from: "192.168.1.78", to: 22)                  // SSH is not a decoy
        syn(&counter, from: "192.168.1.79", to: 3389, flags: 0x12)   // an answer, not a request
        syn(&counter, from: "198.51.100.9", to: 23)                  // not from the LAN
        udp(&counter, from: "192.168.1.80", port: 40_000, to: 3389)  // UDP is not counted as a decoy
        let summaries = counter.takeCompleted(now: windowStart.addingTimeInterval(121))
        XCTAssertEqual(summaries.map(\.sourceAddress), ["192.168.1.77"])
        XCTAssertEqual(summaries.first?.samplePorts, [3389])
        XCTAssertEqual(summaries.first?.isDecoyOnly, true)
    }

    func testTCPとUDPは別々に数える() {
        var counter = InboundProbeCounter()
        for port in UInt16(20)..<UInt16(30) {
            syn(&counter, to: port)
            counter.record(networkProtocol: .udp, sourceAddress: "192.168.1.77", sourcePort: 40_000, destinationAddress: "192.168.1.53",
                           destinationPort: port, tcpFlags: nil, at: windowStart.addingTimeInterval(2))
        }
        let summaries = counter.takeCompleted(now: windowStart.addingTimeInterval(121))
        XCTAssertEqual(Set(summaries.map(\.networkProtocol)), [.tcp, .udp])
    }

    private func udp(_ counter: inout InboundProbeCounter, from source: String = "192.168.1.1",
                     port sourcePort: UInt16 = 53, to port: UInt16, at offset: TimeInterval = 2) {
        counter.record(networkProtocol: .udp, sourceAddress: source, sourcePort: sourcePort,
                       destinationAddress: "192.168.1.53", destinationPort: port, tcpFlags: nil,
                       at: windowStart.addingTimeInterval(offset))
    }

    func testこちらが送ったUDPへの返事は_低いポートに来ても数えない() {
        // macOS picks a DNS query's source port anywhere from 1024 up, so the
        // router's answers reach low ports; on 2026-10-15 these were reported
        // as the router probing 22 to 31 ports an hour.
        var counter = InboundProbeCounter()
        for port in UInt16(5000)..<UInt16(5030) {
            counter.noteOutbound(networkProtocol: .udp, sourcePort: port, destinationAddress: "192.168.1.1",
                                 destinationPort: 53, at: windowStart.addingTimeInterval(1))
            udp(&counter, to: port)
        }
        XCTAssertTrue(counter.takeCompleted(now: windowStart.addingTimeInterval(121)).isEmpty)
    }

    func test返事とみなすのは送った相手とポートの組だけ() {
        var counter = InboundProbeCounter()
        for port in UInt16(5000)..<UInt16(5030) {
            counter.noteOutbound(networkProtocol: .udp, sourcePort: port, destinationAddress: "192.168.1.1",
                                 destinationPort: 53, at: windowStart.addingTimeInterval(1))
            udp(&counter, from: "192.168.1.77", to: port)        // a different sender
            udp(&counter, port: 161, to: port)                    // the router, another port
        }
        let summaries = counter.takeCompleted(now: windowStart.addingTimeInterval(121))
        XCTAssertEqual(Set(summaries.map(\.sourceAddress)), ["192.168.1.1", "192.168.1.77"])
        XCTAssertEqual(summaries.map(\.distinctPorts), [30, 30])
    }

    func testマルチキャストへ送ったUDPへの返事は誰からでも数えない() {
        // SSDP: the search goes to a group, and each device answers the port
        // it came from.
        var counter = InboundProbeCounter()
        for port in UInt16(6000)..<UInt16(6030) {
            counter.noteOutbound(networkProtocol: .udp, sourcePort: port, destinationAddress: "239.255.255.250",
                                 destinationPort: 1900, at: windowStart.addingTimeInterval(1))
            udp(&counter, from: "192.168.1.77", port: 1900, to: port)
        }
        XCTAssertTrue(counter.takeCompleted(now: windowStart.addingTimeInterval(121)).isEmpty)
    }

    func test送ってから時間が経った後のUDPは返事とみなさない() {
        var counter = InboundProbeCounter()
        let later = TimeInterval(InboundProbeCounter.replySeconds + 10)
        for port in UInt16(5000)..<UInt16(5030) {
            counter.noteOutbound(networkProtocol: .udp, sourcePort: port, destinationAddress: "192.168.1.1",
                                 destinationPort: 53, at: windowStart.addingTimeInterval(1))
            udp(&counter, to: port, at: 1 + later)
        }
        let summaries = counter.takeCompleted(now: windowStart.addingTimeInterval(1 + later + 240))
        XCTAssertEqual(summaries.map(\.distinctPorts), [30])
    }

    func testLAN外やTCPへ送ったものは覚えない() {
        XCTAssertFalse(InboundProbeCounter.remembersOutbound(networkProtocol: .tcp, sourcePort: 5000))
        XCTAssertFalse(InboundProbeCounter.remembersOutbound(networkProtocol: .udp, sourcePort: 55_000))
        XCTAssertTrue(InboundProbeCounter.remembersOutbound(networkProtocol: .udp, sourcePort: 5000))
        var counter = InboundProbeCounter()
        for port in UInt16(5000)..<UInt16(5030) {
            counter.noteOutbound(networkProtocol: .udp, sourcePort: port, destinationAddress: "198.51.100.9",
                                 destinationPort: 53, at: windowStart.addingTimeInterval(1))
            udp(&counter, to: port)
        }
        XCTAssertEqual(counter.takeCompleted(now: windowStart.addingTimeInterval(121)).map(\.distinctPorts), [30])
    }

    func test診断用に_数えた数と除いた返事と報告した送り元を数える() {
        var counter = InboundProbeCounter()
        for port in UInt16(20)..<UInt16(30) { syn(&counter, to: port) }
        counter.noteOutbound(networkProtocol: .udp, sourcePort: 5000, destinationAddress: "192.168.1.1",
                             destinationPort: 53, at: windowStart.addingTimeInterval(1))
        udp(&counter, to: 5000)
        XCTAssertEqual(counter.stats.countedPackets, 10)
        XCTAssertEqual(counter.stats.repliesSetAside, 1)
        XCTAssertEqual(counter.stats.sendersReported, 0)
        XCTAssertNil(counter.stats.lastReportAt)
        let now = windowStart.addingTimeInterval(121)
        XCTAssertEqual(counter.takeCompleted(now: now).count, 1)
        XCTAssertEqual(counter.stats.sendersReported, 1)
        XCTAssertEqual(counter.stats.lastReportAt, now)
    }

    func test古い拡張機能の診断にも読める() throws {
        // A snapshot from an extension without the probe totals still decodes.
        let old = try JSONEncoder().encode(FlowCaptureDiagnostics(startedAt: Date(timeIntervalSince1970: 0)))
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: old) as? [String: Any])
        json["inboundProbes"] = nil
        let decoded = try JSONDecoder().decode(
            FlowCaptureDiagnostics.self, from: JSONSerialization.data(withJSONObject: json)
        )
        XCTAssertNil(decoded.inboundProbes)
    }

    func testTCPのフラグをヘッダーから読む() {
        var bytes = [UInt8](repeating: 0, count: 40)
        bytes[0] = 0x45; bytes[3] = 40; bytes[8] = 64; bytes[9] = 6
        bytes[12] = 192; bytes[13] = 168; bytes[14] = 1; bytes[15] = 77
        bytes[16] = 192; bytes[17] = 168; bytes[18] = 1; bytes[19] = 53
        bytes[20] = 0xc3; bytes[21] = 0x50; bytes[22] = 0; bytes[23] = 22
        bytes[32] = 0x50; bytes[33] = 0x02
        let header = bytes.withUnsafeBytes { PacketTupleParser.header($0, packetLength: 40) }
        XCTAssertEqual(header?.tcpFlags, 0x02)
        XCTAssertEqual(header?.tuple.destinationPort, 22)
    }
}
