using EgressView.Agent.Core;
using Microsoft.Win32;

namespace EgressView.Agent.Ui;

internal enum AgentLanguage { System, English, Japanese }

internal static class AgentSettings
{
    private const string KeyPath = @"Software\EgressView\Agent";

    internal static AgentLanguage Language
    {
        get => Enum.TryParse<AgentLanguage>(Read("Language"), out var value) ? value : AgentLanguage.System;
        set => Write("Language", value.ToString());
    }

    internal static bool NotificationsEnabled
    {
        get => Read("NotificationsEnabled") is not "0";
        set => Write("NotificationsEnabled", value ? "1" : "0");
    }

    internal static int NotificationDailyLimit
    {
        get => int.TryParse(Read("NotificationDailyLimit"), out var value) && value is 0 or 5 or 12 or 25 ? value : 12;
        set => Write("NotificationDailyLimit", value.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    internal static bool NotificationCategoryEnabled(string kind) => kind switch
    {
        // A device trying a decoy port is a threat notice by another name,
        // and follows the same switch.
        "Threat" or "DecoyPort" or "InternetArrivals" => ReadBool("NotifyThreat", true),
        "Monitoring" => ReadBool("NotifyMonitoring", true),
        "HubDelivery" => ReadBool("NotifyHubDelivery", false),
        "ThreatIntel" => ReadBool("NotifyThreatIntel", true),
        "Recovery" => ReadBool("NotifyRecovery", true),
        "OutboundAnomaly" => ReadBool("NotifyOutboundAnomaly", true),
        "Update" => ReadBool("NotifyUpdate", true),
        _ => true,
    };

    /// The newest anomaly window already announced, so a finding is mentioned
    /// once rather than at every poll and again after every restart.
    internal static DateTimeOffset LastAnnouncedAnomalyAt
    {
        get => DateTimeOffset.TryParse(Read("LastAnnouncedAnomalyAt"), out var value) ? value : DateTimeOffset.MinValue;
        set => Write("LastAnnouncedAnomalyAt", value.ToString("O", System.Globalization.CultureInfo.InvariantCulture));
    }

    /// Which devices a decoy-port notice was already shown for
    /// (DecoyNoticePlanner.State), so a restart does not repeat it.
    internal static string? DecoyNotices { get => Read("DecoyNotices"); set => Write("DecoyNotices", value ?? ""); }

    /// The networks a notice about requests from the internet was shown on
    /// (InternetArrivalNotices.State).
    internal static string? InternetNotices { get => Read("InternetNotices"); set => Write("InternetNotices", value ?? ""); }

    /// Which decoy-port attempts the person has looked at
    /// (DecoySeenAttempts.State).
    internal static string? DecoySeen { get => Read("DecoySeen"); set => Write("DecoySeen", value ?? ""); }

    /// The chart above the connection log: folded away, and what it measures.
    internal static bool AppTrafficCollapsed
    {
        get => ReadBool("AppTrafficCollapsed", false);
        set { if (value != AppTrafficCollapsed) Write("AppTrafficCollapsed", value ? "1" : "0"); }
    }

    internal static bool AppTrafficByTransfers
    {
        get => ReadBool("AppTrafficByTransfers", false);
        set { if (value != AppTrafficByTransfers) Write("AppTrafficByTransfers", value ? "1" : "0"); }
    }

    internal static void SetNotificationCategory(string kind, bool enabled) =>
        Write(kind switch { "Threat" => "NotifyThreat", "Monitoring" => "NotifyMonitoring", "HubDelivery" => "NotifyHubDelivery", "ThreatIntel" => "NotifyThreatIntel", "Recovery" => "NotifyRecovery", "OutboundAnomaly" => "NotifyOutboundAnomaly", "Update" => "NotifyUpdate", _ => throw new ArgumentOutOfRangeException(nameof(kind)) }, enabled ? "1" : "0");

    /// Fifteen unless someone chose otherwise (P3-221): the globe turned by
    /// the graphics card costs less at fifteen than the drawn one did at five,
    /// which was the default until then. A rate is only ever written when it is
    /// chosen or read from a settings file, so a five here is somebody's five.
    internal static int GlobeFrameRate
    {
        get => int.TryParse(Read("GlobeFrameRate"), out var value) && value is 3 or 5 or 15 ? value : 15;
        set => Write("GlobeFrameRate", value.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    /// The country the globe draws from; empty to follow Windows (P3-178).
    /// Kept on this PC only: not in the exported settings file, not sent to
    /// a Hub -- the same as the Mac.
    internal static string HomeCountry
    {
        get => Read("HomeCountry") is { Length: 2 } value && value.All(char.IsAsciiLetter) ? value.ToUpperInvariant() : string.Empty;
        set => Write("HomeCountry", value is { Length: 2 } ? value.ToUpperInvariant() : string.Empty);
    }

    internal static string GlobeSpinSpeed
    {
        get => Read("GlobeSpinSpeed") is { } value && value is "slow" or "fast" ? value : "normal";
        set { if (value is "slow" or "normal" or "fast") Write("GlobeSpinSpeed", value); }
    }

    internal static string AiProvider
    {
        get => Read("AiProvider") is "OpenAI" or "Anthropic" or "Bedrock" ? Read("AiProvider")! : "Ollama";
        set { if (value is "Ollama" or "OpenAI" or "Anthropic" or "Bedrock") Write("AiProvider", value); }
    }

    // Amazon Bedrock: where to sign in and what to use. None of these is a
    // secret; the sign-in itself is kept encrypted elsewhere (AwsSignInFile).
    internal static string BedrockStartUrl { get => Read("BedrockStartUrl") ?? ""; set => Write("BedrockStartUrl", value); }
    internal static string BedrockSsoRegion { get => Read("BedrockSsoRegion") ?? ""; set => Write("BedrockSsoRegion", value); }
    internal static string BedrockAccountId { get => Read("BedrockAccountId") ?? ""; set => Write("BedrockAccountId", value); }
    internal static string BedrockRoleName { get => Read("BedrockRoleName") ?? ""; set => Write("BedrockRoleName", value); }
    internal static BedrockFirstUse BedrockFirstUse { get => BedrockFirstUse.Parse(Read("BedrockFirstAnswers")); set => Write("BedrockFirstAnswers", value.ToString()); }
    internal static string BedrockRegion { get => Read("BedrockRegion") ?? ""; set => Write("BedrockRegion", value); }

    internal static string AiModel(string provider) => Read($"AiModel{provider}") ?? "";
    internal static void SetAiModel(string provider, string value) => Write($"AiModel{provider}", value.Length <= 200 ? value : value[..200]);

    internal static string OllamaEndpoint
    {
        get => Read("OllamaEndpoint") ?? "http://127.0.0.1:11434";
        set => Write("OllamaEndpoint", value);
    }

    internal static bool AiEnabled(string provider) => ReadBool($"AiEnabled{provider}", false);
    internal static void SetAiEnabled(string provider, bool value) => Write($"AiEnabled{provider}", value ? "1" : "0");
    internal static bool AiCloudConsent(string provider) => ReadBool($"AiCloudConsent{provider}", false);
    internal static void SetAiCloudConsent(string provider, bool value) => Write($"AiCloudConsent{provider}", value ? "1" : "0");

    internal static string SettingsSection
    {
        get => Read("SettingsSection") is { } value && value is "general" or "notifications" or "enrichment" or "ai" or "history" or "diagnostics" or "updates" or "hub" or "uninstall" or "about" ? value : "general";
        set { if (value is "general" or "notifications" or "enrichment" or "ai" or "history" or "diagnostics" or "updates" or "hub" or "uninstall" or "about") Write("SettingsSection", value); }
    }

    internal static bool AutomaticUpdateChecks
    {
        get => ReadBool("AutomaticUpdateChecks", true);
        set => Write("AutomaticUpdateChecks", value ? "1" : "0");
    }

    internal static int PeriodMinutes
    {
        get => int.TryParse(Read("PeriodMinutes"), out var value) && value is 60 or 360 or 1440 or 10080 or 43200 ? value : 10080;
        set { if (value is 60 or 360 or 1440 or 10080 or 43200) Write("PeriodMinutes", value.ToString(System.Globalization.CultureInfo.InvariantCulture)); }
    }

    internal static string Metric
    {
        get => Read("Metric") is "bytes" ? "bytes" : "connections";
        set { if (value is "connections" or "bytes") Write("Metric", value); }
    }

    internal static string DestinationUnit
    {
        get => Read("DestinationUnit") is "ip" ? "ip" : "name";
        set { if (value is "name" or "ip") Write("DestinationUnit", value); }
    }

    internal static string GlobeView
    {
        get => Read("GlobeView") is "countries" ? "countries" : "globe";
        set { if (value is "globe" or "countries") Write("GlobeView", value); }
    }

    internal static DateTimeOffset? LastUpdateCheck
    {
        get => DateTimeOffset.TryParse(Read("LastUpdateCheck"), System.Globalization.CultureInfo.InvariantCulture,
            System.Globalization.DateTimeStyles.RoundtripKind, out var value) ? value : null;
        set => Write("LastUpdateCheck", value?.ToString("O", System.Globalization.CultureInfo.InvariantCulture) ?? "");
    }

    /// The newest version the daily check has seen, kept so the window can
    /// say so after a restart without waiting up to a day for the next check.
    internal static string? AvailableUpdateVersion
    {
        get => Read("AvailableUpdateVersion") is { Length: > 0 } value ? value : null;
        set => Write("AvailableUpdateVersion", value ?? "");
    }

    /// The version a Windows notification has already been sent about.
    internal static string? NotifiedUpdateVersion
    {
        get => Read("NotifiedUpdateVersion") is { Length: > 0 } value ? value : null;
        set => Write("NotifiedUpdateVersion", value ?? "");
    }

    /// The version whose notice the person closed.
    internal static string? DismissedUpdateVersion
    {
        get => Read("DismissedUpdateVersion") is { Length: > 0 } value ? value : null;
        set => Write("DismissedUpdateVersion", value ?? "");
    }

    internal static double WindowWidth
    {
        get => ReadDimension("WindowWidth", 1440, 1020, 7680);
        set => Write("WindowWidth", value.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    internal static double WindowHeight
    {
        get => ReadDimension("WindowHeight", 900, 700, 4320);
        set => Write("WindowHeight", value.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    private static double ReadDimension(string name, double fallback, double minimum, double maximum) =>
        double.TryParse(Read(name), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var value)
            && value >= minimum && value <= maximum ? value : fallback;

    /// Stands in for the registry while render-check drives the window, so a
    /// check never reads or changes this user's own settings.
    internal static Dictionary<string, string>? Substitute { get; set; }

    private static string? Read(string name)
    {
        if (Substitute is { } substitute) return substitute.GetValueOrDefault(name);
        try { return Registry.CurrentUser.OpenSubKey(KeyPath)?.GetValue(name)?.ToString(); }
        catch { return null; }
    }

    private static bool ReadBool(string name, bool fallback) => Read(name) is { } value ? value != "0" : fallback;

    private static void Write(string name, string value)
    {
        if (Substitute is { } substitute) { substitute[name] = value; return; }
        try { Registry.CurrentUser.CreateSubKey(KeyPath).SetValue(name, value); }
        catch { /* A locked-down profile must not stop monitoring or the UI. */ }
    }
}
