using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// "What was different today" (P3-217): today against this PC's own past,
/// at the top of Insights so the day can be read in one place. The same
/// card as `AgentDailyChanges.swift` on the Mac.
internal static class DailyChangesView
{
    internal static FrameworkElement Build(DailyChangeReview review, IReadOnlyList<OutboundCandidateJudgment> judgments,
        Action<string> openLog, Action<DailyChange> openDetail, bool showsSmaller = false, Action<bool>? showSmaller = null)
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
        // Null from a service older than this window, for the moment an update
        // has replaced one and not the other.
        var smaller = review.SmallerUnusualHours ?? [];
        if (review.Changes.Count == 0)
            panel.Children.Add(Note(LocalizationManager.Text(smaller.Count == 0 ? "DailyChangesNothing" : "DailyChangesOnlySmaller"), 9));

        var answers = judgments.ToDictionary(judgment => judgment.CandidateId, StringComparer.Ordinal);
        AddRows(panel, review.Changes, answers, openLog, openDetail);
        if (smaller.Count > 0)
        {
            var title = Format("DailyChangesSmallerFormat", smaller.Count);
            var rows = new StackPanel();
            var fold = new Expander { Header = new TextBlock { Text = title, TextWrapping = TextWrapping.Wrap }, Content = rows, Margin = new Thickness(0, 14, 0, 0) };
            fold.SetResourceReference(System.Windows.Controls.Control.ForegroundProperty, "TextPrimaryBrush");
            System.Windows.Automation.AutomationProperties.SetName(fold, title);
            // Drawn when first opened: there can be dozens, mostly unread.
            void Fill() { if (rows.Children.Count == 0) AddRows(rows, smaller, answers, openLog, openDetail); }
            fold.Expanded += (_, _) => { Fill(); showSmaller?.Invoke(true); };
            fold.Collapsed += (_, _) => showSmaller?.Invoke(false);
            if (showsSmaller) { Fill(); fold.IsExpanded = true; }
            panel.Children.Add(fold);
        }
        panel.Children.Add(Note(LocalizationManager.Text("DailyChangesDisclaimer"), 14));
        return panel;
    }

    private static void AddRows(StackPanel panel, IReadOnlyList<DailyChange> changes, IReadOnlyDictionary<string, OutboundCandidateJudgment> answers,
        Action<string> openLog, Action<DailyChange> openDetail)
    {
        foreach (var change in changes)
        {
            panel.Children.Add(new TextBlock
            {
                Text = Title(change), FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 14, 0, 0),
            });
            if (change.CandidateId is { } id)
                panel.Children.Add(Note(LocalizationManager.Text(answers.GetValueOrDefault(id)?.Verdict switch
                {
                    OutboundCandidateVerdict.Expected => "DailyChangesAnsweredExpected",
                    OutboundCandidateVerdict.Investigate => "DailyChangesAnsweredInvestigate",
                    _ => "DailyChangesNotAnswered",
                }), 2));
            panel.Children.Add(Selectable(Subject(change), 4));
            panel.Children.Add(Note(Reason(change), 2));
            var links = new WrapPanel();
            links.Children.Add(Link(LocalizationManager.Text("InvestigationOpen"), () => openDetail(change)));
            if (change.Application is { } application)
                links.Children.Add(Link(LocalizationManager.Text("DailyChangesShowInLog"), () => openLog(application)));
            panel.Children.Add(links);
        }
    }

    internal static string Title(DailyChange change) => LocalizationManager.Text(change.Kind switch
    {
        DailyChangeKind.NewPair => "DailyChangesNewPair",
        DailyChangeKind.AboveUsual => "DailyChangesAboveUsual",
        DailyChangeKind.Machine => "DailyChangesMachine",
        _ => "DailyChangesUnusualHour",
    });

    internal static string Subject(DailyChange change) => change switch
    {
        { Application: { } application, Destination: { } destination } => $"{application} → {destination}",
        { Application: { } application } => application,
        _ => LocalizationManager.Text("WorthALookThisPc"),
    };

    /// The period is said with the value, so "today" never claims more than
    /// was counted: a candidate's day is a UTC day and can start yesterday.
    internal static string Reason(DailyChange change)
    {
        var span = Span(change.PeriodStart, change.PeriodEnd);
        var bytes = AnomalyDetailView.Bytes(change.Bytes);
        var usual = AnomalyDetailView.Bytes(change.UsualBytes ?? 0);
        return change.Kind switch
        {
            DailyChangeKind.NewPair => Format("DailyChangesNewPairFormat", bytes, span),
            DailyChangeKind.AboveUsual => Format("DailyChangesAboveUsualFormat", bytes, usual, span),
            DailyChangeKind.Machine => Format("DailyChangesMachineFormat", bytes, usual, span),
            _ when change is { UnmeasuredConnections: > 0, Bytes: 0 } => Format("DailyChangesUnusualHourUnmeasuredFormat", change.ComparedDays ?? 0, span),
            _ when change.UnmeasuredConnections > 0 => Format("DailyChangesUnusualHourFormat", change.ComparedDays ?? 0, bytes, span)
                + " " + LocalizationManager.Text("DailyChangesPartlyUnmeasured"),
            _ => Format("DailyChangesUnusualHourFormat", change.ComparedDays ?? 0, bytes, span),
        };
    }

    private static string Span(DateTimeOffset start, DateTimeOffset end)
    {
        var from = start.ToLocalTime();
        var to = end.ToLocalTime();
        var date = from.Date == to.Date ? "" : to.ToString("d", CultureInfo.CurrentCulture) + " ";
        return $"{from.ToString("g", CultureInfo.CurrentCulture)} – {date}{to.ToString("t", CultureInfo.CurrentCulture)}";
    }

    private static string Format(string key, params object[] values) =>
        string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(key), values);

    internal static TextBlock Link(string text, Action click, double top = 4)
    {
        var link = new Hyperlink(new Run(text));
        link.SetResourceReference(TextElement.ForegroundProperty, "AccentBrush");
        link.Click += (_, _) => click();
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
