using System.Collections.ObjectModel;
using System.Windows.Controls;
using System.Windows.Threading;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// Keeps the notification history on screen.
///
/// Drawing a hundred notices takes more than a second, during which the
/// window answers nothing, and it used to be done on every visit to the tab.
/// So the rows stay from one visit to the next and only what changed is
/// drawn, and a long list is drawn from the top a few rows at a time.
/// <param name="shown">Whether the tab is the one on screen. Rows added behind another one would all be laid out at once on the way in.</param>
internal sealed class NotificationRows(ItemsControl list, Func<bool> shown, Func<NotificationHistoryEntry, NotificationRow> make)
{
    /// Enough to fill the page at the usual window size.
    internal const int AtOnce = 12;
    private const int AtATime = 4;

    private readonly ObservableCollection<NotificationRow> rows = [];
    private NotificationHistoryEntry[] history = [];
    private IReadOnlyList<NotificationMute> mutes = [];
    private string? language;
    private int next;
    private bool waiting;

    /// <param name="open">The notice whose breakdown is to be open.</param>
    internal void Show(IReadOnlyList<NotificationHistoryEntry> entries, IReadOnlyList<NotificationMute> muted, NotificationHistoryEntry? open)
    {
        if (!shown()) return;
        if (!ReferenceEquals(list.ItemsSource, rows)) list.ItemsSource = rows;
        // The service goes on changing its own list.
        history = [.. entries];
        if (language != LocalizationManager.EffectiveLanguage) rows.Clear();
        language = LocalizationManager.EffectiveLanguage;
        var mutesChanged = !mutes.SequenceEqual(muted);
        mutes = muted;
        var kept = new HashSet<NotificationHistoryEntry>(history, ReferenceEqualityComparer.Instance);
        var reopen = new HashSet<NotificationHistoryEntry>(ReferenceEqualityComparer.Instance);
        if (open is not null) reopen.Add(open);
        for (var index = rows.Count - 1; index >= 0; index--)
        {
            var row = rows[index];
            // An open breakdown says whether its notice is muted. A closed
            // one is built when it is opened.
            var stale = row.OpensExpanded ? mutesChanged : ReferenceEquals(row.Entry, open);
            if (kept.Contains(row.Entry) && !stale) continue;
            if (row.OpensExpanded) reopen.Add(row.Entry);
            rows.RemoveAt(index);
        }
        opened = reopen;
        next = 0;
        var first = open is null ? -1 : Array.FindIndex(history, entry => ReferenceEquals(entry, open));
        Draw(Math.Max(AtOnce, first + 1));
        if (first >= 0)
            list.Dispatcher.BeginInvoke(() => (list.ItemContainerGenerator.ContainerFromIndex(first) as System.Windows.FrameworkElement)?.BringIntoView(), DispatcherPriority.Loaded);
    }

    private HashSet<NotificationHistoryEntry> opened = [];

    private void Draw(int count)
    {
        for (; next < history.Length; next++)
        {
            if (next < rows.Count && ReferenceEquals(rows[next].Entry, history[next])) continue;
            if (count-- == 0) break;
            var row = make(history[next]);
            row.OpensExpanded = opened.Contains(history[next]);
            rows.Insert(next, row);
        }
        if (next == history.Length || waiting) return;
        waiting = true;
        // After what the person does, so that the window answers in between.
        list.Dispatcher.BeginInvoke(() =>
        {
            waiting = false;
            // The next visit goes on from here.
            if (shown()) Draw(AtATime);
        }, DispatcherPriority.Background);
    }
}
