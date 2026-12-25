using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// The sentence of an answer that led to a page or to the log, and what the
/// record behind it said when the question was asked (P3-219).
internal sealed record AiQuote(string Text, DateTimeOffset AskedAt, AiEvidence Evidence);

/// An answer with the records it is based on beside each sentence, as
/// `AgentAIAnswerView.swift` on the Mac.
///
/// The figures on the right are this PC's own. Whether they support the
/// sentence is left to the reader: models name an existing entry for a
/// sentence about another one, so nothing here says "confirmed".
internal static class AiAnswerView
{
    internal static readonly DependencyProperty MessageProperty = DependencyProperty.RegisterAttached(
        "Message", typeof(AiMessageRow), typeof(AiAnswerView), new PropertyMetadata(null,
            (element, e) => { if (element is Decorator holder) holder.Child = e.NewValue is AiMessageRow row ? Build(row) : null; }));

    internal static AiMessageRow? GetMessage(DependencyObject element) => (AiMessageRow?)element.GetValue(MessageProperty);
    internal static void SetMessage(DependencyObject element, AiMessageRow? value) => element.SetValue(MessageProperty, value);

    internal static FrameworkElement Build(AiMessageRow row)
    {
        var panel = new StackPanel();
        if (row.IsAnswer && row.Verdict is { } verdict)
        {
            var said = AiVerdictView.Build(verdict);
            said.Margin = new Thickness(0, 4, 0, 10);
            panel.Children.Add(said);
        }
        if (row is { IsAnswer: true, Evidence: { } evidence }) Statements(panel, evidence, row);
        else
        {
            var text = new TextBlock { TextWrapping = TextWrapping.Wrap };
            AiAnswerText.SetMessage(text, row);
            panel.Children.Add(text);
        }
        if (row.IsAnswer) panel.ContextMenu = CopyMenu(() => AiVerdictView.CopyText(row));
        return panel;
    }

    private static void Statements(StackPanel panel, AiAnswerEvidence evidence, AiMessageRow row)
    {
        var heads = new AnswerColumns(Note(Text("AiSays")), Note(Text("AiRecordsBehind"))) { HidesSecondWhenNarrow = true };
        panel.Children.Add(heads);
        foreach (var statement in evidence.Statements)
        {
            panel.Children.Add(Divider());
            var sentence = new DockPanel();
            if (statement.IsBullet) sentence.Children.Add(new TextBlock { Text = "•", Margin = new Thickness(0, 0, 8, 0) });
            var text = new TextBlock { TextWrapping = TextWrapping.Wrap };
            AiAnswerText.Fill(text, statement.Text);
            sentence.Children.Add(text);
            panel.Children.Add(new AnswerColumns(sentence, Records(evidence.For(statement), statement, row)));
        }
        panel.Children.Add(Divider());
        panel.Children.Add(Note(Text("AiFiguresAreFromThen")));
    }

    private static StackPanel Records(IReadOnlyList<AiEvidence> items, AiStatement statement, AiMessageRow row)
    {
        var panel = new StackPanel();
        // One alone takes the whole width.
        var cards = new CardGrid { Least = items.Count > 1 ? 300 : double.MaxValue };
        foreach (var item in items) cards.Children.Add(Card(item, () => row.Open?.Invoke(new(statement.Text, row.CreatedAt, item))));
        if (items.Count > 0) panel.Children.Add(cards);
        if (statement.NamesUnknown || items.Count == 0)
        {
            var note = Note(Text(statement.NamesUnknown ? "AiNamesUnknown" : "AiNamesNothing"));
            if (statement.NamesUnknown) note.SetResourceReference(TextBlock.ForegroundProperty, "WarningBrush");
            if (items.Count > 0) note.Margin = new Thickness(0, 6, 0, 0);
            panel.Children.Add(note);
        }
        return panel;
    }

