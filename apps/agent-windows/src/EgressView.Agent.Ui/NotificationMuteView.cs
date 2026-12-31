using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// Holding back one kind of notice for a time (P3-216 C2-A): the control
/// under a notice in the history, a match on the Threats tab and the attempts
/// on the honeypot card, and the list in Settings.
///
/// Offered only from something that happened, so its application and
/// destination are filled in rather than typed. The two lists are there
/// because this PC leaves these notices to a Hub that works: with one, the
/// history has none to mute them from.
internal static class NotificationMuteView
{
    private const int ShownDecoys = 10;

    /// What can be muted from this notice, below its breakdown. Null when
    /// there is nothing to say.
    internal static FrameworkElement? For(NotificationHistoryEntry entry, NotificationMutes mutes)
    {
        var panel = new StackPanel { Margin = new Thickness(0, 10, 0, 0) };
        switch (entry.Kind)
        {
            case NotificationMuteSubject.OutboundAnomaly when entry.Anomaly is { } record:
                if (record.IsSpread)
                {
                    panel.Children.Add(Note(Text("MuteNotDistributed"), 0));
                    break;
                }
                // Only what made up a good part of it: muting one that sent
                // little would hold nothing back.
                // One name at several addresses is one destination here.
                foreach (var pairs in (record.Breakdown?.Pairs ?? []).GroupBy(pair => NotificationMuteSubject.Of(pair)))
                    if (pairs.Sum(pair => (double)pair.BytesOut) >= record.BytesOut * OutboundAnomalyRecord.LargeShare) panel.Children.Add(Control(pairs.Key, mutes));
                break;
            case NotificationMuteSubject.DecoyPort:
                return ForDecoys(entry.Decoys ?? [], mutes);
        }
        return panel.Children.Count == 0 ? null : panel;
    }

    /// One for each device that tried a decoy port and what it tried.
    internal static FrameworkElement? ForDecoys(IReadOnlyList<DecoyAttempt> attempts, NotificationMutes mutes)
    {
        var offered = new List<NotificationMuteSubject>();
        foreach (var subject in attempts.Select(NotificationMuteSubject.Of).OfType<NotificationMuteSubject>())
            if (offered.Count < ShownDecoys && !offered.Any(known => known.Covers(subject))) offered.Add(subject);
        if (offered.Count == 0) return null;
        var panel = new StackPanel { Margin = new Thickness(0, 10, 0, 0) };
        foreach (var subject in offered) panel.Children.Add(Control(subject, mutes));
        return panel;
    }

    /// A match on the Threats tab. One of low confidence is never told by this
    /// PC, so there is nothing to mute.
    internal static FrameworkElement ForThreat(ThreatFinding finding, NotificationMutes mutes) =>
        finding.Confidence == "high" ? Control(NotificationMuteSubject.Of(finding), mutes) : Note(Text("MuteLowConfidence"), 6);

    /// One subject: a link that opens the question, or how long it is muted.
    /// Redraws only itself, so a row being read stays as it is.
    internal static FrameworkElement Control(NotificationMuteSubject? subject, NotificationMutes mutes)
    {
        var host = new StackPanel { Margin = new Thickness(0, 6, 0, 0) };
        if (subject is null) host.Children.Add(Note(Text("MuteUnknownApplication"), 0));
        else Show(false);
        return host;

        void Show(bool asking)
        {
            host.Children.Clear();
            var now = DateTimeOffset.Now;
            if (mutes.For(subject, now) is { } mute)
            {
                host.Children.Add(Note(Format("MuteActiveFormat", Name(subject), Until(mute, now)), 0, true));
                host.Children.Add(DailyChangesView.Link(Text("MuteRemove"), () => { mutes.Remove(mute.Id, DateTimeOffset.Now); Show(false); }, 2,
                    Format("MuteRemoveSaysFormat", Name(subject))));
            }
            else if (asking)
            {
                host.Children.Add(Question(subject, mutes, () => Show(false)));
                // It opens below what was being read, often past the edge of the window.
                host.Dispatcher.BeginInvoke((Action)host.BringIntoView, System.Windows.Threading.DispatcherPriority.Loaded);
            }
            else host.Children.Add(DailyChangesView.Link(Format("MuteOpenFormat", Name(subject)), () => Show(true), 0));
        }
    }

