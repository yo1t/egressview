using System.Text.Json;
using EgressView.Agent.Core;

/// The period a question names. The same cases as the Mac's
/// AgentQuestionRangeTests, so the two read a question alike.
internal static class AiQuestionPeriodTests
{
    internal static void Run(Action<bool, string> assert)
    {
        var tokyo = TimeZoneInfo.CreateCustomTimeZone("tokyo", TimeSpan.FromHours(9), "tokyo", "tokyo");
        // Sunday 2026-12-06 17:50 in Tokyo.
        DateTimeOffset At(int month, int day, int hour = 0, int minute = 0) => new(2026, month, day, hour, minute, 0, TimeSpan.FromHours(9));
        var now = At(12, 6, 17, 50);
        AiQuestionPeriod? Read(string question) => AiQuestionPeriod.Read(question, now, tokyo);

        foreach (var (question, days) in new[]
        {
            ("この1週間の状況と脅威を教えて", 7.0), ("過去１週間", 7), ("直近3日で増えた通信は？", 3), ("24時間の変化", 1), ("ここ十四日", 14),
            ("past 2 weeks", 14), ("What changed in the past week?", 7), ("last 24 hours", 1), ("過去30日", 30),
        })
            assert(Read(question) is { Clamped: false } period && period.To == now && period.To - period.From == TimeSpan.FromDays(days), $"\"{question}\" is the last {days} days");
        foreach (var (question, from, to) in new[]
        {
            ("昨日は？", At(12, 5), At(12, 6)), ("一昨日", At(12, 4), At(12, 5)), ("今日", At(12, 6), now), ("What happened yesterday?", At(12, 5), At(12, 6)),
            // Weeks start on Monday: 2026-11-30.
            ("今週", At(11, 30), now), ("先週", At(11, 23), At(11, 30)),
        })
            assert(Read(question) is { Clamped: false } period && period.From == from && period.To == to, $"\"{question}\" is a calendar period in this PC's own time");
        foreach (var question in new[] { "過去3か月", "past 999999999 months", "過去40日" })
            assert(Read(question) is { Clamped: true } period && period.To == now && period.To - period.From == AiQuestionPeriod.Maximum, $"\"{question}\" is narrowed to the latest 30 days and says so");
        foreach (var question in new[] { "Tailscaleは安全？", "", "過去0日", "この期間の目立つ変化を要約して", "past 99999999999999999999 days", "\ud800" })
            assert(Read(question) is null, "a question that names no period keeps the window's");
        assert(AiQuestionPeriod.ToNumber("十四") == 14 && AiQuestionPeriod.ToNumber("二十") == 20 && AiQuestionPeriod.ToNumber("三") == 3
               && AiQuestionPeriod.ToNumber("百") is null && AiQuestionPeriod.ToNumber("一二") is null && AiQuestionPeriod.ToNumber("十十") is null, "kanji numbers up to 99 are read");
        // The clocks go forward at 02:00 on 2027-03-14 in New York: that day has 23 hours.
        var newYork = TimeZoneInfo.FindSystemTimeZoneById("Eastern Standard Time");
        assert(AiQuestionPeriod.Read("yesterday", new DateTimeOffset(2027, 3, 15, 12, 0, 0, TimeSpan.FromHours(-4)), newYork) is { } short23 && short23.To - short23.From == TimeSpan.FromHours(23),
            "a day the clocks change on is read whole");

        var end = DateTimeOffset.UtcNow;
        PeriodAnalysis Analysis(DateTimeOffset from, DateTimeOffset to, long connections) => new(from, to, connections, 1, 1, 0, 0, 1, null, 0, [], []);
        string Ask(DateTimeOffset from, DateTimeOffset to) => IpcProtocol.Handle(JsonSerializer.Serialize(new { v = 1, op = "asked-period", from, to }), () => "{}", _ => [],
            askedPeriod: (start, stop) => new(Analysis(start, stop, 12), Analysis(start - (stop - start), start, 7), new("not-downloaded", 0, null, 0, []), 7));
        using (var answer = JsonDocument.Parse(Ask(end.AddDays(-2), end.AddDays(-1))))
            assert(answer.RootElement.GetProperty("data").Deserialize<AskedPeriodData>() is { Current.Connections: 12, Previous.Connections: 7, RetentionDays: 7 } data
                   && data.Current.From == end.AddDays(-2) && data.Previous.To == data.Current.From, "the service answers for exactly the period asked about");
        foreach (var (from, to) in new[] { (end, end.AddDays(-1)), (end.AddDays(-31), end), (end.AddDays(-1), end.AddHours(1)), (end.AddDays(-90), end.AddDays(-89)) })
            assert(Ask(from, to).Contains("invalid-range", StringComparison.Ordinal), "a period that is reversed, too long, in the future or long past is refused");
        assert(IpcProtocol.Handle("""{"v":1,"op":"asked-period","from":"x"}""", () => "{}", _ => [], askedPeriod: (_, _) => throw new InvalidOperationException()).Contains("invalid-range", StringComparison.Ordinal),
            "a period that is not a time is refused");
    }
}
