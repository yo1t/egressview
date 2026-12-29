import Foundation

/// The record on this Mac that one reference in an AI answer stands for
/// (P3-219).
///
/// Every figure is the Agent's own, taken from what the question carried.
/// Nothing here comes from the model's text, so a wrong sentence stands
/// beside the right number instead of being repeated by it.
public struct AgentAIEvidence: Codable, Equatable, Sendable, Identifiable {
    public enum Kind: String, Codable, Sendable {
        case total, application, destination, candidate, unusualHour, honeypot, threat
    }

    public var ref: String
    public var kind: Kind
    /// As the connection log names it. Nil for the whole Mac, and for traffic
    /// macOS gave no name to, which the log lists by process number.
    public var application: String? = nil
    public var destination: String? = nil
    /// The times it was counted over; more than one for separate hours.
    public var periods: [DateInterval] = []
    public var connections: Int? = nil
    /// Nil when nothing was recorded in the period before.
    public var previousConnections: Int? = nil
    /// Sent for a candidate, otherwise sent and received.
    public var bytes: UInt64? = nil
    /// `bytes` leaves these out.
    public var connectionsWithoutBytes: Int = 0
    public var candidate: OutboundCandidate? = nil
    public var ports: [UInt16]? = nil
    /// How sure the threat list is. Nil for other kinds, and in answers kept
    /// from before this was recorded.
    public var threatConfidence: String? = nil

    public var id: String { ref }

    public init(
        ref: String, kind: Kind, application: String? = nil, destination: String? = nil, periods: [DateInterval] = [],
        connections: Int? = nil, bytes: UInt64? = nil
    ) {
        self.ref = ref
        self.kind = kind
        self.application = application
        self.destination = destination
        self.periods = periods
        self.connections = connections
        self.bytes = bytes
    }

    /// False for traffic without an application name, which cannot be asked
    /// for by name.
    public var opensLog: Bool {
        switch kind {
        case .total, .destination: return !periods.isEmpty
        case .application, .unusualHour, .threat: return !periods.isEmpty && application != nil
        case .candidate, .honeypot: return false
        }
    }
}

/// An answer, one sentence at a time, with the records each one names. Kept
/// with the message: the numbering is only good for the question it was made
/// for, and the figures are the ones of that moment.
public struct AgentAIAnswerEvidence: Codable, Equatable, Sendable {
    public struct Statement: Codable, Equatable, Sendable {
        public var text: String
        public var isBullet: Bool
        public var refs: [String]
        /// The model named something the question did not carry.
        public var namesUnknown: Bool

        public init(text: String, isBullet: Bool, refs: [String], namesUnknown: Bool) {
            self.text = text
            self.isBullet = isBullet
            self.refs = refs
            self.namesUnknown = namesUnknown
        }
    }

    public var statements: [Statement]
    /// Those the statements name, and no others.
    public var items: [AgentAIEvidence]

    public init(statements: [Statement], items: [AgentAIEvidence]) {
        self.statements = statements
        self.items = items
    }

    public func items(for statement: Statement) -> [AgentAIEvidence] {
        statement.refs.compactMap { ref in items.first { $0.ref == ref } }
    }
}

public enum AgentAIEvidenceReader {
    /// Added to what every provider is told.
    public static let instruction = AgentAIVerdict.instruction + hiddenDestinations + " Entries in the context have a `ref`, such as c1, a2 or s1 (the totals). End each bullet with the refs of the entries it is based on, in square brackets, for example [c1] or [a1][d1]; they do not count toward the length. Use only refs that appear in the context of this request, never invent one, and give none when no entry supports the bullet. Amounts read like `7.39 GB (7935000000 bytes)`: write the first form exactly as given, since the user sees the same on screen, and use the bytes only to calculate. Times are this Mac's local time: write them as given, without converting to UTC or naming a time zone."

    private static let hiddenDestinations = " `hiddenDestinationNames` appears when a listed destination is a name many sites share: the site really contacted is encrypted and cannot be known. Say so when you mention it, and never present that name as where the traffic went."

    static let refLimit = 8

