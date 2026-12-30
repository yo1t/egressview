using System.Text.Json;
using System.IO;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// <param name="Repeats">
/// How many identical suppressed attempts this row stands for. One for
/// everything shown, and for the first of a run. Entries written before this
/// existed deserialize as zero, which reads the same as one and is not worth a
/// migration.
/// </param>
/// <param name="Anomaly">
/// What an outbound-anomaly notice was about, beyond what fits in it: the
/// usual level and who sent the most (P3-180). The notice itself can appear on
/// the lock screen and names nobody; this history is inside the Agent, so it
/// keeps them. Absent in entries written before 0.1.140 and for other kinds.
/// </param>
/// <param name="Threats">
/// The matches a threat notice was about, newest first, at most ten; the
/// notice itself says only how many. <paramref name="MoreThreats"/> counts the
/// rest, so a list cut short says so.
/// </param>
/// <param name="Decoys">
/// The devices a decoy-port notice was about; the notice names none.
/// </param>
/// <param name="Internet">
/// The hour a notice about requests from the internet was sent in: counts and
/// ports, no address.
/// </param>
internal sealed record NotificationHistoryEntry(DateTimeOffset Date, string Kind, string Title, string Body, bool Delivered, string Outcome = "shown", int Repeats = 1,
    OutboundAnomalyRecord? Anomaly = null, IReadOnlyList<ThreatFinding>? Threats = null, int MoreThreats = 0,
    IReadOnlyList<DecoyAttempt>? Decoys = null, InternetArrivals? Internet = null);

