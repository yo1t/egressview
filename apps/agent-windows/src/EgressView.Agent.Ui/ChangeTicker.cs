using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// An application's or a destination's connections, in this period and in the
/// one before.
internal sealed record Movement(string Name, long Connections, long Previous)
{
    internal const int Limit = 10;

    /// The service lists this many pairs at most. A name missing from a full
    /// list may still have been there, so nothing is said about it.
    private const int PairLimit = 512;
    internal const long Unknown = -1;

    /// Null with nothing before to compare with.
    internal long? Percent => Previous <= 0 ? null : (long)Math.Round((Connections - Previous) * 100d / Previous, MidpointRounding.AwayFromZero);

    internal string Mark => Percent switch
    {
        null => Previous == Unknown ? "" : LocalizationManager.Text("InsightNoneBefore"),
        0 => "±0%",
        > 0 and var percent => $"▲{percent:N0}%",
        var percent => $"▼{-percent:N0}%",
    };

    internal static IReadOnlyList<Movement> Of(PeriodAnalysis current, PeriodAnalysis? previous, Func<AppDestinationAggregate, string> name)
    {
        var missing = previous?.Links.Count >= PairLimit ? Unknown : 0;
        var before = (previous?.Links ?? []).GroupBy(name, StringComparer.OrdinalIgnoreCase).ToDictionary(group => group.Key, group => group.Sum(link => link.Connections), StringComparer.OrdinalIgnoreCase);
        return [.. current.Links.GroupBy(name, StringComparer.OrdinalIgnoreCase)
            .Select(group => new Movement(group.Key, group.Sum(link => link.Connections), before.GetValueOrDefault(group.Key, missing)))
            .OrderByDescending(item => item.Connections).ThenBy(item => item.Name, StringComparer.CurrentCultureIgnoreCase).Take(Limit)];
    }
}

/// "What changed" as one line that moves like an old stock board, as
/// `AgentChangeTicker.swift` on the Mac. It stops under the pointer, and a
/// press lists everything at once, so nothing has to be waited for.
internal sealed class ChangeTicker : Grid
{
    private const double PixelsPerSecond = 45;
    private const double Gap = 60;

    internal FindingCard Card { get; }
    private readonly Canvas viewport = new() { ClipToBounds = true };
    private readonly StackPanel track = new() { Orientation = System.Windows.Controls.Orientation.Horizontal };
    private readonly TranslateTransform shift = new();
    private AnimationClock? clock;
    private double travel;
    private string summary = "";
    private IReadOnlyList<Movement> applications = [], destinations = [];
    private bool compares;
    private string? shown;