    /// The answer without its reference marks, and what they stand for. Nil
    /// evidence when the model named nothing, so there is nothing to show.
    public static func read(
        _ answer: String, question: String, context: AgentLocalInsightContext
    ) -> (text: String, evidence: AgentAIAnswerEvidence?, verdict: AgentAIVerdict) {
        let known = context.evidence()
        let said = AgentAIVerdict.take(from: answer)
        let verdict = AgentAIVerdict(
            level: said.level,
            reason: marks(in: cut(said.reason), known: known).text.trimmingCharacters(in: .whitespaces),
            question: question, context: context
        )
        var statements: [AgentAIAnswerEvidence.Statement] = []
        var lines: [String] = []
        for line in cut(said.text).components(separatedBy: .newlines) {
            let found = marks(in: line, known: known)
            let text = found.text.trimmingCharacters(in: .whitespaces)
            // A line of marks alone belongs to the sentence above it.
            guard text.contains(where: { $0.isLetter || $0.isNumber }) else {
                if !statements.isEmpty, !(found.refs.isEmpty && !found.namesUnknown) {
                    statements[statements.count - 1].refs += found.refs
                    statements[statements.count - 1].namesUnknown = statements[statements.count - 1].namesUnknown || found.namesUnknown
                }
                if found.refs.isEmpty, !found.namesUnknown { lines.append(found.text) }
                continue
            }
            lines.append(found.text)
            let bullet = text.range(of: #"^[-*•・]\s+"#, options: .regularExpression)
            statements.append(.init(
                text: bullet.map { String(text[$0.upperBound...]) } ?? text, isBullet: bullet != nil,
                refs: found.refs, namesUnknown: found.namesUnknown
            ))
        }
        let text = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        // Never an empty message: it is part of the next question.
        guard !statements.isEmpty else {
            let left = [said.text, verdict.reason].first { !$0.isEmpty }
            return (left ?? answer, nil, verdict)
        }
        for index in statements.indices {
            statements[index].refs = Array(withoutRepeats(statements[index].refs, known: known).prefix(refLimit))
        }
        guard statements.contains(where: { !$0.refs.isEmpty || $0.namesUnknown }) else { return (text, nil, verdict) }
        var items: [AgentAIEvidence] = []
        for ref in statements.flatMap(\.refs) where !items.contains(where: { $0.ref == ref }) {
            if let item = known[ref] { items.append(item) }
        }
        return (text, AgentAIAnswerEvidence(statements: statements, items: items), verdict)
    }

    /// An answer that ran into its length limit can stop inside a mark.
    ///
    /// The exact number that goes with an amount is for calculating. Some
    /// models copy it into the answer all the same.
    private static func cut(_ answer: String) -> String {
        answer.replacingOccurrences(
            of: #"(?<=[KMGTP]B)\s*[(（]\s*\d+\s*(?:bytes|バイト)\s*[)）]"#, with: "", options: .regularExpression
        )
        .replacingOccurrences(of: #"\s*\[\s*(?:refs?\s*[:：]?\s*)?[a-z]?\d{0,3}\s*$"#, with: "", options: .regularExpression)
    }

    private static let ref = #"(?:refs?\s*[:：]?\s*)?`?(?:[a-z]\d{1,3}|current|previous|recordedFrom|periodStart|periodEnd|threats|today|honeypots|outboundCandidates)`?"#
    private static let mark = try! NSRegularExpression(
        pattern: #"[ \t]*`?([\[(（［【])\s*("# + ref + #"(?:(?:\s*[,、，;]\s*|\s+)"# + ref + #")*)\s*[\])）］】]`?"#
    )
    private static let one = try! NSRegularExpression(pattern: #"[a-z]\d{1,3}|current|previous|recordedFrom|periodStart|periodEnd|threats|today|honeypots|outboundCandidates"#)

    private static func marks(
        in line: String, known: [String: AgentAIEvidence]
    ) -> (text: String, refs: [String], namesUnknown: Bool) {
        let whole = line as NSString
        var text = "", refs: [String] = [], namesUnknown = false, position = 0
        for match in mark.matches(in: line, range: NSRange(location: 0, length: whole.length)) {
            let inner = whole.substring(with: match.range(at: 2))
            let names = one.matches(in: inner, range: NSRange(location: 0, length: (inner as NSString).length))
                .map { (inner as NSString).substring(with: $0.range) }
                // Models name the totals, and the period they are of, by field.
                .map { ["current", "previous", "recordedFrom", "periodStart", "periodEnd"].contains($0) ? AgentLocalInsightContext.totalRef : $0 }
            // In round brackets it may be the answer's own words, unless it
            // names something that was sent.
            let isSquare = ["[", "［", "【"].contains(whole.substring(with: match.range(at: 1)))
            guard isSquare || names.allSatisfy({ known[$0] != nil }) else { continue }
            text += whole.substring(with: NSRange(location: position, length: match.range.location - position))
            position = match.range.location + match.range.length
            // A whole list is no single record: nothing to open, and nothing
            // made up either.
            for name in names where !["threats", "today", "honeypots", "outboundCandidates"].contains(name) {
                if known[name] == nil { namesUnknown = true } else if !refs.contains(name) { refs.append(name) }
            }
        }
        text += whole.substring(from: position)
        return (text, refs, namesUnknown)
    }

    /// One traffic, one card: a candidate already says its application and its
    /// destination, and opens to more than either.
    private static func withoutRepeats(_ refs: [String], known: [String: AgentAIEvidence]) -> [String] {
        var seen = Set<String>()
        let unique = refs.filter { seen.insert($0).inserted }
        let candidates = unique.compactMap { known[$0]?.candidate }
        return unique.filter { ref in
            guard let item = known[ref] else { return false }
            switch item.kind {
            case .application, .unusualHour:
                return !candidates.contains {
                    item.application != nil
                        && (item.application == $0.application || item.application == $0.unusualHours?.process)
                }
            case .destination:
                return !candidates.contains { $0.destination != nil && $0.destination == item.destination }
            case .total, .candidate, .honeypot, .threat:
                return true
            }
        }
    }
}

extension AgentLocalInsightContext {
    static let totalRef = "s1"

    /// Every entry a reference can stand for, by its reference.
    func evidence() -> [String: AgentAIEvidence] {
        guard periodStart <= periodEnd else { return [:] }
        let period = [DateInterval(start: periodStart, end: periodEnd)]
        var result: [String: AgentAIEvidence] = [:]
        func add(_ ref: String?, _ kind: AgentAIEvidence.Kind, _ fill: (inout AgentAIEvidence) -> Void) {
            guard let ref else { return }
            var item = AgentAIEvidence(ref: ref, kind: kind)
            fill(&item)
            result[ref] = item
        }
        add(current.ref, .total) {
            $0.periods = period
            $0.connections = current.connections
            $0.previousConnections = previous.flatMap { $0.connections > 0 ? $0.connections : nil }
            $0.bytes = current.measuredBytes
            $0.connectionsWithoutBytes = current.connectionsWithoutBytes
        }
        for (entries, kind) in [(topApplications, AgentAIEvidence.Kind.application), (topDestinations, .destination)] {
            for entry in entries {
                add(entry.ref, kind) {
                    let name = entry.name == AgentLocalInsightBuilder.unknownName ? nil : entry.name
                    if kind == .application { $0.application = name } else { $0.destination = entry.name }
                    $0.periods = period
                    $0.connections = entry.connections
                    $0.previousConnections = entry.previousConnections
                    $0.bytes = entry.measuredBytes
                    $0.connectionsWithoutBytes = entry.connectionsWithoutBytes ?? 0
                }
            }
        }
        for entry in outboundCandidates?.entries ?? [] {
            guard let candidate = entry.source else { continue }
            add(entry.ref, .candidate) {
                $0.application = candidate.unusualHours?.process ?? candidate.application
                $0.destination = candidate.destination
                $0.periods = candidate.unusualHours.map { AgentLocalInsightBuilder.spans($0.hours) }
                    ?? [OutboundCandidateRules.evidenceWindow(for: candidate)]
                $0.bytes = candidate.bytesOut
                $0.candidate = candidate
            }
        }
        for entry in today?.unusualHours ?? [] {
            add(entry.ref, .unusualHour) {
                $0.application = entry.application == AgentLocalInsightBuilder.unknownName ? nil : entry.application
                $0.periods = AgentLocalInsightBuilder.spans(entry.hours)
                $0.bytes = entry.bytes
                $0.connectionsWithoutBytes = entry.connectionsWithoutBytes
            }
        }
        for entry in honeypots?.attempts ?? [] {
            add(entry.ref, .honeypot) {
                $0.destination = entry.sourceAddress
                $0.periods = [DateInterval(start: entry.at, duration: 0)]
                $0.ports = entry.ports
            }
        }
        for entry in threats?.entries ?? [] {
            add(entry.ref, .threat) {
                $0.application = entry.application.isEmpty ? nil : entry.application
                $0.destination = entry.destination
                $0.periods = period
                $0.connections = entry.connections
                $0.bytes = entry.measuredBytes
                $0.connectionsWithoutBytes = entry.connectionsWithoutBytes
                $0.threatConfidence = entry.confidence
            }
        }
        return result
    }
}

/// What can still be read of a record an answer named.
public struct AgentAIEvidenceConnections: Equatable, Sendable {
    public var rows: [ConnectionObservation] = []
    public var connections = 0
    /// Sent and received, where measured.
    public var bytes: UInt64 = 0
    /// The oldest connection still kept one by one. Nil when none is.
    public var keptFrom: Date?

    public init() {}

    /// Part of the time is older than what is kept.
    public func isPartial(for evidence: AgentAIEvidence) -> Bool {
        guard let start = evidence.periods.map(\.start).min() else { return false }
        return keptFrom.map { $0 > start } ?? true
    }
}
