import Foundation

/// Whether an AI answer reads the traffic as ordinary or as worth a look,
/// shown above the answer.
///
/// The level and the reason are the model's. The counts are this Mac's own,
/// from what the question carried: "nothing stands out" is not shown as such
/// beside a record that says otherwise.
public struct AgentAIVerdict: Codable, Equatable, Sendable {
    public enum Level: String, Codable, Sendable {
        case normal, check, unclear
        /// The model did not say.
        case missing
    }

    public var level: Level
    public var reason: String
    /// What this Mac recorded about something the question did not name.
    public struct Elsewhere: Codable, Equatable, Sendable {
        public var listedDestinations = 0
        public var honeypotAttempts = 0
        public var investigating = 0
    }

    /// Destinations on a threat list with high confidence. Like the two
    /// below, of what the question names, or of the whole Mac.
    public var listedDestinations = 0
    public var honeypotAttempts = 0
    /// Candidates the person answered "investigate".
    public var investigating = 0
    /// False when no list was there to check against, so none found says
    /// nothing.
    public var threatsChecked = true
    /// False while this Mac's usual level is not known yet. Models call that
    /// ordinary, because the lists of what stood out are empty.
    public var usualIsKnown = true
    /// Shown apart from the view, never as its reason. Nil when there is
    /// none, and in answers kept from before this was recorded.
    public var elsewhere: Elsewhere?

    public init(level: Level, reason: String = "") {
        self.level = level
        self.reason = reason
    }

    init(level: Level, reason: String, question: String, context: AgentLocalInsightContext) {
        self.init(level: level, reason: reason)
        listedDestinations = context.threats?.highConfidenceDestinations ?? 0
        honeypotAttempts = context.honeypots?.attemptsInPeriod ?? 0
        let toInvestigate = context.outboundCandidates?.entries.filter { $0.answer == "investigate" } ?? []
        investigating = toInvestigate.count
        let subject = AgentAIQuestionSubject(question: question, context: context)
        if !subject.isWholeMac {
            let all = Elsewhere(
                listedDestinations: listedDestinations, honeypotAttempts: honeypotAttempts, investigating: investigating
            )
            listedDestinations = Set((context.threats?.highConfidence ?? []).filter {
                subject.includes(application: $0.application) || subject.includes(destination: $0.hostname)
                    || subject.includes(destination: $0.address)
            }.map(\.address)).count
            honeypotAttempts = (context.honeypots?.attempts ?? []).filter { subject.includes(destination: $0.sourceAddress) }.count
            investigating = toInvestigate.filter {
                subject.includes(application: $0.application) || subject.includes(destination: $0.destination)
                    || subject.includes(application: $0.source?.unusualHours?.process)
            }.count
            let rest = Elsewhere(
                listedDestinations: all.listedDestinations - listedDestinations,
                honeypotAttempts: all.honeypotAttempts - honeypotAttempts, investigating: all.investigating - investigating
            )
            elsewhere = rest == Elsewhere() ? nil : rest
        }
        threatsChecked = context.threats?.checked ?? false
        usualIsKnown = context.outboundCandidates.map { $0.state != "learning" } ?? false
    }

    public var recordsNeedCheck: Bool { listedDestinations + honeypotAttempts + investigating > 0 }

    /// The model saw nothing, and this Mac's records have something.
    public var isOverruled: Bool { level != .check && recordsNeedCheck }

    /// The model called it ordinary with nothing to compare against.
    public var isPremature: Bool { !isOverruled && level == .normal && !usualIsKnown }

    public var shownLevel: Level { isOverruled ? .check : isPremature ? .unclear : level }

    // MARK: Reading

    static let instruction = "Begin with a line of its own, before the bullets: `[verdict:normal]`, `[verdict:check]` or `[verdict:unclear]`, then one short sentence in the user's language that says why, without refs. Always write this line, for every question; it is not a bullet and does not count toward the length. Judge the traffic the question is about from the whole context. When the question is about one application or destination, judge only what the context says about that one: an entry about another is no reason for `check`. `check`: something deserves the user's look, such as a high-confidence entry in `threats`, an attempt in `honeypots`, a candidate answered `investigate`, or an unanswered candidate far above what is usual. `normal`: nothing in the context stands out, or what does was answered `expected`. `unclear`: the context cannot tell, for example because little was monitored, or `outboundCandidates` is absent or its `state` is `learning`: empty lists then mean nobody could judge. `normal` never means that the Mac is safe, so do not write that it is."

