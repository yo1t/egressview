namespace EgressView.Agent.Core;

public enum NotificationDecision
{
    Deliver,
    Disabled,
    CategoryDisabled,
    Cooldown,
    DailyLimit,
}

public static class NotificationPolicy
{
    /// Kinds the daily limit neither stops nor counts. Monitoring-state alerts
    /// say the Agent itself is in trouble. A new version is told once per
    /// version, so it cannot flood; on a day of several releases the limit
    /// used to swallow it (0.1.186 and 0.1.187 on 2026-11-28).
    public static bool OutsideDailyLimit(string kind) => kind is "Monitoring" or "Update";

    public static NotificationDecision Evaluate(
        bool enabled,
        bool categoryEnabled,
        bool outsideDailyLimit,
        int dailyLimit,
        int deliveredToday,
        DateTimeOffset? lastDeliveredAt,
        DateTimeOffset now,
        bool bypassLimits = false)
    {
        if (!enabled) return NotificationDecision.Disabled;
        if (!categoryEnabled) return NotificationDecision.CategoryDisabled;
        if (bypassLimits) return NotificationDecision.Deliver;
        if (lastDeliveredAt is { } last && now - last < TimeSpan.FromHours(1)) return NotificationDecision.Cooldown;
        if (!outsideDailyLimit && dailyLimit > 0 && deliveredToday >= dailyLimit) return NotificationDecision.DailyLimit;
        return NotificationDecision.Deliver;
    }
}
