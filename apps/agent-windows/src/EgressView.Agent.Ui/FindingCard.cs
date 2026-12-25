using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;

namespace EgressView.Agent.Ui;

/// Cards side by side, as many as the width has room for, filling each row.
/// Cards in a row share the height of the tallest.
internal sealed class CardGrid : System.Windows.Controls.Panel
{
    /// The narrowest a card may be.
    internal double Least { get; init; } = 190;
    private const double Gap = 10;

    internal static int Columns(double width, double least = 190) => double.IsFinite(width) && width > least ? Math.Max(1, (int)((width + Gap) / (least + Gap))) : 1;

    protected override System.Windows.Size MeasureOverride(System.Windows.Size available)
    {
        var width = double.IsFinite(available.Width) ? available.Width : 190;
        var heights = Rows(width, child => child.Measure(new(CardWidth(width), double.PositiveInfinity)));
        return new(width, heights.Sum() + Gap * Math.Max(0, heights.Count - 1));
    }

    protected override System.Windows.Size ArrangeOverride(System.Windows.Size final)
    {
        var (columns, card, y) = (Columns(final.Width, Least), CardWidth(final.Width), 0d);
        foreach (var (height, row) in Rows(final.Width, _ => { }).Select((height, row) => (height, row)))
        {
            for (var index = row * columns; index < Math.Min((row + 1) * columns, InternalChildren.Count); index++)
                InternalChildren[index].Arrange(new(index % columns * (card + Gap), y, card, height));
            y += height + Gap;
        }
        return final;
    }

    private double CardWidth(double width) => Math.Max(0, (width - Gap * (Columns(width, Least) - 1)) / Columns(width, Least));

    private List<double> Rows(double width, Action<UIElement> prepare)
    {
        foreach (UIElement child in InternalChildren) prepare(child);
        return [.. InternalChildren.Cast<UIElement>().Chunk(Columns(width, Least)).Select(row => row.Max(child => child.DesiredSize.Height))];
    }
}

/// One finding as a small card. The rest opens beside it, so opening one
/// never moves the others.
/// <param name="key">What it is about, to find it again after a redraw.</param>
internal sealed class FindingCard : Grid
{
    internal string Key { get; }
    internal System.Windows.Controls.Button Face { get; }
    private readonly Popup popup;
    /// Pressing the card again closes what it opened: the press itself
    /// already did, so the click that follows must not open it anew.
    private bool closedByThisPress;

    private readonly double width;
    /// After it opened and after it closed.
    internal event Action? Opened;
    internal event Action? Closed;

    /// <param name="fill">What opens, built when it does. It is given a way to close it.</param>
    internal FindingCard(string key, UIElement content, string says, bool asks, Func<Action, UIElement> fill, double width = 380)
    {
        Key = key;
        this.width = width;
        Face = new() { Content = content };
        Face.SetResourceReference(StyleProperty, "FluentButtonStyle");
        Face.SetResourceReference(System.Windows.Controls.Control.BackgroundProperty, "SurfaceSecondaryBrush");
        if (asks) Face.SetResourceReference(System.Windows.Controls.Control.BorderBrushProperty, "WarningBrush");
        Face.FontWeight = FontWeights.Normal;
        Face.Padding = new Thickness(12, 10, 12, 10);
        Face.HorizontalContentAlignment = System.Windows.HorizontalAlignment.Stretch;
        Face.VerticalContentAlignment = VerticalAlignment.Stretch;
        AutomationProperties.SetName(Face, says);
        popup = new() { PlacementTarget = Face, Placement = PlacementMode.Bottom, StaysOpen = false, AllowsTransparency = true, VerticalOffset = 4 };
        Children.Add(Face);
        Children.Add(popup);
        Face.Click += (_, _) =>
        {
            if (closedByThisPress) { closedByThisPress = false; return; }
            Open();
        };
        this.fill = fill;
        Face.MouseLeave += (_, _) => closedByThisPress = false;
        popup.Closed += (_, _) =>
        {
            closedByThisPress = Face.IsMouseOver && Mouse.LeftButton == MouseButtonState.Pressed;
            popup.Child = null;
            Closed?.Invoke();
        };
        popup.Opened += (_, _) => popup.Child?.Dispatcher.BeginInvoke(() => popup.Child?.MoveFocus(new(FocusNavigationDirection.First)), System.Windows.Threading.DispatcherPriority.Loaded);
    }

    private readonly Func<Action, UIElement> fill;

    internal bool IsOpen => popup.IsOpen;

    internal void Open()
    {
        if (popup.IsOpen) return;
        popup.Child = Panel(fill(Close));
        popup.IsOpen = true;
        Opened?.Invoke();
    }

    internal void Close()
    {
        popup.IsOpen = false;
        Face.Focus();
    }

    /// The ground and edge of what opens. Internal for render-check, which
    /// cannot take a picture of an open popup.
    internal Border Panel(UIElement content)
    {
        var panel = new Border
        {
            Width = width, Padding = new Thickness(16), CornerRadius = new CornerRadius(8), BorderThickness = new Thickness(1),
            // It does not scroll by itself and must not outgrow the screen.
            Child = new ScrollViewer { Content = content, MaxHeight = 460, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Focusable = false },
        };
        panel.SetResourceReference(Border.BackgroundProperty, "SurfaceBrush");
        panel.SetResourceReference(Border.BorderBrushProperty, "StrokeBrush");
        KeyboardNavigation.SetTabNavigation(panel, KeyboardNavigationMode.Cycle);
        panel.PreviewKeyDown += (_, e) => { if (e.Key == System.Windows.Input.Key.Escape) { e.Handled = true; Close(); } };
        return panel;
    }
}
