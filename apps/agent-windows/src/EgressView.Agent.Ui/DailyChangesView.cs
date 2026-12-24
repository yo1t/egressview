using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// "What was different today" (P3-217): today against this PC's own past,
/// at the top of Insights so the day can be read in one place. Grouped by kind
/// and application like `AgentDailyChanges.swift` on the Mac.
internal static class DailyChangesView
{
    /// The fold of the applications under 1 MiB, in <c>open</c>.
    internal const string SmallerFold = "smaller";

    /// <param name="open">Which folds are open. Kept by the caller, since the card is drawn again every few minutes.</param>
    internal static FrameworkElement Build(DailyChangeReview review, IReadOnlyList<OutboundCandidateJudgment> judgments,
        Action<string> openLog, Action<DailyChange> openDetail, ISet<string> open)
    {
        var panel = new StackPanel();
        panel.Children.Add(new TextBlock
        {
            Text = LocalizationManager.Text("DailyChanges"), FontSize = 17, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap,
        });
        panel.Children.Add(Note(review.MonitoredShare is { } share
            ? Format("DailyChangesMonitoredFormat", share)
            : LocalizationManager.Text("DailyChangesNoCompleteHour"), 4));
        if (review.CandidateState == OutboundCandidateState.Learning)
            panel.Children.Add(Note(Format("DailyChangesLearningFormat", review.MonitoredHours, OutboundCandidateRules.LearningSeconds / 3600), 9));
        else if (review.CandidateState == OutboundCandidateState.LowByteCoverage)
            panel.Children.Add(Note(LocalizationManager.Text("DailyChangesLowCoverage"), 9));
        if (!review.HoursReady)
            panel.Children.Add(Note(Format("DailyChangesHoursNotReadyFormat", DailyChangeRules.MinimumMonitoredDays), 9));
        var sections = DailyChangeSection.From(review);
        if (sections.All(section => section.Applications.Count == 0))
            panel.Children.Add(Note(LocalizationManager.Text(sections.Count == 0 ? "DailyChangesNothing" : "DailyChangesOnlySmaller"), 9));

        var answers = judgments.ToDictionary(judgment => judgment.CandidateId, StringComparer.Ordinal);
        foreach (var section in sections)
        {
            var heading = new TextBlock
            {
                Text = LocalizationManager.Text(section.Topic switch
                {
                    DailyChangeTopic.AboveUsual => "DailyChangesAboveUsual",
                    DailyChangeTopic.NewPair => "DailyChangesNewPair",
                    _ => "DailyChangesUnusualHour",
                }),
                FontSize = 14, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 18, 0, 0),
            };
            AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level2);
            panel.Children.Add(heading);
            // Said once here, not on every row.
            panel.Children.Add(Note(section.Topic switch
            {
                DailyChangeTopic.AboveUsual => LocalizationManager.Text("DailyChangesAboveUsualReason"),
                DailyChangeTopic.NewPair => LocalizationManager.Text("DailyChangesNewPairReason"),
                _ => Format("DailyChangesUnusualHourReasonFormat", DailyChangeRules.ComparisonDays),
            }, 2));
            foreach (var application in section.Applications)
                panel.Children.Add(section.Topic == DailyChangeTopic.UnusualHour
                    ? Hours(application, openLog, openDetail, open)
                    : Candidates(application, answers, openLog, openDetail));
            if (section.Smaller.Count == 0) continue;
            var title = Format("DailyChangesSmallerFormat", section.Smaller.Count);
            panel.Children.Add(Fold(SmallerFold, new TextBlock { Text = title, TextWrapping = TextWrapping.Wrap }, title, 14, open, rows =>
            {
                foreach (var application in section.Smaller) rows.Children.Add(Hours(application, openLog, openDetail, open));
            }));
        }
        panel.Children.Add(Note(LocalizationManager.Text("DailyChangesDisclaimer"), 18));
        return panel;
    }

    /// One application on one line with its total and its spans; opening it
    /// shows each hour.
    private static Expander Hours(DailyChangeApplication application, Action<string> openLog, Action<DailyChange> openDetail, ISet<string> open)
    {
        var name = application.Name ?? LocalizationManager.Text("WorthALookThisPc");
        var facts = $"{Amount(application.TotalBytes, application.UnmeasuredConnections)} · {string.Join(", ", application.Spans.Select(span => Clock(span.Start, span.End)))}";
        var header = new StackPanel();
        header.Children.Add(new TextBlock { Text = name, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        header.Children.Add(Note(facts, 1));
        return Fold($"hour|{name}", header, $"{name}, {facts}", 10, open, rows =>
        {
            foreach (var change in application.Changes)
            {
                var hour = Clock(change.PeriodStart, change.PeriodEnd);
                var row = new WrapPanel();
                var text = Note($"{hour} · {Amount(change.Bytes, change.UnmeasuredConnections)} · {Format("DailyChangesComparedFormat", change.ComparedDays ?? 0)}", 4);
                text.Margin = new Thickness(0, 4, 12, 0);
                row.Children.Add(text);
                row.Children.Add(Link(LocalizationManager.Text("InvestigationOpen"), () => openDetail(change), says: $"{LocalizationManager.Text("InvestigationOpen")}, {name}, {hour}"));
                rows.Children.Add(row);
            }
            if (application is { UnmeasuredConnections: > 0, TotalBytes: > 0 })
                rows.Children.Add(Note(LocalizationManager.Text("DailyChangesPartlyUnmeasured"), 4));
            if (application.Name is { } log)
                rows.Children.Add(Link(LocalizationManager.Text("DailyChangesShowInLog"), () => openLog(log), 6));
        });
    }

    /// The candidate kinds are few and each has its own answer, so they are
    /// not folded. Their amounts are not added up: see
    /// <see cref="DailyChangeApplication.TotalBytes"/>.
    private static StackPanel Candidates(DailyChangeApplication application, IReadOnlyDictionary<string, OutboundCandidateJudgment> answers,
        Action<string> openLog, Action<DailyChange> openDetail)
    {
        var panel = new StackPanel { Margin = new Thickness(0, 10, 0, 0) };
        var name = application.Name ?? LocalizationManager.Text("WorthALookThisPc");
        panel.Children.Add(new TextBlock { Text = name, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        foreach (var change in application.Changes)
        {
            var destination = change.Destination ?? LocalizationManager.Text("DailyChangesAllDestinations");
            panel.Children.Add(Selectable(destination, 4));
            var facts = new List<string> { AnomalyDetailView.Bytes(change.Bytes) };
            if (change.Kind != DailyChangeKind.NewPair)
                facts.Add(Format(change.Kind == DailyChangeKind.Machine ? "DailyChangesUsualIn24HoursFormat" : "DailyChangesUsualADayFormat",
                    AnomalyDetailView.Bytes(change.UsualBytes ?? 0)));
            facts.Add(Format("DailyChangesCountedFormat", Span(change.PeriodStart, change.PeriodEnd)));
            if (change.CandidateId is { } id)
                facts.Add(LocalizationManager.Text(answers.GetValueOrDefault(id)?.Verdict switch
                {
                    OutboundCandidateVerdict.Expected => "DailyChangesAnsweredExpected",
                    OutboundCandidateVerdict.Investigate => "DailyChangesAnsweredInvestigate",
                    _ => "DailyChangesNotAnswered",
                }));
            panel.Children.Add(Note(string.Join(" · ", facts), 1));
            panel.Children.Add(Link(LocalizationManager.Text("InvestigationOpen"), () => openDetail(change), 2,
                $"{LocalizationManager.Text("InvestigationOpen")}, {name}, {destination}"));
        }
        if (application.Name is { } log)
            panel.Children.Add(Link(LocalizationManager.Text("DailyChangesShowInLog"), () => openLog(log), 6));
        return panel;
    }

    /// Filled when first opened: there can be dozens of rows, mostly unread.
    private static Expander Fold(string key, FrameworkElement header, string says, double top, ISet<string> open, Action<StackPanel> fill)
    {
        var rows = new StackPanel { Margin = new Thickness(24, 0, 0, 0) };
        var fold = new Expander { Header = header, Content = rows, Margin = new Thickness(0, top, 0, 0) };
        fold.SetResourceReference(System.Windows.Controls.Control.ForegroundProperty, "TextPrimaryBrush");
        AutomationProperties.SetName(fold, says);
        void Fill() { if (rows.Children.Count == 0) fill(rows); }
        // These events also arrive from a fold inside this one.
        fold.Expanded += (_, e) => { if (ReferenceEquals(e.OriginalSource, fold)) { Fill(); open.Add(key); } };
        fold.Collapsed += (_, e) => { if (ReferenceEquals(e.OriginalSource, fold)) open.Remove(key); };
        if (open.Contains(key)) { Fill(); fold.IsExpanded = true; }
        return fold;
    }

    /// The amount, never "0 B" for something that was not measured.
    private static string Amount(ulong bytes, long unmeasured) =>
        unmeasured == 0 ? AnomalyDetailView.Bytes(bytes)
        : bytes == 0 ? LocalizationManager.Text("DailyChangesNotMeasured")
        : Format("DailyChangesOrMoreFormat", AnomalyDetailView.Bytes(bytes));

    /// Two short times: every unusual hour is from today.
    private static string Clock(DateTimeOffset start, DateTimeOffset end) =>
        $"{start.ToLocalTime().ToString("t", CultureInfo.CurrentCulture)}–{end.ToLocalTime().ToString("t", CultureInfo.CurrentCulture)}";

    /// One unusual hour in full, for its own page.
    internal static string HourReason(DailyChange change)
    {
        var span = Span(change.PeriodStart, change.PeriodEnd);
        if (change is { UnmeasuredConnections: > 0, Bytes: 0 })
            return Format("DailyChangesUnusualHourUnmeasuredFormat", change.ComparedDays ?? 0, span);
        var text = Format("DailyChangesUnusualHourFormat", change.ComparedDays ?? 0, AnomalyDetailView.Bytes(change.Bytes), span);
        return change.UnmeasuredConnections > 0 ? $"{text} {LocalizationManager.Text("DailyChangesPartlyUnmeasured")}" : text;
    }

    /// The period is said with a candidate's value, so "today" never claims
    /// more than was counted: its day is a UTC day and can start yesterday.
    private static string Span(DateTimeOffset start, DateTimeOffset end)
    {
        var from = start.ToLocalTime();
        var to = end.ToLocalTime();
        var date = from.Date == to.Date ? "" : to.ToString("d", CultureInfo.CurrentCulture) + " ";
        return $"{from.ToString("g", CultureInfo.CurrentCulture)} – {date}{to.ToString("t", CultureInfo.CurrentCulture)}";
    }

    private static string Format(string key, params object[] values) =>
        string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(key), values);

    /// <param name="says">What a screen reader says, where several links read the same.</param>
    internal static TextBlock Link(string text, Action click, double top = 4, string? says = null)
    {
        var link = new Hyperlink(new Run(text));
        link.SetResourceReference(TextElement.ForegroundProperty, "AccentBrush");
        link.Click += (_, _) => click();
        if (says is not null) AutomationProperties.SetName(link, says);
        return new TextBlock(link) { FontSize = 12, Margin = new Thickness(0, top, 16, 0), TextWrapping = TextWrapping.Wrap };
    }

    internal static System.Windows.Controls.TextBox Selectable(string text, double top)
    {
        var box = new System.Windows.Controls.TextBox
        {
            Text = text, IsReadOnly = true, BorderThickness = new Thickness(0), Padding = new Thickness(0),
            Background = System.Windows.Media.Brushes.Transparent, TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(-2, top, 0, 0),
        };
        box.SetResourceReference(System.Windows.Controls.Control.ForegroundProperty, "TextPrimaryBrush");
        return box;
    }

    internal static TextBlock Note(string text, double top)
    {
        var block = new TextBlock { Text = text, FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, top, 0, 0) };
        block.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
        return block;
    }
}
