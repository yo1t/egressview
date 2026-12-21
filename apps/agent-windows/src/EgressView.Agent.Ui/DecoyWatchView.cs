using System.Globalization;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// What the decoy-port badge shows. `State` is the service's word
/// (DecoyWatch), or null while it has not said. `Unseen` are the attempts
/// nobody has looked at yet.
internal sealed record DecoyWatchStatus(string? State, IReadOnlyList<DecoyAttempt> Attempts, IReadOnlyList<DecoyAttempt> Unseen)
{
    internal static readonly DecoyWatchStatus Unknown = new(null, [], []);

    private static readonly DecoySeenAttempts Seen = new(AgentSettings.DecoySeen);

    internal static IReadOnlyList<DecoyAttempt> UnseenOf(IReadOnlyList<DecoyAttempt> attempts) => Seen.Unseen(attempts);

    /// The same status with what is unseen now. Nothing waits to be looked at
    /// in a watch the person turned off.
    internal DecoyWatchStatus WithUnseenNow() => this with { Unseen = State == DecoyWatch.SwitchedOff ? [] : UnseenOf(Attempts) };

    internal static void MarkSeen(IReadOnlyList<DecoyAttempt> shown, IReadOnlyList<DecoyAttempt> kept)
    {
        Seen.MarkSeen(shown, kept);
        AgentSettings.DecoySeen = Seen.State;
    }

    /// Whether the tooltip would say the same. Not about what is unseen:
    /// reading the tooltip changes that, and must not close it.
    internal bool SaysTheSameAs(DecoyWatchStatus other) => State == other.State && SameAttempts(Attempts, other.Attempts);

    internal static bool SameAttempts(IReadOnlyList<DecoyAttempt> left, IReadOnlyList<DecoyAttempt> right) =>
        left.Count == right.Count && left.Zip(right).All(pair => pair.First.At == pair.Second.At && pair.First.SourceAddress == pair.Second.SourceAddress);

    internal string BadgeText =>
        Unseen.Count > 0 ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoyBadgeUnseenFormat"), DecoySeenAttempts.Devices(Unseen))
        : LocalizationManager.Text(State switch
        {
            DecoyWatch.NotRunning => "DecoyBadgeStopped",
            DecoyWatch.SwitchedOff => "DecoyBadgeOff",
            _ => "DecoyPorts",
        });

    /// From a status answer. A service from before this says nothing.
    internal static DecoyWatchStatus From(JsonElement data)
    {
        if (!data.TryGetProperty("decoyWatch", out var watch) || watch.ValueKind != JsonValueKind.Object) return Unknown;
        IReadOnlyList<DecoyAttempt> attempts = [];
        try { if (watch.TryGetProperty("attempts", out var list)) attempts = list.Deserialize<List<DecoyAttempt>>() ?? []; }
        catch (JsonException) { }
        return new DecoyWatchStatus(watch.TryGetProperty("state", out var state) ? state.GetString() : null, attempts, []).WithUnseenNow();
    }

    internal string TitleKey => State switch
    {
        DecoyWatch.Watching => "DecoyWatching",
        DecoyWatch.SwitchedOff => "DecoySwitchedOff",
        DecoyWatch.MonitoringOff => "DecoyMonitoringOff",
        DecoyWatch.NotRunning => "DecoyNotRunning",
        _ => "DecoyChecking",
    };
}

/// What is behind the badge: the services stood in for, and who tried them.
internal static class DecoyWatchView
{
    private const int ShownAttempts = 5;