    public ChangeTicker()
    {
        ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        ColumnDefinitions.Add(new());
        var title = new TextBlock { FontSize = 15, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 14, 0) };
        title.SetResourceReference(TextBlock.TextProperty, "WhatChanged");
        Children.Add(title);
        track.RenderTransform = shift;
        viewport.Children.Add(track);
        Card = new("changes", viewport, "", false, _ => List(), 620);
        Card.Face.SetResourceReference(FrameworkElement.ToolTipProperty, "InsightChangesHint");
        SetColumn(Card, 1);
        Children.Add(Card);
        viewport.SizeChanged += (_, _) => Lay();
        IsVisibleChanged += (_, _) => Move();
        // A minimized window still counts its contents as visible.
        Loaded += (_, _) =>
        {
            if (window is not null) window.StateChanged -= WindowStateChanged;
            window = Window.GetWindow(this);
            if (window is not null) window.StateChanged += WindowStateChanged;
        };
        Card.Face.MouseEnter += (_, _) => Move();
        Card.Face.MouseLeave += (_, _) => Move();
        Card.Face.IsKeyboardFocusedChanged += (_, _) => Move();
        Card.Opened += Move;
        Card.Closed += Move;
        // Windows' own switch reaches a line that is already moving. Weak: the
        // static event would keep this and its window otherwise.
        System.ComponentModel.PropertyChangedEventManager.AddHandler(SystemParametersSource, (_, _) => Move(), nameof(SystemParameters.ClientAreaAnimation));
    }

    private static System.ComponentModel.INotifyPropertyChanged SystemParametersSource { get; } = new Relay();

    /// <param name="compares">Without earlier records every item would look new.</param>
    internal void Show(string summary, IReadOnlyList<Movement> applications, IReadOnlyList<Movement> destinations, bool compares)
    {
        var says = $"{CultureInfo.CurrentUICulture}|{LocalizationManager.Text("WhatChanged")}|{summary}|{compares}|{string.Join("|", applications.Concat(destinations))}";
        if (says == shown) return;
        shown = says;
        (this.summary, this.applications, this.destinations, this.compares) = (summary, applications, destinations, compares);
        AutomationProperties.SetName(Card.Face, $"{LocalizationManager.Text("WhatChanged")}: {summary}");
        track.Children.Clear();
        track.Children.Add(Line());
        track.Children.Add(Line());
        track.Measure(new(double.PositiveInfinity, double.PositiveInfinity));
        viewport.Height = Math.Ceiling(track.DesiredSize.Height);
        Lay();
    }

    /// How far one round goes, or 0 when the line fits and stands still.
    internal static double Travel(double line, double width) => line > width && width > 0 ? line + Gap : 0;

    internal double Shift => shift.X;

    internal bool IsMoving => clock is { IsPaused: false };

    private void Lay()
    {
        if (track.Children.Count < 2) return;
        var line = (FrameworkElement)track.Children[0];
        var whole = line.DesiredSize.Width - line.Margin.Left - line.Margin.Right;
        var next = Travel(whole, viewport.ActualWidth);
        track.Children[1].Visibility = next == 0 ? Visibility.Collapsed : Visibility.Visible;
        line.Margin = new Thickness(0, 0, next == 0 ? 0 : Gap, 0);
        if (next == travel) return;
        // New numbers change the width; go on from where the line was.
        var passed = next == 0 ? 0 : Math.Min(-shift.X, next);
        travel = next;
        shift.ApplyAnimationClock(TranslateTransform.XProperty, null);
        clock = null;
        if (travel > 0)
        {
            var move = new DoubleAnimation(0, -travel, TimeSpan.FromSeconds(travel / PixelsPerSecond)) { RepeatBehavior = RepeatBehavior.Forever };
            Timeline.SetDesiredFrameRate(move, 30);
            clock = move.CreateClock();
            shift.ApplyAnimationClock(TranslateTransform.XProperty, clock);
            clock.Controller.Seek(TimeSpan.FromSeconds(passed / PixelsPerSecond), TimeSeekOrigin.BeginTime);
        }
        Move();
    }

    private Window? window;
    private void WindowStateChanged(object? sender, EventArgs e) => Move();

    /// Nothing runs while nobody can see it, or where Windows is set not to animate.
    private void Move()
    {
        if (clock is null) return;
        if (IsVisible && window?.WindowState != WindowState.Minimized && MainWindow.WindowsAnimates() && !Card.IsOpen && !Card.Face.IsMouseOver && !Card.Face.IsKeyboardFocused) clock.Controller.Resume();
        else clock.Controller.Pause();
    }

    /// What passes by.
    private StackPanel Line()
    {
        var line = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal };
        void Add(string text, double before, FontWeight weight, string brush)
        {
            var part = new TextBlock { Text = text, FontWeight = weight, Margin = new Thickness(before, 0, 0, 0) };
            part.SetResourceReference(TextBlock.ForegroundProperty, brush);
            line.Children.Add(part);
        }
        Add(summary, 0, FontWeights.Normal, "TextPrimaryBrush");
        foreach (var (key, items) in Lists)
        {
            if (items.Count == 0) continue;
            Add(LocalizationManager.Text(key), 28, FontWeights.SemiBold, "TextSecondaryBrush");
            foreach (var item in items)
            {
                Add(item.Name, 28, FontWeights.SemiBold, "TextPrimaryBrush");
                Add(item.Connections.ToString("N0"), 7, FontWeights.Normal, "TextPrimaryBrush");
                if (compares) Add(item.Mark, 7, FontWeights.Normal, MarkBrush(item));
            }
        }
        return line;
    }

    /// The store's word for an application without a name is not a program, so
    /// it is shown in the reader's language. Only for applications: a
    /// destination is shown as it is.
    private (string Key, IReadOnlyList<Movement> Items)[] Lists =>
    [
        ("TopApplications", [.. applications.Select(item => item with { Name = LocalizationManager.Application(item.Name) })]),
        ("TopDestinations", destinations),
    ];

    /// One colour for both: more is not worse here, and less is not better.
    private static string MarkBrush(Movement item) => item.Percent == 0 ? "TextSecondaryBrush" : "AccentBrush";

    /// Everything the line shows, standing still.
    internal StackPanel List()
    {
        var panel = new StackPanel();
        panel.Children.Add(new TextBlock { Text = summary, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        var columns = new Grid { Margin = new Thickness(0, 10, 0, 0) };
        foreach (var (key, items) in Lists)
        {
            if (items.Count == 0) continue;
            var column = new Grid { Margin = new Thickness(columns.ColumnDefinitions.Count == 0 ? 0 : 28, 0, 0, 0) };
            column.ColumnDefinitions.Add(new());
            column.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
            column.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
            void Cell(string text, int row, int at, string brush, bool heading = false)
            {
                var cell = new TextBlock { Text = text, TextTrimming = TextTrimming.CharacterEllipsis, FontWeight = heading ? FontWeights.SemiBold : FontWeights.Normal, Margin = new Thickness(at == 0 ? 0 : 10, 3, 0, 0), HorizontalAlignment = at == 0 ? System.Windows.HorizontalAlignment.Left : System.Windows.HorizontalAlignment.Right };
                if (at == 0) cell.ToolTip = text;
                cell.SetResourceReference(TextBlock.ForegroundProperty, brush);
                SetRow(cell, row);
                SetColumn(cell, at);
                if (heading) SetColumnSpan(cell, 3);
                column.Children.Add(cell);
            }
            column.RowDefinitions.Add(new() { Height = GridLength.Auto });
            Cell(LocalizationManager.Text(key), 0, 0, "TextSecondaryBrush", true);
            foreach (var item in items)
            {
                column.RowDefinitions.Add(new() { Height = GridLength.Auto });
                var row = column.RowDefinitions.Count - 1;
                Cell(item.Name, row, 0, "TextPrimaryBrush");
                Cell(item.Connections.ToString("N0"), row, 1, "TextPrimaryBrush");
                if (compares) Cell(item.Mark, row, 2, MarkBrush(item));
            }
            SetColumn(column, columns.ColumnDefinitions.Count);
            columns.ColumnDefinitions.Add(new());
            columns.Children.Add(column);
        }
        panel.Children.Add(columns);
        if (compares) panel.Children.Add(DailyChangesView.Note(LocalizationManager.Text("InsightChangesLegend"), 12));
        panel.Children.Add(DailyChangesView.Note(LocalizationManager.Text("InsightsCountsCaveat"), compares ? 3 : 12));
        return panel;
    }

    /// `SystemParameters` announces changes through a static event only.
    private sealed class Relay : System.ComponentModel.INotifyPropertyChanged
    {
        public event System.ComponentModel.PropertyChangedEventHandler? PropertyChanged;
        internal Relay() => SystemParameters.StaticPropertyChanged += (_, e) => PropertyChanged?.Invoke(this, e);
    }
}
