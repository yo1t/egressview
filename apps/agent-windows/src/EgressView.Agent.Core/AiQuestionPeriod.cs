using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace EgressView.Agent.Core;

/// The period a question asks about ("過去1週間", "昨日", "last 3 days").
///
/// "この1週間の状況は？" with one hour selected used to be answered from one
/// hour. When a question names a period, that period is analyzed instead;
/// otherwise the window's is kept. Same rules as the Mac's AgentQuestionRange
/// and the Hub's public/js/ai-question-range.js.
/// <param name="Clamped">The question asked for more than <see cref="Maximum"/>.</param>
public sealed record AiQuestionPeriod(DateTimeOffset From, DateTimeOffset To, bool Clamped)
{
    public static readonly TimeSpan Maximum = TimeSpan.FromDays(30);

    private const string Number = "([0-9]+|[〇一二三四五六七八九十]+)";
    private const string KanjiDigits = "〇一二三四五六七八九";

    private static readonly string[] Rolling =
    [
        $"(?:過去|直近|ここ|最近|この)\\s*{Number}\\s*(時間|日|週|か月|ヶ月|カ月|ヵ月|ケ月)",
        $"{Number}\\s*(時間|日間|週間|か月間?|ヶ月間?|カ月間?|ヵ月間?)",
        "(?:last|past|previous)\\s+([0-9]+)\\s*(hours?|days?|weeks?|months?)",
    ];

    /// Null when the question names no period.
    public static AiQuestionPeriod? Read(string question, DateTimeOffset now, TimeZoneInfo zone)
    {
        string text;
        // An unpaired surrogate cannot be normalized, and names no period.
        try { text = question.Normalize(NormalizationForm.FormKC).ToLowerInvariant(); }
        catch (ArgumentException) { return null; }

        foreach (var pattern in Rolling)
        {
            if (Match(text, pattern) is not { Success: true } match || ToNumber(match.Groups[1].Value) is not (> 0 and var count)) continue;
            return Last(count * Unit(match.Groups[2].Value).TotalHours);
        }
        if (Match(text, "(?:last|past) (hour|day|24 hours|month)\\b") is { Success: true } one)
            return Last(one.Groups[1].Value == "24 hours" ? 24 : Unit(one.Groups[1].Value).TotalHours);
        if (Match(text, "\\bpast week\\b").Success) return Last(7 * 24);

        // Calendar periods in this PC's own time.
        var today = TimeZoneInfo.ConvertTime(now, zone).Date;
        if (Has("一昨日|おととい|day before yesterday")) return Bounded(Midnight(-2), Midnight(-1));
        if (Has("昨日|きのう|yesterday")) return Bounded(Midnight(-1), Midnight(0));
        if (Has("今日|本日|きょう|today")) return Bounded(Midnight(0), now);
        var monday = -(((int)today.DayOfWeek + 6) % 7);
        if (Has("先週|last week")) return Bounded(Midnight(monday - 7), Midnight(monday));
        if (Has("今週|this week")) return Bounded(Midnight(monday), now);
        return null;

        bool Has(string pattern) => Match(text, pattern).Success;
        DateTimeOffset Midnight(int days) { var day = today.AddDays(days); return new DateTimeOffset(day, zone.GetUtcOffset(day)).ToUniversalTime(); }
        // Compared as a number first: "past 999999999 months" is no date.
        AiQuestionPeriod Last(double hours) => hours > Maximum.TotalHours
            ? new(now.ToUniversalTime() - Maximum, now.ToUniversalTime(), true) : new(now.ToUniversalTime() - TimeSpan.FromHours(hours), now.ToUniversalTime(), false);
        static AiQuestionPeriod? Bounded(DateTimeOffset from, DateTimeOffset to) => from < to ? new(from, to.ToUniversalTime(), false) : null;
    }

    private static Match Match(string text, string pattern) => Regex.Match(text, pattern, RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));

    private static TimeSpan Unit(string text) =>
        text.StartsWith("時間", StringComparison.Ordinal) || text.StartsWith("hour", StringComparison.Ordinal) ? TimeSpan.FromHours(1)
        : text.StartsWith('日') || text.StartsWith("day", StringComparison.Ordinal) ? TimeSpan.FromDays(1)
        : text.StartsWith('週') || text.StartsWith("week", StringComparison.Ordinal) ? TimeSpan.FromDays(7)
        : TimeSpan.FromDays(30);

    /// "14" and "十四" are 14, "二十" is 20.
    internal static int? ToNumber(string text)
    {
        if (int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var value)) return value;
        int? Digit(string one) => one.Length == 1 && KanjiDigits.IndexOf(one[0]) is >= 0 and var digit ? digit : null;
        var ten = text.IndexOf('十');
        if (ten < 0) return Digit(text);
        var tens = ten == 0 ? 1 : Digit(text[..ten]);
        var ones = ten == text.Length - 1 ? 0 : Digit(text[(ten + 1)..]);
        return tens * 10 + ones;
    }
}

/// What the service reads for a question that names a period: the period, the
/// one of the same length just before it, and the threat matches in it.
/// <param name="RetentionDays">History older than this is deleted, so a period can reach past it.</param>
public sealed record AskedPeriodData(PeriodAnalysis Current, PeriodAnalysis Previous, ThreatReport Threats, int RetentionDays);
