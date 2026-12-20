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
