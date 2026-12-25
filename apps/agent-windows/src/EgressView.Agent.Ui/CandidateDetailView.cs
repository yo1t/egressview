using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Shapes;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// One candidate on a page of its own (P3-218): what was sent against what is
/// usual, how much of the time could be seen, what was answered before, and
/// the connections behind it, with the answer beside them. The same page as
/// `AgentCandidateDetailPage.swift` on the Mac.
internal static class CandidateDetailView
{
    /// Under this the four figures take two rows and the answer goes below
    /// the chart.
    private const double WideFrom = 820;
    private const double ChartHeight = 220;

    /// <param name="listed">False once the candidate has left the list. The
    /// service then has neither its connections nor a place for an answer,
    /// which is said rather than shown as a finding with no connections.</param>
    /// <param name="notes">Notes being typed, by candidate, so going to the
    /// next one or back to the list does not lose them.</param>
    internal static FrameworkElement Build(OutboundCandidate candidate, OutboundCandidateJudgment? judgment, bool listed, DateTimeOffset now,
        Action<string> openLog, OutboundCandidatesView.Answer answer, Func<OutboundCandidate, Task<OutboundCandidateDetail?>> load,
        IDictionary<string, string> notes)
    {
        var page = new StackPanel();
        var span = DailyChangesView.Note("", 0);
        page.Children.Add(Title(candidate, span));

        var figures = new System.Windows.Controls.Primitives.UniformGrid { Margin = new Thickness(-5, 10, -5, 0) };
        var monitored = new Figure(Text("InvestigationMonitored"));
        var earlier = new Figure(Text("InvestigationEarlier"));
        figures.Children.Add(new Figure(Text("InvestigationSent"), AnomalyDetailView.Bytes(candidate.BytesOut), Text(candidate.Kind switch
        {
            OutboundCandidateKind.AboveUsual => "InvestigationInOneDay",
            OutboundCandidateKind.NewPair => "InvestigationInFirstWeek",
            _ => "InvestigationIn24Hours",
        })));
        figures.Children.Add(new Figure(Text("InvestigationUsual"),
            candidate.UsualBytesOut is { } usual ? Format("InvestigationUpToFormat", AnomalyDetailView.Bytes(usual)) : Text("InvestigationNothingToCompare"),
            UsualNote(candidate)));
        figures.Children.Add(monitored);
        figures.Children.Add(earlier);
        page.Children.Add(figures);

        var chart = new StackPanel();
        var answers = new StackPanel();
        var connections = new StackPanel();
        var chartBox = Box(Format(candidate.Kind == OutboundCandidateKind.Machine ? "InvestigationChartPcFormat" : "InvestigationChartFormat",
            OutboundCandidateDetail.DayCount), chart);
        var answerBox = Box(Text("InvestigationRecognise"), AnswerForm(candidate, judgment, listed ? answer : null, notes, answers));
        var middle = new Grid { Margin = new Thickness(0, 10, 0, 0) };
        middle.Children.Add(chartBox);
        middle.Children.Add(answerBox);
        page.Children.Add(middle);
        var connectionBox = Box(Text("WorthALookEvidence"), connections);
        connectionBox.Margin = new Thickness(0, 10, 0, 0);
        page.Children.Add(connectionBox);

        var gone = false;
        void Arrange(double width)
        {
            var wide = width >= WideFrom;
            figures.Columns = wide ? 4 : 2;
            wide &= !gone;
            middle.ColumnDefinitions.Clear();
            middle.RowDefinitions.Clear();
            if (wide)
            {
                middle.ColumnDefinitions.Add(new ColumnDefinition());
                middle.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(360) });
            }
            else
            {
                middle.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                middle.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            }
            Grid.SetColumn(answerBox, wide ? 1 : 0);
            Grid.SetRow(answerBox, wide ? 0 : 1);
            answerBox.Margin = wide ? new Thickness(10, 0, 0, 0) : new Thickness(0, 10, 0, 0);
        }
        Arrange(WideFrom);
        page.SizeChanged += (_, e) => { if (e.WidthChanged) Arrange(e.NewSize.Width); };

        void Show(OutboundCandidateDetail? detail)
        {
            chart.Children.Clear();
            answers.Children.Clear();
            connections.Children.Clear();
            var (from, to) = detail is null ? OutboundCandidateEvidence.Window(candidate) : (detail.Evidence.Start, detail.Evidence.End);
            span.Text = OutboundCandidatesView.Span(from, to);
            if (detail is null)
            {
                monitored.Set("—", "");
                earlier.Set("—", "");
                // Off the list there is nothing to read, which is said once,
                // where the answer would be.
                if (!listed)
                {
                    chartBox.Visibility = connectionBox.Visibility = Visibility.Collapsed;
                    gone = true;
                    Arrange(page.ActualWidth);
                    return;
                }
                chart.Children.Add(DailyChangesView.Note(Text("InvestigationHistoryFailed"), 0));
                connections.Children.Add(DailyChangesView.Note(Text("WorthALookEvidenceFailed"), 0));
                return;
            }
            var evidence = detail.Evidence;
            monitored.Set($"{Math.Floor(evidence.MonitoredShare * 100):0}%", Text(evidence.HasGaps ? "InvestigationGaps" : "InvestigationHardlyAnyGap"), evidence.HasGaps);
            earlier.Set(detail.EarlierAnswers is [var latest, ..] ? Verdict(latest.Verdict) : Text("InvestigationNone"),
                detail.EarlierAnswers is [var newest, ..]
                    ? Format("InvestigationLatestFormat", detail.EarlierAnswers.Count, Date(newest.CandidateAt))
                    : Text(candidate.Application is null ? "InvestigationForThisPc" : "InvestigationForPair"));
            chart.Children.Add(Days(detail.Days, candidate.Kind == OutboundCandidateKind.AboveUsual ? candidate.UsualBytesOut : null));
            chart.Children.Add(DailyChangesView.Note(string.Join(" ", new[]
            {
                Text("InvestigationSolid"),
                detail.Days.Any(day => day.BytesOut is null) ? Text("InvestigationNoRecordMark") : null,
                detail.Days[0].Start.ToLocalTime().TimeOfDay == TimeSpan.Zero ? null
                    : Format("InvestigationDayBeginsFormat", detail.Days[0].Start.ToLocalTime().ToString("t", CultureInfo.CurrentCulture)),
            }.OfType<string>()), 8));

            if (detail.EarlierAnswers.Count == 0) answers.Children.Add(DailyChangesView.Note(Format("InvestigationNoneKeptFormat", OutboundCandidateDetail.AnswerDays), 3));
            foreach (var item in detail.EarlierAnswers.Take(3))
                answers.Children.Add(DailyChangesView.Note($"{Date(item.CandidateAt)}  {Verdict(item.Verdict)}" + (item.Note.Length > 0 ? $"  {item.Note}" : ""), 3));

            if (evidence.Flows.Count == 0) connections.Children.Add(DailyChangesView.Note(Text("WorthALookEvidenceNone"), 0));
            else connections.Children.Add(Table(evidence, candidate.Application is null));
            foreach (var limit in Limits(evidence))
            {
                var line = DailyChangesView.Note(limit, 8);
                line.SetResourceReference(TextBlock.ForegroundProperty, "WarningBrush");
                connections.Children.Add(line);
            }
            if (evidence.Flows.Count > 0) connections.Children.Add(DailyChangesView.Note(Total(evidence, candidate), 8));
            if (new InvestigationSubject(candidate).LogApplication(now) is { } application)
                connections.Children.Add(DailyChangesView.Link(Format("InvestigationShowInLogFormat", application), () => openLog(application), 8));
        }

        async void Read()
        {
            var task = load(candidate);
            if (!task.IsCompleted)
            {
                monitored.Set("…", "");
                earlier.Set("…", "");
                span.Text = OutboundCandidatesView.Span(OutboundCandidateEvidence.Window(candidate).Start, OutboundCandidateEvidence.Window(candidate).End);
                chart.Children.Add(new Border { Height = ChartHeight, Child = DailyChangesView.Note(Text("WorthALookEvidenceLoading"), 0) });
                connections.Children.Add(DailyChangesView.Note(Text("WorthALookEvidenceLoading"), 0));
            }
            OutboundCandidateDetail? detail = null;
            try { detail = await task; } catch { }
            Show(detail);
        }
        Read();
        return page;
    }

    private static DockPanel Title(OutboundCandidate candidate, TextBlock span)
    {
        var title = new DockPanel();
        var kind = new StackPanel { Margin = new Thickness(16, 3, 0, 0) };
        kind.Children.Add(new TextBlock
        {
            Text = Text(candidate.Kind switch
            {
                OutboundCandidateKind.NewPair => "DailyChangesNewPair",
                OutboundCandidateKind.AboveUsual => "DailyChangesAboveUsual",
                _ => "DailyChangesMachine",
            }), TextAlignment = TextAlignment.Right, TextWrapping = TextWrapping.Wrap,
        });
        span.TextAlignment = TextAlignment.Right;
        kind.Children.Add(span);
        kind.MaxWidth = 260;
        DockPanel.SetDock(kind, Dock.Right);
        title.Children.Add(kind);
        var names = new StackPanel();
        var application = DailyChangesView.Selectable(candidate.Application ?? Text("WorthALookThisPc"), 0);
        application.FontSize = 20;
        application.FontWeight = FontWeights.SemiBold;
        AutomationProperties.SetHeadingLevel(application, AutomationHeadingLevel.Level1);
        names.Children.Add(application);
        if (candidate.Destination is { } destination)
        {
            var place = DailyChangesView.Selectable($"→ {destination}", 1);
            place.FontSize = 15;
            names.Children.Add(place);
        }
        title.Children.Add(names);
        return title;
    }

    private static string UsualNote(OutboundCandidate candidate)
    {
        if (candidate.UsualBytesOut is not { } usual) return Text("InvestigationFirstTogether");
        var text = Text(candidate.Kind == OutboundCandidateKind.Machine ? "InvestigationMost24Hours" : "InvestigationNineOfTenDays");
        if (usual == 0) return text;
        var times = (double)candidate.BytesOut / usual;
        return $"{text} {Format("InvestigationTimesFormat", times.ToString(times < 10 ? "N1" : "N0", CultureInfo.CurrentCulture))}";
    }

    /// Each reason by itself: "may be more" with three possible causes told
    /// nobody which one it was.
    internal static IReadOnlyList<string> Limits(OutboundCandidateEvidence evidence)
    {
        var found = new List<string>();
        if (evidence.RawHistoryIsPartial)
            found.Add(evidence.RawHistoryFrom is { } from
                ? Format("InvestigationRawFromFormat", from.ToLocalTime().ToString("g", CultureInfo.CurrentCulture)) : Text("InvestigationNoRaw"));
        if (evidence.HasGaps) found.Add(Format("InvestigationOnlyMonitoredFormat", Math.Floor(evidence.MonitoredShare * 100)));
        if (evidence.LacksByteCounts) found.Add(Format("InvestigationOnlyCountedFormat", Math.Floor((evidence.ByteShare ?? 1) * 100)));
        return found;
    }

    private static string Total(OutboundCandidateEvidence evidence, OutboundCandidate candidate)
    {
        var count = evidence.FlowTotal > evidence.Flows.Count
            ? Format("WorthALookEvidenceLimitFormat", evidence.Flows.Count, evidence.FlowTotal) : Format("InvestigationAllShownFormat", evidence.FlowTotal);
        var (shown, sent) = (AnomalyDetailView.Bytes(evidence.BytesOut), AnomalyDetailView.Bytes(candidate.BytesOut));
        return $"{count} {(shown == sent ? Format("InvestigationTogetherSameFormat", sent) : Format("InvestigationTogetherFormat", shown, sent))}";
    }

    /// The answers, the note, what was answered before, and why it is listed.
    private static StackPanel AnswerForm(OutboundCandidate candidate, OutboundCandidateJudgment? judgment,
        OutboundCandidatesView.Answer? answer, IDictionary<string, string> notes, StackPanel answers)
    {
        var form = new StackPanel();
        if (answer is null)
        {
            if (judgment is not null)
                form.Children.Add(DailyChangesView.Note(Verdict(judgment.Verdict) + (judgment.Note.Length > 0 ? $"  {judgment.Note}" : ""), 0));
            form.Children.Add(DailyChangesView.Note(Text("InvestigationNotListed"), 0));
        }
        else
        {
            var note = new System.Windows.Controls.TextBox
            {
                Text = notes.TryGetValue(candidate.Id, out var typed) ? typed : judgment?.Note ?? "", MaxLength = OutboundCandidateJudgment.NoteLimit,
                TextWrapping = TextWrapping.Wrap, AcceptsReturn = true, MinHeight = 48, Margin = new Thickness(0, 4, 0, 0),
            };
            AutomationProperties.SetName(note, Text("WorthALookNoteLabel"));
            note.TextChanged += (_, _) => notes[candidate.Id] = note.Text;
            void Give(OutboundCandidateVerdict? verdict)
            {
                var text = note.Text;
                notes.Remove(candidate.Id);
                answer(candidate, verdict, verdict is null ? null : text);
            }
            var buttons = new WrapPanel();
            buttons.Children.Add(OutboundCandidatesView.VerdictButton(OutboundCandidateVerdict.Expected, judgment?.Verdict, () => Give(OutboundCandidateVerdict.Expected)));
            buttons.Children.Add(OutboundCandidatesView.VerdictButton(OutboundCandidateVerdict.Investigate, judgment?.Verdict, () => Give(OutboundCandidateVerdict.Investigate)));
            form.Children.Add(buttons);
            if (judgment is { AnsweredOnHub: true }) form.Children.Add(DailyChangesView.Note(Text("WorthALookAnsweredOnHub"), 6));
            form.Children.Add(DailyChangesView.Note(Text("WorthALookNoteLabel"), 8));
            form.Children.Add(note);
            if (judgment is null) form.Children.Add(DailyChangesView.Note(Text("WorthALookNoteHint"), 3));
            else
            {
                var more = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
                var save = OutboundCandidatesView.SmallButton(Text("WorthALookSaveNote"));
                save.Click += (_, _) => Give(judgment.Verdict);
                more.Children.Add(save);
                var takeBack = OutboundCandidatesView.SmallButton(Text("WorthALookTakeBack"));
                takeBack.Click += (_, _) => Give(null);
                more.Children.Add(takeBack);
                form.Children.Add(more);
            }
        }
        if (answer is not null) form.Children.Add(new TextBlock { Text = Text("InvestigationEarlier"), FontSize = 12, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 12, 0, 0) });
        form.Children.Add(answers);
        form.Children.Add(DailyChangesView.Note(OutboundCandidatesView.Detail(candidate), 12));
        if (answer is not null) form.Children.Add(DailyChangesView.Note(Text("WorthALookAnswersStayHere"), 8));
        return form;
    }

    /// Sent each day, the candidate's own days solid, its usual as a line.
    /// Made of elements, so each day can be pointed at and read out.
    private static Grid Days(IReadOnlyList<OutboundCandidateDay> days, ulong? usual)
    {
        var (half, top) = OutboundCandidateDetail.Axis(Math.Max(days.Max(day => (double)(day.BytesOut ?? 0)), usual ?? 0));
        var plot = new Grid { Height = ChartHeight };
        foreach (var share in new[] { 0.0, 0.5, 1.0 })
        {
            var line = new Border { Height = 1, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, Math.Min((1 - share) * ChartHeight, ChartHeight - 1), 0, 0) };
            line.SetResourceReference(Border.BackgroundProperty, "StrokeBrush");
            plot.Children.Add(line);
        }
        var bars = new Grid();
        foreach (var (day, index) in days.Select((day, index) => (day, index)))
        {
            bars.ColumnDefinitions.Add(new ColumnDefinition());
            var says = $"{Date(day.Start)}: {(day.BytesOut is { } sent ? AnomalyDetailView.Bytes(sent) : Text("InvestigationNoRecord"))}";
            FrameworkElement mark;
            if (day.BytesOut is { } bytes)
            {
                var bar = new Border
                {
                    // A day with anything sent is never drawn as an empty one.
                    Height = bytes == 0 ? 0 : Math.Max(1.5, bytes / top * ChartHeight), VerticalAlignment = VerticalAlignment.Bottom,
                    CornerRadius = new CornerRadius(2, 2, 0, 0), Margin = new Thickness(1.5, 0, 1.5, 0), Opacity = day.IsCounted ? 1 : 0.4,
                };
                bar.SetResourceReference(Border.BackgroundProperty, "AccentBrush");
                mark = bar;
            }
            else
            {
                var cross = new TextBlock { Text = "×", FontSize = 11, VerticalAlignment = VerticalAlignment.Bottom, HorizontalAlignment = System.Windows.HorizontalAlignment.Center };
                cross.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
                mark = cross;
            }
            // The whole column answers the pointer, not only a short bar.
            var column = new DayMark { Background = System.Windows.Media.Brushes.Transparent, Child = mark, ToolTip = says };
            AutomationProperties.SetName(column, says);
            Grid.SetColumn(column, index);
            bars.Children.Add(column);
        }
        plot.Children.Add(bars);
        if (usual is { } level && level <= top)
        {
            var y = (1 - level / top) * ChartHeight;
            var rule = new Line { X1 = 0, X2 = 1, Stretch = Stretch.Fill, StrokeThickness = 1.5, StrokeDashArray = [4, 3], VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, y, 0, 0), IsHitTestVisible = false };
            rule.SetResourceReference(Shape.StrokeProperty, "TextPrimaryBrush");
            plot.Children.Add(rule);
            var label = DailyChangesView.Note(Format("InvestigationUsuallyUpToFormat", AnomalyDetailView.Bytes(level)), 0);
            label.HorizontalAlignment = System.Windows.HorizontalAlignment.Left;
            label.VerticalAlignment = VerticalAlignment.Top;
            label.Margin = new Thickness(4, y >= 20 ? y - 18 : y + 2, 0, 0);
            label.IsHitTestVisible = false;
            plot.Children.Add(label);
        }

        var chart = new Grid();
        chart.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        chart.ColumnDefinitions.Add(new ColumnDefinition());
        chart.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        chart.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var axis = new Grid { Margin = new Thickness(0, 0, 8, 0) };
        foreach (var (value, place) in new[] { (top, VerticalAlignment.Top), (half, VerticalAlignment.Center), (0d, VerticalAlignment.Bottom) })
        {
            var tick = DailyChangesView.Note(value > 0 ? AxisBytes(value) : "0", 0);
            tick.VerticalAlignment = place;
            tick.HorizontalAlignment = System.Windows.HorizontalAlignment.Right;
            axis.Children.Add(tick);
        }
        chart.Children.Add(axis);
        Grid.SetColumn(plot, 1);
        chart.Children.Add(plot);
        var dates = new Grid { Margin = new Thickness(0, 3, 0, 0) };
        for (var index = 0; index < days.Count; index++) dates.ColumnDefinitions.Add(new ColumnDefinition());
        // Not the last days: a label there would be cut off at the edge.
        for (var index = 4; index < days.Count - 2; index += 7)
        {
            var label = DailyChangesView.Note(Date(days[index].Start), 0);
            label.TextWrapping = TextWrapping.NoWrap;
            label.HorizontalAlignment = System.Windows.HorizontalAlignment.Center;
            Grid.SetColumn(label, index - 2);
            Grid.SetColumnSpan(label, 5);
            dates.Children.Add(label);
        }
        Grid.SetColumn(dates, 1);
        Grid.SetRow(dates, 1);
        chart.Children.Add(dates);
        return chart;
    }

    /// The axis ends on a whole amount, so it needs no decimals.
    private static string AxisBytes(double value)
    {
        string[] units = ["B", "KiB", "MiB", "GiB", "TiB"];
        var unit = 0;
        while (value >= 1024 && unit < units.Length - 1) { value /= 1024; unit++; }
        return $"{value.ToString("0.#", CultureInfo.CurrentCulture)} {units[unit]}";
    }

    /// A border says nothing to a screen reader by itself.
    private sealed class DayMark : Border
    {
        protected override System.Windows.Automation.Peers.AutomationPeer OnCreateAutomationPeer() => new Peer(this);
        private sealed class Peer(FrameworkElement owner) : System.Windows.Automation.Peers.FrameworkElementAutomationPeer(owner)
        {
            protected override System.Windows.Automation.Peers.AutomationControlType GetAutomationControlTypeCore() => System.Windows.Automation.Peers.AutomationControlType.Text;
            protected override bool IsControlElementCore() => true;
            protected override bool IsContentElementCore() => true;
        }
    }

    private static FrameworkElement Table(OutboundCandidateEvidence evidence, bool namesApplications)
    {
        // Room for the scroll bar, which is drawn over the last row.
        var table = new Grid { Margin = new Thickness(0, 0, 0, 14) };
        string[] headings = [.. namesApplications ? new[] { Text("Process") } : [], Text("Destination"), Text("InvestigationAddress"), Text("InvestigationSent"), "", Text("Connections"), Text("InvestigationTime")];
        for (var index = 0; index < headings.Length; index++)
        {
            table.ColumnDefinitions.Add(new ColumnDefinition { Width = headings[index].Length == 0 ? new GridLength(1, GridUnitType.Star) : GridLength.Auto, MinWidth = headings[index].Length == 0 ? 60 : 0 });
            if (headings[index].Length > 0) Add(DailyChangesView.Note(headings[index], 0), 0, index);
        }
        table.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var largest = Math.Max(1, evidence.Flows.Max(flow => flow.BytesOut));
        foreach (var (flow, row) in evidence.Flows.Select((flow, index) => (flow, index + 1)))
        {
            table.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var column = 0;
            if (namesApplications) Add(Cell(flow.Application, 170), row, column++);
            Add(Cell(flow.Hostname ?? "—", 340), row, column++);
            Add(Cell(flow.Address, 240, secondary: true), row, column++);
            var sent = Cell(AnomalyDetailView.Bytes(flow.BytesOut), 120);
            sent.TextAlignment = TextAlignment.Right;
            Add(sent, row, column++);
            var bar = new Grid { Height = 8, VerticalAlignment = VerticalAlignment.Center };
            var share = Math.Max(0.01, (double)flow.BytesOut / largest);
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(share, GridUnitType.Star) });
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1 - share, GridUnitType.Star) });
            var fill = new Border { CornerRadius = new CornerRadius(2), Opacity = 0.55 };
            fill.SetResourceReference(Border.BackgroundProperty, "AccentBrush");
            bar.Children.Add(fill);
            Add(bar, row, column++);
            var count = Cell(flow.Connections.ToString("N0", CultureInfo.CurrentCulture), 90);
            count.TextAlignment = TextAlignment.Right;
            Add(count, row, column++);
            Add(Cell(OutboundCandidatesView.Span(flow.FirstAt, flow.LastAt), 260, secondary: true), row, column);
        }
        // Narrower than its columns it scrolls by itself, not the whole page.
        var scroll = new ScrollViewer { Content = table, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled };
        scroll.PreviewMouseWheel += (_, e) =>
        {
            e.Handled = true;
            (scroll.Parent as UIElement)?.RaiseEvent(new System.Windows.Input.MouseWheelEventArgs(e.MouseDevice, e.Timestamp, e.Delta) { RoutedEvent = UIElement.MouseWheelEvent });
        };
        return scroll;

        void Add(FrameworkElement element, int row, int column)
        {
            // A text box keeps two pixels inside its edge; a heading does not.
            element.Margin = new Thickness(element is System.Windows.Controls.TextBox ? -2 : 0, row == 0 ? 0 : 5, 16, 0);
            Grid.SetRow(element, row);
            Grid.SetColumn(element, column);
            table.Children.Add(element);
        }
    }

    /// Selectable, since a name or an address is what gets searched for next.
    private static System.Windows.Controls.TextBox Cell(string text, double most, bool secondary = false)
    {
        var cell = DailyChangesView.Selectable(text, 0);
        cell.TextWrapping = TextWrapping.NoWrap;
        cell.MaxWidth = most;
        cell.ToolTip = text;
        cell.IsTabStop = false;
        if (secondary) cell.SetResourceReference(System.Windows.Controls.Control.ForegroundProperty, "TextSecondaryBrush");
        return cell;
    }

    private static Border Box(string title, UIElement content)
    {
        var heading = new TextBlock { Text = title, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 10) };
        AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level2);
        var panel = new StackPanel();
        panel.Children.Add(heading);
        panel.Children.Add(content);
        return Card(panel);
    }

    private static Border Card(UIElement content)
    {
        var card = new Border { Child = content, Padding = new Thickness(14), CornerRadius = new CornerRadius(8), BorderThickness = new Thickness(1) };
        card.SetResourceReference(Border.BackgroundProperty, "SurfaceSecondaryBrush");
        card.SetResourceReference(Border.BorderBrushProperty, "StrokeBrush");
        return card;
    }

    /// One of the four figures: its name, the value, and what it means.
    private sealed class Figure : ContentControl
    {
        private readonly TextBlock value = new() { FontSize = 20, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 2, 0, 2) };
        private readonly TextBlock note = DailyChangesView.Note("", 0);

        internal Figure(string title, string text = "", string says = "")
        {
            Focusable = false;
            var panel = new StackPanel();
            panel.Children.Add(DailyChangesView.Note(title, 0));
            panel.Children.Add(value);
            panel.Children.Add(note);
            var card = Card(panel);
            card.Margin = new Thickness(5);
            Content = card;
            VerticalContentAlignment = VerticalAlignment.Stretch;
            HorizontalContentAlignment = System.Windows.HorizontalAlignment.Stretch;
            Set(text, says);
        }

        internal void Set(string text, string says, bool warns = false)
        {
            value.Text = text;
            note.Text = says;
            note.SetResourceReference(TextBlock.ForegroundProperty, warns ? "WarningBrush" : "TextSecondaryBrush");
        }
    }

    internal static string Verdict(OutboundCandidateVerdict verdict) =>
        Text(verdict == OutboundCandidateVerdict.Expected ? "WorthALookExpected" : "WorthALookInvestigate");

    private static string Date(DateTimeOffset at) => at.ToLocalTime().ToString("M/d", CultureInfo.InvariantCulture);
    private static string Text(string key) => LocalizationManager.Text(key);
    private static string Format(string key, params object[] values) => string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(key), values);
}