    private static Border Question(NotificationMuteSubject subject, NotificationMutes mutes, Action done)
    {
        var form = new StackPanel();
        form.Children.Add(new TextBlock { Text = Text("MuteTitle"), FontWeight = FontWeights.SemiBold });
        form.Children.Add(Body(subject.Kind == NotificationMuteSubject.DecoyPort
            ? Format("MuteScopeDecoyFormat", subject.Destination, Services(subject))
            : Format("MuteScopeFormat", Name(subject), KindName(subject)), 6));
        form.Children.Add(Note(Text(subject.Kind switch
        {
            NotificationMuteSubject.OutboundAnomaly => "MuteHintAnomaly",
            NotificationMuteSubject.DecoyPort => "MuteHintDecoy",
            _ => "MuteHintThreat",
        }), 4));
        form.Children.Add(Note(mutes.Sharing?.WouldShare(subject) == true ? Text("MuteKeepsShared")
            : mutes.ToldByHub?.Invoke(subject) == true ? Format("MuteMissesHubFormat", Text("MuteShare")) : Text("MuteKeeps"), 4));

        var days = new WrapPanel { Margin = new Thickness(0, 10, 0, 0) };
        var group = Guid.NewGuid().ToString();
        foreach (var choice in NotificationMutes.DayChoices)
        {
            var option = new System.Windows.Controls.RadioButton
            {
                Content = Text($"MuteDays{choice}"), Tag = choice, GroupName = group, IsChecked = choice == NotificationMutes.DayChoices[0],
                Margin = new Thickness(0, 0, 18, 0), VerticalAlignment = VerticalAlignment.Center,
            };
            option.SetResourceReference(System.Windows.Controls.Control.ForegroundProperty, "TextPrimaryBrush");
            days.Children.Add(option);
        }
        form.Children.Add(days);
        form.Children.Add(Note(Text("MuteReasonLabel"), 10));
        var reason = new System.Windows.Controls.TextBox { MaxLength = OutboundCandidateJudgment.NoteLimit, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 0) };
        System.Windows.Automation.AutomationProperties.SetName(reason, Text("MuteReasonLabel"));
        form.Children.Add(reason);
        var refused = Note(Format("MuteFullFormat", NotificationMutes.Capacity), 6);
        refused.Visibility = Visibility.Collapsed;
        form.Children.Add(refused);

        var buttons = new WrapPanel { Margin = new Thickness(0, 10, 0, 0) };
        var confirm = OutboundCandidatesView.SmallButton(Text("MuteConfirm"));
        confirm.Click += (_, _) =>
        {
            var chosen = days.Children.OfType<System.Windows.Controls.RadioButton>().First(option => option.IsChecked == true);
            if (mutes.Add(subject, (int)chosen.Tag, reason.Text, DateTimeOffset.Now) is null) refused.Visibility = Visibility.Visible;
            else done();
        };
        buttons.Children.Add(confirm);
        var cancel = OutboundCandidatesView.SmallButton(Text("MuteCancel"));
        cancel.Click += (_, _) => done();
        buttons.Children.Add(cancel);
        form.Children.Add(buttons);

