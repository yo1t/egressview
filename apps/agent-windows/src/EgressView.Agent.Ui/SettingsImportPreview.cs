using System.Globalization;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// What an imported settings file is about to change, in the words the window
/// uses for the same choices, so it can be judged before it is applied.
internal static class SettingsImportPreview
{
    internal static string Text(AgentSettingsFile value) =>
        string.Join("\r\n", AgentSettingsFile.PresentFields(value).Select(field => "• " + Line(value, field)));

    private static string Line(AgentSettingsFile value, string field)
    {
        var (name, choice) = field switch
        {
            nameof(AgentSettingsFile.Language) => (Word("Language"), value.Language switch { "english" => "English", "japanese" => "日本語", _ => Word("SystemDefault") }),
            nameof(AgentSettingsFile.NotificationsEnabled) => (Word("SettingsPreviewNotifications"), Switch(value.NotificationsEnabled)),
            nameof(AgentSettingsFile.NotifyThreat) => (Notice("ThreatAlerts"), Switch(value.NotifyThreat)),
            nameof(AgentSettingsFile.NotifyMonitoring) => (Notice("MonitoringAlerts"), Switch(value.NotifyMonitoring)),
            nameof(AgentSettingsFile.NotifyHubDelivery) => (Notice("HubDeliveryAlerts"), Switch(value.NotifyHubDelivery)),
            nameof(AgentSettingsFile.NotifyThreatIntel) => (Notice("ThreatIntelAlerts"), Switch(value.NotifyThreatIntel)),
            nameof(AgentSettingsFile.NotifyRecovery) => (Notice("RecoveryAlerts"), Switch(value.NotifyRecovery)),
            nameof(AgentSettingsFile.NotificationDailyLimit) => (Word("SettingsPreviewDailyLimit"), value.NotificationDailyLimit is 0 ? Word("Unlimited") : Number(value.NotificationDailyLimit)),
            nameof(AgentSettingsFile.GlobeFrameRate) => (Word("GlobeFrameRate"), Word(value.GlobeFrameRate switch { 3 => "EnergySaver", 5 => "ReducedMotion", _ => "Smooth" })),
            nameof(AgentSettingsFile.PeriodMinutes) => (Word("Period"), Word(value.PeriodMinutes switch { 60 => "LastHour", 360 => "Last6Hours", 1440 => "Last24Hours", 10080 => "Last7Days", _ => "Last30Days" })),
            nameof(AgentSettingsFile.Metric) => (Word("Measure"), Word(value.Metric == "bytes" ? "DataVolume" : "Connections")),
            nameof(AgentSettingsFile.DestinationUnit) => (Word("DestinationsBy"), Word(value.DestinationUnit == "ip" ? "IpAddress" : "Name")),
            nameof(AgentSettingsFile.GlobeView) => (Word("SettingsPreviewGlobeView"), Word(value.GlobeView == "countries" ? "DestinationCountries" : "Globe")),
            nameof(AgentSettingsFile.RetentionDays) => (Word("KeepHistory"), value.RetentionDays switch { 1 => Word("KeepOneDay"), 7 => Word("KeepSevenDays"), 30 => Word("KeepThirtyDays"), 90 => Word("KeepNinetyDays"), _ => Number(value.RetentionDays) }),
            nameof(AgentSettingsFile.AutomaticUpdateChecks) => (Word("SettingsPreviewUpdateChecks"), Switch(value.AutomaticUpdateChecks)),
            nameof(AgentSettingsFile.GlobeSpinSpeed) => (Word("SettingsPreviewSpinSpeed"), Word(value.GlobeSpinSpeed switch { "slow" => "Slow", "fast" => "Fast", _ => "Normal" })),
            // A setting added to the file and not here is still shown.
            _ => (field, Convert.ToString(typeof(AgentSettingsFile).GetProperty(field)?.GetValue(value), CultureInfo.CurrentCulture) ?? ""),
        };
        return $"{name}: {choice}";
    }

    private static string Word(string key) => LocalizationManager.Text(key);
    private static string Switch(bool? on) => Word(on == true ? "SettingsPreviewOn" : "SettingsPreviewOff");
    private static string Notice(string key) => string.Format(CultureInfo.CurrentCulture, Word("SettingsPreviewNoticeFormat"), Word(key));
    private static string Number(int? value) => value?.ToString("N0", CultureInfo.CurrentCulture) ?? "";
}
