import Foundation

/// The applications and destinations a question names, out of those that went
/// with it.
///
/// "What is notarytool?" was answered with "there is something to check"
/// because five destinations of other applications were on a threat list. The
/// records of what was asked about decide the view; the rest is stated apart.
///
/// Only names written out in full count. A question that names nothing known
/// is about the whole Mac.
struct AgentAIQuestionSubject: Equatable {
    var applications: Set<String> = []
    var destinations: Set<String> = []

    var isWholeMac: Bool { applications.isEmpty && destinations.isEmpty }

    init(question: String, context: AgentLocalInsightContext) {
        let candidates = context.outboundCandidates?.entries ?? []
        let listed = context.threats?.highConfidence ?? []
        let applicationNames = context.topApplications.map(\.name)
            + candidates.flatMap { [$0.application, $0.source?.unusualHours?.process] }.compactMap { $0 }
            + (context.today?.unusualHours.map(\.application) ?? []) + listed.map(\.application)
        applications = Set(applicationNames.map { $0.lowercased() }.filter {
            $0.count >= 3 && !Self.everydayWords.contains($0) && Self.names($0, in: question)
        })
        let known = Set((context.topDestinations.map(\.name) + candidates.compactMap(\.destination)
            + listed.flatMap { [$0.hostname, $0.address] }.compactMap { $0 }
            + (context.honeypots?.attempts.map(\.sourceAddress) ?? [])).map { $0.lowercased() })
        let written = Self.hosts(in: question).union(known.filter { $0.contains(":") && Self.names($0, in: question) })
        destinations = written.filter { host in known.contains { Self.host($0, isUnder: host) } }
    }

    func includes(application: String?) -> Bool {
        guard let name = application?.lowercased() else { return false }
        // "Example Browser Helper" does the work of "Example Browser".
        return applications.contains { name == $0 || name.hasPrefix($0 + " ") }
    }

    func includes(destination: String?) -> Bool {
        guard let name = destination?.lowercased() else { return false }
        return destinations.contains { Self.host(name, isUnder: $0) }
    }

    /// Names of programs that are also words of a question about the Mac.
    private static let everydayWords: Set<String> = [
        AgentLocalInsightBuilder.unknownName, "date", "find", "host", "install", "last", "less", "mac", "make", "more",
        "open", "system", "test", "time", "top", "which", "who",
    ]

    private static func host(_ name: String, isUnder parent: String) -> Bool {
        name == parent || name.hasSuffix("." + parent)
    }

    /// As a word of its own: "node" is not named by "node.js" or "nodes".
    private static func names(_ name: String, in question: String) -> Bool {
        question.range(
            of: #"(?<![A-Za-z0-9_])(?<![A-Za-z0-9_][.\-])"# + NSRegularExpression.escapedPattern(for: name)
                + #"(?![A-Za-z0-9_])(?![.\-][A-Za-z0-9_])"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil
    }

    private static func hosts(in question: String) -> Set<String> {
        let pattern = try! NSRegularExpression(pattern: #"(?:[A-Za-z0-9_\-]+\.)+[A-Za-z0-9\-]+"#)
        let whole = question as NSString
        return Set(pattern.matches(in: question, range: NSRange(location: 0, length: whole.length))
            .map { whole.substring(with: $0.range).lowercased() })
    }
}
