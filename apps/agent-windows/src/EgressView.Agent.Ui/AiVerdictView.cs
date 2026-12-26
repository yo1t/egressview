using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// Above an AI answer: whether it reads the traffic as ordinary, and why. As
/// `AgentAIVerdictView.swift` on the Mac.
internal static class AiVerdictView
{
    internal static FrameworkElement Build(AiVerdict verdict)
    {
        var (mark, brush, ground) = verdict.ShownLevel switch
        {
            AiVerdictLevel.Normal => ("✓", "SuccessBrush", "SuccessSoftBrush"),
            AiVerdictLevel.Check => ("!", "WarningBrush", "WarningSoftBrush"),
            _ => ("?", "TextSecondaryBrush", "SurfaceBrush"),
        };
        var row = new DockPanel();
        var sign = new TextBlock { Text = mark, FontSize = 18, FontWeight = FontWeights.Bold, Width = 22, Margin = new Thickness(0, 12, 6, 0) };
        sign.SetResourceReference(TextBlock.ForegroundProperty, brush);
        row.Children.Add(sign);
        var words = new StackPanel();
        words.Children.Add(DailyChangesView.Note(LocalizationManager.Text(verdict.IsOverruled || verdict.IsPremature ? "AiVerdictFromRecords" : "AiVerdictFromAi"), 0));
        words.Children.Add(new TextBlock { Text = Title(verdict), FontSize = 16, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        foreach (var line in Details(verdict))
        {
            var text = new TextBlock { TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 3, 0, 0) };
            AiAnswerText.Fill(text, line);
            words.Children.Add(text);
        }
        foreach (var line in Elsewhere(verdict).Concat(Limits(verdict))) words.Children.Add(DailyChangesView.Note(line, 3));
        row.Children.Add(words);
        var card = new Border { Child = row, Padding = new Thickness(12), CornerRadius = new CornerRadius(8) };
        card.SetResourceReference(Border.BackgroundProperty, ground);
        AutomationProperties.SetName(card, string.Join(" ", [Title(verdict), .. Details(verdict), .. Elsewhere(verdict), .. Limits(verdict)]));
        return card;
    }

    internal static string Title(AiVerdict verdict) => LocalizationManager.Text(verdict.ShownLevel switch
    {
        AiVerdictLevel.Normal => "AiVerdictNormal",
        AiVerdictLevel.Check => "AiVerdictCheck",
        AiVerdictLevel.Unclear => "AiVerdictUnclear",
        _ => "AiVerdictMissing",
    });

    /// The model's reason, or this PC's own records where the two disagree:
    /// "nothing unusual" would read wrongly under "something to check".
    internal static IReadOnlyList<string> Details(AiVerdict verdict)
    {
        if (verdict.IsPremature) return [LocalizationManager.Text("AiVerdictPremature")];
        if (!verdict.IsOverruled) return verdict.Reason.Length == 0 ? [] : [verdict.Reason];
        List<string> lines = [LocalizationManager.Text("AiVerdictOverruled")];
        lines.AddRange(Counts(("AiVerdictListedFormat", verdict.ListedDestinations), ("AiVerdictHoneypotFormat", verdict.HoneypotAttempts), ("AiVerdictInvestigateFormat", verdict.Investigating)));
        return lines;
    }

    /// What was recorded about something else, so that it is neither lost nor
    /// taken for the reason of the view.
    internal static IEnumerable<string> Elsewhere(AiVerdict verdict) => verdict.Elsewhere is not { } rest ? []
        : Counts(("AiElsewhereListedFormat", rest.ListedDestinations), ("AiElsewhereHoneypotFormat", rest.HoneypotAttempts), ("AiElsewhereInvestigateFormat", rest.Investigating));

    private static IEnumerable<string> Counts(params (string Key, int Count)[] lines) =>
        lines.Where(line => line.Count > 0).Select(line => string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(line.Key), line.Count));

    internal static IReadOnlyList<string> Limits(AiVerdict verdict) =>
        [.. new[] { verdict.ThreatsChecked ? null : "AiVerdictThreatsNotChecked", verdict.ShownLevel == AiVerdictLevel.Missing ? null : "AiVerdictNotSafe" }
            .OfType<string>().Select(LocalizationManager.Text)];

    /// The whole answer as text, the view first.
    internal static string CopyText(AiMessageRow row) => row.Verdict is not { } verdict ? row.Body
        : string.Join(Environment.NewLine, [Title(verdict), .. Details(verdict), .. Elsewhere(verdict)]) + Environment.NewLine + Environment.NewLine + row.Body;
}
