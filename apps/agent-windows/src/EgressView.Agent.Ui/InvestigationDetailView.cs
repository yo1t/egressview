using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// What one detail page is about (P3-218): fixed when it is opened, so the
/// period picker and the refresh every few seconds do not change it under the
/// reader. Exactly one of the three is set.
internal sealed record InvestigationSubject(OutboundCandidate? Candidate = null, DailyChange? Hour = null, OutboundAnomalyRecord? Anomaly = null)
{
    /// A row of "What was different today": its candidate where it has one,
    /// since the evidence and the answer belong to that. Null when the
    /// candidate is not in the list it came from.
    internal static InvestigationSubject? From(DailyChange change, IReadOnlyList<OutboundCandidate> candidates) =>
        change.CandidateId is not { } id ? new(Hour: change)
        : candidates.FirstOrDefault(candidate => candidate.Id == id) is { } candidate ? new(candidate) : null;

    /// The application to open the log on, or null where the log would not
    /// show it: the log opens on the last 24 hours.
    internal string? LogApplication(DateTimeOffset now)
    {
        var from = now.AddHours(-24);
        if (Candidate is { } candidate) return candidate.At.AddDays(1) > from ? candidate.Application : null;
        if (Hour is { } hour) return hour.PeriodEnd > from ? hour.Application : null;
        return Anomaly is { } anomaly && anomaly.WindowEnd > from
            && anomaly.Breakdown?.Applications.FirstOrDefault()?.Name is { Length: > 0 } name ? name : null;
    }
}

/// One finding on a page of its own in Insights: what changed, the
/// connections behind it, and the answer. The same page from "What was
/// different today", from "Worth a look" and from an anomaly notice.
internal static class InvestigationDetailView
{
    /// <param name="listed">False once the candidate has left the list. The
    /// service then has neither its evidence nor a place for an answer, which
    /// is said rather than shown as a finding with no connections.</param>
    internal static FrameworkElement Build(InvestigationSubject subject, OutboundCandidateJudgment? judgment, bool listed, DateTimeOffset now,
        Action<string> openLog, OutboundCandidatesView.Answer answer, Func<OutboundCandidate, Task<OutboundCandidateEvidence?>> loadEvidence)
    {
        var panel = new StackPanel();
        if (subject.Candidate is { } candidate)
        {
            panel.Children.Add(Heading(LocalizationManager.Text(candidate.Kind switch
            {
                OutboundCandidateKind.NewPair => "DailyChangesNewPair",
                OutboundCandidateKind.AboveUsual => "DailyChangesAboveUsual",
                _ => "DailyChangesMachine",
            })));
            panel.Children.Add(OutboundCandidatesView.Row(candidate, judgment, listed ? answer : null, loadEvidence, opensEvidence: true));
            if (!listed) panel.Children.Add(DailyChangesView.Note(LocalizationManager.Text("InvestigationNotListed"), 9));
            else panel.Children.Add(DailyChangesView.Note(LocalizationManager.Text("WorthALookAnswersStayHere"), 12));
        }
        else if (subject.Hour is { } hour)
        {
            panel.Children.Add(Heading(LocalizationManager.Text("DailyChangesUnusualHour")));
            panel.Children.Add(DailyChangesView.Selectable(hour.Application ?? LocalizationManager.Text("WorthALookThisPc"), 9));
            panel.Children.Add(DailyChangesView.Note(DailyChangesView.HourReason(hour), 2));
            panel.Children.Add(DailyChangesView.Note(LocalizationManager.Text("InvestigationHourNoAnswer"), 9));
        }
        else if (subject.Anomaly is { } anomaly)
        {
            panel.Children.Add(AnomalyDetailView.Anomaly(anomaly));
            panel.Children.Add(DailyChangesView.Note(LocalizationManager.Text("AnomalyHowToCheck"), 10));
        }
        if (subject.LogApplication(now) is { } application)
            panel.Children.Add(DailyChangesView.Link(string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("InvestigationShowInLogFormat"), application), () => openLog(application), 12));
        panel.Children.Add(DailyChangesView.Note(LocalizationManager.Text("InvestigationCaveat"), 14));
        // A width limit on the panel itself puts it in the middle of a wide
        // window; on a column it stays at the left, under the Back button.
        var page = new Grid();
        page.ColumnDefinitions.Add(new ColumnDefinition { MaxWidth = 860 });
        page.Children.Add(panel);
        return page;
    }

    private static TextBlock Heading(string text) =>
        new() { Text = text, FontSize = 17, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap };
}
