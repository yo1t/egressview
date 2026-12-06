import Foundation

/// The period a chat question asks about ("過去1週間", "昨日", "last 3 days").
///
/// The Insights chat used to analyze only the period chosen in the window, so
/// "この1週間の状況は？" with one hour selected was answered from one hour of
/// data, and the model said it had no weekly figures. When a question names a
/// period, that period is analyzed instead; otherwise the window's period is
/// kept. Same rules as the Hub's public/js/ai-question-range.js, except the
/// cap: this Mac keeps 30 days by default, so a longer request is narrowed to
/// the latest 30 days and flagged.
public enum AgentQuestionRange {
    public struct Range: Equatable, Sendable {
        public let from: Date
        public let to: Date
        /// True when the question asked for more than `maximum`.
        public let clamped: Bool
    }

    public static let maximum: TimeInterval = 30 * 86_400

    private static let hour: TimeInterval = 3_600
    private static let day: TimeInterval = 86_400
    private static let number = "(\\d+|[〇一二三四五六七八九十]+)"

    public static func range(in question: String, now: Date = Date(), calendar: Calendar = .current) -> Range? {
        let text = question.precomposedStringWithCompatibilityMapping.lowercased()
        guard !text.isEmpty else { return nil }

        // Rolling periods: "過去1週間", "直近3日", "24時間", "past 2 weeks".
        let rolling: [(pattern: String, unit: (String) -> TimeInterval)] = [
            ("(?:過去|直近|ここ|最近|この)\\s*\(number)\\s*(時間|日|週|か月|ヶ月|カ月|ヵ月|ケ月)", japaneseUnit),
            ("\(number)\\s*(時間|日間|週間|か月間?|ヶ月間?|カ月間?|ヵ月間?)", japaneseUnit),
            ("(?:last|past|previous)\\s+(\\d+)\\s*(hours?|days?|weeks?|months?)", englishUnit),
        ]
        for (pattern, unit) in rolling {
            guard let groups = firstMatch(pattern, in: text), let count = toNumber(groups[0]), count > 0 else { continue }
            return bounded(now.addingTimeInterval(-Double(count) * unit(groups[1])), now)
        }
        if let groups = firstMatch("(?:last|past) (hour|day|24 hours|month)\\b", in: text) {
            let span = groups[0] == "24 hours" ? day : englishUnit(groups[0])
            return bounded(now.addingTimeInterval(-span), now)
        }
        if firstMatch("\\bpast week\\b", in: text) != nil {
            return bounded(now.addingTimeInterval(-7 * day), now)
        }

        // Calendar periods in local time.
        let today = calendar.startOfDay(for: now)
        func days(_ offset: Int, from date: Date) -> Date {
            calendar.date(byAdding: .day, value: offset, to: date) ?? date.addingTimeInterval(Double(offset) * day)
        }
        if contains(text, "一昨日|おととい|day before yesterday") { return bounded(days(-2, from: today), days(-1, from: today)) }
        if contains(text, "昨日|きのう|yesterday") { return bounded(days(-1, from: today), today) }
        if contains(text, "今日|本日|きょう|today") { return bounded(today, now) }
        // Monday 00:00 of this week.
        let weekday = (calendar.component(.weekday, from: today) + 5) % 7
        let week = days(-weekday, from: today)
        if contains(text, "先週|last week") { return bounded(days(-7, from: week), week) }
        if contains(text, "今週|this week") { return bounded(week, now) }
        return nil
    }

    private static func bounded(_ from: Date, _ to: Date) -> Range {
        if to.timeIntervalSince(from) > maximum {
            return Range(from: to.addingTimeInterval(-maximum), to: to, clamped: true)
        }
        return Range(from: from, to: to, clamped: false)
    }

    private static func japaneseUnit(_ text: String) -> TimeInterval {
        if text.hasPrefix("時間") { return hour }
        if text.hasPrefix("日") { return day }
        if text.hasPrefix("週") { return 7 * day }
        return 30 * day
    }

    private static func englishUnit(_ text: String) -> TimeInterval {
        if text.hasPrefix("hour") { return hour }
        if text.hasPrefix("day") { return day }
        if text.hasPrefix("week") { return 7 * day }
        return 30 * day
    }

    private static let kanjiDigits: [Character: Int] = [
        "〇": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
    ]

    /// "14", "十四" -> 14, "二十" -> 20, "三" -> 3.
    static func toNumber(_ text: String) -> Int? {
        if let value = Int(text) { return value }
        let characters = Array(text)
        guard !characters.isEmpty, characters.allSatisfy({ kanjiDigits[$0] != nil || $0 == "十" }) else { return nil }
        guard let tenAt = characters.firstIndex(of: "十") else {
            return characters.count == 1 ? kanjiDigits[characters[0]] : nil
        }
        let tens: Int?
        switch tenAt {
        case 0: tens = 1
        case 1: tens = kanjiDigits[characters[0]]
        default: tens = nil
        }
        let rest = characters[(tenAt + 1)...]
        let ones: Int? = rest.isEmpty ? 0 : (rest.count == 1 ? kanjiDigits[rest.first!] : nil)
        guard let tens, let ones else { return nil }
        return tens * 10 + ones
    }

    private static func firstMatch(_ pattern: String, in text: String) -> [String]? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return nil }
        return (1..<match.numberOfRanges).compactMap { index in
            Swift.Range(match.range(at: index), in: text).map { String(text[$0]) }
        }
    }

    private static func contains(_ text: String, _ pattern: String) -> Bool {
        text.range(of: pattern, options: .regularExpression) != nil
    }
}
