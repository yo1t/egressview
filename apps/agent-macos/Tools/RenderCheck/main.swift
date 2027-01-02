import AppKit
import EgressViewAgentCore
import EgressViewAgentUI
import SwiftUI

// Renders the charts offscreen and writes PNGs, so their layout can be checked
// without installing a build and looking at a screen.
//
// The Windows agent has had `tools/render-check` since before this; the Mac
// side had nothing, and four releases in a row shipped a chart defect that
// only the screen revealed (P3-86, P3-89, P3-15, P3-90). A screenshot of the
// running agent cannot be taken here at all -- the app is `LSUIElement`, which
// makes it invisible to every screen-control tool -- so the choice was between
// this and asking a person every time.
//
// Run it with `scripts/render-check.sh`, not `swift run render-check`: that
// draws as an app built with an old SDK does, which is not what people see.
enum RenderCheck {
    /// The menu bar icons with the yellow mark, on a light and a dark bar. The
    /// dot at the top right is all that tells the states apart, so the mark
    /// must leave the upper half of each as it was.
    @MainActor
    private static func saveMenuBarMarks(to output: String) {
        let scale = 8, side = 18
        func draw(_ name: String, dark: Bool, marked: Bool) -> NSBitmapImageRep {
            let assets = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
                .appendingPathComponent("Xcode/Host/Assets.xcassets/\(name).imageset/\(name)@3x.png")
            guard let icon = NSImage(contentsOf: assets) else { fatalError("no icon at \(assets.path)") }
            let bitmap = NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: side * scale, pixelsHigh: side * scale, bitsPerSample: 8,
                samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
            )!
            bitmap.size = NSSize(width: side, height: side)
            let whole = NSRect(x: 0, y: 0, width: side, height: side)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
            // What macOS does with a template image.
            (dark ? NSColor.white : .black).setFill()
            whole.fill()
            icon.draw(in: whole, from: .zero, operation: .destinationIn, fraction: 1)
            if marked { AgentAttentionMark.draw(onIcon: whole) }
            (dark ? NSColor.black : .white).setFill()
            whole.fill(using: .destinationOver)
            NSGraphicsContext.restoreGraphicsState()
            return bitmap
        }
        for name in ["MenuBar", "MenuBarPaused", "MenuBarAttention"] {
            for dark in [false, true] {
                let plain = draw(name, dark: dark, marked: false), marked = draw(name, dark: dark, marked: true)
                for y in 0..<(side * scale / 2) {
                    for x in 0..<(side * scale) where plain.colorAt(x: x, y: y) != marked.colorAt(x: x, y: y) {
                        fatalError("the yellow mark covers the state in \(name)")
                    }
                }
                let file = "\(output)/menubar-attempt-\(name)-\(dark ? "dark" : "light").png"
                try? marked.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: file))
            }
        }
    }

    @MainActor
    static func main() {
        let output = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "render-check"
        try? FileManager.default.createDirectory(
            atPath: output, withIntermediateDirectories: true
        )

        // Point at the application's `.lproj` folders. Without this the tool
        // is its own `Bundle.main`, finds no strings, and gets the key back --
        // which reads as English, because the keys are English sentences. The
        // output looked right while showing nothing translated.
        AgentStrings.resourceDirectoryOverride = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()   // Tools/RenderCheck
            .deletingLastPathComponent()   // Tools
            .deletingLastPathComponent()   // agent-macos
            .appendingPathComponent("Xcode/Host")

        // Shaped like the real thing: one destination taking most of the
        // volume, a long tail, names that collide when shortened, and an IPv6
        // literal. Those are the cases that were wrong on the screen.
        let pairs: [AppDestinationTotal] = [
            .init(processName: "Google Chrome Helper", destination: "cdn-windows-client-a.example.com",
                  sessionCount: 1005, bytes: 2_362_232_012, observationsWithoutBytes: 0),
            .init(processName: "vmnet-natd", destination: "cdn-windows-client-b.example.com",
                  sessionCount: 822, bytes: 149_100_134, observationsWithoutBytes: 0),
            .init(processName: "mDNSResponder", destination: "240d:1a:5aa:1200:0000:0000:aec4:ba60",
                  sessionCount: 721, bytes: 97_400_112, observationsWithoutBytes: 0),
            .init(processName: "claude", destination: "api.anthropic.com",
                  sessionCount: 268, bytes: 48_700_000, observationsWithoutBytes: 0),
            .init(processName: "ssh", destination: "192.0.2.1",
                  sessionCount: 81, bytes: 46_400_000, observationsWithoutBytes: 12),
        ]

        // One bucket far larger than the rest: the shape that flattened a day
        // of traffic into nothing (P3-87), and where the topmost axis label is
        // the only place the chart says how big that bucket was (P3-90).
        let apps = ["Google Chrome Helper", "claude", "codex", "vmnet-natd", "ssh"]
        var rows: [AppTimelineTotal] = []
        for bucket in 0..<VisualizationSelection.bucketCount {
            for (index, app) in apps.enumerated() {
                let base = max(0, (bucket * 17 + index * 31) % 95 - index * 7)
                let spike = bucket == 41 && index == 0 ? 40 : 1
                guard base > 0 else { continue }
                rows.append(.init(
                    bucketIndex: bucket, processName: app,
                    sessionCount: base * spike,
                    bytes: UInt64(base * spike) * 32_768,
                    observationsWithoutBytes: 0
                ))
            }
        }

        // Both languages: Japanese text has a different width, and a label
        // that fits in one can be cut in the other (P3-89).
        for language in ["en", "ja"] {
            // Through the same defaults key the application writes, so the
            // tool takes the path the product takes rather than a back door.
            UserDefaults.standard.set(
                language == "ja" ? AgentLanguage.japanese.rawValue : AgentLanguage.english.rawValue,
                forKey: AgentLanguage.defaultsKey
            )

        for metric in [TrafficMetric.sessions, .bytes] {
            let name = "\(language)-" + (metric == .bytes ? "bytes" : "connections")

            let sankey = SankeyAggregator().aggregate(pairs, metric: metric)
            for (width, height) in [(700.0, 260.0), (520.0, 200.0), (420.0, 160.0), (360.0, 130.0)] {
                save(AgentSankeyChart(model: sankey),
                     width: width, height: height,
                     to: "\(output)/sankey-\(name)-\(Int(width))x\(Int(height)).png")
            }

            let selection = VisualizationSelection(scale: .day, metric: metric)
            let timeline = TimelineAggregator().aggregate(rows, selection: selection)
            for (width, height) in [(700.0, 260.0), (520.0, 200.0), (420.0, 160.0), (360.0, 130.0)] {
                save(AgentTimelineChart(model: timeline, scale: .day),
                     width: width, height: height,
                     to: "\(output)/timeline-\(name)-\(Int(width))x\(Int(height)).png")
            }
        }

            // The expanded country map (P3-109). One drawing per language: it
            // carries no per-metric content, but its heading and its list do.
            let atlas = try? WorldAtlas.bundled()
            let visited: Set<String> = ["JP", "US", "GB", "DE", "SG", "AU", "BR", "ZA"]
            let history = visited.sorted().enumerated().map { index, code in
                CountryVisitSummary(
                    countryCode: code,
                    firstObservedAt: Date(timeIntervalSince1970: 1_755_200_000),
                    lastObservedAt: Date(timeIntervalSince1970: 1_757_600_000),
                    lastSiteName: "",
                    lastProcessName: "Claude Helper",
                    connectionCount: 1_173_996 - index * 100_000
                )
            }
            // The afterglow, caught at three points of its fade. A still
            // picture cannot show that it moves, but it can show that the
            // brightness is where it should be.
            let glowAt = Date(timeIntervalSince1970: 1_757_700_000)
            // Control: the same call site with nothing lit.
            save(AgentWorldMapChart(atlas: atlas, visitedCountryCodes: visited,
                                    glow: CountryGlow(), now: Date()),
                 width: 1100, height: 700,
                 to: "\(output)/worldmap-control-\(language).png")
            for seconds in [0.0, 2.0, 5.0] {
                var glow = CountryGlow()
                glow.touch(["JP", "BR"], at: glowAt)
                save(AgentWorldMapChart(
                        atlas: atlas, visitedCountryCodes: visited, glow: glow,
                        now: glowAt.addingTimeInterval(seconds)
                     ),
                     width: 1100, height: 700,
                     to: "\(output)/worldmap-glow-\(language)-\(Int(seconds))s.png")
            }

            // The longest names and the three states that say something
            // other than the list itself.
            let day = Date(timeIntervalSince1970: 1_793_491_200)
            let candidates = [
                OutboundCandidate(kind: .machine, at: day, bytesOut: 9_513_000_000, usualBytesOut: 777_000_000),
                OutboundCandidate(kind: .newPair, at: day, application: "curl", destination: "one.example",
                                  bytesOut: 9_022_000_000),
                OutboundCandidate(kind: .aboveUsual, at: day, application: "com.apple.Safari.SafeBrowsing.S",
                                  destination: "cdn-windows-client-a.example.com",
                                  bytesOut: 35_000_000, usualBytesOut: 6_400_000),
            ]
            for (name, report) in [
                ("ready", OutboundCandidateReport(state: .ready, candidates: candidates, total: 9)),
                ("empty", OutboundCandidateReport(state: .ready)),
                ("learning", OutboundCandidateReport(state: .learning(monitoredHours: 41.5))),
                ("coverage", OutboundCandidateReport(state: .lowByteCoverage(share: 0.19))),
            ] {
                save(AgentOutboundCandidatesView(report: report).padding(16),
                     width: 420, height: 300,
                     to: "\(output)/outbound-candidates-\(name)-\(language).png")
                save(AgentOutboundAnomalyList(records: [], total: 0, candidates: report).padding(16),
                     width: 432, height: 200,
                     to: "\(output)/outbound-tile-\(name)-\(language).png")
            }
            let many = (0..<12).map { index in
                OutboundCandidate(kind: .aboveUsual, at: day.addingTimeInterval(Double(-index) * 86_400),
                                  application: "app\(index)", destination: "one.example",
                                  bytesOut: 35_000_000, usualBytesOut: 6_400_000)
            }
            let long = OutboundCandidateReport(state: .ready, candidates: many, total: 60)
            save(AgentOutboundCandidatesView(report: long).padding(16),
                 width: 760, height: 520,
                 to: "\(output)/outbound-candidates-collapsed-\(language).png")
            save(AgentOutboundCandidatesView(report: long, showsAll: true).padding(16),
                 width: 760, height: 600,
                 to: "\(output)/outbound-candidates-expanded-\(language).png")

            // One opened, with its connections and an answer, and one folded
            // into "Checked" (P3-194).
            let opened = candidates[2]
            let actions = AgentOutboundCandidateActions(loadDetail: { _ in nil }, judge: { _, _, _ in })
            let judged = [candidates[0].id: OutboundCandidateJudgment(
                candidateID: candidates[0].id, candidateAt: day, verdict: .expected, judgedAt: day
            )]
            save(AgentOutboundCandidatesView(
                    report: OutboundCandidateReport(state: .ready, candidates: candidates, total: 3),
                    judgments: judged, actions: actions, expandedID: opened.id, showsChecked: true, look: { _ in }
                 ).padding(16),
                 width: 560, height: 760,
                 to: "\(output)/outbound-candidates-judging-\(language).png")
            // Answered from the row without opening it: one still open, one
            // "Look into it", and "Checked" unfolded to show the filled-in
            // button.
            let answeredFromRow = [
                candidates[0].id: OutboundCandidateJudgment(
                    candidateID: candidates[0].id, candidateAt: day, verdict: .expected, judgedAt: day
                ),
                candidates[1].id: OutboundCandidateJudgment(
                    candidateID: candidates[1].id, candidateAt: day, verdict: .investigate, judgedAt: day
                ),
            ]
            save(AgentOutboundCandidatesView(
                    report: OutboundCandidateReport(state: .ready, candidates: candidates, total: 3),
                    judgments: answeredFromRow, actions: actions, showsChecked: true
                 ).padding(16),
                 width: 560, height: 520,
                 to: "\(output)/outbound-candidates-row-buttons-\(language).png")
            save(AgentOutboundCandidatesView(
                    report: OutboundCandidateReport(state: .ready, candidates: candidates, total: 3),
                    judgments: answeredFromRow, actions: actions, showsChecked: true
                 ).padding(16),
                 width: 1000, height: 360,
                 to: "\(output)/outbound-candidates-row-buttons-wide-\(language).png")

            // Each kind on a page of its own (P3-218).
            for (name, item, detail) in sampleCandidateDetails() {
                let review = AgentCandidateReview(item, unanswered: [item, candidates[0], candidates[1]])
                for width in [1094.0, 1600] {
                    save(AgentCandidateDetailPage(
                            review: .constant(review), judgments: [:], actions: actions,
                            notes: .constant([:]), preloaded: detail, openLog: { _ in }
                         ).padding(16),
                         width: width, height: 760,
                         to: "\(output)/candidate-detail-\(name)-\(Int(width))-\(language).png")
                }
            }

            // Under the connection log, for one of each (P3-227).
            let named: [(String?, HostnameSource?)] = [
                ("www.example.com", .system), ("files.example.org", .connection), ("old.example.net", nil),
                (nil, nil), ("cloudflare-ech.com", .connection),
            ]
            save(VStack(spacing: 10) {
                    AgentLogNameOriginLine(selected: [])
                    ForEach(Array(named.enumerated()), id: \.offset) { _, name in
                        AgentLogNameOriginLine(selected: [ConnectionObservation(
                            networkProtocol: .tcp, localAddress: "192.0.2.10", localPort: 50_000,
                            remoteAddress: "2001:db8:1234:5678:9abc:def0:1234:5678", remotePort: 443, processID: 1,
                            processName: "Example", firstObservedAt: day, lastObservedAt: day,
                            collector: .networkExtension, confidence: .exact,
                            remoteHostname: name.0, remoteHostnameSource: name.1
                        )])
                    }
                 }.padding(16), width: 760, height: 300, to: "\(output)/log-name-origin-\(language).png")

            // An AI answer with the records beside it, and what they open (P3-219).
            let answer = sampleAnswer(day, japanese: language == "ja")
            for width in [1_094.0, 1_600] {
                save(VStack(alignment: .leading, spacing: 10) {
                        AgentAIVerdictView(verdict: sampleVerdicts(japanese: language == "ja")[0])
                        AgentAIAnswerView(evidence: answer) { _, _ in }
                     }.padding(12).fixedSize(horizontal: false, vertical: true),
                     width: width, height: width > 1_300 ? 720 : 900, to: "\(output)/ai-answer-\(Int(width))-\(language).png")
            }
            save(VStack(spacing: 10) {
                    ForEach(Array(sampleVerdicts(japanese: language == "ja").enumerated()), id: \.offset) {
                        AgentAIVerdictView(verdict: $1)
                    }
                 }.padding(12), width: 1_094, height: 640, to: "\(output)/ai-verdicts-\(language).png")
            let (_, asked, askedDetail) = sampleCandidateDetails()[0]
            save(AgentCandidateDetailPage(
                    review: .constant(AgentCandidateReview(asked, unanswered: [])), judgments: [:], actions: actions,
                    notes: .constant([:]), preloaded: askedDetail,
                    quote: AgentAIQuote(text: answer.statements[0].text, askedAt: day, evidence: answer.items[0], requestID: UUID()),
                    openLog: { _ in }
                 ).padding(16),
                 width: 1_094, height: 860, to: "\(output)/ai-answer-detail-\(language).png")
            for (name, count, kept) in [("same", 812, -20.0), ("partial", 212, -0.5), ("gone", 0, 3)] {
                var found = AgentAIEvidenceConnections()
                found.connections = count
                found.keptFrom = day.addingTimeInterval(kept * 86_400)
                save(AgentAIEvidenceLogHeader(
                        quote: AgentAIQuote(text: answer.statements[2].text, askedAt: day, evidence: answer.items[4], requestID: UUID()),
                        found: found, back: {}, showAll: {}
                     ).padding(16),
                     width: 1_094, height: 210, to: "\(output)/ai-answer-log-\(name)-\(language).png")
            }

            // The one card for today and what is still to answer (P3-217).
            for (name, today) in sampleDailyChanges(day) {
                for width in [1_094.0, 1_600] {
                    save(AgentDailyChangesView(
                            review: today.review, report: today.report, judgments: today.judgments, actions: actions,
                            openLog: { _ in }
                         ).padding(16).fixedSize(horizontal: false, vertical: true),
                         width: width, height: name == "full" ? 820 : 330,
                         to: "\(output)/daily-changes-\(name)-\(Int(width))-\(language).png")
                }
                if name == "full" {
                    let view = AgentDailyChangesView(
                        review: today.review, report: today.report, judgments: today.judgments, actions: actions,
                        openLog: { _ in }
                    )
                    for section in today.review.sections where section.topic != .unusualHour {
                        save(view.candidate(section.applications[0], topic: section.topic)
                                .padding(16).frame(width: 340, alignment: .leading),
                             width: 340, height: section.applications[0].changes.count > 1 ? 480 : 400,
                             to: "\(output)/daily-changes-open-\(section.topic.rawValue)-\(language).png")
                    }
                }
            }

            if language == "en" { saveMenuBarMarks(to: output) }

            // Every state of the decoy-port badge, and what is behind it.
            let tried = [
                DecoyAttempt(at: day, sourceAddress: "192.0.2.93", ports: [3389]),
                DecoyAttempt(at: day.addingTimeInterval(-90_000), sourceAddress: "192.0.2.50", ports: [23, 5985]),
            ]
            for (name, state, attempts) in [
                ("watching", DecoyWatchState.watching, [DecoyAttempt]()), ("tried", .watching, tried), ("unseen", .watching, tried),
                ("counting-off", .countingOff, []), ("not-running", .notRunning, tried),
                ("checking", .checking, []), ("switched-off", .switchedOff, tried), ("monitoring-off", .monitoringOff, []),
            ] {
                save(VStack(alignment: .leading, spacing: 14) {
                        AgentDecoyBadge(state: state, attempts: attempts, unseen: name == "unseen" ? attempts : []).face
                        AgentDecoyDetail(state: state, attempts: attempts, unseen: name == "unseen" ? attempts : [])
                            .padding(14).frame(width: 400, alignment: .leading)
                            .background(.background, in: RoundedRectangle(cornerRadius: 10))
                     }.padding(16),
                     width: 440, height: 500, to: "\(output)/decoy-\(name)-\(language).png")
                // Beside the counts on the Insights tab, at the narrowest
                // window and at a wide one.
                let glance = AgentDecoyGlance(
                    state: state, count: state == .watching || !attempts.isEmpty ? attempts.count.formatted() : "—",
                    attempts: attempts, unseen: name == "unseen" ? attempts : []
                )
                for width in [1_094.0, 1_600] {
                    save(AgentInsightMetrics(
                            context: sampleInsightContext(day), decoys: glance,
                            showsDecoys: .constant(false), decoysSeen: { _ in }
                         ).fixedSize(horizontal: false, vertical: true).padding(16),
                         width: width + 32, height: 130,
                         to: "\(output)/insight-metrics-\(name)-\(Int(width))-\(language).png")
                }
                if name == "tried" {
                    save(AgentInsightMetrics(
                            context: nil,
                            decoys: AgentDecoyGlance(state: state, count: nil, attempts: attempts, unseen: []),
                            showsDecoys: .constant(false), decoysSeen: { _ in }
                         ).fixedSize(horizontal: false, vertical: true).padding(16),
                         width: 1_126, height: 130, to: "\(output)/insight-metrics-no-history-\(language).png")
                }
            }

            // On the internet itself, and reached from it (P3-225).
            let reached = InternetArrivals(
                requests: 214, sources: 97,
                decoyPorts: [.init(port: 23, requests: 48), .init(port: 3389, requests: 13)],
                otherPorts: [22, 445, 8080, 5555, 8443].map { .init(port: $0, requests: 30) }, lastAt: day
            )
            let few = InternetArrivals(requests: 3, sources: 1, otherPorts: [.init(port: 22, requests: 3)], lastAt: day)
            for (name, state, internet) in [
                ("quiet", DecoyWatchState.watching, AgentInternetGlance(isDirect: true, arrivals: InternetArrivals(requests: 0, sources: 0))),
                ("not-counted", .countingOff, AgentInternetGlance(isDirect: true, arrivals: nil)),
                ("reached", .watching, AgentInternetGlance(isDirect: true, arrivals: reached)),
                ("behind-router", .watching, AgentInternetGlance(isDirect: false, arrivals: few)),
            ] {
                save(AgentDecoyDetail(state: state, attempts: tried, internet: internet)
                        .padding(16).frame(width: 420, alignment: .leading),
                     width: 420, height: 760, to: "\(output)/internet-detail-\(name)-\(language).png")
                for width in [1_094.0, 1_600] {
                    save(AgentInsightMetrics(
                            context: sampleInsightContext(day),
                            decoys: AgentDecoyGlance(state: state, count: "2", attempts: tried, unseen: [], internet: internet),
                            showsDecoys: .constant(false), decoysSeen: { _ in }
                         ).fixedSize(horizontal: false, vertical: true).padding(16),
                         width: width + 32, height: 200,
                         to: "\(output)/internet-metrics-\(name)-\(Int(width))-\(language).png")
                }
            }

            // The badge once the AWS sign-in ended, from the click to the code.
            for (name, code, running, failure) in [
                ("ended", nil, false, nil), ("opening", nil, true, nil), ("code", "ABCD-EFGH", true, nil),
                ("failed", nil, false, language == "ja"
                    ? "ブラウザーでサインインが拒否されました。" : "The sign-in was denied in the browser."),
            ] as [(String, String?, Bool, String?)] {
                save(AgentAWSSignInBadge(
                        userCode: code, isRunning: running, failure: failure, canSignIn: true,
                        signIn: {}, openAgain: {}, cancel: {}
                     ).padding(16),
                     width: 430, height: 140, to: "\(output)/aws-sign-in-\(name)-\(language).png")
            }

            let switchDefaults = UserDefaults(suiteName: "egressview-render-check-\(UUID().uuidString)")!
            save(VStack(alignment: .leading, spacing: 24) {
                    AgentDecoyWatchSettings(countsPackets: true, watch: AgentDecoyWatchModel(defaults: switchDefaults))
                    AgentDecoyWatchSettings(countsPackets: false, watch: AgentDecoyWatchModel(defaults: switchDefaults))
                 }.padding(16),
                 width: 620, height: 320, to: "\(output)/decoy-settings-\(language).png")

            // The chart above the connection log: filled, narrow, starting
            // and switched off.
            let traffic = sampleAppTraffic(until: day)
            // As after an update: read back from the file, with a break.
            let interrupted = sampleAppTraffic(until: day, stoppedFor: 240)
            let restored = AppTrafficHistory(saved: interrupted.saved(at: day)!, at: day)!
            for (name, history, availability, measure, width, height) in [
                ("bytes", traffic, AgentAppTrafficModel.Availability.counting, AppTrafficMeasure.bytes, 1200.0, 260.0),
                ("packets", traffic, .counting, .packets, 1200, 260),
                ("narrow", traffic, .counting, .bytes, 820, 400),
                // "ntpd" is the last of twelve, so this is also the row that
                // stays after its application left the ten.
                ("chosen", traffic, .counting, .bytes, 1200, 290),
                ("break", restored, .counting, .bytes, 1200, 260),
                ("break-narrow", restored, .counting, .bytes, 820, 400),
                ("waiting", AppTrafficHistory(), .waiting, .bytes, 1000, 120),
                ("off", AppTrafficHistory(), .countingOff, .bytes, 1000, 120),
            ] {
                save(AgentAppTrafficView(
                        history: history, now: day, availability: availability,
                        measure: .constant(measure), collapsed: .constant(false),
                        chosen: name == "chosen" ? "ntpd" : nil
                     ).padding(16),
                     width: width, height: height, to: "\(output)/app-traffic-\(name)-\(language).png")
            }

            // Every state of the monitoring badge beside the widest decoy
            // badge, and what is behind it.
            for (name, state) in [
                ("active", AgentMonitoringBadge.State.active), ("starting", .starting),
                ("needs-attention", .needsAttention), ("paused", .paused),
            ] {
                let detail = [
                    AgentMonitoringBadge.State.active: L("Network monitoring active"),
                    .starting: L("Network monitoring started. Waiting for the first connection."),
                    .needsAttention: L("Nothing is being recorded. The update needs a restart of macOS before monitoring resumes."),
                    .paused: L("Monitoring paused"),
                ][state] ?? ""
                save(VStack(alignment: .leading, spacing: 14) {
                        HStack(spacing: 18) {
                            AgentDecoyBadge(state: .notRunning, attempts: []).face
                            AgentMonitoringBadge(state: state, detail: detail).face
                        }
                        AgentMonitoringDetail(state: state, detail: detail)
                            .padding(14).frame(width: 400, alignment: .leading)
                            .background(.background, in: RoundedRectangle(cornerRadius: 10))
                     }.padding(16),
                     width: 440, height: 200, to: "\(output)/monitoring-\(name)-\(language).png")
            }

            for (width, height) in [(1440.0, 900.0), (1100.0, 700.0), (820.0, 560.0)] {
                save(AgentWorldMapChart(atlas: atlas, visitedCountryCodes: visited),
                     width: width, height: height,
                     to: "\(output)/worldmap-\(language)-\(Int(width))x\(Int(height)).png")
                save(AgentCountryAtlasView(
                        atlas: atlas, visitedCountryCodes: visited,
                        countryHistory: history, onCollapse: {}
                     ),
                     width: width, height: height,
                     to: "\(output)/country-atlas-\(language)-\(Int(width))x\(Int(height)).png")
            }
        }
    }

    /// Twelve applications over the last twenty minutes: steady, in bursts,
    /// tiny, and one with a name too long for its column.
    private static func sampleAppTraffic(until end: Date, stoppedFor pause: Int = 0) -> AppTrafficHistory {
        let names = [
            "Google Chrome Helper", "zoom.us", "com.apple.WebKit.Networking", "Slack Helper", "Backup", "mDNSResponder",
            "Code Helper (Plugin) with a very long name", "apsd", "curl", "Music", "trustd", "ntpd",
        ]
        var history = AppTrafficHistory()
        for second in stride(from: 1_200, through: 0, by: -5) where !(400..<400 + pause).contains(second) {
            var report = AppTrafficReport(unattributed: TrafficCounts(bytesIn: 900, packetsIn: 2))
            for (rank, name) in names.enumerated() where (second / 5 + rank * 7) % (rank + 2) < 2 {
                let packets = UInt64(abs(sin(Double(second) / Double(40 + rank * 13))) * 4_000 / Double(1 << rank)) + 1
                report.applications[name] = TrafficCounts(
                    bytesIn: packets * 1_100, bytesOut: packets * 90, packetsIn: packets, packetsOut: packets / 2
                )
            }
            history.record(report, at: end.addingTimeInterval(-Double(second)))
        }
        return history
    }

    private static func sampleInsightContext(_ day: Date) -> AgentLocalInsightContext {
        func counts(_ connections: Int, _ applications: Int, _ destinations: Int) -> String {
            """
            {"connections":\(connections),"applications":\(applications),"destinations":\(destinations),
             "measuredBytes":3435973836,"connectionsWithoutBytes":334}
            """
        }
        let start = day.addingTimeInterval(-86_400).timeIntervalSinceReferenceDate
        let json = """
        {"schemaVersion":2,"generatedAt":\(start),"periodStart":\(start),"periodEnd":\(start + 86_400),
         "current":\(counts(122_794, 69, 377)),"previous":\(counts(4_392, 69, 230)),
         "topApplications":[],"topDestinations":[]}
        """
        return try! JSONDecoder().decode(AgentLocalInsightContext.self, from: Data(json.utf8))
    }

    @MainActor
    private static func save<V: View>(_ view: V, width: CGFloat, height: CGFloat, to path: String) {
        // On the window's own background, not on nothing.
        //
        // These were transparent, and a chart that draws pale colours at low
        // opacity then reads as whatever the viewer happens to composite it
        // over. On 2026-09-12 that cost three rounds chasing a world map that
        // looked black: the pixels were right the whole time and the backdrop
        // was not there. A picture meant for checking has to look like the
        // thing it is checking.
        let opaque = view
            .frame(width: width, height: height)
            .background(Color(nsColor: .windowBackgroundColor))
        let renderer = ImageRenderer(content: opaque)
        renderer.scale = 2
        guard let image = renderer.nsImage,
              let tiff = image.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiff),
              let png = bitmap.representation(using: .png, properties: [:]) else {
            FileHandle.standardError.write(Data("could not render \(path)\n".utf8))
            exit(1)
        }
        try? png.write(to: URL(fileURLWithPath: path))
        print("\(path)  \(Int(width))x\(Int(height))")
    }
}

