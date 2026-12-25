namespace EgressView.Agent.Core;

/// One day of the baseline. Its days are UTC days, so in Tokyo one begins at
/// 9:00; the candidates are counted over the same ones.
/// <param name="BytesOut">Null when nothing was sent and nothing was
/// monitored. Zero would say it was watched and quiet.</param>
/// <param name="IsCounted">The candidate counts this day.</param>
public sealed record OutboundCandidateDay(DateTimeOffset Start, ulong? BytesOut, bool IsCounted);

/// What was answered to another candidate of the same application and
/// destination.
public sealed record OutboundCandidateEarlierAnswer(
    string CandidateId, DateTimeOffset CandidateAt, OutboundCandidateVerdict Verdict, string Note);

/// One candidate looked into (P3-218): the connections behind it, what is
/// usual, and what was answered before, read together when it is opened. As
/// on the Mac (`OutboundCandidateDetail.swift`).
/// <param name="Days">Oldest first.</param>
/// <param name="EarlierAnswers">Newest first.</param>
public sealed record OutboundCandidateDetail(
    OutboundCandidateEvidence Evidence, IReadOnlyList<OutboundCandidateDay> Days,
    IReadOnlyList<OutboundCandidateEarlierAnswer> EarlierAnswers)
{
    public const int DayCount = 30;
    /// An answer is kept while its candidate can be listed and for a while
    /// after, so "none" only speaks for this long.
    public const int AnswerDays = (int)((OutboundCandidateRules.ListWindow + OutboundCandidateRules.JudgmentRetention) / 86_400);

    /// <param name="sent">Bytes by the start of a UTC day.</param>
    /// <param name="monitored">The UTC days with any monitored time.</param>
    public static IReadOnlyList<OutboundCandidateDay> DaysOf(IReadOnlyDictionary<DateTimeOffset, ulong> sent,
        IReadOnlySet<DateTimeOffset> monitored, OutboundCandidate candidate, DateTimeOffset now)
    {
        var (from, to) = OutboundCandidateEvidence.Window(candidate);
        return [.. Enumerable.Range(0, DayCount).Select(index =>
        {
            var start = FirstDay(now).AddDays(index);
            return new OutboundCandidateDay(start, sent.TryGetValue(start, out var bytes) ? bytes : monitored.Contains(start) ? 0UL : null,
                start < to && start.AddDays(1) > from);
        })];
    }

    public static DateTimeOffset FirstDay(DateTimeOffset now) => new DateTimeOffset(now.UtcDateTime.Date, TimeSpan.Zero).AddDays(1 - DayCount);

    /// Zero, half and all of a round binary amount that holds the largest, so
    /// the axis reads "512 MiB", not "953.7 MiB".
    public static (double Half, double Top) Axis(double largest)
    {
        if (largest <= 0) return (512, 1024);
        var unit = 1.0;
        while (largest / unit >= 1024) unit *= 1024;
        double[] steps = [2, 4, 10, 20, 50, 100, 200, 500, 1024];
        var top = steps.First(step => step >= largest / unit || step == 1024) * unit;
        return (top / 2, top);
    }
}

/// The candidates being gone through: the ones still to answer, in the order
/// of the list, as they were when the first was opened. Fixed, so answering
/// one does not renumber or reorder the rest.
public sealed record OutboundCandidateReview(IReadOnlyList<OutboundCandidate> Queue, int Index)
{
    /// An answered one is looked at alone.
    public static OutboundCandidateReview Open(OutboundCandidate candidate, IReadOnlyList<OutboundCandidate> unanswered)
    {
        var index = unanswered.ToList().FindIndex(item => item.Id == candidate.Id);
        return index < 0 ? new([candidate], 0) : new(unanswered, index);
    }

    public OutboundCandidate Current => Queue[Index];
    public bool HasPrevious => Index > 0;
    public bool HasNext => Index + 1 < Queue.Count;
    public OutboundCandidateReview Previous() => HasPrevious ? this with { Index = Index - 1 } : this;
    public OutboundCandidateReview Next() => HasNext ? this with { Index = Index + 1 } : this;

    /// Still to answer, in the order of the screen: those of today's card
    /// first, then the rest of the list.
    public static IReadOnlyList<OutboundCandidate> Unanswered(OutboundCandidateReport report, DailyChangeReview? today)
    {
        var answered = report.Judgments.Select(judgment => judgment.CandidateId).ToHashSet(StringComparer.Ordinal);
        var open = report.Candidates.Where(candidate => !answered.Contains(candidate.Id)).ToList();
        var shown = today is null ? [] : DailyChangeSection.From(today).SelectMany(section => section.Applications)
            .SelectMany(application => application.Changes).Select(change => change.CandidateId).OfType<string>().Distinct().ToList();
        var first = shown.Select(id => open.FirstOrDefault(candidate => candidate.Id == id)).OfType<OutboundCandidate>().ToList();
        return [.. first, .. open.Except(first)];
    }
}
