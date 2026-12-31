using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using EgressView.Agent.Core;
using Brush = System.Windows.Media.Brush;
using Button = System.Windows.Controls.Button;
using ComboBox = System.Windows.Controls.ComboBox;
using HorizontalAlignment = System.Windows.HorizontalAlignment;
using MouseEventArgs = System.Windows.Input.MouseEventArgs;
using Orientation = System.Windows.Controls.Orientation;
using Pen = System.Windows.Media.Pen;
using Point = System.Windows.Point;

namespace EgressView.Agent.Ui;

/// The ten applications with the most traffic in the last half hour, each
/// with its own line. One chart with ten lines would need ten colours nobody
/// can tell apart, and the largest would flatten the other nine.
public sealed class AppTrafficPanel : Border
{
    /// Two columns of five, also in the smallest window: ten rows would leave
    /// the log below no room there.
    private const int Columns = 2, RowsPerColumn = 5;

    /// The lowest window in which the open chart leaves the log several rows.
    internal const double MinimumWindowHeight = 800;

    private sealed record Slot(Border Row, ToggleButton Name, TextBlock Text, AppTrafficLine Line, TextBlock Bytes, TextBlock Transfers)
    {
        public FrameworkElement[] Cells => [Name, Line, Bytes, Transfers];

        public string? Application => Name.Tag as string;
    }

