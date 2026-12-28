using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// What there is to say about the internet beside the honeypot ports (P3-225).
internal static class InternetWatchView
{
    /// The line at the foot of the honeypot card.
    internal static Border Line(InternetStatus status)
    {
        var panel = new StackPanel();
        var title = DecoyWatchView.Text(LocalizationManager.Text(status.HasArrivals ? "InternetArrivingTitle" : "InternetDirectTitle"), 13, true);
        if (status.HasArrivals) title.SetResourceReference(TextBlock.ForegroundProperty, "WarningBrush");
        panel.Children.Add(title);
        panel.Children.Add(DecoyWatchView.Note(Explanation(status), 3));
        var line = new Border { BorderThickness = new Thickness(0, 1, 0, 0), Margin = new Thickness(0, 10, 0, 0), Padding = new Thickness(0, 9, 0, 0), Child = panel };
        line.SetResourceReference(Border.BorderBrushProperty, "StrokeBrush");
        return line;
    }

    /// The same, opened: which ports, what the count leaves out, what to do.
    internal static FrameworkElement Detail(InternetStatus status)
    {
        var panel = new StackPanel { Margin = new Thickness(0, 4, 0, 0) };
        panel.Children.Add(Line(status));
        if (status.HasArrivals)
        {
            panel.Children.Add(Ports(status.Arrivals!));
            panel.Children.Add(DecoyWatchView.Note(LocalizationManager.Text("InternetMeaning"), 6));
        }
        panel.Children.Add(DecoyWatchView.Note(LocalizationManager.Text("InternetWhatToDo"), 6));
        panel.Children.Add(DecoyWatchView.Note(LocalizationManager.Text("InternetStaysHere"), 6));
        return panel;
    }

    /// Which ports were tried. Also what a notice about them keeps in the history.
    internal static Grid Ports(InternetArrivals arrivals)
    {
        var grid = DecoyWatchView.Columns(3);
        DecoyWatchView.AddRow(grid, LocalizationManager.Text("InternetDecoyPorts"), arrivals.DecoyRequests.ToString("N0", CultureInfo.CurrentCulture),
            string.Join(", ", DecoyService.All.Select(service => (service, count: arrivals.DecoyPorts.Where(entry => service.Ports.Contains(entry.Port)).Sum(entry => entry.Requests)))
                .Where(item => item.count > 0).Select(item => $"{LocalizationManager.Text(item.service.Key)} {item.count:N0}")));
        DecoyWatchView.AddRow(grid, LocalizationManager.Text("InternetOtherPorts"), (arrivals.Requests - arrivals.DecoyRequests).ToString("N0", CultureInfo.CurrentCulture),
            arrivals.OtherPorts.Count == 0 ? "" : "TCP " + string.Join(", ", arrivals.OtherPorts.Select(entry => entry.Port)));
        return grid;
    }

    internal static string Count(InternetArrivals arrivals)
    {
        string Number(int value) => (arrivals.IsAtLeast ? "≥ " : "") + value.ToString("N0", CultureInfo.CurrentCulture);
        return string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("InternetCountFormat"), Number(arrivals.Requests), Number(arrivals.Sources),
            arrivals.LastAt?.LocalDateTime.ToString("t", CultureInfo.CurrentCulture) ?? "—");
    }

    private static string Explanation(InternetStatus status)
    {
        var (first, second) = status switch
        {
            { HasArrivals: true } => (Count(status.Arrivals!), LocalizationManager.Text(status.Direct ? "InternetOftenTried" : "InternetPastRouter")),
            { Arrivals: null } => (LocalizationManager.Text("InternetOwnAddress"), LocalizationManager.Text("InternetNotCounted")),
            _ => (LocalizationManager.Text("InternetOwnAddress"), LocalizationManager.Text("InternetNoneSeen")),
        };
        return string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("InternetTwoSentences"), first, second);
    }
}
