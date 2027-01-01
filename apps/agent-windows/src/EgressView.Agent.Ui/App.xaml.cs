using System.Globalization;
using System.IO;
using System.Threading;
using System.Text.Json;
using System.Windows;
using System.Windows.Threading;
using EgressView.Agent.Core;
using Forms = System.Windows.Forms;

namespace EgressView.Agent.Ui;

internal sealed record DiagnosticsSaveResult(string Path, bool ServiceReportIncluded);

public partial class App : System.Windows.Application
{
    private const string InstanceName = @"Local\EgressView.Agent.Ui";
    private const string ActivationName = @"Local\EgressView.Agent.Ui.Show";
    private const string ExitName = @"Local\EgressView.Agent.Ui.Exit";
    private Mutex? instanceMutex;
    private EventWaitHandle? activationEvent;
    private RegisteredWaitHandle? activationRegistration;
    private EventWaitHandle? exitEvent;
    private RegisteredWaitHandle? exitRegistration;
    private Forms.NotifyIcon? trayIcon;
    private Forms.ToolStripMenuItem? trayStatus;
    private Forms.ToolStripMenuItem? monitoringToggle;
    private Forms.ToolStripMenuItem? decoyItem;
    private Forms.ToolStripMenuItem? openItem;
    private Forms.ToolStripMenuItem? settingsItem;
    private Forms.ToolStripMenuItem? diagnosticsItem;
    private Forms.ToolStripMenuItem? aboutItem;
    private Forms.ToolStripMenuItem? checkUpdatesItem;
    private Forms.ToolStripMenuItem? installUpdateItem;
    private Forms.ToolStripMenuItem? exitItem;
    private readonly DispatcherTimer trayRefresh = new() { Interval = TimeSpan.FromSeconds(15) };
    internal MonitoringStatusTracker MonitoringStatus { get; } = new();
    internal LocalNotificationService Notifications { get; } = new();
    private readonly ThreatNotificationPlanner threatNotices = new();
    /// From when the next scan looks for new matches. Starts now, so opening
    /// the Agent does not announce the week before it.
    private DateTimeOffset threatScanFrom = DateTimeOffset.UtcNow;
    private DateTimeOffset nextThreatScanAt = DateTimeOffset.UtcNow + ThreatScanInterval;
    private static readonly TimeSpan ThreatScanInterval = TimeSpan.FromMinutes(1);
    private bool hubDeliveryHealthy;
    private bool hubAcceptsDecoyReports;
    private readonly DecoyNoticePlanner decoyNotices = new(AgentSettings.DecoyNotices);
    private IReadOnlyList<DecoyAttempt> decoyAttempts = [];
    private DateTimeOffset nextDecoyNoticeAt = DateTimeOffset.MinValue;
    private readonly InternetArrivalNotices internetNotices = new(AgentSettings.InternetNotices);
    private InternetStatus? internetStatus;
    private DateTimeOffset nextInternetNoticeAt = DateTimeOffset.MinValue;
    internal AgentUpdateController Updates { get; } = new();