    private readonly Button fold = new() { Padding = new Thickness(6, 3, 10, 3), HorizontalAlignment = HorizontalAlignment.Left };
    private readonly TextBlock foldMark = new() { Width = 18, FontSize = 12, VerticalAlignment = VerticalAlignment.Center };
    private readonly ComboBox measureChoice = new() { MinWidth = 150 };
    private readonly TextBlock hint = new()
    {
        FontSize = 12, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(10, 0, 10, 0), TextTrimming = TextTrimming.CharacterEllipsis,
    };
    private readonly Grid table = new() { Margin = new Thickness(0, 8, 0, 0) };
    private readonly TextBlock note = new() { FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 6, 0, 0) };
    private readonly List<TextBlock[]> headings = [];
    private readonly List<Slot> slots = [];
    private AppTrafficReport? shown;
    private bool counting, answered;
    private bool folded = AgentSettings.AppTrafficCollapsed;
    private bool windowIsLow, openedInLowWindow;
    private (string Application, int Step)? pointed;
    private string? chosen;

    /// Asked for when the person wants the other measure, so that the answer
    /// does not wait for the next second.
    internal event Action? Changed;

    /// The application whose row was clicked, that of the chosen one included.
    internal event Action<string>? Clicked;

    /// The application the log below is narrowed to. The service is asked to
    /// keep its row when it is no longer among the ten.
    internal string? Chosen
    {
        get => chosen;
        set { if (chosen == value) return; chosen = value; Draw(); Changed?.Invoke(); }
    }

    public AppTrafficPanel()
    {
        SetResourceReference(StyleProperty, "CardStyle");
        Padding = new Thickness(14, 10, 14, 12);
        fold.SetResourceReference(StyleProperty, "FluentButtonStyle");
        var title = new TextBlock { FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center };
        title.SetResourceReference(TextBlock.TextProperty, "AppTrafficTitle");
        fold.Content = new StackPanel { Orientation = Orientation.Horizontal, Children = { foldMark, title } };
        // Whether it is open is said beside the name, by ShowFolding.
        fold.SetResourceReference(AutomationProperties.NameProperty, "AppTrafficTitle");
        measureChoice.SetResourceReference(AutomationProperties.NameProperty, "AppTrafficMeasure");
        fold.Click += (_, _) =>
        {
            // Opening it in a low window holds while the window stays low. It
            // is not the choice kept for other sizes.
            if (windowIsLow) openedInLowWindow = !openedInLowWindow;
            else AgentSettings.AppTrafficCollapsed = folded = !folded;
            ShowFolding();
            Changed?.Invoke();
        };
        foreach (var (measure, key) in new[] { (AppTrafficMeasure.Bytes, "DataVolume"), (AppTrafficMeasure.Transfers, "AppTrafficTransfers") })
        {
            var item = new ComboBoxItem { Tag = measure };
            item.SetResourceReference(ContentControl.ContentProperty, key);
            measureChoice.Items.Add(item);
        }
        measureChoice.SelectedIndex = AgentSettings.AppTrafficByTransfers ? 1 : 0;
        measureChoice.SelectionChanged += (_, _) =>
        {
            if (IsLoaded) AgentSettings.AppTrafficByTransfers = SelectedMeasure == AppTrafficMeasure.Transfers;
            Draw();
            Changed?.Invoke();
        };
        note.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
        hint.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
        hint.SetResourceReference(TextBlock.TextProperty, "AppTrafficChooseHint");
        var header = new DockPanel { Children = { fold, measureChoice, hint } };
        DockPanel.SetDock(measureChoice, Dock.Right);
        Child = new StackPanel { Children = { header, table, note } };
        FillTable();
        ShowFolding();
        Draw();
    }

    internal AppTrafficMeasure SelectedMeasure => measureChoice.SelectedItem is ComboBoxItem { Tag: AppTrafficMeasure measure } ? measure : AppTrafficMeasure.Bytes;

    internal void Choose(AppTrafficMeasure measure) => measureChoice.SelectedIndex = measure == AppTrafficMeasure.Transfers ? 1 : 0;

    internal bool Collapsed => windowIsLow ? !openedInLowWindow : folded;

    internal void SetCollapsed(bool value) { folded = value; ShowFolding(); }

    /// Folds the chart by itself while the window is too low for both: in the
    /// smallest window it left the log one row.
    internal void FitWindow(double windowHeight)
    {
        var low = windowHeight < MinimumWindowHeight;
        if (low == windowIsLow) return;
        windowIsLow = low;
        openedInLowWindow = false;
        ShowFolding();
        Changed?.Invoke();
    }

    /// Null when the service did not answer, or does not know the question.
    internal void Show(AppTrafficReport? report, bool monitoring)
    {
        answered = true;
        shown = report;
        counting = monitoring;
        Draw();
    }

    private Slot NewSlot()
    {
        var text = new TextBlock { TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        // Looks like the text it was: the row behind it carries the tint.
        var face = new ControlTemplate(typeof(ToggleButton)) { VisualTree = new FrameworkElementFactory(typeof(Border)) };
        face.VisualTree.SetValue(Border.BackgroundProperty, System.Windows.Media.Brushes.Transparent);
        face.VisualTree.AppendChild(new FrameworkElementFactory(typeof(ContentPresenter)));
        var name = new ToggleButton
        {
            Template = face, Content = text, Cursor = System.Windows.Input.Cursors.Hand, Margin = new Thickness(0, 0, 12, 0),
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
        };
        name.SetResourceReference(ToggleButton.ForegroundProperty, "TextPrimaryBrush");
        var line = new AppTrafficLine { Height = 22, Margin = new Thickness(0, 2, 0, 2) };
        var row = new Border { CornerRadius = new CornerRadius(4), Margin = new Thickness(-6, 0, -6, 0) };
        var slot = new Slot(row, name, text, line, Figure(), Figure());
        name.Click += (_, _) => Click();
        foreach (var part in new FrameworkElement[] { row, line, slot.Bytes, slot.Transfers })
        {
            part.Cursor = System.Windows.Input.Cursors.Hand;
            part.MouseLeftButtonUp += (_, _) => Click();
        }
        line.Pointed += step =>
        {
            pointed = step is { } at && slot.Application is { } application ? (application, at) : null;
            DrawNote();
        };
        return slot;

        void Click()
        {
            if (slot.Application is { } application) Clicked?.Invoke(application);
            // The button turned itself on or off; only the choice decides.
            name.IsChecked = slot.Application is { } shownHere && shownHere == chosen;
        }

        static TextBlock Figure() => new()
        {
            HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(14, 0, 0, 0),
        };
    }

    private void ShowFolding()
    {
        foldMark.Text = Collapsed ? "▸" : "▾";
        AutomationProperties.SetItemStatus(fold, LocalizationManager.Text(Collapsed ? "AppTrafficFolded" : "AppTrafficOpen"));
        measureChoice.Visibility = hint.Visibility = table.Visibility = note.Visibility = Collapsed ? Visibility.Collapsed : Visibility.Visible;
    }

    private void FillTable()
    {
        // One more than the five, for a chosen application that left the ten.
        for (var row = 0; row <= RowsPerColumn + 1; row++) table.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        for (var side = 0; side < Columns; side++)
        {
            if (side > 0) table.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(28) });
            var left = table.ColumnDefinitions.Count;
            table.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(130) });
            table.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            // Wide enough for the figures, so that a digit more does not move
            // the lines.
            table.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto, MinWidth = 92 });
            table.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto, MinWidth = 92 });
            TextBlock[] heading = [Heading("Process", false), Heading("DataVolume", true), Heading("AppTrafficTransfers", true)];
            headings.Add(heading);
            Place([heading[0], new TextBlock(), heading[1], heading[2]], 0, left);
            for (var row = 0; row < RowsPerColumn + (side == Columns - 1 ? 1 : 0); row++)
            {
                var slot = NewSlot();
                slots.Add(slot);
                Grid.SetRow(slot.Row, row + 1);
                Grid.SetColumn(slot.Row, left);
                Grid.SetColumnSpan(slot.Row, slot.Cells.Length);
                table.Children.Add(slot.Row);
                Place(slot.Cells, row + 1, left);
            }
        }

        void Place(FrameworkElement[] cells, int row, int left)
        {
            for (var column = 0; column < cells.Length; column++)
            {
                Grid.SetRow(cells[column], row);
                Grid.SetColumn(cells[column], left + column);
                table.Children.Add(cells[column]);
            }
        }

        static TextBlock Heading(string key, bool right)
        {
            var text = new TextBlock
            {
                FontSize = 12, Margin = new Thickness(right ? 14 : 0, 0, 0, 2),
                HorizontalAlignment = right ? HorizontalAlignment.Right : HorizontalAlignment.Left,
            };
            text.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
            text.SetResourceReference(TextBlock.TextProperty, key);
            return text;
        }
    }

    private void Draw()
    {
        var applications = shown?.Applications ?? [];
        var counted = Counted();
        for (var index = 0; index < headings.Count; index++)
            foreach (var cell in headings[index]) cell.Visibility = applications.Count > index * RowsPerColumn ? Visibility.Visible : Visibility.Collapsed;
        for (var index = 0; index < slots.Count; index++)
        {
            var slot = slots[index];
            var used = index < applications.Count;
            foreach (var cell in slot.Cells.Append(slot.Row)) cell.Visibility = used ? Visibility.Visible : Visibility.Collapsed;
            if (!used) { slot.Name.Tag = null; continue; }
            var series = applications[index];
            var isChosen = series.Application == chosen;
            slot.Name.Tag = slot.Text.Text = series.Application;
            slot.Name.IsChecked = isChosen;
            slot.Name.ToolTip = string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text(isChosen ? "AppTrafficShowAllFormat" : "AppTrafficShowOnlyFormat"), series.Application);
            AutomationProperties.SetName(slot.Name, series.Application);
            slot.Text.FontWeight = isChosen ? FontWeights.SemiBold : FontWeights.Normal;
            if (isChosen) slot.Row.SetResourceReference(BackgroundProperty, "AccentBrush");
            else slot.Row.Background = System.Windows.Media.Brushes.Transparent;
            slot.Row.Opacity = isChosen ? 0.18 : 1;
            slot.Bytes.Text = FlowRow.FormatBytes(series.Total.BytesIn + series.Total.BytesOut);
            slot.Transfers.Text = series.Total.Transfers.ToString("N0", CultureInfo.CurrentCulture);
            slot.Line.SetValues(SelectedMeasure == AppTrafficMeasure.Bytes
                ? [.. series.StepBytesIn.Zip(series.StepBytesOut, (received, sent) => received + sent)] : series.StepTransfers, counted);
        }
        DrawNote();
    }

    /// For each step, whether anything was being counted then.
    private bool[] Counted()
    {
        var counted = Enumerable.Repeat(true, AppTrafficHistory.StepCount - 1).ToArray();
        foreach (var gap in shown?.Gaps ?? [])
            for (var step = Math.Max(gap.First, 0); step <= gap.Last && step < counted.Length; step++) counted[step] = false;
        return counted;
    }

    /// What the pointer is on, or else what the figures are.
    private void DrawNote()
    {
        note.SetResourceReference(TextBlock.ForegroundProperty, shown is null || !counting ? "WarningBrush" : "TextSecondaryBrush");
        note.ToolTip = null;
        // Nothing is wrong yet while the first answer is on its way.
        if (!answered) { note.Text = ""; return; }
        if (shown is not { } report) { note.Text = LocalizationManager.Text("AppTrafficUnavailable"); return; }
        if (pointed is { } at && report.Applications.FirstOrDefault(item => item.Application == at.Application) is { } series && at.Step < series.StepTransfers.Count)
        {
            var time = Time(report.FirstStepAt + at.Step * AppTrafficHistory.Step);
            note.Text = !Counted()[at.Step] ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AppTrafficNotCountedFormat"), time)
                : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AppTrafficPointFormat"), series.Application, time, FlowRow.FormatBytes(series.StepBytesIn[at.Step]),
                FlowRow.FormatBytes(series.StepBytesOut[at.Step]), series.StepTransfers[at.Step]);
            return;
        }
        var parts = new List<string>();
        if (!counting) parts.Add(LocalizationManager.Text("AppTrafficMonitoringOff"));
        else if (report.Applications.Count == 0) parts.Add(LocalizationManager.Text("AppTrafficNothingYet"));
        if (report.Since is { } since && report.At - since < AppTrafficHistory.Window)
            parts.Add(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AppTrafficSinceFormat"), Time(since)));
        // Counting stopped and went on again. What lies before the beginning is
        // said by the time it began.
        if (report.Applications.Count > 0 && report.Since is { } began
            && (report.Gaps ?? []).Any(gap => report.FirstStepAt + gap.Last * AppTrafficHistory.Step >= began && gap.Last < AppTrafficHistory.StepCount - 2))
            parts.Add(LocalizationManager.Text("AppTrafficBreak"));
        if (report.Applications.Count > 0)
        {
            parts.Add(LocalizationManager.Text(SelectedMeasure == AppTrafficMeasure.Bytes ? "AppTrafficBytesPerStep" : "AppTrafficTransfersPerStep"));
            note.ToolTip = LocalizationManager.Text("AppTrafficTransfersHint");
        }
        if (report.Unnamed.Transfers > 0)
            parts.Add(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AppTrafficUnnamedFormat"),
                FlowRow.FormatBytes(report.Unnamed.BytesIn + report.Unnamed.BytesOut), report.Unnamed.Transfers));
        note.Text = string.Join("   ", parts);

        static string Time(DateTimeOffset value) => value.LocalDateTime.ToString("T", CultureInfo.CurrentCulture);
    }
}

