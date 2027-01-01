using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// "What was different today" (P3-217): today against this PC's own past, at
/// the top of Insights so the day can be read in one place. One small card for
/// each application, as `AgentDailyChanges.swift` on the Mac; the earlier
/// candidates follow in the same card (<see cref="OutboundCandidatesView"/>).
internal static class DailyChangesView
{
    /// The folds of the card, in <c>open</c>: the applications under 1 MiB,
    /// the earlier candidates, and the ones answered.
    internal const string SmallerFold = "smaller";
    internal const string EarlierFold = "earlier";
    internal const string CheckedFold = "checked";

    /// What a card can ask of the window.
    /// <param name="Notes">Notes being typed, by candidate, kept while a card is closed and when the page of one opens.</param>
    internal sealed record Actions(Action<string> OpenLog, Action<OutboundCandidate> OpenDetail, OutboundCandidatesView.Answer Answer, IDictionary<string, string> Notes);

    /// <param name="review">Null when it could not be read; the list below is shown all the same.</param>
    /// <param name="open">Which folds are open. Kept by the caller, since the card is drawn again every few minutes.</param>
    internal static StackPanel Build(DailyChangeReview? review, OutboundCandidateReport report, Actions actions, ISet<string> open)
    {
        var panel = new StackPanel();
        panel.Children.Add(Head(review, report));
        panel.Children.Add(Body(review, report, actions, open, FindingFilter.None));
        return panel;
    }

    private static List<(DailyChangeTopic Topic, DailyChangeApplication Application)> Cards(IEnumerable<DailyChangeSection> sections) =>
        [.. sections.Where(section => section.Topic != DailyChangeTopic.UnusualHour).SelectMany(section => section.Applications.Select(application => (section.Topic, application)))];