MainActor.assumeIsolated { RenderCheck.main() }

/// A day with every kind, and one with nothing.
@MainActor
/// One of each kind: all well, short of monitoring and history, and by hour.
private func sampleCandidateDetails() -> [(String, OutboundCandidate, OutboundCandidateDetail)] {
    let mib: UInt64 = 1 << 20
    let today = Date(timeIntervalSince1970: (Date().timeIntervalSince1970 / 86_400).rounded(.down) * 86_400)
    func at(_ day: Int, _ hour: Double = 0) -> Date { today.addingTimeInterval(Double(day) * 86_400 + hour * 3_600) }
    func flow(_ host: String?, _ address: String, _ mb: UInt64, _ count: Int, _ day: Int,
              _ sources: Set<HostnameSource> = [.connection]) -> OutboundCandidateEvidence.Flow {
        .init(application: "Example Photos", hostname: host, address: address, bytesOut: mb * mib, connections: count,
              firstAt: at(day, 2), lastAt: at(day, 5),
              hostnameSources: host == nil ? [] : sources)
    }
    func days(_ sent: (Int) -> UInt64?, counted: ClosedRange<Int>) -> [OutboundCandidateDetail.Day] {
        (-29...0).map { .init(start: at($0), bytesOut: sent($0), isCounted: counted.contains($0)) }
    }
    let above = OutboundCandidate(kind: .aboveUsual, at: at(-1), application: "Example Photos",
                                  destination: "storage.example.com", bytesOut: 1_434 * mib, usualBytesOut: 120 * mib)
    let aboveDetail = OutboundCandidateDetail(
        evidence: .init(
            window: DateInterval(start: at(-1), end: at(0)),
            flows: [flow("upload.storage.example.com", "203.0.113.24", 1_180, 212, -1),
                    flow("api.storage.example.com", "203.0.113.31", 214, 1_034, -1, [.system, .connection, .unknown]),
                    flow(nil, "2001:db8:1234:5678::a1", 40, 3, -1)],
            flowTotal: 3, bytesOut: 1_434 * mib, monitoredSeconds: 86_100, byteShare: 0.99, rawHistoryIsPartial: false
        ),
        days: days({ $0 == -1 ? 1_434 * mib : $0 == -12 ? nil : UInt64(40 + abs($0 * 37) % 90) * mib }, counted: -1...(-1)),
        hours: [],
        previousAnswers: [
            .init(candidateID: "a", candidateAt: at(-15), verdict: .expected, note: "Holiday photos"),
            .init(candidateID: "b", candidateAt: at(-22), verdict: .investigate, note: ""),
        ]
    )
    let pair = OutboundCandidate(kind: .newPair, at: at(-9), application: "Example Notes",
                                 destination: "files.example.org", bytesOut: 64 * mib)
    let pairDetail = OutboundCandidateDetail(
        evidence: .init(
            window: DateInterval(start: at(-15), end: at(-8)),
            flows: [flow("files.example.org", "203.0.113.77", 41, 18, -9, [.unknown])],
            flowTotal: 1, bytesOut: 41 * mib, monitoredSeconds: 400_000, byteShare: 0.8, rawHistoryIsPartial: true,
            rawHistoryFrom: at(-14, 9)
        ),
        days: days({ $0 < -20 ? nil : $0 < -15 ? 0 : UInt64(abs($0 * 5) % 12) * mib }, counted: -15...(-9)),
        hours: [], previousAnswers: []
    )
    let midnight = Calendar.current.startOfDay(for: at(0))
    let night = [2.0, 3].map { midnight.addingTimeInterval($0 * 3_600) }
    let late = OutboundCandidate(kind: .unusualHour, at: midnight, application: "com.example.sync",
                                 destination: "relay.example.net", bytesOut: 12 * mib, usualBytesOut: mib / 10,
                                 unusualHours: .init(hours: night, began: night, process: "Example Sync"))
    let lateDetail = OutboundCandidateDetail(
        evidence: .init(
            window: DateInterval(start: night[0], end: night[1].addingTimeInterval(3_600)),
            flows: [flow("a.relay.example.net", "203.0.113.9", 12, 6, 0)],
            flowTotal: 1, bytesOut: 12 * mib, monitoredSeconds: 7_200, byteShare: 1, rawHistoryIsPartial: false,
            countedSeconds: 7_200
        ),
        days: [],
        hours: (0..<24).map { .init(hour: $0, daysSeen: (8...22).contains($0) ? 5 + $0 % 8 : 0, isCounted: $0 == 2 || $0 == 3) },
        previousAnswers: []
    )
    return [("above", above, aboveDetail), ("new", pair, pairDetail), ("night", late, lateDetail)]
}