    internal bool IsExiting { get; private set; }

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        // Whether this process is the window at all comes first. A second
        // launch -- opening the window from the Start menu while it sits in
        // the tray, or a script's --exit-ui asking it to close -- only
        // signals the first one and goes. It used to report its own run before
        // finding that out, which settled the real window's run as a crash and
        // then, on its way out, closed the run the real window was relying on:
        // 34 of 49 window runs on one machine read "unexpected", one for nearly
        // every update.
        activationEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ActivationName);
        exitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ExitName);
        instanceMutex = new Mutex(true, InstanceName, out var firstInstance);
        if (!firstInstance)
        {
            if (e.Args.Contains("--exit-ui", StringComparer.Ordinal)) exitEvent.Set();
            else activationEvent.Set();
            Shutdown();
            return;
        }

        if (e.Args.Contains("--exit-ui", StringComparer.Ordinal))
        {
            Shutdown();
            return;
        }

        // Before anything else that can throw. A window that dies reports
        // nothing, so what makes the crash visible is that this run was opened
        // and the next start finds it still open.
        runOpened = true;
        ReportRun("begin", previousExit: TakeExitNote());
        DispatcherUnhandledException += (_, args) => ReportRun("fault", args.Exception.GetType().FullName);
        SessionEnding += (_, args) =>
        {
            // The installer's Restart Manager closes the window with the same
            // message Windows sends at sign-out. Only Windows itself going
            // down is a session ending; an update closing the window is an
            // orderly exit, and keeps its note.
            if (args.Cancel || GetSystemMetrics(ShuttingDownMetric) == 0) return;
            sessionEnding = true;
            ReportRun("session-end");
        };
        AppDomain.CurrentDomain.UnhandledException += (_, args) =>
            ReportRun("fault", (args.ExceptionObject as Exception)?.GetType().FullName);
        ThemeManager.ApplySystemTheme(Resources);
        Microsoft.Win32.SystemEvents.UserPreferenceChanged += SystemThemeChanged;
        LocalizationManager.Apply(Resources);
        // Off the startup path: registering the sign-in task runs schtasks,
        // and the window should not wait on it to appear.
        _ = Task.Run(AgentStartupRegistration.InitializeDefault);

        var window = new MainWindow();
        MainWindow = window;
        var restart = new WindowsApplicationRestart(window);
        SessionEnding += (_, args) => { if (!args.Cancel) restart.Closing(); };
        CreateTrayIcon();
        Notifications.Mutes.ToldByHub = subject => HubTells(subject.Kind);
        Notifications.Mutes.Changed += () =>
        {
            Notifications.MuteSync.Noticed(DateTimeOffset.Now);
            _ = ShareMutesAsync(true);
        };
        trayRefresh.Tick += async (_, _) =>
        {
            await RefreshTrayStateAsync();
            await RefreshDeliveryNotificationAsync();
            // After the delivery state: who says it, the Hub or this PC,
            // depends on that.
            AnnounceDecoyAttempts();
            AnnounceInternetArrivals();
            if (DateTimeOffset.UtcNow >= nextThreatScanAt) await ScanForNewThreatsAsync();
            // "Once a day" has to hold while the UI stays running for days:
            // checking only at startup left a PC that is never restarted
            // without news of a new version. This only compares a time until
            // a check is due, and a check already running is not started twice.
            _ = Updates.RunIfDueAsync();
        };
        trayRefresh.Start();
        activationRegistration = ThreadPool.RegisterWaitForSingleObject(
            activationEvent,
            (_, _) => Dispatcher.BeginInvoke(ShowMainWindow),
            null,
            Timeout.Infinite,
            false);
        exitRegistration = ThreadPool.RegisterWaitForSingleObject(
            exitEvent,
            (_, _) => Dispatcher.BeginInvoke(ExitUi),
            null,
            Timeout.Infinite,
            false);
        if (!e.Args.Contains(WindowsApplicationRestart.InTray, StringComparer.Ordinal)) window.Show();
        _ = RefreshTrayStateAsync();
        Updates.StateChanged += UpdateStateChanged;
        _ = Updates.RunIfDueAsync();
    }

    /// The Agent's own mark, in the four states the tray distinguishes.
    ///
    /// These were Windows' stock symbols -- an information "i" for monitoring,
    /// a red cross for a problem -- which say nothing about which application
    /// they belong to. A tray with a dozen icons in it is exactly where that
    /// matters.
    ///
    /// The shapes are the Mac's menu bar shapes: a filled dot, a hollow ring, a
    /// ring around a dot. macOS paints its menu bar images one colour, so the
    /// Mac had to work in shape alone; Windows does not, so these carry colour
    /// as well. Shape is what makes them the same product.
    ///
    /// Held rather than reloaded: the tray asks for one on every status change.
    private readonly Dictionary<string, System.Drawing.Icon> trayIcons = new(StringComparer.Ordinal);

    private System.Drawing.Icon TrayIcon(string name)
    {
        if (trayIcons.TryGetValue(name, out var held)) return held;
        System.Drawing.Icon icon;
        try
        {
            var stream = GetResourceStream(new Uri($"Assets/{name}.ico", UriKind.Relative))?.Stream;
            // A missing asset must not take the tray with it: no icon at all is
            // worse than a stock one.
            icon = stream is null ? System.Drawing.SystemIcons.Application : new System.Drawing.Icon(stream, 16, 16);
        }
        catch (Exception) { icon = System.Drawing.SystemIcons.Application; }
        trayIcons[name] = icon;
        return icon;
    }

    /// The same icon with a yellow dot, while an attempt on a decoy port waits
    /// to be looked at. It does not move: the taskbar is always in sight.
    private System.Drawing.Icon TrayIcon(string name, bool marked)
    {
        if (!marked) return TrayIcon(name);
        var key = name + "+attempt";
        if (trayIcons.TryGetValue(key, out var held)) return held;
        try { trayIcons[key] = MarkedIcon(TrayIcon(name)); }
        catch (Exception) { trayIcons[key] = TrayIcon(name); }
        return trayIcons[key];
    }

    internal static System.Drawing.Icon MarkedIcon(System.Drawing.Icon icon)
    {
        using var bitmap = icon.ToBitmap();
        using (var graphics = System.Drawing.Graphics.FromImage(bitmap))
        {
            graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            // Beside the foot of the E. The dot at the top right is what tells
            // the monitoring states apart, and must stay in sight.
            var unit = bitmap.Width / 512f;
            var corner = new System.Drawing.RectangleF((386 - 88) * unit, (386 - 88) * unit, 176 * unit, 176 * unit);
            using var fill = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(0xFF, 0xCC, 0x00));
            // A dark rim, so it can be told from a light taskbar.
            using var rim = new System.Drawing.Pen(System.Drawing.Color.FromArgb(0x33, 0x2A, 0x00));
            graphics.FillEllipse(fill, corner);
            graphics.DrawEllipse(rim, corner);
        }
        // Held for as long as the tray is, like the others.
        return System.Drawing.Icon.FromHandle(bitmap.GetHicon());
    }

    private void CreateTrayIcon()
    {
        var menu = new Forms.ContextMenuStrip();
        trayStatus = new Forms.ToolStripMenuItem { Enabled = false };
        menu.Items.Add(trayStatus);
        decoyItem = new Forms.ToolStripMenuItem("", null, (_, _) => Dispatcher.Invoke(() => ShowMainWindow())) { Visible = false };
        menu.Items.Add(decoyItem);
        menu.Items.Add(new Forms.ToolStripSeparator());
        openItem = new Forms.ToolStripMenuItem("", null, (_, _) => Dispatcher.Invoke(() => ShowMainWindow()));
        settingsItem = new Forms.ToolStripMenuItem("", null, (_, _) => Dispatcher.Invoke(() => ShowMainWindow(5)));
        diagnosticsItem = new Forms.ToolStripMenuItem("", null, async (_, _) => await Dispatcher.InvokeAsync(SaveDiagnosticsAsync));
        aboutItem = new Forms.ToolStripMenuItem("", null, (_, _) => Dispatcher.Invoke(ShowAbout));
        checkUpdatesItem = new Forms.ToolStripMenuItem("", null, async (_, _) => await Dispatcher.InvokeAsync(CheckForUpdatesAsync));
        installUpdateItem = new Forms.ToolStripMenuItem("", null, async (_, _) => await Dispatcher.InvokeAsync(InstallUpdateAsync));
        menu.Items.Add(openItem);
        menu.Items.Add(settingsItem);
        menu.Items.Add(diagnosticsItem);
        menu.Items.Add(checkUpdatesItem);
        menu.Items.Add(installUpdateItem);
        menu.Items.Add(aboutItem);
        menu.Items.Add(new Forms.ToolStripSeparator());
        monitoringToggle = new Forms.ToolStripMenuItem();
        monitoringToggle.Click += async (_, _) => await Dispatcher.InvokeAsync(ToggleMonitoringAsync);
        menu.Items.Add(monitoringToggle);
        menu.Items.Add(new Forms.ToolStripSeparator());
        exitItem = new Forms.ToolStripMenuItem("", null, (_, _) => Dispatcher.Invoke(ExitUi));
        menu.Items.Add(exitItem);
        trayIcon = new Forms.NotifyIcon
        {
            Icon = TrayIcon("tray-stopped"),
            Text = "EgressView Agent — monitoring continues",
            ContextMenuStrip = menu,
            Visible = true,
        };
        trayIcon.DoubleClick += (_, _) => Dispatcher.Invoke(ShowMainWindow);
        // Every notification says "open the Agent", so pressing one does. An
        // anomaly's opens at its breakdown.
        trayIcon.BalloonTipClicked += (_, _) => Dispatcher.Invoke(() =>
        {
            if (balloonIsAnomaly && MainWindow is MainWindow window) window.ShowNewestAnomalyNotice();
            ShowMainWindow();
        });
        RefreshTrayText();
    }

    /// Whether the notice last shown was about an anomaly. The tray icon says
    /// only that a notice was pressed, not which.
    private bool balloonIsAnomaly;

    internal void ShowNotification(string title, string body) => ShowBalloon(title, body, false);

    internal void ShowAnomalyNotification(string title, string body) => ShowBalloon(title, body, true);

    private void ShowBalloon(string title, string body, bool anomaly)
    {
        balloonIsAnomaly = anomaly;
        trayIcon?.ShowBalloonTip(5_000, title, body, Forms.ToolTipIcon.Info);
    }

    private void ShowMainWindow() => ShowMainWindow(null);

    private void ShowMainWindow(int? tabIndex)
    {
        if (MainWindow is null) return;
        if (tabIndex is not null && MainWindow is MainWindow window) window.SelectTab(tabIndex.Value);
        MainWindow.Show();
        if (MainWindow.WindowState == WindowState.Minimized) MainWindow.WindowState = WindowState.Normal;
        MainWindow.Activate();
    }

    internal void UpdateTrayState(bool enabled, bool healthy, string? issueCode = null, string? issueAction = null)
    {
        MonitoringStatus.Confirm(enabled, healthy, DateTimeOffset.Now, issueCode, issueAction);
        RefreshTrayText();
    }

    internal void UpdateTrayUnavailable()
    {
        MonitoringStatus.MarkUnavailable();
        RefreshTrayText();
    }

    internal void RefreshTrayText()
    {
        if (trayIcon is null || trayStatus is null || monitoringToggle is null || openItem is null || settingsItem is null ||
            diagnosticsItem is null || aboutItem is null || checkUpdatesItem is null || installUpdateItem is null || exitItem is null) return;
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        var state = MonitoringStatus.Current;
        // Read once for both lines below, so the status and its tooltip
        // cannot describe the same file two different ways.
        var migration = state.Kind == MonitoringPresentationKind.Unavailable ? MigrationDisplay.Describe() : null;
        trayStatus.Text = state.Kind switch
        {
            MonitoringPresentationKind.Monitoring => ja ? "状態: 監視中" : "Status: Monitoring",
            MonitoringPresentationKind.Stopped => ja ? "状態: 監視停止" : "Status: Monitoring stopped",
            MonitoringPresentationKind.NeedsAttention => ja ? "状態: 要確認" : "Status: Needs attention",
            // The tray already knew not to claim the Agent was running when it
            // could not be reached. What it did not know is why: a schema
            // migration is two minutes of unreachable that nobody needs to do
            // anything about, filed under the same words as a service that
            // died.
            //
            // And a migration whose service has been stopped is neither. It
            // said "updating" for as long as anyone looked on 2026-09-23,
            // about a migration nothing was running.
            MonitoringPresentationKind.Unavailable when migration is not null => migration.State switch
            {
                MigrationState.Failed => ja ? "状態: 更新に失敗" : "Status: Update failed",
                MigrationState.Interrupted => ja ? "状態: 更新が中断" : "Status: Update interrupted",
                _ => ja ? "状態: 更新中" : "Status: Updating",
            },
            MonitoringPresentationKind.Unavailable => state.LastConfirmedAt is { } at
                ? $"{(ja ? "状態取得不可" : "Status unavailable")} · {at.ToLocalTime():g}"
                : (ja ? "状態取得不可" : "Status unavailable"),
            _ => ja ? "状態: 確認中" : "Status: Checking",
        };
        trayStatus.ToolTipText = state.Kind switch
        {
            MonitoringPresentationKind.NeedsAttention when !string.IsNullOrWhiteSpace(state.IssueCode) =>
                $"{state.IssueCode}{(string.IsNullOrWhiteSpace(state.IssueAction) ? string.Empty : $": {state.IssueAction}")}",
            MonitoringPresentationKind.Unavailable when migration is not null => migration.Text,
            MonitoringPresentationKind.Unavailable when state.LastConfirmedAt is { } at =>
                $"{(ja ? "最終確認" : "Last confirmed")} {at.ToLocalTime():g}",
            _ => string.Empty,
        };
        openItem.Text = ja ? "EgressView Agentを開く" : "Open EgressView Agent";
        settingsItem.Text = ja ? "設定" : "Settings";
        diagnosticsItem.Text = ja ? "診断を保存…" : "Save diagnostics…";
        checkUpdatesItem.Text = Updates.State.Kind is UpdateStateKind.Checking or UpdateStateKind.Downloading
            ? (ja ? "更新を確認中…" : "Checking for updates…") : (ja ? "更新を確認…" : "Check for updates…");
        checkUpdatesItem.Enabled = Updates.State.Kind is not UpdateStateKind.Checking and not UpdateStateKind.Downloading and not UpdateStateKind.Launching;
        installUpdateItem.Text = ja ? "検証済み更新をインストール…" : "Install verified update…";
        installUpdateItem.Enabled = Updates.CanInstall;
        installUpdateItem.Visible = Updates.CanInstall;
        aboutItem.Text = ja ? "EgressView Agentについて" : "About EgressView Agent";
        monitoringToggle.Text = state.Kind == MonitoringPresentationKind.Stopped
            ? (ja ? "監視を開始…" : "Start monitoring…")
            : (ja ? "監視を停止…" : "Stop monitoring…");
        monitoringToggle.Enabled = state.Kind is not MonitoringPresentationKind.Checking and not MonitoringPresentationKind.Unavailable;
        exitItem.Text = ja ? "UIを終了（監視は継続）" : "Exit UI (monitoring continues)";
        var unseen = DecoySeenAttempts.Devices(DecoyWatchStatus.UnseenOf(decoyAttempts));
        var waiting = unseen == 0 ? "" : string.Format(System.Globalization.CultureInfo.CurrentCulture, LocalizationManager.Text("DecoyTrayUnseenFormat"), unseen);
        if (decoyItem is not null)
        {
            decoyItem.Visible = unseen > 0;
            decoyItem.Text = waiting + "…";
        }
        trayIcon.Icon = TrayIcon(state.Kind switch
        {
            MonitoringPresentationKind.Monitoring => "tray-monitoring",
            MonitoringPresentationKind.NeedsAttention => "tray-attention",
            MonitoringPresentationKind.Unavailable => "tray-unavailable",
            _ => "tray-stopped",
        }, marked: unseen > 0);
        trayIcon.Text = trayStatus.Text.Replace("状態: ", "EgressView Agent — ", StringComparison.Ordinal)
            .Replace("Status: ", "EgressView Agent — ", StringComparison.Ordinal);
        if (unseen > 0) trayIcon.Text += "\n" + waiting;
    }

    private void UpdateStateChanged(object? sender, EventArgs e) => Dispatcher.BeginInvoke(() =>
    {
        RefreshTrayText();
        if (MainWindow is MainWindow window)
        {
            window.RefreshUpdateStatus();
            window.RefreshUpdateBanner();
        }
        NotifyNewVersion();
    });

    /// Once per version, when the check finds it: the banner waits for the
    /// window to be opened, and someone who keeps it closed would never see it.
    private void NotifyNewVersion()
    {
        if (AgentUpdateNotice.VersionToNotify(AgentSettings.AvailableUpdateVersion, Updates.CurrentVersion,
                AgentSettings.DismissedUpdateVersion, AgentSettings.NotifiedUpdateVersion) is not { } version) return;
        // Recorded before it is sent, so a category that is off, or a daily
        // limit reached, does not bring it back on every later check.
        AgentSettings.NotifiedUpdateVersion = version;
        Notifications.Notify("Update", $"update-{version}", "EgressView Agent",
            string.Format(System.Globalization.CultureInfo.CurrentCulture, LocalizationManager.Text("UpdateNotificationFormat"), version),
            ShowNotification);
    }

    private async Task CheckForUpdatesAsync()
    {
        ShowMainWindow(5);
        if (MainWindow is MainWindow window) window.SelectSettingsSection("updates");
        await Updates.CheckNowAsync();
    }

    private async Task InstallUpdateAsync()
    {
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        var message = ja
            ? "署名とSHA-256を再検証してインストーラーを起動します。監視は一時停止し、完了後に自動再開します。続けますか？"
            : "The signature and SHA-256 will be verified again before Windows Installer starts. Monitoring pauses briefly and resumes after setup. Continue?";
        if (System.Windows.MessageBox.Show(message, "EgressView Agent", MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) return;
        if (!await Updates.LaunchInstallerAsync())
            System.Windows.MessageBox.Show(ja ? "検証済みインストーラーを起動できませんでした。" : "Could not launch the verified installer.",
                "EgressView Agent", MessageBoxButton.OK, MessageBoxImage.Error);
    }

    private async Task RefreshTrayStateAsync()
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"status"}""");
            using var document = JsonDocument.Parse(response);
            var data = document.RootElement.GetProperty("data");
            var enabled = !data.TryGetProperty("monitoringEnabled", out var flag) || flag.GetBoolean();
            var hasActiveCoverage = data.GetProperty("coverage").GetProperty("active").GetInt64() > 0;
            var health = data.GetProperty("health");
            var healthy = health.GetProperty("status").GetString() == "healthy";
            string? issueCode = null;
            string? issueAction = null;
            if (health.TryGetProperty("issues", out var issues) && issues.ValueKind == JsonValueKind.Array && issues.GetArrayLength() > 0)
            {
                var first = issues[0];
                issueCode = first.TryGetProperty("code", out var code) ? code.GetString() : null;
                issueAction = first.TryGetProperty("action", out var action) ? action.GetString() : null;
            }
            UpdateTrayState(enabled, healthy, issueCode, issueAction);
            // Here as well as in the window: the window stops refreshing
            // while it is closed, and an anomaly was announced only when it
            // was next opened -- 21 minutes to an hour late on 2026-11-21/23.
            // Keyed on the window, so it is never announced twice.
            EgressView.Agent.Ui.MainWindow.AnnounceOutboundAnomaly(data);
            var decoyWatch = DecoyWatchStatus.From(data);
            // Neither the tray nor a notice speaks for a watch that is off.
            decoyAttempts = decoyWatch.State == DecoyWatch.SwitchedOff ? [] : decoyWatch.Attempts;
            internetStatus = decoyWatch.ShownInternet;
            RefreshTrayText();
            if (MainWindow is MainWindow window)
            {
                window.ApplyMonitoringStatusFromTray(enabled, healthy, hasActiveCoverage, issueCode, issueAction);
                window.ReceiveDecoyWatch(decoyWatch);
            }
        }
        catch
        {
            UpdateTrayUnavailable();
            if (MainWindow is MainWindow window)
                window.ApplyMonitoringUnavailableFromTray(MonitoringStatus.Current.LastConfirmedAt);
        }
    }

    private async Task RefreshDeliveryNotificationAsync()
    {
        var switches = muteSwitches;
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"delivery-status"}""");
            using var document = JsonDocument.Parse(response);
            var data = document.RootElement.GetProperty("data");
            static DateTimeOffset? DateValue(JsonElement source, string property) =>
                source.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String &&
                DateTimeOffset.TryParse(value.GetString(), out var parsed) ? parsed : null;
            var sample = new DeliveryNotificationSample(
                DateTimeOffset.Now,
                data.GetProperty("enrolled").GetBoolean() && data.GetProperty("enabled").GetBoolean(),
                data.GetProperty("state").GetString() ?? "idle",
                data.GetProperty("pending").GetInt64(),
                DateValue(data, "oldestPendingAt"),
                DateValue(data, "lastAcknowledgedAt"),
                data.TryGetProperty("lastStatusCode", out var code) && code.ValueKind == JsonValueKind.Number ? code.GetInt32() : null,
                WindowsNetwork.Parse(data.TryGetProperty("network", out var network) && network.ValueKind == JsonValueKind.String ? network.GetString() : null));
            hubDeliveryHealthy = ThreatNotificationPlanner.HubDeliveryHealthy(sample);
            hubAcceptsDecoyReports = data.TryGetProperty("capability", out var capability) && capability.ValueKind == JsonValueKind.Object
                && capability.TryGetProperty("DecoyReportsAccepted", out var accepts) && accepts.ValueKind == JsonValueKind.True;
            Notifications.ObserveHubDelivery(sample, ShowNotification);
            // Not when the switch was pressed meanwhile: this is from before.
            if (switches == muteSwitches && data.TryGetProperty("muteSharing", out var sharing) && sharing.ValueKind == JsonValueKind.Object) TakeMuteSharing(sharing);
        }
        catch { /* Status availability is represented separately; it is not a Hub outage. */ }
        // Not waited for: a slow Hub must not hold up what this PC announces.
        _ = ShareMutesAsync();
    }

    /// How the sharing of mutes stands (P3-216 C2-S), as the service last said.
    internal sealed record MuteSharingStatus(bool Enabled, string State, DateTimeOffset? At, int? StatusCode, long? Version);

    internal MuteSharingStatus? MuteSharing { get; private set; }

    /// The status or a mute changed other than by a button.
    internal event Action? MuteSharingChanged;

    /// Without news from a delivery, as when delivery is off, the Hub is still
    /// asked now and then.
    private static readonly TimeSpan MuteAskInterval = TimeSpan.FromMinutes(15);
    private static readonly TimeSpan MuteRetryInterval = TimeSpan.FromMinutes(1);
    private int muteSwitches;
    private bool sharingMutes;
    private long? mutesVersionSeen;
    private DateTimeOffset? mutesAskedAt;
    private DateTimeOffset? mutesFailedAt;

    private void TakeMuteSharing(JsonElement data)
    {
        MuteSharing = data.Deserialize<MuteSharingStatus>(JsonSerializerOptions.Web);
        // The switch is the service's: it holds for everyone using this PC.
        if (MuteSharing is { } sharing) Notifications.MuteSync.SetOn(sharing.Enabled, DateTimeOffset.Now);
        MuteSharingChanged?.Invoke();
    }

    internal async Task SetMuteSharingAsync(bool enabled)
    {
        muteSwitches++;
        try
        {
            using var document = JsonDocument.Parse(await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "set-notification-mute-sharing", enabled })));
            EgressView.Agent.Ui.MainWindow.EnsureAccepted(document.RootElement);
            TakeMuteSharing(document.RootElement.GetProperty("data"));
        }
        finally { muteSwitches++; }
        await ShareMutesAsync(true);
        // The service tells the Hub that it was turned off in a moment.
        if (!enabled) await Task.Delay(TimeSpan.FromSeconds(2));
        await RefreshDeliveryNotificationAsync();
    }

    /// Sends what was changed here and takes in what changed on the Hub.
    private async Task ShareMutesAsync(bool now = false)
    {
        var sync = Notifications.MuteSync;
        // What is pressed while one is on its way goes with the next tick.
        if (sharingMutes || !sync.On) return;
        var at = DateTimeOffset.Now;
        static bool Within(DateTimeOffset? since, TimeSpan span, DateTimeOffset at) => since is { } then && at >= then && at - then < span;
        if (!now && Within(mutesFailedAt, MuteRetryInterval, at)) return;
        if (!now && !sync.HasChanges && MuteSharing?.Version == mutesVersionSeen && Within(mutesAskedAt, MuteAskInterval, at)) return;
        sharingMutes = true;
        try
        {
            var changes = sync.Changes(at);
            using var document = JsonDocument.Parse(await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "exchange-notification-mutes", changes }), timeout: TimeSpan.FromSeconds(30)));
            EgressView.Agent.Ui.MainWindow.EnsureAccepted(document.RootElement);
            var reply = document.RootElement.GetProperty("data").Deserialize<NotificationMuteExchange>();
            mutesFailedAt = reply?.Answer is null ? DateTimeOffset.Now : null;
            if (reply is not { Answer: { } answer, ReceivedAt: { } receivedAt }) return;
            sync.TakeIn(answer, changes, receivedAt);
            mutesVersionSeen = answer.Version;
            mutesAskedAt = DateTimeOffset.Now;
            if (MuteSharing is { } sharing) MuteSharing = sharing with { State = reply.Status, At = receivedAt, StatusCode = null, Version = answer.Version };
            MuteSharingChanged?.Invoke();
        }
        catch (Exception) { mutesFailedAt = DateTimeOffset.Now; }
        finally { sharingMutes = false; }
    }

    /// Whether the Hub announces this kind instead of this PC. Unusual sending
    /// is always this PC's to tell.
    private bool HubTells(string kind) => hubDeliveryHealthy && kind switch
    {
        NotificationMuteSubject.Threat => true,
        NotificationMuteSubject.DecoyPort => hubAcceptsDecoyReports,
        _ => false,
    };

    /// Tells the person that a device tried a decoy port of this PC, unless the
    /// Hub takes those reports and delivery is working. Works with no Hub.
    private void AnnounceDecoyAttempts()
    {
        var now = DateTimeOffset.UtcNow;
        // The Hub tells about every device; a mute is about this PC's notice.
        var hubTells = HubTells(NotificationMuteSubject.DecoyPort);
        var mutes = hubTells ? null : Notifications.MutesFor("DecoyPort");
        if (mutes is not null)
        {
            var held = decoyNotices.Held(decoyAttempts, now, mutes)
                .Where(item => mutes.CountHeld(item.Mute, $"{item.Attempt.SourceAddress} {string.Join(',', item.Attempt.Ports.Order())}", now))
                .Select(item => item.Attempt).ToArray();
            if (held.Length > 0)
                Notifications.RecordMuted("DecoyPort", LocalizationManager.Text("DecoyNoticeTitle"), DecoyNoticeBody(held), decoys: held);
        }
        if (decoyNotices.Due(decoyAttempts, now, mutes) is not { Count: > 0 } due) return;
        if (!hubTells)
        {
            // One the settings or the daily limit refused is tried again, but
            // not every few seconds.
            if (now < nextDecoyNoticeAt) return;
            nextDecoyNoticeAt = now + TimeSpan.FromMinutes(10);
            if (!Notifications.Notify("DecoyPort", $"decoy-{now.ToUnixTimeSeconds() / 60}",
                    LocalizationManager.Text("DecoyNoticeTitle"), DecoyNoticeBody(due), ShowNotification, decoys: due)) return;
            nextDecoyNoticeAt = DateTimeOffset.MinValue;
        }
        decoyNotices.Settle(due, now);
        AgentSettings.DecoyNotices = decoyNotices.State;
    }

    /// Tells the person once on each network that requests from the internet
    /// reach this PC (P3-225). The Hub is not told of them, so it cannot say it
    /// instead.
    private void AnnounceInternetArrivals()
    {
        var now = DateTimeOffset.UtcNow;
        // Switched off, it stays due without filling the history every ten minutes.
        if (now < nextInternetNoticeAt || internetNotices.Due(internetStatus) is not { } network
            || !AgentSettings.NotificationsEnabled || !AgentSettings.NotificationCategoryEnabled("InternetArrivals")) return;
        nextInternetNoticeAt = now + TimeSpan.FromMinutes(10);
        if (!Notifications.Notify("InternetArrivals", $"internet-{network}", LocalizationManager.Text("InternetArrivingTitle"),
                LocalizationManager.Text("InternetNoticeBody"), ShowNotification, internet: internetStatus!.Arrivals)) return;
        nextInternetNoticeAt = DateTimeOffset.MinValue;
        internetNotices.Settle(network);
        AgentSettings.InternetNotices = internetNotices.State;
    }

    private static string DecoyNoticeBody(IReadOnlyList<DecoyAttempt> attempts) => string.Format(System.Globalization.CultureInfo.CurrentCulture,
        LocalizationManager.Text("DecoyNoticeFormat"), attempts.Select(attempt => attempt.SourceAddress).Distinct().Count(),
        string.Join(", ", DecoyService.All.Where(service => attempts.Any(attempt => attempt.Ports.Any(service.Ports.Contains)))
            .Select(service => LocalizationManager.Text(service.Key))));

    /// Tells the person about destinations that newly matched threat
    /// information, as the Mac Agent does (P3-180). Until this, the setting
    /// "New threat matches" existed and nothing ever sent one.
    ///
    /// The notice says how many and nothing else, because it can show on the
    /// lock screen; which destinations, applications and feeds is kept in the
    /// history inside the Agent.
    private async Task ScanForNewThreatsAsync()
    {
        var now = DateTimeOffset.UtcNow;
        nextThreatScanAt = now + ThreatScanInterval;
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"threats","minutes":60}""");
            using var document = JsonDocument.Parse(response);
            var report = document.RootElement.GetProperty("data").Deserialize<ThreatReport>();
            if (report is null) return;
            // Moved on only once the scan has been read, so a request that
            // failed leaves its matches for the next one.
            var since = threatScanFrom;
            threatScanFrom = now;
            Func<ThreatFinding, NotificationMute?>? muteOf = null;
            if (Notifications.MutesFor("Threat") is { } mutes)
            {
                muteOf = finding => mutes.For(NotificationMuteSubject.Of(finding), now);
                var held = threatNotices.Held(report, since, hubDeliveryHealthy, muteOf)
                    .Where(item => mutes.CountHeld(item.Mute, item.Finding.Address, now)).Select(item => item.Finding).ToArray();
                if (held.Length > 0)
                    Notifications.RecordMuted("Threat", LocalizationManager.Text("ThreatNoticeTitle"),
                        string.Format(System.Globalization.CultureInfo.CurrentCulture, LocalizationManager.Text("MutedThreatFormat"), held.Length),
                        threats: [.. held.Take(ThreatNotificationPlanner.DetailLimit)], moreThreats: Math.Max(0, held.Length - ThreatNotificationPlanner.DetailLimit));
            }
            if (threatNotices.Plan(report, since, now, hubDeliveryHealthy, muteOf) is not { } notice) return;
            var body = string.Format(System.Globalization.CultureInfo.CurrentCulture,
                LocalizationManager.Text("ThreatNoticeFormat"), notice.Addresses.Count);
            if (Notifications.Notify("Threat", $"threat-scan-{now.ToUnixTimeSeconds() / 60}",
                    LocalizationManager.Text("ThreatNoticeTitle"), body, ShowNotification,
                    threats: notice.Kept, moreThreats: notice.More))
                threatNotices.Accept(notice, now);
        }
        catch { /* The next scan tries again; the Threats tab reports availability itself. */ }
    }

    /// Settings asks for the same toggle the tray menu uses. The tray item is
    /// disabled around the request, which is harmless when the caller is the
    /// settings page instead.
    internal Task ToggleMonitoringFromSettingsAsync() => ToggleMonitoringAsync();

    private async Task ToggleMonitoringAsync()
    {
        if (monitoringToggle is null) return;
        var enable = MonitoringStatus.Current.Kind == MonitoringPresentationKind.Stopped;
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        var action = enable ? (ja ? "監視を開始しますか？" : "Start monitoring?") :
            (ja ? "監視を停止しますか？\n\nUIとHub送信サービスは動作を続けます。" : "Stop monitoring?\n\nThe UI and Hub delivery service will keep running.");
        if (System.Windows.MessageBox.Show(action, "EgressView Agent", MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK) return;
        monitoringToggle.Enabled = false;
        try
        {
            var request = JsonSerializer.Serialize(new { v = 1, op = "set-monitoring-enabled", enabled = enable });
            var response = await AgentIpcClient.RequestAsync(request);
            using var document = JsonDocument.Parse(response);
            if (document.RootElement.GetProperty("status").GetString() != "ok") throw new InvalidOperationException();
            UpdateTrayState(enable, enable);
            if (MainWindow is MainWindow window) await window.RefreshStatusFromTrayAsync();
        }
        catch
        {
            System.Windows.MessageBox.Show(ja ? "監視状態を変更できませんでした。" : "Could not change monitoring state.",
                "EgressView Agent", MessageBoxButton.OK, MessageBoxImage.Error);
            await RefreshTrayStateAsync();
        }
        finally
        {
            monitoringToggle.Enabled = MonitoringStatus.Current.Kind is not MonitoringPresentationKind.Checking and not MonitoringPresentationKind.Unavailable;
        }
    }

    internal async Task<DiagnosticsSaveResult?> SaveDiagnosticsAsync()
    {
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        var dialog = new Microsoft.Win32.SaveFileDialog
        {
            Filter = "ZIP (*.zip)|*.zip",
            FileName = $"egressview-diagnostics-{DateTimeOffset.Now:yyyyMMdd-HHmmss}.zip",
            AddExtension = true,
        };
        if (dialog.ShowDialog(MainWindow) != true) return null;
        try
        {
            string report;
            var serviceReport = true;
            try
            {
                var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"diagnostics"}""");
                using var document = JsonDocument.Parse(response);
                if (document.RootElement.GetProperty("status").GetString() != "ok") throw new InvalidOperationException("diagnostics-rejected");
                report = document.RootElement.GetProperty("data").GetRawText();
            }
            catch (Exception exception)
            {
                serviceReport = false;
                // The window's own exception is why it could not ask. Why the
                // service is not answering is beside the service's database,
                // where the window can read it without the service.
                report = DiagnosticsReport.CreateFallback(DiagnosticsReport.CurrentVersion, exception.GetType().Name,
                    System.IO.Path.GetDirectoryName(MigrationProgress.ServiceDatabaseFrom(AppContext.BaseDirectory)));
            }
            DiagnosticsBundle.Create(dialog.FileName, report);
            var message = serviceReport
                ? (ja ? "診断を保存しました。" : "Diagnostics saved.")
                : (ja ? "Serviceへ接続できないため、利用可能な診断だけを保存しました。Windows Event Viewerの確認手順も含まれます。" : "The service was unavailable, so a limited diagnostic was saved with Windows Event Viewer instructions.");
            System.Windows.MessageBox.Show(message, "EgressView Agent", MessageBoxButton.OK, serviceReport ? MessageBoxImage.Information : MessageBoxImage.Warning);
            return new(dialog.FileName, serviceReport);
        }
        catch
        {
            System.Windows.MessageBox.Show(ja ? "診断を保存できませんでした。" : "Could not save diagnostics.", "EgressView Agent", MessageBoxButton.OK, MessageBoxImage.Error);
            return null;
        }
    }

    internal async void ShowAbout()
    {
        AgentBuildIdentity? service = null;
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"status"}""");
            using var document = JsonDocument.Parse(response);
            var build = document.RootElement.GetProperty("data").GetProperty("build");
            service = new(build.GetProperty("version").GetString() ?? "unknown",
                build.TryGetProperty("informationalVersion", out var detail) ? detail.GetString() ?? "unknown" : "unknown");
        }
        catch { /* About remains useful when the service is unavailable. */ }
        var dialog = new AboutWindow(AboutWindow.CurrentUi(), service) { Owner = MainWindow };
        dialog.ShowDialog();
    }

    private void ExitUi()
    {
        IsExiting = true;
        Shutdown();
    }

    /// Reported over IPC because the window has no database of its own, and
    /// swallowed on failure: the service being unreachable is the service's
    /// problem to report, not a reason to stop the window from starting or
    /// from closing.
    ///
    /// Never waited on from the UI thread. Recording that the window opened is
    /// worth nothing beside the window opening, and the service can be busy for
    /// minutes at startup -- migrating a multi-gigabyte database, for one -- so
    /// a wait here is a wait for the whole application. It runs on the thread
    /// pool and is left to finish on its own.
    /// Whether this process opened a run. Only the window that did may end it.
    private static bool runOpened;

    /// Names this window's run in its reports. "begin" is sent again when no
    /// answer came in time, and the service may have taken the first one all
    /// the same: after the update to 0.1.204 one start was filed as two, the
    /// first of them as a crash.
    private static readonly string RunToken = Guid.NewGuid().ToString("N");

    /// Nonzero while the current session is shutting down or signing out.
    ///
    /// Needed because the message alone does not say: on 2026-11-21 the
    /// update to 0.1.167 closed the window through Restart Manager two
    /// seconds after stopping the service. The window took it for a sign-out,
    /// left no exit note, sent its report to a service that was gone, and its
    /// run was filed as unexpected.
    private const int ShuttingDownMetric = 0x2000;

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    /// Windows is signing the user out or shutting down. The window did not
    /// choose to close, so it leaves no note saying it did: on 2026-11-06 a
    /// shutdown with fast startup ended the window, the service only
    /// hibernated, and the window's run was filed as a crash.
    private static bool sessionEnding;

    /// When this window last closed in an orderly way, kept where the window
    /// itself can write.
    ///
    /// An update stops the service and closes the window two seconds later,
    /// so the window's "end" reaches nobody, and its run was then recorded as
    /// a crash -- once for every update. The note says otherwise at the next
    /// start, which is the first moment anyone is listening again.
    private static readonly string ExitNote = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "EgressView", "Agent", "window-last-exit.txt");

    private static void WriteExitNote()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(ExitNote)!);
            File.WriteAllText(ExitNote, DateTimeOffset.UtcNow.ToString("O", CultureInfo.InvariantCulture));
        }
        catch { /* A note that cannot be written leaves the old record, not a broken exit. */ }
    }

    /// Read once and removed, so a note can only ever describe the run just
    /// before this one.
    private static string? TakeExitNote()
    {
        try
        {
            if (!File.Exists(ExitNote)) return null;
            var text = File.ReadAllText(ExitNote).Trim();
            File.Delete(ExitNote);
            return text.Length is > 0 and <= 64 ? text : null;
        }
        catch { return null; }
    }

    private static void ReportRun(string stage, string? fault = null, string? previousExit = null)
    {
        if (!runOpened) return;
        var request = System.Text.Json.JsonSerializer.Serialize(new { v = 1, op = "ui-run", stage, fault, previousExit, run = RunToken });
        var reported = Task.Run(async () =>
        {
            // "begin" is retried; "end" and "fault" are not.
            //
            // The window and the service start together after an update or a
            // reboot, and the service can take two minutes to answer on a
            // large database (P3-134), so the one report that matters most is
            // the one most likely to be lost. It is also the report that
            // settles the previous run, so losing it leaves a dead window
            // marked running -- not missing information, wrong information.
            //
            // Bounded and spaced out, because hammering a listener that is not
            // there is the shape of the outage P3-106 was about.
            var attempts = string.Equals(stage, "begin", StringComparison.Ordinal) ? 6 : 1;
            for (var attempt = 0; attempt < attempts; attempt++)
            {
                try
                {
                    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                    await AgentIpcClient.RequestAsync(request, timeout.Token).ConfigureAwait(false);
                    return;
                }
                catch (Exception) { }
                if (attempt + 1 < attempts)
                    await Task.Delay(TimeSpan.FromSeconds(30)).ConfigureAwait(false);
            }
        });
        // On the way out there is no later, so the report is given a bounded
        // moment to leave -- bounded because a closing window must close.
        if (stage != "begin") reported.Wait(TimeSpan.FromSeconds(2));
    }

    protected override void OnExit(ExitEventArgs e)
    {
        IsExiting = true;
        if (runOpened && !sessionEnding) WriteExitNote();
        if (!sessionEnding) ReportRun("end");
        Microsoft.Win32.SystemEvents.UserPreferenceChanged -= SystemThemeChanged;
        trayRefresh.Stop();
        Updates.StateChanged -= UpdateStateChanged;
        Updates.Dispose();
        activationRegistration?.Unregister(null);
        exitRegistration?.Unregister(null);
        trayIcon?.Dispose();
        activationEvent?.Dispose();
        exitEvent?.Dispose();
        instanceMutex?.Dispose();
        base.OnExit(e);
    }

    private void SystemThemeChanged(object sender, Microsoft.Win32.UserPreferenceChangedEventArgs e)
    {
        if (e.Category is not Microsoft.Win32.UserPreferenceCategory.Color and
            not Microsoft.Win32.UserPreferenceCategory.General) return;
        Dispatcher.BeginInvoke(() => ThemeManager.ApplySystemTheme(Resources));
    }

}
