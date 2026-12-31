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

    /// About the internet (P3-225), beside the attempts from the LAN.
    internal InternetStatus? Internet { get; init; }

    /// Nothing on an ordinary network, with the watch off, or while the
    /// service does not answer.
    internal InternetStatus? ShownInternet => State is null or DecoyWatch.SwitchedOff || Internet is not { HasSomethingToSay: true } ? null : Internet;

    internal bool SaysTheSameAboutInternetAs(DecoyWatchStatus other) =>
        JsonSerializer.Serialize(ShownInternet) == JsonSerializer.Serialize(other.ShownInternet);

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
        InternetStatus? internet = null;
        try { if (watch.TryGetProperty("internet", out var told)) internet = told.Deserialize<InternetStatus>(); }
        catch (JsonException) { }
        return (new DecoyWatchStatus(watch.TryGetProperty("state", out var state) ? state.GetString() : null, attempts, []) { Internet = internet }).WithUnseenNow();
    }

    internal string ShortKey => State switch
    {
        DecoyWatch.Watching => "DecoyShortWatching",
        DecoyWatch.SwitchedOff or DecoyWatch.MonitoringOff => "DecoyShortNotWatching",
        DecoyWatch.NotRunning => "DecoyShortCannotWatch",
        _ => "DecoyShortChecking",
    };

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
        if (status.ShownInternet is { } internet) panel.Children.Add(InternetWatchView.Detail(internet));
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

    /// The card on the Insights tab, beside the four counts: the attempts in
    /// the period, whether the watch works, and the newest two.
    internal static Grid Glance(DecoyWatchStatus status, string count)
    {
        var grid = new Grid();
        grid.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new());
        var left = new StackPanel();
        left.Children.Add(Note(LocalizationManager.Text("DecoyPorts"), 0));
        var number = Text(count, 22, true, 5);
        number.SetResourceReference(FrameworkElement.StyleProperty, "MetricValueStyle");
        left.Children.Add(number);
        if (status.Unseen.Count > 0)
        {
            var waiting = Text(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoyNewFormat"), DecoySeenAttempts.Devices(status.Unseen)), 12, true);
            // Dark on yellow in both themes, as on the badge.
            waiting.Foreground = MainWindow.AttentionInk;
            left.Children.Add(new Border { Background = new System.Windows.Media.SolidColorBrush(MainWindow.AttentionStrong), CornerRadius = new CornerRadius(8), Padding = new Thickness(7, 1, 7, 1), Margin = new Thickness(0, 3, 0, 0), HorizontalAlignment = System.Windows.HorizontalAlignment.Left, Child = waiting });
        }
        else
        {
            var state = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal, Margin = new Thickness(0, 3, 0, 0) };
            state.Children.Add(Dot(status, 8));
            state.Children.Add(Note(LocalizationManager.Text(status.ShortKey), 0));
            left.Children.Add(state);
        }
        grid.Children.Add(left);
        var right = new StackPanel();
        right.Children.Add(Note(LocalizationManager.Text("DecoyRecentAttempts"), 0));
        if (status.Attempts.Count == 0) right.Children.Add(Note(LocalizationManager.Text("DecoyNoAttempts"), 7));
        else
        {
            var newest = Columns(3);
            foreach (var attempt in status.Attempts.Take(2))
                // Without the year: nothing older than 30 days is kept.
                AddRow(newest, attempt.At.LocalDateTime.ToString("M/d H:mm", CultureInfo.InvariantCulture), attempt.SourceAddress,
                    string.Join(", ", DecoyService.All.Where(service => service.Ports.Any(attempt.Ports.Contains)).Select(service => LocalizationManager.Text(service.Key))));
            foreach (var cell in newest.Children.OfType<TextBlock>()) { cell.TextWrapping = TextWrapping.NoWrap; cell.TextTrimming = TextTrimming.CharacterEllipsis; cell.Margin = new Thickness(0, 2, 8, 0); cell.ToolTip = cell.Text; }
            right.Children.Add(newest);
        }
        var side = new Border { BorderThickness = new Thickness(1, 0, 0, 0), Margin = new Thickness(14, 0, 0, 0), Padding = new Thickness(14, 0, 0, 0), Child = right };
        side.SetResourceReference(Border.BorderBrushProperty, "StrokeBrush");
        Grid.SetColumn(side, 1);
        grid.Children.Add(side);
        if (status.ShownInternet is { } internet)
        {
            grid.RowDefinitions.Add(new() { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new() { Height = GridLength.Auto });
            var line = InternetWatchView.Line(internet);
            Grid.SetRow(line, 1);
            Grid.SetColumnSpan(line, 2);
            grid.Children.Add(line);
        }
        return grid;
    }

    /// The words beside it say the same, so the color is never alone.
    private static System.Windows.Shapes.Ellipse Dot(DecoyWatchStatus status, double size)
    {
        var dot = new System.Windows.Shapes.Ellipse { Width = size, Height = size, Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center };
        dot.SetResourceReference(System.Windows.Shapes.Shape.FillProperty, status.State switch
        {
            DecoyWatch.Watching => "SuccessBrush",
            DecoyWatch.NotRunning => "WarningBrush",
            _ => "TextSecondaryBrush",
        });
        return dot;
    }

    /// What that card opens to: the state, the ports and the attempts. Opening
    /// it marks what it lists as seen once it closes; the card alone does not,
    /// as it can be on the screen with nobody reading it.
    internal static FrameworkElement Insight(DecoyWatchStatus status, NotificationMutes? mutes = null)
    {
        var panel = new StackPanel();
        panel.Children.Add(Text(LocalizationManager.Text("HoneypotsName"), 15, true));
        var state = new DockPanel { Margin = new Thickness(0, 9, 0, 0) };
        state.Children.Add(Dot(status, 10));
        state.Children.Add(Text(LocalizationManager.Text(status.TitleKey), 13, true));
        panel.Children.Add(state);
        panel.Children.Add(Note(LocalizationManager.Text(status.TitleKey + "Detail"), 6));
        panel.Children.Add(Note(string.Join(" · ", DecoyService.All.Select(service =>
            $"{LocalizationManager.Text(service.Key)} (TCP {string.Join(", ", service.Ports)})")), 6));
        if (status.ShownInternet is { } internet) panel.Children.Add(InternetWatchView.Detail(internet));
        panel.Children.Add(Text(LocalizationManager.Text("DecoyRecentAttempts"), 13, true, 12));
        if (status.Unseen.Count > 0)
        {
            var waiting = Text(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoySinceLastLookFormat"),
                DecoySeenAttempts.Devices(status.Unseen)), 13, false);
            // Dark on yellow in both themes, as on the badge.
            waiting.Foreground = System.Windows.Media.Brushes.Black;
            panel.Children.Add(new Border
            {
                Background = new System.Windows.Media.SolidColorBrush(MainWindow.AttentionStrong), CornerRadius = new CornerRadius(8),
                Padding = new Thickness(10, 6, 10, 6), Margin = new Thickness(0, 6, 0, 2), HorizontalAlignment = System.Windows.HorizontalAlignment.Left, Child = waiting,
            });
        }
        // The service keeps up to 500 now; a card listing them all would be pages long.
        // Every unseen one is listed all the same: closing this marks them as seen.
        var listed = InsightAttempts;
        for (var index = listed; index < status.Attempts.Count; index++)
            if (status.Unseen.Contains(status.Attempts[index])) listed = index + 1;
        panel.Children.Add(Attempts([.. status.Attempts.Take(listed)]));
        if (status.Attempts.Count > listed)
            panel.Children.Add(Note(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoyOlderNotListed"), status.Attempts.Count - listed), 6));
        if (mutes is not null && NotificationMuteView.ForDecoys([.. status.Attempts.Take(listed)], mutes) is { } mute) panel.Children.Add(mute);
        if (status.Attempts.Count > 0) panel.Children.Add(Note(LocalizationManager.Text("DecoyNotBreakIn"), 6));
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

    internal static Grid Columns(int count)
    {
        var grid = new Grid { Margin = new Thickness(0, 4, 0, 0) };
        for (var index = 0; index < count; index++)
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = index == count - 1 ? new GridLength(1, GridUnitType.Star) : GridLength.Auto });
        return grid;
    }

    internal static void AddRow(Grid grid, params string[] cells)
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

    internal static TextBlock Text(string text, double size, bool bold, double top = 0) => new()
    {
        Text = text, FontSize = size, FontWeight = bold ? FontWeights.SemiBold : FontWeights.Normal,
        TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, top, 0, 0),
    };

    internal static TextBlock Note(string text, double top)
    {
        var note = Text(text, 12, false, top);
        note.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
        return note;
    }
}