private func sampleDailyChanges(
    _ day: Date
) -> [(String, (review: DailyChangeReview, report: OutboundCandidateReport, judgments: [String: OutboundCandidateJudgment]))] {
    let start = Calendar.current.startOfDay(for: day)
    func hour(_ value: Int) -> Date { start.addingTimeInterval(Double(value) * 3_600) }
    let mib: UInt64 = 1 << 20
    let today = [
        OutboundCandidate(kind: .aboveUsual, at: start, application: "Example Photos", destination: "storage.example.com",
                          bytesOut: 1_434 * mib, usualBytesOut: 120 * mib),
        OutboundCandidate(kind: .machine, at: start, bytesOut: 2_150 * mib, usualBytesOut: 900 * mib),
        OutboundCandidate(kind: .unusualHour, at: start, application: "com.example.sync", destination: "relay.example.net",
                          bytesOut: 12 * mib, usualBytesOut: mib / 10,
                          unusualHours: .init(hours: [hour(0), hour(1), hour(4)], began: [hour(0)], process: "Example Sync")),
        OutboundCandidate(kind: .newPair, at: start, application: "Example Notes", destination: "api.example.net", bytesOut: 3 * mib),
        OutboundCandidate(kind: .newPair, at: start, application: "Example Notes", destination: "a-very-long-name.files.example.org", bytesOut: 2 * mib),
    ]
    let edited = hour(-46)
    let past: [OutboundCandidate] = [
        OutboundCandidate(kind: .aboveUsual, at: hour(-24), application: "Example Editor",
                          destination: "telemetry.example.com", bytesOut: 48 * mib, usualBytesOut: 6 * mib),
        OutboundCandidate(kind: .unusualHour, at: hour(-48), application: "com.example.library",
                          destination: "relay.example.net", bytesOut: 4 * mib, usualBytesOut: mib / 5,
                          unusualHours: .init(hours: [edited], began: [edited], process: "Example Library")),
        OutboundCandidate(kind: .newPair, at: hour(-72), application: "Example Notes",
                          destination: "files.example.org", bytesOut: 12 * mib),
    ]
    let checked = OutboundCandidate(kind: .newPair, at: start.addingTimeInterval(-5 * 86_400), application: "curl",
                                    destination: "one.example", bytesOut: 9 * mib)
    let judgments = Dictionary(uniqueKeysWithValues: [today[1], checked].map {
        ($0.id, OutboundCandidateJudgment(candidateID: $0.id, candidateAt: $0.at, verdict: .expected, judgedAt: day))
    })
    func unusual(_ name: String, _ hours: [Int], _ bytes: UInt64, unmeasured: Int = 0) -> [DailyChange] {
        hours.map {
            DailyChange(kind: .unusualHour, application: name, destination: nil, bytes: bytes, unmeasuredConnections: unmeasured,
                        periodStart: hour($0), periodEnd: hour($0 + 1), comparedDays: 12)
        }
    }
    let kinds: [OutboundCandidate.Kind: DailyChange.Kind] = [
        .aboveUsual: .aboveUsual, .machine: .machine, .newPair: .newPair, .unusualHour: .unusualHourSend,
    ]
    let changes = today.map {
        DailyChange(kind: kinds[$0.kind]!, application: $0.application, destination: $0.destination, bytes: $0.bytesOut,
                    usualBytes: $0.usualBytesOut, periodStart: $0.at, periodEnd: hour(20), candidateID: $0.id,
                    unusualHours: $0.unusualHours)
    }
    func review(_ changes: [DailyChange], _ smaller: [DailyChange]) -> DailyChangeReview {
        DailyChangeReview(candidateState: .ready, hoursReady: true, monitoredShare: 0.96, dayStart: start, generatedAt: day,
                          changes: changes, smallerUnusualHours: smaller)
    }
    return [
        ("full", (
            review(changes + unusual("Example Backup", [2, 3, 4], 27 * mib) + unusual("Example Tool", [7], 5 * mib),
                   unusual("Example Sync", [6], 900) + unusual("Example Mail", [6], 0, unmeasured: 2)),
            OutboundCandidateReport(state: .ready, candidates: today + past + [checked], total: 9), judgments
        )),
        ("quiet", (review([], []), OutboundCandidateReport(state: .ready), [:])),
    ]
}