    private static FrameworkElement Card(AiEvidence item, Action open)
    {
        string[] lines = [AiEvidenceText.Title(item), AiEvidenceText.Figure(item), .. AiEvidenceText.Notes(item)];
        var words = new StackPanel();
        words.Children.Add(new TextBlock { Text = lines[0], ToolTip = lines[0], FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis });
        words.Children.Add(new TextBlock { Text = lines[1], TextWrapping = TextWrapping.Wrap });
        foreach (var line in lines.Skip(2)) words.Children.Add(Note(line));
        var row = new DockPanel();
        FrameworkElement card;
        if (AiEvidenceText.Action(item) is { } action)
        {
            var go = new TextBlock { Text = action + " ›", FontSize = 12, Margin = new Thickness(10, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
            go.SetResourceReference(TextBlock.ForegroundProperty, "AccentBrush");
            DockPanel.SetDock(go, Dock.Right);
            row.Children.Add(go);
            row.Children.Add(words);
            var button = new System.Windows.Controls.Button
            {
                Content = row, Padding = new Thickness(12, 9, 12, 9), FontWeight = FontWeights.Normal,
                HorizontalContentAlignment = System.Windows.HorizontalAlignment.Stretch, VerticalContentAlignment = VerticalAlignment.Top,
            };
            button.SetResourceReference(FrameworkElement.StyleProperty, "FluentButtonStyle");
            button.Click += (_, _) => open();
            AutomationProperties.SetName(button, $"{string.Join(", ", lines)}. {action}");
            card = button;
        }
        else
        {
            row.Children.Add(words);
            var border = new Border { Child = row, Padding = new Thickness(12, 9, 12, 9), CornerRadius = new CornerRadius(6) };
            border.SetResourceReference(Border.BackgroundProperty, "SurfaceBrush");
            card = border;
        }
        card.ContextMenu = CopyMenu(() => string.Join(Environment.NewLine, lines));
        return card;
    }

    private static System.Windows.Controls.ContextMenu CopyMenu(Func<string> text)
    {
        var copy = new System.Windows.Controls.MenuItem();
        copy.SetResourceReference(HeaderedItemsControl.HeaderProperty, "Copy");
        // Another program can hold the clipboard; copying again is the answer.
        copy.Click += (_, _) => { try { System.Windows.Clipboard.SetText(text()); } catch (System.Runtime.InteropServices.ExternalException) { } };
        return new() { Items = { copy } };
    }

    /// Above what a record opened: the sentence that led here, and its figure
    /// then and now.
    internal static FrameworkElement QuoteBar(AiQuote quote, string? now, bool warns)
    {
        var row = new DockPanel();
        void Figure(string title, string value, bool warned)
        {
            var figure = new StackPanel { Margin = new Thickness(18, 0, 0, 0) };
            figure.Children.Add(Note(title));
            var amount = new TextBlock { Text = value, FontWeight = FontWeights.SemiBold };
            if (warned) amount.SetResourceReference(TextBlock.ForegroundProperty, "WarningBrush");
            figure.Children.Add(amount);
            DockPanel.SetDock(figure, Dock.Right);
            row.Children.Add(figure);
        }
        Figure(Text("AiReadableNow"), now ?? "…", warns);
        Figure(Text("AiWhenAsked"), AiEvidenceText.Then(quote.Evidence), false);
        var said = new StackPanel();
        said.Children.Add(Note(Format("AiSaysFormat", quote.AskedAt.ToLocalTime().ToString("g", CultureInfo.CurrentCulture))));
        var text = new TextBlock { TextWrapping = TextWrapping.Wrap };
        AiAnswerText.Fill(text, quote.Text);
        said.Children.Add(text);
        row.Children.Add(said);
        var bar = new Border { Child = row, Padding = new Thickness(12), CornerRadius = new CornerRadius(8) };
        bar.SetResourceReference(Border.BackgroundProperty, "AccentSoftBrush");
        return bar;
    }

    /// The head of the connection log while it shows one record of an answer.
    internal static FrameworkElement LogHeader(AiQuote quote, AiEvidenceConnections? found, Action back, Action showAll, bool failed = false)
    {
        var item = quote.Evidence;
        var difference = found is null ? null : AiEvidenceText.Difference(item, found);
        var panel = new StackPanel();
        var top = new DockPanel();
        var all = DailyChangesView.Link(Text("AiShowWholeLog"), showAll, 0);
        all.VerticalAlignment = VerticalAlignment.Center;
        DockPanel.SetDock(all, Dock.Right);
        top.Children.Add(all);
        var leave = new System.Windows.Controls.Button { Content = Text("AiBackToAnswer"), HorizontalAlignment = System.Windows.HorizontalAlignment.Left };
        leave.SetResourceReference(FrameworkElement.StyleProperty, "FluentButtonStyle");
        leave.Click += (_, _) => back();
        top.Children.Add(leave);
        panel.Children.Add(top);
        var bar = QuoteBar(quote, found is null ? failed ? "—" : null : AiEvidenceText.Now(item, found), difference?.Warns == true);
        bar.Margin = new Thickness(0, 10, 0, 0);
        panel.Children.Add(bar);
        var chips = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
        void Chip(string title, string value)
        {
            var text = new TextBlock { TextTrimming = TextTrimming.CharacterEllipsis, ToolTip = value };
            var name = new Run(title + "  ");
            name.SetResourceReference(TextElement.ForegroundProperty, "TextSecondaryBrush");
            text.Inlines.Add(name);
            text.Inlines.Add(new Run(value));
            var chip = new Border { Child = text, MaxWidth = 420, Padding = new Thickness(10, 4, 10, 4), Margin = new Thickness(0, 4, 8, 0), CornerRadius = new CornerRadius(12) };
            chip.SetResourceReference(Border.BackgroundProperty, "SurfaceSecondaryBrush");
            chips.Children.Add(chip);
        }
        Chip(Text("Period"), AiEvidenceText.When(item));
        if (item.Application is { } application) Chip(Text("Process"), LocalizationManager.Application(application));
        if (item.Destination is { } destination) Chip(Text("Destination"), destination);
        panel.Children.Add(chips);
        if (difference is { } differs)
        {
            var why = Note(differs.Text);
            why.Margin = new Thickness(0, 8, 0, 0);
            if (differs.Warns) why.SetResourceReference(TextBlock.ForegroundProperty, "WarningBrush");
            panel.Children.Add(why);
        }
        return panel;
    }

    private static Border Divider()
    {
        var line = new Border { Height = 1, Margin = new Thickness(0, 9, 0, 9) };
        line.SetResourceReference(Border.BackgroundProperty, "StrokeBrush");
        return line;
    }

    private static TextBlock Note(string text) => DailyChangesView.Note(text, 0);
    private static string Text(string key) => LocalizationManager.Text(key);
    private static string Format(string key, params object[] values) => string.Format(CultureInfo.CurrentCulture, Text(key), values);
}

/// The sentence and its records, side by side. The records get more of a wide
/// window, where two of them fit beside each other, and go below the sentence
/// in a narrow one.
internal sealed class AnswerColumns : System.Windows.Controls.Panel
{
    private const double Gap = 18;
    private const double Least = 620;

    internal bool HidesSecondWhenNarrow { get; init; }

    internal AnswerColumns(UIElement sentence, UIElement records)
    {
        InternalChildren.Add(sentence);
        InternalChildren.Add(records);
    }

    internal static double RecordsWidth(double width) => Math.Round(width * (width >= 1300 ? 0.56 : 0.42));

    protected override System.Windows.Size MeasureOverride(System.Windows.Size available)
    {
        var width = double.IsFinite(available.Width) ? available.Width : 900;
        var (sentence, records) = Widths(width);
        InternalChildren[0].Measure(new(sentence, double.PositiveInfinity));
        InternalChildren[1].Measure(new(records, double.PositiveInfinity));
        var (first, second) = (InternalChildren[0].DesiredSize.Height, InternalChildren[1].DesiredSize.Height);
        return new(width, width >= Least ? Math.Max(first, second) : HidesSecondWhenNarrow ? first : first + 8 + second);
    }

    protected override System.Windows.Size ArrangeOverride(System.Windows.Size final)
    {
        var (sentence, records) = Widths(final.Width);
        var first = InternalChildren[0].DesiredSize.Height;
        if (final.Width >= Least)
        {
            InternalChildren[0].Arrange(new(0, 0, sentence, final.Height));
            InternalChildren[1].Arrange(new(sentence + Gap, 0, records, final.Height));
        }
        else
        {
            InternalChildren[0].Arrange(new(0, 0, sentence, first));
            InternalChildren[1].Arrange(HidesSecondWhenNarrow ? new(0, 0, 0, 0) : new(0, first + 8, records, InternalChildren[1].DesiredSize.Height));
        }
        return final;
    }

    private static (double Sentence, double Records) Widths(double width) =>
        width < Least ? (width, width) : (width - RecordsWidth(width) - Gap, RecordsWidth(width));
}

/// What a record says, in words. The same for its card and for the strip
/// above what it opens.
internal static class AiEvidenceText
{
    internal static string Title(AiEvidence item)
    {
        var application = item.Application is { } name ? LocalizationManager.Application(name) : Text("WorthALookThisPc");
        return item.Kind switch
        {
            AiEvidenceKind.Destination or AiEvidenceKind.Honeypot => item.Destination ?? "—",
            AiEvidenceKind.Candidate or AiEvidenceKind.Threat when item is { Application: not null, Destination: { } destination } => $"{application} → {destination}",
            _ => application,
        };
    }

    internal static string Figure(AiEvidence item)
    {
        switch (item.Kind)
        {
            case AiEvidenceKind.UnusualHour: return Format("AiAmountFormat", Amount(item));
            case AiEvidenceKind.Honeypot: return Format("AiTriedPortFormat", string.Join(", ", item.Ports ?? []));
            case AiEvidenceKind.Candidate:
                var sent = Format("AiSentFormat", Amount(item));
                return item.Candidate switch
                {
                    null => sent,
                    { UsualBytesOut: null } => Format("AiFirstTogetherFormat", sent),
                    { UsualBytesOut: { } usual, Kind: var kind } => Format(kind == OutboundCandidateKind.UnusualHour ? "AiUsualHourFormat" : "AiUsualFormat", sent, ByteText.Of(usual)),
                };
            default:
                var count = Connections(item.Connections ?? 0);
                return item.PreviousConnections is { } before ? Format("AiBeforeFormat", count, before.ToString("N0", CultureInfo.CurrentCulture)) : count;
        }
    }

    internal static IReadOnlyList<string> Notes(AiEvidence item) => item.Kind switch
    {
        AiEvidenceKind.Threat => [Text(item.Confidence switch { "high" => "AiOnThreatListHigh", "low" => "AiOnThreatListLow", _ => "AiOnThreatList" }), Format("AiAmountFormat", Amount(item)), When(item)],
        AiEvidenceKind.Candidate or AiEvidenceKind.UnusualHour or AiEvidenceKind.Honeypot => [When(item)],
        _ => [Format("AiAmountFormat", Amount(item)), When(item)],
    };

    internal static string When(AiEvidence item)
    {
        if (item.Periods.Count == 0) return "";
        // One moment, not a stretch.
        if (item.Kind == AiEvidenceKind.Honeypot) return item.Periods[0].Start.ToLocalTime().ToString("g", CultureInfo.CurrentCulture);
        if (item.Periods is [var only]) return OutboundCandidatesView.Span(only.Start, only.End);
        // Separate hours of one day; the stretch between them was not counted.
        return item.Periods.All(period => period.Start.ToLocalTime().Date == item.Periods[0].Start.ToLocalTime().Date)
            ? $"{item.Periods[0].Start.ToLocalTime().ToString("M/d", CultureInfo.InvariantCulture)} {DailyChangesView.Clocks([.. item.Periods.Select(period => (period.Start, period.End))])}"
            : string.Join(" · ", item.Periods.Select(period => OutboundCandidatesView.Span(period.Start, period.End)));
    }

    /// Null when there is nothing to open.
    internal static string? Action(AiEvidence item) => item.Kind switch
    {
        AiEvidenceKind.Candidate => item.Candidate is null ? null : Text("AiLookCloser"),
        AiEvidenceKind.Honeypot => Text("AiSeeAttempts"),
        _ => item.OpensLog ? Text("ConnectionLog") : null,
    };

    private static string Amount(AiEvidence item) => DailyChangesView.Amount(item.Bytes ?? 0, item.ConnectionsWithoutBytes);
    private static string Connections(long count) => Format("AiConnectionsFormat", count.ToString("N0", CultureInfo.CurrentCulture));

    /// The figure to hold against what can be read now. Bytes where the
    /// record is about an amount, connections where it is about a count.
    internal static string Then(AiEvidence item) => item.Connections is { } count ? Connections(count) : Amount(item);
    internal static string Now(AiEvidence item, AiEvidenceConnections found) =>
        item.Connections is null ? ByteText.Of(found.Bytes ?? 0) : Connections(found.Connections);

    /// Why the two figures differ, when they do.
    internal static (string Text, bool Warns)? Difference(AiEvidence item, AiEvidenceConnections found)
    {
        var less = item.Connections is { } count ? found.Connections < count : (found.Bytes ?? 0) < (item.Bytes ?? 0);
        if (less && found.IsPartialFor(item))
            return found.KeptFrom is { } kept && kept < item.Periods.Max(period => period.End)
                ? (Format("AiKeptFromFormat", kept.ToLocalTime().ToString("g", CultureInfo.CurrentCulture)), true) : (Text("AiNoLongerKept"), true);
        var same = item.Connections is { } then ? then == found.Connections : ByteText.Of(item.Bytes ?? 0) == ByteText.Of(found.Bytes ?? 0);
        return same ? null : (Text("AiFiguresCanDiffer"), false);
    }

    private static string Text(string key) => LocalizationManager.Text(key);
    private static string Format(string key, params object[] values) => string.Format(CultureInfo.CurrentCulture, Text(key), values);
}
