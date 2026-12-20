using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using TabControl = System.Windows.Controls.TabControl;

namespace EgressView.Agent.Ui;

/// Keeps wrapped text whole after the display scale changes.
///
/// Text here is laid out to whole pixels (TextFormattingMode Display), so its
/// width depends on the scale. WPF measures what is in the window again when
/// the scale changes. A tab that is not shown is outside the window: it comes
/// back with the line breaks of the old scale, and a line that no longer fits
/// loses its last character.
internal static class ScaledText
{
    internal static void Follow(TabControl tabs)
    {
        foreach (var page in tabs.Items.OfType<TabItem>().Select(tab => tab.Content).OfType<FrameworkElement>())
        {
            double? measuredAt = null;
            page.Loaded += (_, _) =>
            {
                var scale = VisualTreeHelper.GetDpi(page).PixelsPerDip;
                if (measuredAt is { } earlier && earlier != scale) MeasureAgain(page);
                measuredAt = scale;
            };
        }
    }

    internal static void MeasureAgain(DependencyObject root)
    {
        if (root is TextBlock text) text.InvalidateMeasure();
        for (var index = 0; index < VisualTreeHelper.GetChildrenCount(root); index++) MeasureAgain(VisualTreeHelper.GetChild(root, index));
    }
}