        var card = new Border { BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(8), Padding = new Thickness(12), Child = form };
        card.SetResourceReference(Border.BorderBrushProperty, "StrokeBrush");
        return card;
    }

    /// The list in Settings: what is muted, for how long, and what it held
    /// back; those that ended are folded below.
    internal static StackPanel List(NotificationMutes mutes, Action changed)
    {
        var panel = new StackPanel();
        var now = DateTimeOffset.Now;
        var all = mutes.List(now);
        var active = all.Where(mute => mute.State(now) == NotificationMuteState.Active).ToList();
        if (active.Count == 0) panel.Children.Add(Note(Text("MuteNone"), 0));
        for (var index = 0; index < active.Count; index++)
        {
            if (index > 0) panel.Children.Add(new Separator { Margin = new Thickness(0, 10, 0, 10) });
            var mute = active[index];
            var row = new DockPanel();
            var remove = OutboundCandidatesView.SmallButton(Text("MuteRemove"));
            remove.Margin = new Thickness(12, 0, 0, 0);
            remove.VerticalAlignment = VerticalAlignment.Top;
            System.Windows.Automation.AutomationProperties.SetName(remove, Format("MuteRemoveSaysFormat", Name(mute.Subject)));
            remove.Click += (_, _) => { mutes.Remove(mute.Id, DateTimeOffset.Now); changed(); };
            DockPanel.SetDock(remove, Dock.Right);
            row.Children.Add(remove);
            row.Children.Add(Facts(mute, Until(mute, now), mutes.Sharing?.Share(mute) switch
            {
                MuteShare.OnlyThisPc => Text("MuteOnlyThisPc"),
                MuteShare.Refused => Text("MuteNotOnHub"),
                _ => mute.FromHub ? Text("MuteFromHub") : null,
            }));
            panel.Children.Add(row);
        }
        if (mutes.Sharing?.NoRoomFor(now) is > 0 and var left) panel.Children.Add(Note(Format("MuteNoRoomFormat", left, NotificationMutes.Capacity), 12));
        var ended = all.Skip(active.Count).ToList();
        if (ended.Count > 0)
        {
            var rows = new StackPanel();
            foreach (var mute in ended)
            {
                var facts = Facts(mute, mute.RemovedAt is { } removed
                    ? Format(mute.EndedOnHub ? "MuteRemovedOnHubFormat" : "MuteRemovedFormat", Date(removed)) : Format("MuteExpiredFormat", Date(mute.ExpiresAt)));
                facts.Margin = new Thickness(0, 8, 0, 0);
                rows.Children.Add(facts);
            }
            var title = Format("MuteEndedFormat", ended.Count);
            var fold = new Expander { Header = title, Content = rows, Margin = new Thickness(0, 14, 0, 0) };
            fold.SetResourceReference(System.Windows.Controls.Control.ForegroundProperty, "TextPrimaryBrush");
            System.Windows.Automation.AutomationProperties.SetName(fold, title);
            panel.Children.Add(fold);
        }
        return panel;
    }

    /// How keeping them the same on the Hub stands.
    internal static string Sharing(App.MuteSharingStatus? sharing) => sharing switch
    {
        null or { Enabled: false, State: "off" } => Text("MuteShareOff"),
        { Enabled: false, State: "removed" } => Text("MuteShareRemoved"),
        { Enabled: false } => Text("MuteShareRemoving"),
        { State: "synced", At: { } at } => Format("MuteShareSyncedFormat", Date(at)),
        { State: "not-enrolled" } => Text("MuteShareNotEnrolled"),
        { State: "hub-too-old" } => Text("MuteShareHubTooOld"),
        { State: "insecure-url" } => Text("MuteShareInsecure"),
        { State: "failed", StatusCode: { } code } => Format("MuteShareHttpFormat", code),
        { State: "failed" } => Text("MuteShareUnreachable"),
        _ => Text("MuteShareWaiting"),
    };

    private static StackPanel Facts(NotificationMute mute, string when, string? share = null)
    {
        var facts = new StackPanel();
        facts.Children.Add(new TextBlock { Text = Name(mute.Subject), FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        facts.Children.Add(Note($"{KindName(mute.Subject)} · {when}", 2));
        facts.Children.Add(Note(mute.LastHeldAt is { } last ? Format("MuteHeldFormat", mute.Held, Date(last)) : Text("MuteHeldNone"), 2));
        if (share is not null) facts.Children.Add(Note(share, 2));
        if (mute.Reason.Length > 0) facts.Children.Add(Note(Format("MuteReasonFormat", mute.Reason), 2));
        return facts;
    }

    private static string Name(NotificationMuteSubject subject) =>
        subject.Application is { } application ? $"{application} → {subject.Destination}" : $"{subject.Destination} ({Services(subject)})";

    private static string KindName(NotificationMuteSubject subject) => Text(subject.Kind switch
    {
        NotificationMuteSubject.OutboundAnomaly => "NotificationKindOutboundAnomaly",
        NotificationMuteSubject.DecoyPort => "DecoyPorts",
        _ => "NotificationKindThreat",
    });

    private static string Services(NotificationMuteSubject subject) => string.Join(", ",
        DecoyService.All.Where(service => service.Ports.Any((subject.Ports ?? []).Contains)).Select(service => Text(service.Key)));

    private static string Until(NotificationMute mute, DateTimeOffset now)
    {
        var left = mute.ExpiresAt - now;
        return Format("MuteUntilFormat", Date(mute.ExpiresAt), left.TotalHours >= 36
            ? Format("MuteLeftDaysFormat", Math.Round(left.TotalDays)) : Format("MuteLeftHoursFormat", Math.Ceiling(left.TotalHours)));
    }

    private static string Date(DateTimeOffset at) => at.LocalDateTime.ToString("g", CultureInfo.CurrentCulture);
    private static string Text(string key) => LocalizationManager.Text(key);
    private static string Format(string key, params object[] values) => string.Format(CultureInfo.CurrentCulture, Text(key), values);

    private static TextBlock Body(string text, double top) => new() { Text = text, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, top, 0, 0) };

    private static TextBlock Note(string text, double top, bool live = false)
    {
        var block = new TextBlock { Text = text, FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, top, 0, 0) };
        block.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
        if (live) System.Windows.Automation.AutomationProperties.SetLiveSetting(block, System.Windows.Automation.AutomationLiveSetting.Polite);
        return block;
    }
}