/// One application's half hour, oldest on the left.
internal sealed class AppTrafficLine : FrameworkElement
{
    private IReadOnlyList<long> values = [];
    private bool[] counted = [];
    private int? pointedAt;

    internal event Action<int?>? Pointed;

    /// Steps that were not counted are left without a line.
    internal void SetValues(IReadOnlyList<long> steps, bool[] countedSteps)
    {
        values = steps;
        counted = countedSteps;
        InvalidateVisual();
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        if (values.Count > 1 && ActualWidth > 0)
            PointAt((int)Math.Clamp(Math.Round(e.GetPosition(this).X / ActualWidth * (values.Count - 1)), 0, values.Count - 1));
    }

    protected override void OnMouseLeave(MouseEventArgs e)
    {
        base.OnMouseLeave(e);
        PointAt(null);
    }

    private void PointAt(int? step)
    {
        if (pointedAt == step) return;
        pointedAt = step;
        InvalidateVisual();
        Pointed?.Invoke(step);
    }

    protected override void OnRender(DrawingContext drawing)
    {
        base.OnRender(drawing);
        // Without a fill the gaps between the strokes would not take the pointer.
        drawing.DrawRectangle(System.Windows.Media.Brushes.Transparent, null, new Rect(0, 0, ActualWidth, ActualHeight));
        var baseline = ActualHeight - 1;
        if (values.Count < 2) return;
        double Across(int index) => ActualWidth * index / (values.Count - 1);
        var stretches = Stretches();
        var axis = new Pen((Brush)FindResource("StrokeBrush"), 1).Frozen();
        foreach (var (first, last) in stretches) drawing.DrawLine(axis, new Point(Across(first), baseline), new Point(Across(last), baseline));
        var peak = values.Max();
        if (peak <= 0) return;
        Point At(int index) => new(Across(index), baseline - (double)values[index] / peak * (baseline - 2));
        var accent = (Brush)FindResource("AccentBrush");
        var area = new StreamGeometry();
        using (var context = area.Open())
        {
            foreach (var (first, last) in stretches)
            {
                context.BeginFigure(new Point(Across(first), baseline), true, true);
                for (var index = first; index <= last; index++) context.LineTo(At(index), false, false);
                context.LineTo(new Point(Across(last), baseline), false, false);
            }
        }
        var line = new StreamGeometry();
        using (var context = line.Open())
        {
            foreach (var (first, last) in stretches)
            {
                context.BeginFigure(At(first), false, false);
                for (var index = first + 1; index <= last; index++) context.LineTo(At(index), true, true);
            }
        }
        drawing.PushOpacity(0.12);
        drawing.DrawGeometry(accent, null, area.Frozen());
        drawing.Pop();
        drawing.DrawGeometry(null, new Pen(accent, 1.5) { LineJoin = PenLineJoin.Round }.Frozen(), line.Frozen());
        if (pointedAt is not { } step || step >= values.Count || !IsCounted(step)) return;
        var at = At(step);
        drawing.DrawLine(new Pen((Brush)FindResource("TextSecondaryBrush"), 1).Frozen(), new Point(at.X, 0), new Point(at.X, baseline));
        drawing.DrawEllipse(accent, null, at, 3, 3);
    }

    private bool IsCounted(int step) => step >= counted.Length || counted[step];

    /// The unbroken runs of steps in which something was counted.
    private List<(int First, int Last)> Stretches()
    {
        var found = new List<(int First, int Last)>();
        for (var index = 0; index < values.Count; index++)
        {
            if (!IsCounted(index)) continue;
            if (found.Count > 0 && found[^1].Last == index - 1) found[^1] = (found[^1].First, index);
            else found.Add((index, index));
        }
        return found;
    }
}