internal sealed class LocalNotificationService
{
    private readonly string path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "EgressView", "Agent", "notification-history.json");
    private readonly string deliveryStatePath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "EgressView", "Agent", "delivery-notification-state.json");
    private readonly List<NotificationHistoryEntry> history;
    private readonly Dictionary<string, DateTimeOffset> cooldowns = [];
    private readonly DeliveryNotificationTracker deliveryNotifications;

    /// What the person asked not to be told about for a time.
    internal NotificationMutes Mutes { get; }

    /// Keeps them the same on the Hub, when the person has that turned on.
    internal NotificationMuteSync MuteSync { get; }

    /// The mutes that decide about this kind, or null while its notices are
    /// switched off: then the setting holds them back, not the mute.
    internal NotificationMutes? MutesFor(string kind) =>
        AgentSettings.NotificationsEnabled && AgentSettings.NotificationCategoryEnabled(kind) ? Mutes : null;

    internal LocalNotificationService()
    {
        Mutes = new(Path.GetDirectoryName(path)!);
        MuteSync = new(Mutes, Path.GetDirectoryName(path)!);
        Mutes.Sharing = MuteSync;
        try { history = JsonSerializer.Deserialize<List<NotificationHistoryEntry>>(File.ReadAllText(path)) ?? []; }
        catch { history = []; }
        try
        {
            var restored = JsonSerializer.Deserialize<DeliveryNotificationState>(File.ReadAllText(deliveryStatePath));
            deliveryNotifications = new(restored);
        }
        catch { deliveryNotifications = new(); }
    }

    internal IReadOnlyList<NotificationHistoryEntry> History => history;
    internal int SentToday => history.Count(item => item.Date.LocalDateTime.Date == DateTime.Today && item.Delivered);
    /// What the daily limit counts: today's delivered notifications, without
    /// the kinds it does not apply to.
    private int CountedToday => history.Count(item => item.Date.LocalDateTime.Date == DateTime.Today && item.Delivered
        && !NotificationPolicy.OutsideDailyLimit(item.Kind));
    internal int AttemptsToday => history.Count(item => item.Date.LocalDateTime.Date == DateTime.Today);
    /// Held back by the daily limit only, as its label says: a cooldown or a
    /// switched-off category is not the limit.
    internal int SuppressedToday => history.Count(item => item.Date.LocalDateTime.Date == DateTime.Today && item.Outcome == "suppressed-daily-limit");

    internal bool Notify(string kind, string key, string title, string body, Action<string, string> show, bool bypassLimits = false,
        OutboundAnomalyRecord? anomaly = null, IReadOnlyList<ThreatFinding>? threats = null, int moreThreats = 0,
        IReadOnlyList<DecoyAttempt>? decoys = null, InternetArrivals? internet = null)
    {
        var now = DateTimeOffset.Now;
        var decision = NotificationPolicy.Evaluate(
            AgentSettings.NotificationsEnabled,
            AgentSettings.NotificationCategoryEnabled(kind),
            NotificationPolicy.OutsideDailyLimit(kind),
            AgentSettings.NotificationDailyLimit,
            CountedToday,
            cooldowns.TryGetValue(key, out var last) ? last : null,
            now,
            bypassLimits);
        if (decision != NotificationDecision.Deliver)
        {
            Add(new NotificationHistoryEntry(now, kind, title, Redact(body), false, $"suppressed-{DecisionName(decision)}", Anomaly: anomaly, Threats: threats, MoreThreats: moreThreats, Decoys: decoys, Internet: internet));
            return false;
        }
        cooldowns[key] = now;
        var delivered = true;
        try { show(title, body); }
        catch { delivered = false; }
        Add(new NotificationHistoryEntry(now, kind, title, Redact(body), delivered, delivered ? "shown" : "delivery-failed", Anomaly: anomaly, Threats: threats, MoreThreats: moreThreats, Decoys: decoys, Internet: internet));
        return delivered;
    }

    /// Records a notice a mute held back. Never folded into the one before: it
    /// says which match it was, and each comes once a day at most.
    internal void RecordMuted(string kind, string title, string body, OutboundAnomalyRecord? anomaly = null,
        IReadOnlyList<ThreatFinding>? threats = null, int moreThreats = 0, IReadOnlyList<DecoyAttempt>? decoys = null) =>
        Insert(new NotificationHistoryEntry(DateTimeOffset.Now, kind, title, Redact(body), false, "suppressed-muted",
            Anomaly: anomaly, Threats: threats, MoreThreats: moreThreats, Decoys: decoys));

    internal void ObserveHubDelivery(DeliveryNotificationSample sample, Action<string, string> show)
    {
        var action = deliveryNotifications.Evaluate(sample);
        if (action == DeliveryNotificationAction.None)
        {
            SaveDeliveryState();
            return;
        }
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        var delivered = action == DeliveryNotificationAction.Outage
            ? Notify("HubDelivery", "hub-delivery-outage", "EgressView Agent",
                DeliveryOutageText.Body(sample.State, sample.StatusCode, sample.Network, sample.Pending, ja), show)
            : Notify("Recovery", "hub-delivery-recovery", "EgressView Agent",
                ja ? "Hubへの送信が復旧し、ACKを確認しました。" : "Hub delivery recovered and an acknowledgement was confirmed.", show);
        deliveryNotifications.RecordAttempt(action, sample, delivered);
        SaveDeliveryState();
    }

    private void Add(NotificationHistoryEntry item)
    {
        // A run of identical suppressed attempts is one fact with a count, not
        // one row per refresh. Folding it here is what stops the agent's own
        // five-second re-evaluation from evicting the notifications a reader
        // came to the list to find.
        var newest = history.Count > 0 ? history[0] : null;
        if (newest is not null && NotificationHistoryPolicy.RepeatsNewest(
                item.Kind, item.Body, item.Outcome, newest.Kind, newest.Body, newest.Outcome))
        {
            history[0] = newest with { Date = item.Date, Repeats = Math.Max(1, newest.Repeats) + 1 };
            Save();
            return;
        }
        Insert(item);
    }

    private void Insert(NotificationHistoryEntry item)
    {
        history.Insert(0, item);
        if (history.Count > NotificationHistoryPolicy.Capacity)
            history.RemoveRange(NotificationHistoryPolicy.Capacity, history.Count - NotificationHistoryPolicy.Capacity);
        Save();
    }

    private static string Redact(string body) => NotificationRedaction.Apply(body);

    private static string DecisionName(NotificationDecision decision) => decision switch
    {
        NotificationDecision.Disabled => "disabled",
        NotificationDecision.CategoryDisabled => "category",
        NotificationDecision.Cooldown => "cooldown",
        NotificationDecision.DailyLimit => "daily-limit",
        _ => "unknown",
    };

    internal void Clear() { history.Clear(); Save(); Mutes.ForgetEnded(DateTimeOffset.Now); }

    private void Save()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, JsonSerializer.Serialize(history));
        }
        catch { /* History is useful but must never interfere with monitoring. */ }
    }

    private void SaveDeliveryState()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(deliveryStatePath)!);
            File.WriteAllText(deliveryStatePath, JsonSerializer.Serialize(deliveryNotifications.State));
        }
        catch { /* Notification state must never interfere with monitoring. */ }
    }
}