    /// The title and what the list can judge. Apart from the rest, for the
    /// filter between them: a box drawn again while it is typed in would lose
    /// a word being converted to Japanese.
    internal static StackPanel Head(DailyChangeReview? review, OutboundCandidateReport report)
    {
        var panel = new StackPanel();
        var judgments = report.Judgments.ToDictionary(judgment => judgment.CandidateId, StringComparer.Ordinal);
        // All of them, also with a filter: what is hidden still has no answer.
        var asked = Cards(review is null ? [] : DailyChangeSection.From(review));

        var title = new DockPanel();
        // Cards, as the person counts them: one can hold several destinations.
        if (asked.Count(card => Answered(card.Application, judgments) == CardAnswer.Open) is > 0 and var unanswered)
        {
            var count = new TextBlock { Text = Format("DailyChangesUnansweredFormat", unanswered), FontSize = 12, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(12, 0, 0, 0) };
            count.SetResourceReference(TextBlock.ForegroundProperty, "WarningBrush");
            DockPanel.SetDock(count, Dock.Right);
            title.Children.Add(count);
        }
        var heading = new TextBlock { Text = LocalizationManager.Text("DailyChanges"), FontSize = 17, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap };
        AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level1);
        title.Children.Add(heading);
        panel.Children.Add(title);
        if (review is not null)
            panel.Children.Add(Note(review.MonitoredShare is { } share
                ? Format("DailyChangesMonitoredFormat", share)
                : LocalizationManager.Text("DailyChangesNoCompleteHour"), 4));
        // Said in hours, and said to be slow on a PC that is often off: this
        // can stay for weeks there, and that is the right answer.
        if (report.State == OutboundCandidateState.Learning)
            panel.Children.Add(Note(Format("WorthALookLearningFormat", report.MonitoredHours, OutboundCandidateRules.LearningSeconds / 3600), 9));
        else if (report.State == OutboundCandidateState.LowByteCoverage)
            panel.Children.Add(Note(Format("WorthALookLowCoverageFormat", report.ByteCoverageShare), 9));
        return panel;
    }

    /// Today's cards.
    internal static StackPanel Body(DailyChangeReview? review, OutboundCandidateReport report, Actions actions, ISet<string> open, FindingFilter filter)
    {
        var panel = new StackPanel();
        var judgments = report.Judgments.ToDictionary(judgment => judgment.CandidateId, StringComparer.Ordinal);
        var found = review is null ? [] : DailyChangeSection.From(review);
        var sections = filter.Of(found, LocalizationManager.Text("WorthALookThisPc"));
        var asked = Cards(sections);
        if (review is null)
        {
            panel.Children.Add(Note(LocalizationManager.Text("DailyChangesUnreadable"), 9));
            return panel;
        }
        if (!review.HoursReady)
            panel.Children.Add(Note(Format("DailyChangesHoursNotReadyFormat", DailyChangeRules.MinimumMonitoredDays), 9));
        if (sections.All(section => section.Applications.Count == 0))
            panel.Children.Add(Note(LocalizationManager.Text(sections.Count == 0 && found.Count > 0 ? "FindingsNoMatchToday" : sections.Count == 0 ? "DailyChangesNothing" : "DailyChangesOnlySmaller"), 9));

        if (asked.Count > 0)
        {
            // Every kind in one grid, the kind on the card: one or two cards
            // of each kind under its own heading left most of the width empty.
            panel.Children.Add(Heading("DailyChangesToCheck"));
            panel.Children.Add(Note(LocalizationManager.Text("DailyChangesToCheckHint"), 2));
            var cards = new CardGrid { Margin = new Thickness(0, 8, 0, 0) };
            foreach (var (topic, application) in asked)
                cards.Children.Add(AskedCard(topic, application, Answered(application, judgments), close => Asked(topic, application, review, report, judgments, actions, close)));
            panel.Children.Add(cards);
        }
        if (sections.FirstOrDefault(section => section.Topic == DailyChangeTopic.UnusualHour) is { } hours)
        {
            panel.Children.Add(Heading("DailyChangesUnusualHour"));
            panel.Children.Add(Note(Format("DailyChangesUnusualHourReasonFormat", DailyChangeRules.ComparisonDays), 2));
            panel.Children.Add(HourCards(hours.Applications, actions.OpenLog));
            if (hours.Smaller.Count > 0)
                panel.Children.Add(Fold(SmallerFold, Format("DailyChangesSmallerFormat", hours.Smaller.Count), 12, open,
                    rows => rows.Children.Add(HourCards(hours.Smaller, actions.OpenLog))));
        }
        return panel;
    }

    internal enum CardAnswer { Open, Investigate, Expected }

    /// "Look into it" before "not answered" before "expected": the card says
    /// what is still open in it.
    internal static CardAnswer Answered(DailyChangeApplication application, IReadOnlyDictionary<string, OutboundCandidateJudgment> judgments)
    {
        var answers = application.Changes.Where(change => change.CandidateId is not null).Select(change => judgments.GetValueOrDefault(change.CandidateId!)?.Verdict).ToList();
        return answers.Contains(null) ? CardAnswer.Open : answers.Contains(OutboundCandidateVerdict.Investigate) ? CardAnswer.Investigate : CardAnswer.Expected;
    }

    private static FindingCard AskedCard(DailyChangeTopic topic, DailyChangeApplication application, CardAnswer answer, Func<Action, UIElement> fill)
    {
        // Candidates can count the same bytes, so the largest one stands for
        // the card and the others are counted, not added.
        var largest = application.Changes.MaxBy(change => change.Bytes)!;
        var facts = new List<string> { largest.Destination ?? LocalizationManager.Text("DailyChangesAllDestinations") };
        if (Usual(largest) is { } usual) facts.Add(usual);
        if (largest.UnusualHours is { } hours) facts.Add(Clocks(hours));
        if (application.Changes.Count > 1) facts.Add(Format("DailyChangesOtherDestinationsFormat", application.Changes.Count - 1));
        var kind = LocalizationManager.Text(TopicKey(topic));
        var badge = new TextBlock
        {
            Text = LocalizationManager.Text(answer switch { CardAnswer.Open => "DailyChangesNotAnswered", CardAnswer.Investigate => "WorthALookInvestigate", _ => "WorthALookExpected" }),
            FontSize = 12, FontWeight = answer == CardAnswer.Expected ? FontWeights.Normal : FontWeights.SemiBold, Margin = new Thickness(0, 8, 0, 0), TextWrapping = TextWrapping.Wrap,
        };
        badge.SetResourceReference(TextBlock.ForegroundProperty, answer == CardAnswer.Expected ? "TextSecondaryBrush" : "WarningBrush");
        return Card($"{topic}|{application.Name}", kind, application.Name ?? LocalizationManager.Text("WorthALookThisPc"), AnomalyDetailView.Bytes(largest.Bytes), facts, badge, answer != CardAnswer.Expected, fill);
    }

    private static CardGrid HourCards(IReadOnlyList<DailyChangeApplication> applications, Action<string> openLog)
    {
        var cards = new CardGrid { Margin = new Thickness(0, 8, 0, 0) };
        foreach (var application in applications)
            cards.Children.Add(Card($"{DailyChangeTopic.UnusualHour}|{application.Name}", null, application.Name ?? LocalizationManager.Text("WorthALookThisPc"),
                Amount(application.TotalBytes, application.UnmeasuredConnections), [Clocks(application.Spans)], null, false, _ => Hours(application, openLog)));
        return cards;
    }

    private static FindingCard Card(string key, string? kind, string name, string amount, IReadOnlyList<string> facts, TextBlock? badge, bool asks, Func<Action, UIElement> fill)
    {
        var content = new DockPanel();
        if (badge is not null) { DockPanel.SetDock(badge, Dock.Bottom); content.Children.Add(badge); }
        var lines = new StackPanel();
        if (kind is not null) lines.Children.Add(Note(kind, 0));
        lines.Children.Add(new TextBlock { Text = name, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis, Margin = new Thickness(0, kind is null ? 0 : 3, 0, 0) });
        lines.Children.Add(new TextBlock { Text = amount, FontSize = 18, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 2, 0, 1) });
        foreach (var fact in facts) lines.Children.Add(Note(fact, 2));
        content.Children.Add(lines);
        string[] said = [.. new[] { kind, name, amount }.OfType<string>(), .. facts, .. badge is null ? [] : new[] { badge.Text }];
        var card = new FindingCard(key, content, string.Join(", ", said), asks, close => Opened(name, fill(close)));
        card.Face.ToolTip = name;
        return card;
    }

    /// What a card opens to, under the full name.
    private static StackPanel Opened(string name, UIElement detail)
    {
        var panel = new StackPanel();
        var title = Selectable(name, 0);
        title.FontSize = 15;
        title.FontWeight = FontWeights.SemiBold;
        title.IsTabStop = false;
        AutomationProperties.SetName(title, LocalizationManager.Text("Process"));
        panel.Children.Add(title);
        panel.Children.Add(detail);
        return panel;
    }

    /// Why each of the application's candidates is here, and the answer.
    internal static StackPanel Asked(DailyChangeTopic topic, DailyChangeApplication application, DailyChangeReview review, OutboundCandidateReport report,
        IReadOnlyDictionary<string, OutboundCandidateJudgment> judgments, Actions actions, Action close)
    {
        var panel = new StackPanel();
        foreach (var change in application.Changes)
        {
            if (panel.Children.Count > 0)
            {
                var line = new Border { Height = 1, Margin = new Thickness(0, 14, 0, 6) };
                line.SetResourceReference(Border.BackgroundProperty, "StrokeBrush");
                panel.Children.Add(line);
            }
            var amount = new DockPanel { Margin = new Thickness(0, 8, 0, 2) };
            var sent = new TextBlock { Text = AnomalyDetailView.Bytes(change.Bytes), FontWeight = FontWeights.SemiBold, Margin = new Thickness(12, 0, 0, 0) };
            DockPanel.SetDock(sent, Dock.Right);
            amount.Children.Add(sent);
            var place = Selectable(change.Destination ?? LocalizationManager.Text("DailyChangesAllDestinations"), 0);
            place.IsTabStop = false;
            AutomationProperties.SetName(place, LocalizationManager.Text("Destination"));
            amount.Children.Add(place);
            panel.Children.Add(amount);
            // One fact per line, so a narrow card does not break them midway.
            foreach (var reason in Reasons(change, topic, review)) panel.Children.Add(Note(reason, 3));
            if (report.Candidates.FirstOrDefault(candidate => candidate.Id == change.CandidateId) is not { } candidate) continue;
            panel.Children.Add(new TextBlock { Text = LocalizationManager.Text("InvestigationRecognise"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 12, 0, 6), TextWrapping = TextWrapping.Wrap });
            var details = OutboundCandidatesView.SmallButton(LocalizationManager.Text("InvestigationOpen"));
            details.Click += (_, _) => { close(); actions.OpenDetail(candidate); };
            panel.Children.Add(OutboundCandidatesView.AnswerControls(candidate, judgments.GetValueOrDefault(candidate.Id),
                (item, verdict, note) => { close(); actions.Answer(item, verdict, note); }, actions.Notes, details));
        }
        if (application.Name is { } log)
            panel.Children.Add(Link(LocalizationManager.Text("DailyChangesShowInLog"), () => { close(); actions.OpenLog(log); }, 10));
        return panel;
    }

    internal static IReadOnlyList<string> Reasons(DailyChange change, DailyChangeTopic topic, DailyChangeReview review)
    {
        if (change.UnusualHours is not { } hours)
            return [.. new[]
            {
                LocalizationManager.Text(topic == DailyChangeTopic.NewPair ? "DailyChangesNewPairReason" : "DailyChangesAboveUsualReason"),
                Usual(change), Format("DailyChangesCountedFormat", Span(change.PeriodStart, change.PeriodEnd)),
            }.OfType<string>()];
        var reasons = new List<string>
        {
            Format("DailyChangesSentAtFormat", Clocks(hours), AnomalyDetailView.Bytes(change.UsualBytes ?? 0)),
            Format("DailyChangesNotSeenThenFormat", DailyChangeRules.ComparisonDays),
            LocalizationManager.Text("DailyChangesLargestDestination"),
        };
        if (DailyChangeSection.OtherUnusualHours(review, change) is { Count: > 0 } others)
            reasons.Add(Format("DailyChangesAlsoSeenFormat", Clocks(new DailyChangeApplication(null, others).Spans)));
        return reasons;
    }

    /// Null for the kinds that say it otherwise.
    private static string? Usual(DailyChange change) => change.Kind switch
    {
        DailyChangeKind.AboveUsual => Format("DailyChangesUsualADayFormat", AnomalyDetailView.Bytes(change.UsualBytes ?? 0)),
        DailyChangeKind.Machine => Format("DailyChangesUsualIn24HoursFormat", AnomalyDetailView.Bytes(change.UsualBytes ?? 0)),
        _ => null,
    };

    internal static string TopicKey(DailyChangeTopic topic) => topic switch
    {
        DailyChangeTopic.AboveUsual => "DailyChangesAboveUsual",
        DailyChangeTopic.NewPair => "DailyChangesNewPair",
        DailyChangeTopic.UnusualHourSend => "DailyChangesUnusualHourSend",
        _ => "DailyChangesUnusualHour",
    };

    /// Each unusual hour of one application. For looking over; nothing to answer.
    internal static StackPanel Hours(DailyChangeApplication application, Action<string> openLog)
    {
        var panel = new StackPanel();
        foreach (var change in application.Changes)
        {
            var row = new DockPanel { Margin = new Thickness(0, 6, 0, 0) };
            var amount = new TextBlock { Text = Amount(change.Bytes, change.UnmeasuredConnections), Margin = new Thickness(12, 0, 0, 0) };
            DockPanel.SetDock(amount, Dock.Right);
            row.Children.Add(amount);
            row.Children.Add(new TextBlock { Text = Clock(change.PeriodStart, change.PeriodEnd), Margin = new Thickness(0, 0, 10, 0) });
            row.Children.Add(Note(Format("DailyChangesComparedFormat", change.ComparedDays ?? 0), 0));
            panel.Children.Add(row);
        }
        if (application is { UnmeasuredConnections: > 0, TotalBytes: > 0 })
            panel.Children.Add(Note(LocalizationManager.Text("DailyChangesPartlyUnmeasured"), 6));
        if (application.Name is { } log)
            panel.Children.Add(Link(LocalizationManager.Text("DailyChangesShowInLog"), () => openLog(log), 10));
        return panel;
    }

    private static TextBlock Heading(string key)
    {
        var heading = new TextBlock { Text = LocalizationManager.Text(key), FontSize = 14, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 18, 0, 0) };
        AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level2);
        return heading;
    }

    /// Filled when first opened: there can be dozens of rows, mostly unread.
    internal static Expander Fold(string key, string says, double top, ISet<string> open, Action<StackPanel> fill)
    {
        var rows = new StackPanel();
        var fold = new Expander { Header = new TextBlock { Text = says, TextWrapping = TextWrapping.Wrap }, Content = rows, Margin = new Thickness(0, top, 0, 0) };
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
    internal static string Amount(ulong bytes, long unmeasured) =>
        unmeasured == 0 ? AnomalyDetailView.Bytes(bytes)
        : bytes == 0 ? LocalizationManager.Text("DailyChangesNotMeasured")
        : Format("DailyChangesOrMoreFormat", AnomalyDetailView.Bytes(bytes));

    internal static string Clocks(IReadOnlyList<(DateTimeOffset Start, DateTimeOffset End)> spans) => string.Join(" · ", spans.Select(span => Clock(span.Start, span.End)));
    internal static string Clocks(IEnumerable<DateTimeOffset> hours) => Clocks(DailyChangeApplication.SpansOf(hours));

    /// Two short times: every unusual hour is from today.
    private static string Clock(DateTimeOffset start, DateTimeOffset end) =>
        $"{start.ToLocalTime().ToString("t", CultureInfo.CurrentCulture)}–{end.ToLocalTime().ToString("t", CultureInfo.CurrentCulture)}";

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