    internal static FrameworkElement Detail(DecoyWatchStatus status)
    {
        var panel = new StackPanel { Width = 400 };
        panel.Children.Add(Text(LocalizationManager.Text("HoneypotsName"), 15, true));
        panel.Children.Add(Text(LocalizationManager.Text(status.TitleKey), 13, true, 3));
        if (status.Unseen.Count > 0)
            panel.Children.Add(Text(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoySinceLastLookFormat"),
                DecoySeenAttempts.Devices(status.Unseen)), 13, false, 6));
        panel.Children.Add(Note(LocalizationManager.Text(status.TitleKey + "Detail"), 6));
        panel.Children.Add(Text(LocalizationManager.Text("DecoysOnThisPc"), 13, true, 14));
        var services = Columns(2);
        foreach (var service in DecoyService.All)
            AddRow(services, LocalizationManager.Text(service.Key), "TCP " + string.Join(", ", service.Ports));
        panel.Children.Add(services);
        panel.Children.Add(Note(LocalizationManager.Text("DecoyNoPortOpened"), 6));
        panel.Children.Add(Text(LocalizationManager.Text("DecoyRecentAttempts"), 13, true, 14));
        // Every unseen attempt is listed, however many: opening this is what
        // marks them as seen.
        var listed = ShownAttempts;
        for (var index = 0; index < status.Attempts.Count; index++)
            if (status.Unseen.Contains(status.Attempts[index])) listed = Math.Max(listed, index + 1);
        panel.Children.Add(Attempts([.. status.Attempts.Take(listed)]));
        if (status.Attempts.Count > 0) panel.Children.Add(Note(LocalizationManager.Text("DecoyNotBreakIn"), 6));
        return panel;
    }

    /// The same on the Insights tab, where it can be read without a pointer:
    /// the state, the ports and every attempt that is kept. Being shown here
    /// marks nothing as seen. A card can be on the screen with nobody reading
    /// it, so the yellow badge stays until somebody points at it, and the card
    /// says so.
    internal static FrameworkElement Insight(DecoyWatchStatus status)
    {
        var panel = new StackPanel();
        panel.Children.Add(Text(LocalizationManager.Text("HoneypotsName"), 17, true));
        var state = new DockPanel { Margin = new Thickness(0, 9, 0, 0) };
        // The words beside it say the same, so the color is never alone.
        var dot = new System.Windows.Shapes.Ellipse { Width = 10, Height = 10, Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center };
        dot.SetResourceReference(System.Windows.Shapes.Shape.FillProperty, status.State switch
        {
            DecoyWatch.Watching => "SuccessBrush",
            DecoyWatch.NotRunning => "WarningBrush",
            _ => "TextSecondaryBrush",
        });
        state.Children.Add(dot);
        state.Children.Add(Text(LocalizationManager.Text(status.TitleKey), 13, true));
        panel.Children.Add(state);
        panel.Children.Add(Note(LocalizationManager.Text(status.TitleKey + "Detail"), 6));
        panel.Children.Add(Note(string.Join(" · ", DecoyService.All.Select(service =>
            $"{LocalizationManager.Text(service.Key)} (TCP {string.Join(", ", service.Ports)})")), 6));
        panel.Children.Add(Text(LocalizationManager.Text("DecoyRecentAttempts"), 13, true, 12));
        if (status.Unseen.Count > 0)
        {
            var waiting = Text(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoySinceLastLookFormat"),
                DecoySeenAttempts.Devices(status.Unseen)) + "\n" + LocalizationManager.Text("DecoyInsightUnseenHint"), 13, false);
            // Dark on yellow in both themes, as on the badge.
            waiting.Foreground = System.Windows.Media.Brushes.Black;
            panel.Children.Add(new Border
            {
                Background = new System.Windows.Media.SolidColorBrush(MainWindow.AttentionStrong), CornerRadius = new CornerRadius(8),
                Padding = new Thickness(10, 6, 10, 6), Margin = new Thickness(0, 6, 0, 2), HorizontalAlignment = System.Windows.HorizontalAlignment.Left, Child = waiting,
            });
        }
        // The service keeps up to 500 now; a card listing them all would be pages long.
        panel.Children.Add(Attempts([.. status.Attempts.Take(InsightAttempts)]));
        if (status.Attempts.Count > InsightAttempts)
            panel.Children.Add(Note(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoyOlderNotListed"), status.Attempts.Count - InsightAttempts), 6));
        if (status.Attempts.Count > 0) panel.Children.Add(Note(LocalizationManager.Text("DecoyNotBreakIn"), 6));
        panel.Children.Add(Note(LocalizationManager.Text("DecoyInsightNotSentToAi"), 6));
        return panel;
    }

    private const int InsightAttempts = 20;

    /// The honeypot card's tooltip on Network status: this period's attempts.
    internal static FrameworkElement Period(DecoyWatchStatus status, IReadOnlyList<DecoyAttempt> attempts, bool mayHaveDropped)
    {
        var panel = new StackPanel { Width = 400 };
        panel.Children.Add(Text(LocalizationManager.Text("HoneypotsName"), 15, true));
        panel.Children.Add(Text(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoyPeriodCountFormat"),
            attempts.Count, DecoySeenAttempts.Devices(attempts)), 13, true, 3));
        panel.Children.Add(Text(LocalizationManager.Text(status.TitleKey), 13, false, 3));
        if (mayHaveDropped) panel.Children.Add(Note(LocalizationManager.Text("DecoyMayHaveDropped"), 6));
        panel.Children.Add(Attempts([.. attempts.Take(ShownAttempts)]));
        if (attempts.Count > ShownAttempts)
            panel.Children.Add(Note(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoyOlderNotListed"), attempts.Count - ShownAttempts), 6));
        panel.Children.Add(Note(LocalizationManager.Text("DecoyClickForAll"), 6));
        return panel;
    }

    /// Who tried what and when. Shared with the notification history.
    internal static FrameworkElement Attempts(IReadOnlyList<DecoyAttempt> attempts)
    {
        if (attempts.Count == 0) return Note(LocalizationManager.Text("DecoyNoAttempts"), 4);
        var grid = Columns(3);
        foreach (var attempt in attempts)
            AddRow(grid, attempt.At.LocalDateTime.ToString("g", CultureInfo.CurrentCulture), attempt.SourceAddress,
                string.Join(", ", attempt.Ports.Select(port =>
                    DecoyService.For(port) is { } service ? $"{LocalizationManager.Text(service.Key)} ({port})" : port.ToString(CultureInfo.InvariantCulture))));
        return grid;
    }

    private static Grid Columns(int count)
    {
        var grid = new Grid { Margin = new Thickness(0, 4, 0, 0) };
        for (var index = 0; index < count; index++)
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = index == count - 1 ? new GridLength(1, GridUnitType.Star) : GridLength.Auto });
        return grid;
    }

    private static void AddRow(Grid grid, params string[] cells)
    {
        var row = grid.RowDefinitions.Count;
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        for (var column = 0; column < cells.Length; column++)
        {
            var cell = new TextBlock { Text = cells[column], TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 2, 14, 0) };
            Grid.SetRow(cell, row);
            Grid.SetColumn(cell, column);
            grid.Children.Add(cell);
        }
    }

    private static TextBlock Text(string text, double size, bool bold, double top = 0) => new()
    {
        Text = text, FontSize = size, FontWeight = bold ? FontWeights.SemiBold : FontWeights.Normal,
        TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, top, 0, 0),
    };

    private static TextBlock Note(string text, double top)
    {
        var note = Text(text, 12, false, top);
        note.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
        return note;
    }
}