    private static let mark = try! NSRegularExpression(
        pattern: #"(?:^\s*[-*•・]\s+)?[ \t]*[*_`]*[\[［【(（]\s*verdict\s*[:：=]?\s*`?([A-Za-z]+)`?\s*[\]］】)）][*_`]*[ \t]*[:：\-–—]*[ \t]*"#,
        options: .caseInsensitive
    )

    /// The answer without the verdict line, and what that line said.
    static func take(from answer: String) -> (text: String, level: Level, reason: String) {
        var level = Level.missing, reason = "", kept: [String] = [], reasonIsNext = false
        for line in answer.components(separatedBy: .newlines) {
            let whole = line as NSString
            guard let found = mark.firstMatch(in: line, range: NSRange(location: 0, length: whole.length)) else {
                let text = line.trimmingCharacters(in: .whitespaces)
                // Many models write the reason on the line below the mark.
                if reasonIsNext, !text.isEmpty {
                    reasonIsNext = false
                    if text.range(of: #"^([-*•・#]|\d+[.)])\s"#, options: .regularExpression) == nil {
                        reason = text
                        continue
                    }
                }
                kept.append(line)
                continue
            }
            let rest = mark.stringByReplacingMatches(
                in: line, range: NSRange(location: 0, length: whole.length), withTemplate: ""
            ).trimmingCharacters(in: .whitespaces)
            guard level == .missing,
                  let said = Level(rawValue: whole.substring(with: found.range(at: 1)).lowercased()), said != .missing
            else {
                if !rest.isEmpty { kept.append(rest) }
                continue
            }
            level = said
            reason = rest
            reasonIsNext = rest.isEmpty
        }
        return (kept.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), level, reason)
    }
}

/// Destinations of the period that are on a threat list, as an AI provider
/// sees them.
public struct AgentLocalInsightThreats: Codable, Equatable, Sendable {
    public struct Entry: Codable, Equatable, Sendable {
        public let application: String
        public let destination: String
        /// What the list says about it.
        public let listedAs: String?
        /// `low` is a service people use every day on which something harmful
        /// was once hosted.
        public let confidence: String
        public let connections: Int
        @AgentShownBytes public private(set) var measuredBytes: UInt64
        public var ref: String? = nil
        /// Not sent.
        var connectionsWithoutBytes = 0

        private enum CodingKeys: String, CodingKey {
            case application, destination, listedAs, confidence, connections, measuredBytes, ref
        }
    }

    public static let entryLimit = 10

    /// False when there was no list to check against.
    public let checked: Bool
    public let highConfidenceDestinations: Int
    public let lowConfidenceDestinations: Int
    public let entries: [Entry]
    /// Every high-confidence match, for this Mac's own view. Not sent.
    struct Listed: Equatable, Sendable {
        let application: String
        let hostname: String?
        let address: String
    }
    var highConfidence: [Listed] = []

    private enum CodingKeys: String, CodingKey {
        case checked, highConfidenceDestinations, lowConfidenceDestinations, entries
    }

    public init(report: ThreatReport) {
        checked = report.wasChecked
        highConfidenceDestinations = report.highConfidenceDestinationCount
        lowConfidenceDestinations = report.lowConfidenceDestinationCount
        highConfidence = report.findings.filter { $0.confidence == .high }.map {
            Listed(application: $0.candidate.processName, hostname: $0.candidate.hostname, address: $0.candidate.address)
        }
        let findings = report.findings.filter { $0.confidence == .high } + report.findings.filter { $0.confidence != .high }
        entries = findings.prefix(Self.entryLimit).enumerated().map {
            let candidate = $1.candidate, limit = AgentLocalInsightBuilder.nameCharacterLimit
            return Entry(
                application: String(candidate.processName.prefix(limit)),
                destination: String((candidate.hostname ?? candidate.address).prefix(limit)),
                listedAs: $1.match.indicator.tag.map { String($0.prefix(limit)) }, confidence: $1.confidence.rawValue,
                connections: candidate.sessionCount, measuredBytes: candidate.bytes, ref: "m\($0 + 1)",
                connectionsWithoutBytes: candidate.observationsWithoutBytes
            )
        }
    }
}