/// Every kind of record, one sentence without any and one that names
/// something it was not given.
@MainActor
private func sampleVerdicts(japanese: Bool) -> [AgentAIVerdict] {
    func verdict(_ level: AgentAIVerdict.Level, _ ja: String, _ en: String) -> AgentAIVerdict {
        AgentAIVerdict(level: level, reason: japanese ? ja : en)
    }
    var overruled = verdict(.normal, "", "")
    overruled.listedDestinations = 1
    overruled.honeypotAttempts = 2
    var unclear = verdict(.unclear, "監視できた時間が短く、普段と比べられません。", "Too little was monitored to compare with the usual.")
    unclear.threatsChecked = false
    return [
        verdict(.check, "**Example Photos**の送信が、普段の上限を大きく超えています。", "**Example Photos** sent far more than its usual."),
        verdict(.normal, "通信量も時間帯も、普段の範囲に収まっています。", "Amounts and times are within the usual range."),
        overruled, unclear, AgentAIVerdict(level: .missing),
    ]
}

@MainActor
private func sampleAnswer(_ day: Date, japanese: Bool) -> AgentAIAnswerEvidence {
    let mib: UInt64 = 1 << 20
    let details = sampleCandidateDetails()
    let midnight = Calendar.current.startOfDay(for: day)
    func item(_ ref: String, _ kind: AgentAIEvidence.Kind, _ fill: (inout AgentAIEvidence) -> Void) -> AgentAIEvidence {
        var item = AgentAIEvidence(ref: ref, kind: kind)
        item.periods = [DateInterval(start: day.addingTimeInterval(-86_400), end: day)]
        fill(&item)
        return item
    }
    func say(_ ja: String, _ en: String) -> String { japanese ? ja : en }
    func statement(_ text: String, _ refs: [String], unknown: Bool = false) -> AgentAIAnswerEvidence.Statement {
        .init(text: text, isBullet: true, refs: refs, namesUnknown: unknown)
    }
    func candidate(_ index: Int) -> (inout AgentAIEvidence) -> Void {
        { let value = details[index].1
            $0.application = value.unusualHours?.process ?? value.application
            $0.destination = value.destination
            $0.periods = [DateInterval(start: value.at, duration: value.unusualHours == nil ? 86_400 : 7_200)]
            $0.bytes = value.bytesOut
            $0.candidate = value }
    }
    return AgentAIAnswerEvidence(
        statements: [
            statement(say("**Example Photos**からstorage.example.comへの送信が1.4 GBで、普段の上限を大きく超えています。心当たりがあるか確かめてください。",
                          "**Example Photos** sent 1.4 GB to storage.example.com, far above its usual. Check whether you recognise it."), ["c1"]),
            statement(say("Example Syncが、普段は動かない時間に12 MBを送信しました。Example Mailも動いていますが、量はわずかです。",
                          "Example Sync sent 12 MB at an hour it is not usually active. Example Mail was active too, with little traffic."), ["c3", "t1"]),
            statement(say("cdn.example.netへの接続が増え、全体の接続数も増えました。", "Connections to cdn.example.net rose, and so did the total."), ["a2", "d1", "s1"]),
            statement(say("ポート3389への接続の試みが1件ありました。", "There was one attempt on port 3389."), ["h1"]),
            statement(say("急いで対応する必要はなさそうです。", "Nothing here looks urgent."), []),
            statement(say("別のアプリがバックアップを始めた可能性があります。", "Another application may have started a backup."), [], unknown: true),
        ],
        items: [
            item("c1", .candidate, candidate(0)), item("c3", .candidate, candidate(2)),
            item("t1", .unusualHour) {
                $0.application = "Example Mail"; $0.bytes = 400_000
                $0.periods = [3.0, 5].map { DateInterval(start: midnight.addingTimeInterval($0 * 3_600), duration: 3_600) }
            },
            item("a2", .application) { $0.application = "Example Browser"; $0.connections = 790; $0.previousConnections = 102; $0.bytes = 214 * mib },
            item("d1", .destination) { $0.destination = "cdn.example.net"; $0.connections = 812; $0.previousConnections = 95; $0.bytes = 205 * mib },
            item("s1", .total) { $0.connections = 2_056; $0.previousConnections = 1_269; $0.bytes = 1_789 * mib; $0.connectionsWithoutBytes = 12 },
            item("h1", .honeypot) { $0.destination = "192.0.2.93"; $0.ports = [3389]; $0.periods = [DateInterval(start: day, duration: 0)] },
        ]
    )
}
