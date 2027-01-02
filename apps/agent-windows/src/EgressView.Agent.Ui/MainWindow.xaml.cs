using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Threading;
using EgressView.Agent.Core;
using Microsoft.Win32;

namespace EgressView.Agent.Ui;

public partial class MainWindow : Window
{
    public const double MinimumWindowWidth = 1020;
    private readonly AgentEnrollmentClient enrollment = new();
    private readonly CancellationTokenSource lifetime = new();
    /// How often the visible tab is re-read. Named rather than inlined so the
    /// things derived from it -- what counts as still running, above all --
    /// move with it instead of being left behind.
    internal static readonly TimeSpan LogRefreshInterval = TimeSpan.FromSeconds(5);
    /// How often the log asks what has happened since it last looked.
    ///
    /// Short because the point of the log is to show traffic as it happens,
    /// and affordable because the question is bounded: events after a cursor,
    /// capped. The slower full read stays, as reconciliation -- retention and
    /// enrichment change rows that no event mentions, so a view built only
    /// from the stream would drift away from the store.
    internal static readonly TimeSpan LogStreamInterval = TimeSpan.FromSeconds(2);
    /// Behind another window the log still follows, five times less often
    /// (P3-107). Measured on one PC 2026-09-27: following costs the window
    /// about 6% of a core whether traffic is quiet or at 90 connections a
    /// second, and 0.7% when a filter hides every row -- the cost is redrawing
    /// the rows that change, not fetching them. Nobody reads a log behind
    /// another window at two-second resolution; the globe slows the same way.
    internal static readonly TimeSpan LogStreamBackgroundInterval = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan EnrichmentRefreshInterval = TimeSpan.FromSeconds(30);
    private const int LogStreamBatch = 500;
    private readonly DispatcherTimer refreshTimer = new() { Interval = LogRefreshInterval };
    private DateTime notificationsShownFor;
    private readonly DispatcherTimer logStreamTimer = new() { Interval = LogStreamInterval };
    private readonly DispatcherTimer appTrafficTimer = new() { Interval = TimeSpan.FromSeconds(1) };
    private bool appTrafficReading;
    /// Picked in the chart, as long as the filter is still the one that put
    /// there. Typing the same name is not picking it.
    private string? chosenApplication;
    /// What the rows on screen were read for. The period belongs to it only
    /// with an application: without one, the newest rows of all are read.
    private LogAsk logReadFor = LogAsk.Newest;
    private TimeSpan logReadTook;
    /// The countries and networks of the period, for the filter to offer.
    private (int Minutes, DateTimeOffset At, IReadOnlyList<string> Keys) logCountries = (0, default, []);
    private bool fillingCountries;
    private readonly DispatcherTimer countryAtlasTimer = new() { Interval = LogStreamInterval };
    private long logCursor;
    private long countryAtlasCursor;
    private bool countryAtlasStreaming;
    private IReadOnlySet<string> allCountryCodes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private bool logStreaming;
    private bool logSnapshotReading;
    private bool refreshingVisible;
    private DateTimeOffset visibleRefreshDueAt = DateTimeOffset.MinValue;
    private long logOmitted;
    private bool loadingSettings;
    private bool loadingDeliveryState;
    private int selectedMinutes = 10_080;
    private IReadOnlyList<RecentFlow> rawFlows = [];
    private DateTimeOffset rawFlowsReadAt = DateTimeOffset.UtcNow;
    /// When paused, the log stops reading and says which moment it is showing.
    /// Something that scrolls cannot be read unless it can be held still, and
    /// a held view that does not admit it is held is worse than a stale one.
    private bool logPaused;
    /// Paused because a row is selected, not because the reader pressed
    /// pause: clearing the selection resumes.
    private bool logHeldBySelection;
    private DateTimeOffset? logPausedAt;
    private PeriodAnalysis? currentAnalysis;
    private PeriodAnalysis? previousAnalysis;
    private IReadOnlyList<GlobePoint> currentGlobePoints = [];
    private IReadOnlyList<GlobePoint>? lastHourGlobePoints;
    private int allTimeCountryCount;
    private DateTimeOffset countryHistoryReadAt = DateTimeOffset.MinValue;
    private DateTimeOffset threatReadAt = DateTimeOffset.MinValue;
    private readonly AgentAiClient aiClient = new();
    private readonly AiConversationStore aiHistory = new(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "EgressView", "Agent", "ai-conversations.jsonl"));
    private CancellationTokenSource? aiRequest;
    private Guid activeConversationId = Guid.NewGuid();
    private bool loadingAiConversation;
    private bool loadingHistorySettings;
    private DateTimeOffset? historyOldestRaw;
    public ObservableCollection<FlowRow> RecentFlows { get; } = [];
    public ObservableCollection<ThreatRow> ThreatRows { get; } = [];

    public MainWindow()
    {
        InitializeComponent();
        ScaledText.Follow(MainTabs);
        if (aiHistory.Read().OrderByDescending(item => item.CreatedAt).FirstOrDefault() is { } latest)
            activeConversationId = latest.ConversationId;
        Width = Math.Min(AgentSettings.WindowWidth, SystemParameters.WorkArea.Width);
        Height = Math.Min(AgentSettings.WindowHeight, SystemParameters.WorkArea.Height);
        ApplyAccessibilityLabels();
        DataContext = this;
        Loaded += (_, _) =>
        {
            if (System.Windows.Application.Current is not App app) return;
            app.MuteSharingChanged -= MuteSharingChanged;
            app.MuteSharingChanged += MuteSharingChanged;
        };
        Loaded += async (_, _) => { LoadSettings(); RefreshUpdateBanner(); await RefreshAllAsync(); refreshTimer.Start(); };
        IsVisibleChanged += (_, _) => { if (IsVisible) refreshTimer.Start(); else refreshTimer.Stop(); };
        refreshTimer.Tick += async (_, _) =>
        {
            if (!IsVisible || WindowState == WindowState.Minimized || refreshingVisible
                || DateTimeOffset.UtcNow < visibleRefreshDueAt) return;
            refreshingVisible = true;
            try { await RefreshVisibleAsync(); }
            catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
            catch (Exception exception) { LogStatus.Text = AgentFailure.Connection(exception); }
            finally { refreshingVisible = false; }
        };
        logStreamTimer.Tick += async (_, _) => await StreamLogAsync();
        appTrafficTimer.Tick += async (_, _) => await RefreshAppTrafficAsync();
        SizeChanged += (_, e) => AppTraffic.FitWindow(e.NewSize.Height);
        AppTraffic.Clicked += application =>
        {
            chosenApplication = chosenApplication == application ? null : application;
            AppTraffic.Chosen = chosenApplication;
            if (AppFilter.Text != (chosenApplication ?? "")) AppFilter.Text = chosenApplication ?? "";
            // The name was typed there already: picking it makes it exact.
            else LogFilter_Changed(AppFilter, new RoutedEventArgs());
        };
        AppTraffic.Changed += async () => { ReconcileLogStream(); await RefreshAppTrafficAsync(); };
        countryAtlasTimer.Tick += async (_, _) => await StreamCountryAtlasAsync();
        // Nothing streams towards a window nobody is looking at. A background
        // window that kept asking every two seconds would spend a laptop's
        // battery to update a picture no one can see.
        // Back in front, the next tick refreshes rather than waiting out the
        // background interval.
        Activated += (_, _) => { visibleRefreshDueAt = DateTimeOffset.MinValue; ReconcileLogStream(); };
        Deactivated += (_, _) => ReconcileLogStream();
        IsVisibleChanged += (_, _) => ReconcileLogStream();
        StateChanged += (_, _) => ReconcileLogStream();
        Activated += (_, _) => ReconcileCountryAtlasStream();
        Deactivated += (_, _) => ReconcileCountryAtlasStream();
        IsVisibleChanged += (_, _) => ReconcileCountryAtlasStream();
        StateChanged += (_, _) => ReconcileCountryAtlasStream();
        Activated += (_, _) => ReconcileGlobeRate();
        Deactivated += (_, _) => ReconcileGlobeRate();
        StateChanged += (_, _) => ReconcileGlobeRate();
        Closing += SaveWindowSize;
        Closing += HideToTray;
        SystemParameters.StaticPropertyChanged += SystemParameterChanged;
        Closed += (_, _) => { SystemParameters.StaticPropertyChanged -= SystemParameterChanged; refreshTimer.Stop(); countryAtlasTimer.Stop(); lifetime.Cancel(); aiRequest?.Cancel(); aiClient.Dispose(); awsSignInHttp.Dispose(); bedrockHttp.Dispose(); };
    }

    private void HideToTray(object? sender, CancelEventArgs e)
    {
        if (System.Windows.Application.Current is App { IsExiting: false }) { e.Cancel = true; Hide(); }
    }

    private void SaveWindowSize(object? sender, CancelEventArgs e)
    {
        if (WindowState != WindowState.Normal) return;
        AgentSettings.WindowWidth = ActualWidth;
        AgentSettings.WindowHeight = ActualHeight;
    }

    private const int InsightsTab = 1;
    private const int NotificationHistoryTab = 4;

    internal void SelectTab(int index)
    {
        MainTabs.SelectedIndex = Math.Clamp(index, 0, MainTabs.Items.Count - 1);
        // The change handler stops early before the window has loaded, and a
        // restored tab arrives that way, so the period would be left showing
        // on a tab it does not act on until the reader changed tabs once.
        ShowPeriodWhereItApplies();
    }

    internal Task RefreshStatusFromTrayAsync() => RefreshStatusAsync();

    /// The card says how many; the tab says which. Without this the reader
    /// had to go looking for the tab with the number in their head (P3-180).
    private void ThreatCard_MouseLeftButtonUp(object sender, System.Windows.Input.MouseButtonEventArgs e) => SelectTab(3);

    private const int ConnectionLogTab = 2;

    /// The counting cards open the rows they count. The log follows the
    /// period chosen here, so it opens on the same period.
    private void LogCard_MouseLeftButtonUp(object sender, System.Windows.Input.MouseButtonEventArgs e) => SelectTab(ConnectionLogTab);

    private void LogCard_KeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (!IsPress(e)) return;
        SelectTab(ConnectionLogTab);
    }

    private static bool IsPress(System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key is not (System.Windows.Input.Key.Enter or System.Windows.Input.Key.Space)) return false;
        e.Handled = true;
        return true;
    }

    /// The gaps are drawn on the timeline; the card points the reader there.
    private void CoverageCard_MouseLeftButtonUp(object sender, System.Windows.Input.MouseButtonEventArgs e) => FlashTimeline();

    private void CoverageCard_KeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (IsPress(e)) FlashTimeline();
    }

    private System.Windows.Threading.DispatcherTimer? timelineFlash;

    private void FlashTimeline()
    {
        TimelineCard.BringIntoView();
        TimelineCard.SetResourceReference(Border.BorderBrushProperty, "AccentBrush");
        TimelineCard.BorderThickness = new Thickness(3);
        timelineFlash?.Stop();
        timelineFlash = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromSeconds(1.6) };
        timelineFlash.Tick += (_, _) =>
        {
            timelineFlash?.Stop();
            TimelineCard.ClearValue(Border.BorderBrushProperty);
            TimelineCard.ClearValue(Border.BorderThicknessProperty);
        };
        timelineFlash.Start();
    }

    /// When the period was not watched, longest first.
    private static FrameworkElement CoverageGapList(PeriodAnalysis data)
    {
        const int shown = 5;
        var panel = new StackPanel { Width = 320 };
        var gaps = data.MonitoringGaps.OrderByDescending(gap => gap.End - gap.Start).ToList();
        if (gaps.Count == 0)
        {
            panel.Children.Add(new TextBlock { Text = LocalizationManager.Text("WatchedWholePeriod"), FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
            return panel;
        }
        panel.Children.Add(new TextBlock { Text = LocalizationManager.Text("NotWatchedLongestFirst"), FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        foreach (var gap in gaps.Take(shown))
            panel.Children.Add(new TextBlock
            {
                Text = $"{gap.Start.LocalDateTime.ToString("g", CultureInfo.CurrentCulture)}  ·  {FormatDuration((gap.End - gap.Start).TotalSeconds)}",
                Margin = new Thickness(0, 3, 0, 0),
            });
        if (gaps.Count > shown)
            panel.Children.Add(SecondaryNote(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("ShorterGapsNotListed"), gaps.Count - shown)));
        panel.Children.Add(SecondaryNote(LocalizationManager.Text("ClickToShowGaps")));
        return panel;
    }

    private static TextBlock SecondaryNote(string text)
    {
        var note = new TextBlock { Text = text, FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 6, 0, 0) };
        note.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
        return note;
    }

    /// The period the honeypot card counts: the one the other cards show.
    private (DateTimeOffset From, DateTimeOffset To)? honeypotPeriod;

    /// The attempts are kept by the service apart from the database, so they
    /// are counted here for the period on the screen. A dash when nothing was
    /// watched and nothing came: zero would say the ports were watched and quiet.
    private void RenderHoneypotCard()
    {
        if (HoneypotCount is null || shownDecoyWatch is not { } status) return;
        if (honeypotPeriod is not { } period) { ShowDecoyInsight(status); return; }
        IReadOnlyList<DecoyAttempt> attempts = status.State == DecoyWatch.SwitchedOff ? [] : DecoyAttemptLog.InPeriod(status.Attempts, period.From, period.To);
        var dropped = DecoyAttemptLog.MayHaveDropped(status.Attempts, period.From);
        HoneypotCount.Text = attempts.Count == 0 && status.State != DecoyWatch.Watching ? "—"
            : dropped ? $"≥ {attempts.Count:N0}" : attempts.Count.ToString("N0", CultureInfo.CurrentCulture);
        AnomalyDetailView.Attach(HoneypotCard, DecoyWatchView.Period(status, attempts, dropped));
        AutomationProperties.SetName(HoneypotCard, $"{LocalizationManager.Text("HoneypotsMetric")}: {HoneypotCount.Text}");
        ShowDecoyInsight(status);
    }

    private FindingCard? decoyCard;

    /// The same count beside the four on Insights. The card stays the one it
    /// was, so what it opened stays open.
    private void ShowDecoyInsight(DecoyWatchStatus status)
    {
        if (decoyCard is null)
        {
            IReadOnlyList<DecoyAttempt> reading = [];
            decoyCard = new("honeypots", new Grid(), "", false, _ => DecoyWatchView.Insight(shownDecoyWatch ?? DecoyWatchStatus.Unknown, Mutes), 460);
            decoyCard.Face.Padding = new Thickness(14);
            decoyCard.Face.SetResourceReference(ToolTipProperty, "DecoyInsightHint");
            // One that comes in while it is open stays unseen.
            decoyCard.Opened += () => reading = shownDecoyWatch?.Unseen ?? [];
            decoyCard.Closed += () => MarkDecoysSeen(reading);
            DecoyInsight.Child = decoyCard;
        }
        decoyCard.Face.Content = DecoyWatchView.Glance(status, HoneypotCount.Text);
        AutomationProperties.SetName(decoyCard.Face, $"{LocalizationManager.Text("HoneypotsName")}: {HoneypotCount.Text}, {LocalizationManager.Text(status.ShortKey)}"
            + (status.Unseen.Count > 0 ? $", {string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DecoyNewFormat"), DecoySeenAttempts.Devices(status.Unseen))}" : "")
            + (status.ShownInternet is { } internet ? $", {LocalizationManager.Text(internet.HasArrivals ? "InternetArrivingTitle" : "InternetDirectTitle")}" : ""));
    }

    private void MarkDecoysSeen(IReadOnlyList<DecoyAttempt> read)
    {
        if (read.Count == 0 || shownDecoyWatch is not { } status) return;
        DecoyWatchStatus.MarkSeen(read, status.Attempts);
        SetDecoyWatch(status.WithUnseenNow());
        (System.Windows.Application.Current as App)?.RefreshTrayText();
    }

    private void HoneypotCard_MouseLeftButtonUp(object sender, System.Windows.Input.MouseButtonEventArgs e) => OpenHoneypots();

    private void HoneypotCard_KeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (IsPress(e)) OpenHoneypots();
    }

    private void OpenHoneypots()
    {
        CloseInvestigation();
        SelectTab(InsightsTab);
        InsightsList.ScrollToTop();
        Dispatcher.BeginInvoke(() => decoyCard?.Open(), System.Windows.Threading.DispatcherPriority.Loaded);
    }

    /// How much of the period was actually watched: a proportion, or nothing
    /// when there is no answer yet.
    ///
    /// The card was written from three places, and two of them put a word in
    /// it -- "monitoring", "needs attention", "monitoring stopped" -- while the
    /// third put a percentage. Whichever updater ran last won, so the same
    /// state showed "99.1%" and "monitoring" by turns while the sentence under
    /// the card went on quoting the percentage either way: one screen giving
    /// two answers to the same question.
    ///
    /// The word was never this card's to show. It is the badge's, and the
    /// badge already carries it twice on this screen -- beside the title and
    /// under the period summary. Taking a ratio rather than a string is what
    /// stops it coming back.
    private void SetCoverage(double? ratio) =>
        CoverageValue.Text = ratio is not { } value ? "—"
            : value >= 0.999999999
                ? "100%"
                : $"{Math.Min(value, 0.999):P1}";

    internal void ApplyMonitoringStatusFromTray(bool enabled, bool healthy, bool hasActiveCoverage, string? issueCode, string? issueAction) =>
        // The state goes to the badge. Whether monitoring is running says
        // nothing about how much of the period was covered, which is what this
        // card is asked for, and the analysis answers that on its own.
        SetMonitoringState(healthy, enabled, issueCode, issueAction);

    internal void ApplyMonitoringUnavailableFromTray(DateTimeOffset? lastConfirmedAt)
    {
        SetMonitoringUnavailable(lastConfirmedAt);
        SetDecoyWatch((shownDecoyWatch ?? DecoyWatchStatus.Unknown) with { State = null });
        // Not the last figure: it was true of a period this one cannot vouch
        // for. The badge says the status could not be read.
        SetCoverage(null);
    }

    private async void Refresh_Click(object sender, RoutedEventArgs e)
    {
        // The rest reads the other tabs, and this one is what the reader sees.
        if (MainTabs.SelectedIndex == InsightsTab) await RefreshVisibleAsync();
        await RefreshAllAsync();
    }
    private async void PeriodChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!IsLoaded || PeriodChoice.SelectedItem is not ComboBoxItem item || !int.TryParse(item.Tag?.ToString(), out selectedMinutes)) return;
        if (!loadingSettings) AgentSettings.PeriodMinutes = selectedMinutes;
        threatReadAt = DateTimeOffset.MinValue;
        await RefreshVisibleAsync();
    }

    private async void AnalysisChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!IsLoaded) return;
        if (!loadingSettings)
        {
            AgentSettings.Metric = MetricChoice.SelectedIndex == 1 ? "bytes" : "connections";
            AgentSettings.DestinationUnit = DestinationChoice.SelectedIndex == 1 ? "ip" : "name";
        }
        RenderAnalysis();
        await Task.CompletedTask;
    }

    private async Task RefreshAllAsync()
    {
        await RefreshStatusAsync();
        await RefreshNetworkAsync();
        await RefreshFlowsAsync();
        await RefreshThreatsAsync();
        RefreshNotifications();
    }

    /// Every refresh of the shown tab, whatever asked for it, sets when the
    /// timer may ask next (RefreshPacing).
    private async Task RefreshVisibleAsync()
    {
        var started = Stopwatch.GetTimestamp();
        // "Today" on the notification history is read when it is drawn. A
        // window left open over midnight kept showing yesterday's counts as
        // today's until something else redrew it.
        if (notificationsShownFor != DateTime.Today) RefreshNotifications();
        try { await RefreshShownTabAsync(); }
        finally { visibleRefreshDueAt = DateTimeOffset.UtcNow + RefreshPacing.After(Stopwatch.GetElapsedTime(started), IsActive); }
    }

    private Task RefreshShownTabAsync() => MainTabs.SelectedIndex switch
    {
        0 => RefreshNetworkAndDeliveryAsync(),
        1 => RefreshInsightsAsync(),
        2 => RefreshFlowsAsync(),
        3 => DateTimeOffset.UtcNow - threatReadAt >= EnrichmentRefreshInterval ? RefreshThreatsAsync() : Task.CompletedTask,
        _ => RefreshStatusAsync(),
    };

    /// The summary on this tab says when Hub delivery is stuck, and how long
    /// for, from the delivery status. That status used to be read only with
    /// the settings tab or a full refresh, so the sentence kept the queue it
    /// had once seen: "stuck for 7 hours 53 minutes, 47 waiting" while the Hub
    /// had acknowledged a batch seconds earlier. Read it with the tab it is
    /// shown on.
    /// The globe card's title and its view switch share one line only while
    /// both fit. The switch is a fixed 240 wide, so on a short window -- where
    /// the card is narrowed with the globe column -- the title used to be cut
    /// to "通信の行" and the line under it to half a sentence. Measured, not
    /// guessed from a breakpoint: the title's length differs by language.
    /// Also when the switch alone changes, as it does with the language: the
    /// header may keep its size then, and the title was cut short.
    private void GlobeCardHeader_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        GlobeCardTitle.Measure(new System.Windows.Size(double.PositiveInfinity, double.PositiveInfinity));
        GlobeViewChoice.Measure(new System.Windows.Size(double.PositiveInfinity, double.PositiveInfinity));
        // The switch grows past its least width when its labels are longer, as they
        // are in English, so it is measured too. Without its margin, which a
        // desired size includes and which depends on the answer: counted, the
        // switch moved up and down without end at some widths, and the globe
        // below it grew and shrank.
        var switchWidth = GlobeViewChoice.DesiredSize.Width - GlobeViewChoice.Margin.Left - GlobeViewChoice.Margin.Right;
        var fits = GlobeCardTitle.DesiredSize.Width + 12 + switchWidth <= GlobeCardHeader.ActualWidth;
        Grid.SetRow(GlobeViewChoice, fits ? 0 : 1);
        Grid.SetColumn(GlobeViewChoice, fits ? 1 : 0);
        Grid.SetColumnSpan(GlobeViewChoice, fits ? 1 : 2);
        GlobeViewChoice.HorizontalAlignment = fits ? System.Windows.HorizontalAlignment.Stretch : System.Windows.HorizontalAlignment.Left;
        GlobeViewChoice.Margin = fits ? new Thickness(12, 0, 0, 0) : new Thickness(0, 8, 0, 4);
    }

    private async Task RefreshNetworkAndDeliveryAsync()
    {
        await RefreshDeliveryStatusAsync();
        if (HubSettingsSection.IsVisible) await RefreshOutboundSharingAsync();
        await RefreshNetworkAsync();
    }

    /// The places reached in the last hour, or null when the period is no
    /// longer than that. Without an answer the globe shows as it always did.
    private async Task<IReadOnlyList<GlobePoint>?> ReadLastHourAsync()
    {
        if (!GlobeLastHour.Applies(selectedMinutes)) return null;
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "globe", minutes = GlobeLastHour.Minutes }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            return document.RootElement.GetProperty("data").Deserialize<List<GlobePoint>>();
        }
        catch (Exception exception) when (exception is not OperationCanceledException) { return null; }
    }

    /// Says what the brighter lines are, only while there are such lines.
    /// In the line under the card's title: a line of its own below the globe
    /// took the height from the globe.
    private void ReconcileGlobeRecentNote() =>
        GlobeRecentNote.Text = Globe.MarksRecent && Globe.HasHome && currentGlobePoints.Count > 0 && Globe.Visibility == Visibility.Visible
            ? LocalizationManager.Text("GlobeRecentLines") : string.Empty;

    private async Task RefreshNetworkAsync()
    {
        try
        {
            currentAnalysis = await ReadAnalysisAsync(selectedMinutes);
            RenderAnalysis();
            var globeResponse = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "globe", minutes = selectedMinutes }), lifetime.Token);
            using var globeDocument = JsonDocument.Parse(globeResponse);
            currentGlobePoints = globeDocument.RootElement.GetProperty("data").Deserialize<List<GlobePoint>>() ?? [];
            lastHourGlobePoints = await ReadLastHourAsync();
            Globe.SetPoints(currentGlobePoints, lastHourGlobePoints);
            ReconcileGlobeRecentNote();
            DescribeGlobe();
            if (DateTimeOffset.UtcNow - countryHistoryReadAt >= EnrichmentRefreshInterval)
                await RefreshCountryHistoryAsync();
            GlobeCaption.Text = currentGlobePoints.Count == 0
                ? allTimeCountryCount == 0 ? GlobeUnavailableText()
                    : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("GlobeHistoryOnly"), allTimeCountryCount)
                : allTimeCountryCount == 0 ? string.Empty
                : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("GlobeShadedCountries"), allTimeCountryCount);
            AutomationProperties.SetHelpText(Globe, GlobeCaption.Text);
            if (DateTimeOffset.UtcNow - threatReadAt >= EnrichmentRefreshInterval)
                await RefreshThreatsAsync();
            NetworkLastUpdated.Text = string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("NetworkUpdatedAt"), DateTime.Now.ToString("T", CultureInfo.CurrentCulture));
        }
        catch (Exception exception)
        {
            // First shown in the "last updated" line, which is twelve grey
            // pixels with its live region switched off. The reader on the
            // machine said the whole thing "felt instantaneous" -- the text
            // was there for fifty seconds and they never saw it.
            //
            // The state chip is where a reader looks to know whether this is
            // working, it is a live region, and while a migration ran it went
            // on saying 監視 because the last successful poll said so. That is
            // the same "Running is a lie" this was written to fix, reaching
            // the window.
            //
            // One reading for the chip and the sentence, so they cannot
            // disagree; and a third word for a migration whose service is
            // gone, which is neither running nor failed.
            var migration = MigrationDisplay.Describe();
            if (migration is not null)
            {
                var chip = migration.State switch
                {
                    MigrationState.Failed => "MigrationFailedState",
                    MigrationState.Interrupted => "MigrationInterruptedState",
                    _ => "MigrationState",
                };
                SetMonitoringBadgeText(LocalizationManager.Text(chip));
                CoverageNote.Text = migration.Text;
                ToolTipService.SetToolTip(CoverageNote, migration.Text);
                AutomationProperties.SetHelpText(CoverageNote, migration.Text);
                NetworkLastUpdated.Text = LocalizationManager.Text(chip);
                LogStatus.Text = migration.Text;
                return;
            }
            NetworkLastUpdated.Text = LocalizationManager.Text("CannotConnect");
            LogStatus.Text = AgentFailure.Connection(exception);
        }
    }

    private async Task RefreshCountryHistoryAsync()
    {
        var allResponse = await AgentIpcClient.RequestAsync(
            JsonSerializer.Serialize(new { v = 1, op = "country-history", scope = "all" }), lifetime.Token);
        using var allDocument = JsonDocument.Parse(allResponse);
        var allRows = allDocument.RootElement.GetProperty("data").Deserialize<List<CountryHistoryRow>>() ?? [];
        allTimeCountryCount = allRows.Count;
        allCountryCodes = allRows.Select(row => row.CountryCode).ToHashSet(StringComparer.OrdinalIgnoreCase);
        Globe.SetVisitedCountries(allRows.Select(row => row.CountryCode));
        CountryMap.SetVisitedCountries(allRows.Select(row => row.CountryCode));
        ExpandedCountryList.ItemsSource = allRows.Select(CountryHistoryDisplayRow.From).ToArray();
        ExpandedCountryCount.Text = string.Format(CultureInfo.CurrentCulture,
            LocalizationManager.Text("CountryAtlasCount"), CountryMap.MappedCountryCount, allRows.Count);
        AutomationProperties.SetHelpText(CountryMap, ExpandedCountryCount.Text);
        CountryList.ItemsSource = allRows.Select(CountryHistoryDisplayRow.From).ToArray();
        CountryEmptyNote.Visibility = allRows.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        countryHistoryReadAt = DateTimeOffset.UtcNow;
    }

    /// <param name="now">Whether the reader is waiting for it, rather than a timer.</param>
    private async Task RefreshFlowsAsync(bool now = false)
    {
        // Paused means paused: no read, no query, no work. Holding the picture
        // while still asking for it would spend the same effort to show less.
        // Another application, or period of it, is another question: it is read.
        // One record of an AI answer is on the screen, not the log.
        if (logQuote is not null) return;
        if (logPaused && LogQuestion == logReadFor || logSnapshotReading || logStreaming) return;
        var question = LogQuestion;
        // These read the whole period. A slow one is repeated less often, so
        // that it takes the service a fortieth of its time at most.
        if (!now && question == logReadFor && question.Filters.Any && DateTimeOffset.UtcNow - rawFlowsReadAt < logReadTook * 40) return;
        logSnapshotReading = true;
        try
        {
            var began = System.Diagnostics.Stopwatch.GetTimestamp();
            var snapshot = await ReadLogSnapshotAsync(question, lifetime.Token);
            logReadTook = System.Diagnostics.Stopwatch.GetElapsedTime(began);
            logReadFor = question;
            if (logPaused) logPausedAt = DateTimeOffset.UtcNow;
            rawFlows = snapshot.Rows;
            rawFlowsReadAt = DateTimeOffset.UtcNow;
            logCursor = snapshot.Cursor;
            logOmitted = 0;
            PopulateCountryFilter();
            ApplyLogFilter();
            ReconcileLogStream();
        }
        catch (Exception exception) { if (logQuote is null) LogStatus.Text = AgentFailure.Connection(exception); return; }
        finally { logSnapshotReading = false; }
        // Another application was asked for while this one was being read.
        if (LogQuestion != logReadFor) { await RefreshFlowsAsync(); return; }
        await RefreshCountriesAsync();
    }

    /// For render-check: the log as after an answer to what is asked now, or
    /// while that answer is still on its way.
    internal string ShowLogRows(IReadOnlyList<RecentFlow> rows, bool answered, IReadOnlyList<string> countries)
    {
        (rawFlows, rawFlowsReadAt, logReadFor) = (rows, DateTimeOffset.UtcNow, answered ? LogQuestion : LogAsk.Newest);
        logCountries.Keys = countries;
        PopulateCountryFilter();
        ApplyLogFilter();
        return LogStatus.Text;
    }

    private async Task RefreshCountriesAsync()
    {
        var minutes = selectedMinutes;
        if (logCountries.Minutes == minutes && DateTimeOffset.UtcNow - logCountries.At < TimeSpan.FromMinutes(5)) return;
        // Before the answer, so that two are not asked for at once.
        logCountries = (minutes, DateTimeOffset.UtcNow, logCountries.Keys);
        try
        {
            using var document = JsonDocument.Parse(await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "log-countries", minutes }), lifetime.Token));
            if (document.RootElement.TryGetProperty("data", out var data) && logCountries.Minutes == minutes)
                logCountries.Keys = data.Deserialize<string[]>() ?? [];
        }
        catch (Exception) { return; } // The rows shown still fill the filter.
        PopulateCountryFilter();
    }

    private string AppFilterText => AppFilter.Text.Trim();

    /// What the log is asked for. Without a filter it is the newest rows,
    /// whatever the period.
    private LogAsk LogQuestion
    {
        get
        {
            var typed = AppFilterText;
            var filters = new LogFilters(DestinationFilter.Text.Trim(), PortFilter.Text.Trim(), SelectedTag(CountryFilter),
                SelectedTag(ProtocolFilter), SelectedTag(VolumeFilter), SelectedTag(CollectorFilter));
            return new(typed, typed.Length > 0 && typed == chosenApplication, typed.Length > 0 || filters.Any ? selectedMinutes : 0,
                filters, SelectedLimit(), ObservationGrain);
        }
    }

    internal sealed record LogAsk(string Application, bool Exact, int Minutes, LogFilters Filters, int Limit, bool Events)
    {
        public static readonly LogAsk Newest = new("", false, 0, LogFilters.None, 0, false);
        public int Active => Filters.Count + (Application.Length > 0 ? 1 : 0);
    }

    /// A picked application is that one only: picking "codex" must not list
    /// "codex-helper" too. Typed text is looked for anywhere in the name.
    private static bool IsOf(RecentFlow flow, LogAsk question) =>
        question.Application.Length == 0
        || (question.Exact ? flow.ProcessName == question.Application
            : flow.ProcessName?.Contains(question.Application, StringComparison.CurrentCultureIgnoreCase) ?? false);

    private async Task<PeriodAnalysis> ReadAnalysisAsync(int minutes)
    {
        var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "analysis", minutes }), lifetime.Token);
        using var document = JsonDocument.Parse(response);
        return document.RootElement.GetProperty("data").Deserialize<PeriodAnalysis>() ?? throw new InvalidDataException("Missing analysis response.");
    }

    private bool IsByteMetric => MetricChoice.SelectedIndex == 1;

    private void RenderAnalysis()
    {
        if (currentAnalysis is not { } data) return;
        ConnectionCount.Text = data.Connections.ToString("N0");
        honeypotPeriod = (data.From, data.To);
        RenderHoneypotCard();
        AnomalyDetailView.Attach(CoverageCard, CoverageGapList(data));
        var namesDetail = DestinationNamesNote(data);
        DestinationNamesCard.ToolTip = namesDetail.Length == 0 ? null : AnomalyDetailView.Wrap(new TextBlock { Text = namesDetail, TextWrapping = TextWrapping.Wrap, Width = 360 });
        ApplicationCount.Text = data.Applications.ToString("N0");
        DestinationCount.Text = data.Destinations.ToString("N0");
        SentVolumeValue.Text = FlowRow.FormatBytes(data.BytesSent);
        ReceivedVolumeValue.Text = FlowRow.FormatBytes(data.BytesReceived);
        // A dash, not a zero, until the detector has a day of measured
        // windows: "none found" and "not yet able to say" are different
        // answers and a 0 would present the second as the first.
        OutboundAnomalyCount.Text = data.OutboundAnomalies > 0
            ? data.OutboundAnomalies.ToString("N0")
            : data.OutboundBaselineReady ? "0" : "—";
        // Which windows, how much against the usual, and who sent it -- where
        // the pointer rests on the card, not only how many (P3-180).
        AnomalyDetailView.Attach(OutboundAnomalyCard,
            AnomalyDetailView.List(data.OutboundAnomalyDetails, data.OutboundAnomalies, data.OutboundBaselineReady, data.OutboundBaseline, data.OutboundCandidates));
        SetCoverage(data.CoverageRatio);
        StorageSummary.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("StorageSummary"), data.StoredFlows.ToString("N0"), FlowRow.FormatBytes(data.StorageBytes));
        MonitoringSince.Text = data.MonitoringStartedAt is { } started ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("MonitoringSince"), started.LocalDateTime.ToString("g")) : string.Empty;
        var coverageNote = data.CoverageRatio < 0.999999999
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("PartialCoverage"), Math.Min(data.CoverageRatio, 0.999))
            : string.Empty;
        // The counts above can start later than the period does.
        var recordedNote = RecordedFromNote(data) ?? string.Empty;
        var sleepNote = data.SleepSeconds > 0
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("SleepCoverage"), FormatDuration(data.SleepSeconds))
            : string.Empty;
        // Said once, beside the totals it affects. A bare "+ N not measured"
        // tells someone a number is short without telling them whether to wait
        // for it, and the reason here is not the reason the Mac gives: on
        // Windows every observed flow carries its bytes, and the ones that do
        // not are the connections that were already open when monitoring began.
        var unmeasuredNote = data.ConnectionsWithoutBytes > 0
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("UnmeasuredReason"), data.ConnectionsWithoutBytes)
            : string.Empty;
        // Delivery, but only when it is stuck.
        //
        // Measured over a day: the queue sat unacknowledged for up to twelve
        // minutes while the backlog grew from 1,348 to 2,751, four separate
        // times. The Agent noticed every one of them and raised an outage
        // notification, and every one was suppressed -- HubDelivery is the
        // only category that defaults to off. It was detected, recorded, and
        // told to nobody.
        //
        // The same grace the notification uses, so the screen and the alert
        // cannot disagree about whether delivery is stuck.
        var deliveryNote = deliveryOldestPendingAt is { } stuckSince
            && DateTimeOffset.UtcNow - stuckSince >= DeliveryNotificationTracker.OutageGrace
            && !DeliveryNotificationTracker.IsMakingProgress(deliveryLastAcknowledgedAt, DateTimeOffset.UtcNow)
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DeliveryBackedUp"),
                FormatDuration((DateTimeOffset.UtcNow - stuckSince).TotalSeconds), deliveryPending)
            : string.Empty;

        RenderDestinationNames(data);
        // Why the two shares differ, said once and at full width. The chart is
        // sorted by connections, and the destinations without names -- LAN
        // hosts, broadcast, multicast -- are the ones with enormous connection
        // counts, so a high share by destination sits above a picture that is
        // mostly addresses.
        var nameNote = DestinationNamesNote(data);

        // Hours folded before the Agent could tell outbound from local are
        // still counted, and saying nothing about them would present a mixed
        // figure as a clean one. They age out; the sentence goes with them.
        var unseparatedNote = data.IncludesUnseparatedHours
            ? LocalizationManager.Text("UnseparatedHours") : string.Empty;

        // Said, not silently subtracted. The tiles count where traffic went,
        // and a flow to 127.0.0.1 did not go anywhere -- but leaving it out
        // without saying so turns a smaller number into an unexplained one.
        var localNote = data.LocalConnections > 0
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("LocalTrafficExcluded"),
                data.LocalConnections, data.LocalDestinations)
            : string.Empty;
        // Keep the card scannable even when every caveat applies. The two
        // highest-priority facts are visible; the full wording stays available
        // on hover and to screen readers. The two-line height cap in XAML
        // also covers narrow windows and unexpectedly long localized numbers.
        var visibleNotes = new[]
        {
            (Full: deliveryNote, Short: deliveryNote.Length == 0 ? string.Empty :
                LocalizationManager.Text("DeliveryBackedUpShort")),
            (Full: recordedNote, Short: recordedNote),
            (Full: coverageNote, Short: coverageNote.Length == 0 ? string.Empty :
                LocalizationManager.Text("PartialCoverageShort")),
            (Full: unmeasuredNote, Short: unmeasuredNote.Length == 0 ? string.Empty :
                LocalizationManager.Text("UnmeasuredReasonShort")),
            (Full: localNote, Short: localNote.Length == 0 ? string.Empty :
                LocalizationManager.Text("LocalTrafficExcludedShort")),
            (Full: unseparatedNote, Short: unseparatedNote.Length == 0 ? string.Empty :
                LocalizationManager.Text("UnseparatedHoursShort")),
            (Full: nameNote, Short: nameNote.Length == 0 ? string.Empty :
                readsHostnames
                    ? LocalizationManager.Text(connectionNames.Enabled ? "DestinationNamesShortRead" : "DestinationNamesShort")
                    : LocalizationManager.Text("DestinationNamesOffDetail")),
            (Full: sleepNote, Short: sleepNote.Length == 0 ? string.Empty :
                LocalizationManager.Text("SleepCoverageShort"))
        }.Where(note => note.Full.Length > 0).ToArray();
        CoverageNote.Text = string.Join(Environment.NewLine, visibleNotes.Take(2).Select(note => note.Short));
        var fullNotes = string.Join(Environment.NewLine, visibleNotes.Select(note => note.Full));
        ToolTipService.SetToolTip(CoverageNote, fullNotes.Length == 0 ? null : fullNotes);
        AutomationProperties.SetHelpText(CoverageNote, fullNotes);
        var names = DestinationChoice.SelectedIndex == 0;
        FlowDiagram.SetItems(data.Links, IsByteMetric, names);
        Timeline.SetItems(data.Timeline, IsByteMetric, data.From, data.To, data.SleepPeriods, data.BucketCount, data.MonitoringGaps);
        DescribeCharts(data);
        SleepLegend.Visibility = data.SleepPeriods.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        // The legend says how much, because the band alone cannot: a gap
        // drawn at its minimum width looks the same whether it lasted ten
        // seconds or three minutes.
        MonitoringGapLegend.Visibility = data.MonitoringGaps.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        FitTimelineLegend();
        FlowCaption.Text = IsByteMetric ? LocalizationManager.Text("RibbonBytes") : LocalizationManager.Text("RibbonConnections");
        TimelineCaption.Text = IsByteMetric ? LocalizationManager.Text("TimelineBytes") : LocalizationManager.Text("TimelineTotal");
        AutomationProperties.SetHelpText(FlowDiagram, FlowCaption.Text);
        AutomationProperties.SetHelpText(Timeline, TimelineCaption.Text);
    }

    /// Public because the render check asserts on it; it is a pure formatter.
    /// How many destinations arrived with a name, and how many did not.
    ///
    /// Written because a reader turned the setting on, saw addresses in the
    /// chart, and concluded it had not worked. Names come from DNS the PC
    /// already made -- Secure DNS, an address typed in directly, or a
    /// connection older than the monitoring all leave nothing to read, and
    /// falling back to the address is correct. What was missing was any way
    /// to tell that apart from a broken setting.
    ///
    /// So a low share is shown in the ordinary colour. It is a fact about the
    /// traffic, not a fault, and colouring it as one would teach the reader
    /// to ignore the colour.
    private void RenderDestinationNames(PeriodAnalysis data)
    {
        if (DestinationNameShare is null) return;
        DestinationNameShare.Text = !readsHostnames
            ? LocalizationManager.Text("DestinationNamesOff")
            // An em dash, not 0%: nothing was asked of the resolver, so
            // nothing failed. Zero over zero is not zero.
            : data.Destinations == 0
                ? "—"
                : ((double)data.NamedDestinations / data.Destinations).ToString("P0", CultureInfo.CurrentCulture);
    }

    /// The counts behind the tile, and why the chart can disagree with it.
    ///
    /// In the note rather than under the figure, because a tile a fifth of the
    /// card wide holds a number and nothing else -- the first attempt put a
    /// wrapping sentence in one and it grew the row until it covered the text
    /// beneath. Every other tile here is a label and a value, and this one is
    /// now the same shape and the same size as the rest.
    private string DestinationNamesNote(PeriodAnalysis data)
    {
        if (!readsHostnames) return LocalizationManager.Text("DestinationNamesOffDetail");
        if (data.Destinations == 0) return string.Empty;
        // Both shares, because the chart below is sorted by connections and
        // the two are nothing like each other: 85% and 11% on this machine.
        // The destinations that resolve are the majority, and the ones that
        // do not carry almost all the traffic.
        var byConnections = data.Connections == 0
            ? string.Empty
            : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DestinationNamesByConnections"),
                ((double)data.NamedConnections / data.Connections).ToString("P0", CultureInfo.CurrentCulture));
        return string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DestinationNamesDetail"),
            data.NamedDestinations, data.Destinations) + byConnections
            + (connectionNames.Enabled ? string.Empty : LocalizationManager.Text("DestinationNamesBrowsers"));
    }

    public static string FormatDuration(double seconds)
    {
        // Under a minute, say seconds.
        //
        // This used to floor at one minute, which was harmless while sleep was
        // the only caller -- nobody sleeps a PC for eleven seconds. Monitoring
        // gaps are routinely that short: a service restart is five seconds,
        // and two of them read as "1 minute", overstating by more than five
        // times.
        //
        // The band's width is already a deliberate overstatement, drawn at a
        // floor so a sub-pixel outage still reaches the screen. This legend is
        // what corrects for it, so it is the one place that has to be exact.
        if (seconds < 60)
            return string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DurationSeconds"),
                Math.Max(1, (int)Math.Round(seconds, MidpointRounding.AwayFromZero)));
        var minutes = (int)Math.Round(seconds / 60, MidpointRounding.AwayFromZero);
        return minutes >= 60
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DurationHoursMinutes"), minutes / 60, minutes % 60)
            : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DurationMinutes"), minutes);
    }

    private bool showAllCandidates;
    private string? shownCandidates;
    internal void ShowRecordedFrom(PeriodAnalysis analysis)
    {
        InsightRecordedFrom.Text = RecordedFromNote(analysis) ?? "";
        InsightRecordedFrom.Visibility = InsightRecordedFrom.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
    }

    private string? shownAnomalies;
    /// Which anomalies the reader has open or closed, by window start.
    private readonly Dictionary<DateTimeOffset, bool> openAnomalies = [];

    /// Drawn again only when something in it changed, for the same reason as
    /// the candidates: a redraw closes what the reader had opened.
    private void ShowOutboundAnomalies(PeriodAnalysis analysis)
    {
        var shown = $"{LocalizationManager.Text("AnomaliesInPeriod")}|{analysis.OutboundAnomalies}|{JsonSerializer.Serialize(analysis.OutboundAnomalyDetails)}";
        if (shown == shownAnomalies) return;
        shownAnomalies = shown;
        var card = AnomalyDetailView.Card(analysis.OutboundAnomalyDetails, analysis.OutboundAnomalies, openAnomalies);
        OutboundAnomaliesInsight.Child = card;
        OutboundAnomaliesInsight.Visibility = card is null ? Visibility.Collapsed : Visibility.Visible;
    }

    /// The analysis Insights shows, to tell it from one another tab has read since.
    private PeriodAnalysis? insightsAnalysis;
    private int insightsRequest;

    private async Task RefreshInsightsAsync()
    {
        _ = CheckBedrockSignInAsync();
        var request = ++insightsRequest;
        try
        {
            var current = currentAnalysis is { } held && (held.To - held.From).TotalMinutes == selectedMinutes
                && RefreshPacing.MayShowHeld(held.To, DateTimeOffset.UtcNow, ReferenceEquals(held, insightsAnalysis))
                ? held : await ReadAnalysisAsync(selectedMinutes);
            var previousResponse = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "analysis", minutes = selectedMinutes, offsetMinutes = selectedMinutes }), lifetime.Token);
            using var previousDocument = JsonDocument.Parse(previousResponse);
            var previous = previousDocument.RootElement.GetProperty("data").Deserialize<PeriodAnalysis>();
            // Another refresh started since, for an answer or another period.
            if (request != insightsRequest) return;
            currentAnalysis = insightsAnalysis = current;
            previousAnalysis = previous;
            previous = current.Comparable(previous);
            ShowRecordedFrom(current);
            InsightConnections.Text = current.Connections.ToString("N0");
            InsightApplications.Text = current.Applications.ToString("N0");
            InsightDestinations.Text = current.Destinations.ToString("N0");
            InsightBytes.Text = FlowRow.FormatBytes(current.Bytes);
            InsightConnectionsDelta.Text = InsightDelta(current.Connections, previous?.Connections ?? 0);
            InsightApplicationsDelta.Text = InsightDelta(current.Applications, previous?.Applications ?? 0);
            InsightDestinationsDelta.Text = InsightDelta(current.Destinations, previous?.Destinations ?? 0);
            InsightUnmeasured.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("InsightUnmeasuredFormat"), current.ConnectionsWithoutBytes);
            InsightChanges.Show(InsightChangeSummaryText(current.Connections, previous?.Connections ?? 0), Movement.Of(current, previous, link => link.Application),
                Movement.Of(current, previous, link => link.DestinationName), previous is { Connections: > 0 });
            honeypotPeriod = (current.From, current.To);
            RenderHoneypotCard();
            ShowOutboundAnomalies(current);
            ShowFindings(current.OutboundCandidates, current.DailyChanges);
            RenderInvestigation();
            RefreshAiSurface();
        }
        catch (Exception exception) { InsightChanges.Show(AgentFailure.Connection(exception), [], [], false); }
    }

    /// Drawn again only when something in it changed: this tab refreshes every
    /// few seconds, and redrawing would drop a selection in the middle of
    /// copying a name.
    internal void ShowFindings(OutboundCandidateReport? report, DailyChangeReview? review)
    {
        DailyChangesCard.Visibility = report is null ? Visibility.Collapsed : Visibility.Visible;
        if (report is null)
        {
            shownCandidates = shownDailyChanges = null;
            return;
        }
        findings = (report, review);
        FindingsFilter.Visibility = findingFilter.IsActive || report.Candidates.Count > 0 || review is { Changes.Count: > 0 } or { SmallerUnusualHours.Count: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        ShowDailyChanges(report, review);
        OutboundCandidatesCard.Visibility = report.State == OutboundCandidateState.Learning ? Visibility.Collapsed : Visibility.Visible;
        ShowOutboundCandidates(report, (review?.Changes ?? []).Select(change => change.CandidateId).OfType<string>().ToHashSet(StringComparer.Ordinal));
    }

    private (OutboundCandidateReport Report, DailyChangeReview? Review)? findings;
    private FindingFilter findingFilter = FindingFilter.None;

    /// Kept while the window is open and no longer: a list that opens with
    /// something hidden from days ago would be read as all there is.
    private void FindingsFilter_Changed(object sender, RoutedEventArgs e)
    {
        // The first selection arrives while the window is still being built.
        if (FindingsClear is null) return;
        var filter = new FindingFilter(FindingsText.Text, Enum.Parse<FindingPeriod>((string)((ComboBoxItem)FindingsPeriod.SelectedItem).Tag));
        if (filter == findingFilter) return;
        findingFilter = filter;
        FindingsClear.Visibility = filter.IsActive ? Visibility.Visible : Visibility.Collapsed;
        if (findings is { } shown) ShowFindings(shown.Report, shown.Review);
    }

    private void FindingsClear_Click(object sender, RoutedEventArgs e)
    {
        FindingsPeriod.SelectedIndex = 0;
        FindingsText.Clear();
        FindingsText.Focus();
    }

    private void ShowOutboundCandidates(OutboundCandidateReport report, IReadOnlySet<string> today)
    {
        var asked = $"{LocalizationManager.Text("WorthALook")}|{showAllCandidates}|{findingFilter}|";
        var shown = $"{asked}{string.Join(",", today.Order(StringComparer.Ordinal))}|{JsonSerializer.Serialize(report)}";
        if (shown == shownCandidates) return;
        // A note being written would go with the row it is in. The list waits
        // until the note is closed or its answer is given; what the reader
        // asked for here is still drawn at once.
        if (shownCandidates?.StartsWith(asked, StringComparison.Ordinal) == true && HasOpenNote(OutboundCandidatesCard)) return;
        shownCandidates = shown;
        OutboundCandidatesCard.Child = OutboundCandidatesView.Build(report, today, showAllCandidates, () =>
        {
            showAllCandidates = true;
            ShowOutboundCandidates(report, today);
        }, openFindings, (candidate, verdict, note) => _ = AnswerOutboundCandidateAsync(candidate, verdict, note),
            () => _ = ForgetOutboundAnswersAsync(), LoadOutboundEvidenceAsync, candidate => OpenInvestigation(new(candidate)), findingFilter);
    }

    private static bool HasOpenNote(DependencyObject root) => LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>().Any(child =>
        child is UIElement { Visibility: not Visibility.Visible } or Expander { IsExpanded: false } ? false
        : child is System.Windows.Controls.TextBox { IsReadOnly: false } || HasOpenNote(child));

    private string? shownDailyChanges;
    /// Which folds of the card are open, since it is drawn again every few
    /// minutes. What still wants an answer starts open.
    internal readonly HashSet<string> openFindings = new(StringComparer.Ordinal) { DailyChangesView.EarlierFold };

    /// Drawn again only when something in it changed, for the same reason as
    /// the list below it, and not under a card that is open.
    private void ShowDailyChanges(OutboundCandidateReport report, DailyChangeReview? review)
    {
        var shown = $"{LocalizationManager.Text("DailyChanges")}|{findingFilter}|{JsonSerializer.Serialize(review)}|{JsonSerializer.Serialize(report)}";
        if (shown == shownDailyChanges || Cards(TodayChanges).Any(card => card.IsOpen)) return;
        shownDailyChanges = shown;
        var used = Cards(TodayChanges).FirstOrDefault(card => card.IsKeyboardFocusWithin)?.Key;
        FindingsHead.Child = DailyChangesView.Head(review, report);
        TodayChanges.Child = DailyChangesView.Body(review, report, new(ShowApplicationInLog, candidate => OpenInvestigation(new(candidate)),
            (candidate, verdict, note) => _ = AnswerOutboundCandidateAsync(candidate, verdict, note), investigationNotes), openFindings, findingFilter);
        // The keyboard stays on the card that was just answered.
        if (used is not null && Cards(TodayChanges).FirstOrDefault(card => card.Key == used) is { } again)
            Dispatcher.BeginInvoke(() => again.Face.Focus(), System.Windows.Threading.DispatcherPriority.Loaded);
    }

    private static IEnumerable<FindingCard> Cards(DependencyObject root) => LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()
        .SelectMany(child => child is FindingCard card ? [card] : Cards(child));

    private InvestigationSubject? investigation;
    private string? shownInvestigation;
    private int investigationFrom;
    private double insightsOffset;
    private System.Windows.IInputElement? investigationOpener;
    private OutboundCandidateReview? investigationReview;
    /// Read once for each candidate opened: an answer draws the page again,
    /// and what was read does not change with it.
    private (string Id, Task<OutboundCandidateDetail?> Read)? investigationDetail;
    /// Notes being typed, by candidate, kept when the page is left.
    private readonly Dictionary<string, string> investigationNotes = new(StringComparer.Ordinal);

    /// One finding on its own page, over the list (P3-218). The list is only
    /// hidden, so going back finds its period, its folds and its place.
    /// <param name="quote">The sentence of an AI answer that led here.</param>
    internal void OpenInvestigation(InvestigationSubject subject, AiQuote? quote = null)
    {
        if (investigation is null) insightsOffset = InsightsList.VerticalOffset;
        investigationOpener = System.Windows.Input.Keyboard.FocusedElement;
        investigationFrom = MainTabs.SelectedIndex;
        investigation = subject;
        investigationDetail = null;
        // Opened from an answer it is that one, not the start of a round.
        investigationReview = quote is null && subject.Candidate is { } candidate
            ? OutboundCandidateReview.Open(candidate, currentAnalysis is { OutboundCandidates: { } report } analysis
                ? OutboundCandidateReview.Unanswered(report, analysis.DailyChanges) : [])
            : null;
        shownInvestigation = null;
        ShowInvestigationQueue();
        InsightsList.Visibility = Visibility.Collapsed;
        InvestigationPage.Visibility = Visibility.Visible;
        InvestigationPage.ScrollToTop();
        RenderInvestigation();
        _ = ShowInvestigationQuoteAsync(quote);
        if (MainTabs.SelectedIndex != InsightsTab) SelectTab(InsightsTab);
        Dispatcher.BeginInvoke(() => InvestigationBack.Focus(), System.Windows.Threading.DispatcherPriority.Loaded);
    }

    private void ShowInvestigationQueue()
    {
        InvestigationQueue.Visibility = investigationReview is { Queue.Count: > 1 } ? Visibility.Visible : Visibility.Collapsed;
        if (investigationReview is not { } review) return;
        InvestigationPosition.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("InvestigationPositionFormat"), review.Index + 1, review.Queue.Count);
        InvestigationPrevious.IsEnabled = review.HasPrevious;
        InvestigationNext.IsEnabled = review.HasNext;
    }

    /// Another candidate on the same page. Back still goes to where the first
    /// was opened.
    private void ShowInvestigation(OutboundCandidateReview review)
    {
        investigationReview = review;
        investigation = new(review.Current);
        investigationDetail = null;
        shownInvestigation = null;
        var used = System.Windows.Input.Keyboard.FocusedElement;
        ShowInvestigationQueue();
        // A button switched off at the end of the queue drops the keyboard.
        if (used is UIElement { IsEnabled: false }) InvestigationBack.Focus();
        InvestigationPage.ScrollToTop();
        RenderInvestigation();
    }

    private void InvestigationPrevious_Click(object sender, RoutedEventArgs e) { if (investigationReview is { } review) ShowInvestigation(review.Previous()); }
    private void InvestigationNext_Click(object sender, RoutedEventArgs e) { if (investigationReview is { } review) ShowInvestigation(review.Next()); }

    private Task<OutboundCandidateDetail?> InvestigationDetailAsync(OutboundCandidate candidate)
    {
        // A read that failed is tried again; one that found nothing too, since
        // the candidate may be back in the list.
        if (investigationDetail is { } held && held.Id == candidate.Id
            && (!held.Read.IsCompleted || held.Read is { IsCompletedSuccessfully: true, Result: not null })) return held.Read;
        var read = LoadOutboundDetailAsync(candidate);
        investigationDetail = (candidate.Id, read);
        return read;
    }

    /// Drawn again only when its answer or its place in the list changed: a
    /// redraw every few seconds would drop a note being typed.
    private void RenderInvestigation()
    {
        if (investigation is not { } subject) return;
        var report = currentAnalysis?.OutboundCandidates;
        var id = subject.Candidate?.Id;
        // Without a report nothing is known about the list, which is not the
        // same as the candidate having left it.
        var listed = id is null || report is null || report.Candidates.Any(candidate => candidate.Id == id);
        var judgment = id is null ? null : report?.Judgments.FirstOrDefault(item => item.CandidateId == id);
        var shown = $"{LocalizationManager.Text("InvestigationOpen")}|{listed}|{JsonSerializer.Serialize(judgment)}";
        if (shown == shownInvestigation) return;
        shownInvestigation = shown;
        InvestigationCard.Child = InvestigationDetailView.Build(subject, judgment, listed, DateTimeOffset.Now, ShowApplicationInLog,
            (candidate, verdict, note) => _ = AnswerOutboundCandidateAsync(candidate, verdict, note), InvestigationDetailAsync, investigationNotes);
    }

    /// Shows the list again without moving, for whatever opens it at a place
    /// of its own.
    private void CloseInvestigation()
    {
        if (investigation is null) return;
        investigation = null;
        investigationReview = null;
        investigationDetail = null;
        shownInvestigation = null;
        InvestigationCard.Child = null;
        _ = ShowInvestigationQuoteAsync(null);
        InvestigationPage.Visibility = Visibility.Collapsed;
        InsightsList.Visibility = Visibility.Visible;
    }

    /// Back to where the detail was opened: the same tab, the same place in
    /// the list, and the keyboard on what opened it.
    private void LeaveInvestigation()
    {
        if (investigation is null) return;
        CloseInvestigation();
        if (investigationFrom != InsightsTab) SelectTab(investigationFrom);
        var opener = investigationOpener;
        investigationOpener = null;
        Dispatcher.BeginInvoke(() =>
        {
            // The row may have been drawn again since; then there is nothing
            // to put the keyboard on, and the place still holds.
            if (opener is FrameworkElement { IsLoaded: true } or FrameworkContentElement { IsLoaded: true }) opener.Focus();
            InsightsList.ScrollToVerticalOffset(insightsOffset);
        }, System.Windows.Threading.DispatcherPriority.Loaded);
    }

    private void InvestigationBack_Click(object sender, RoutedEventArgs e) => LeaveInvestigation();

    private void InvestigationPage_KeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        // Not from a text box: Escape there must not throw away a note.
        if (e.Key != System.Windows.Input.Key.Escape || e.OriginalSource is System.Windows.Controls.TextBox { IsReadOnly: false }) return;
        e.Handled = true;
        LeaveInvestigation();
    }

    /// The log opens on the last 24 hours, filtered to the application, as
    /// the Mac opens its day view. Every row of the card is from today, so a
    /// shorter period chosen above would open on an empty log, and a longer
    /// one would bury today's rows among the rest.
    private void ShowApplicationInLog(string application)
    {
        LeaveEvidenceLog();
        if (PeriodChoice.Items.OfType<ComboBoxItem>().FirstOrDefault(item => item.Tag?.ToString() == "1440") is { } day)
            PeriodChoice.SelectedItem = day;
        chosenApplication = application;
        AppTraffic.Chosen = application;
        if (AppFilter.Text != application) AppFilter.Text = application;
        else LogFilter_Changed(AppFilter, new RoutedEventArgs());
        SelectTab(ConnectionLogTab);
    }

    /// P3-194: one answer, then the list again, which is where the answer
    /// shows. A failure is said where the list is, not in a dialog.
    private async Task AnswerOutboundCandidateAsync(OutboundCandidate candidate, OutboundCandidateVerdict? verdict, string? note)
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new
            {
                v = 1, op = "set-outbound-answer", id = candidate.Id,
                verdict = verdict is { } given ? OutboundCandidateJudgment.Code(given) : null, note,
            }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var root = document.RootElement;
            if (root.TryGetProperty("status", out var status) && status.GetString() == "rejected")
            {
                var reason = root.TryGetProperty("reason", out var value) ? value.GetString() : null;
                System.Windows.MessageBox.Show(this, reason == "outbound-candidate-not-listed"
                    ? LocalizationManager.Text("WorthALookNotListed") : $"{LocalizationManager.Text("WorthALookAnswerFailed")} ({reason})",
                    LocalizationManager.Text("WorthALook"), MessageBoxButton.OK, MessageBoxImage.Warning);
            }
            // Read again rather than from the analysis already held, which
            // is from before the answer: on 0.1.181 an answer was saved and
            // the row stayed as if unanswered.
            currentAnalysis = null;
            shownCandidates = null;
            await RefreshInsightsAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception)
        {
            System.Windows.MessageBox.Show(this, $"{LocalizationManager.Text("WorthALookAnswerFailed")}: {AgentFailure.Reason(exception)}",
                LocalizationManager.Text("WorthALook"), MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    /// The connections behind one candidate, read when its row asks.
    /// Settings > Hub: the two switches for sharing the list (P3-194), and
    /// how the last send went.
    private async Task RefreshOutboundSharingAsync()
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "outbound-sharing-status" }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            if (document.RootElement.TryGetProperty("data", out var data)) ShowOutboundSharing(data);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { OutboundSharingStatus.Text = ""; }
    }

    private bool showingOutboundSharing;

    private void ShowOutboundSharing(JsonElement data)
    {
        showingOutboundSharing = true;
        try
        {
            var enabled = data.GetProperty("enabled").GetBoolean();
            OutboundSharingEnabled.IsChecked = enabled;
            OutboundSharingNotes.IsChecked = data.GetProperty("includesNotes").GetBoolean();
            OutboundSharingNotes.IsEnabled = enabled;
            var at = data.TryGetProperty("at", out var when) && when.ValueKind == JsonValueKind.String
                ? when.GetDateTimeOffset().ToLocalTime().ToString("g", CultureInfo.CurrentCulture) : "";
            var code = data.TryGetProperty("statusCode", out var status) && status.ValueKind == JsonValueKind.Number ? status.GetInt32().ToString(CultureInfo.InvariantCulture) : "";
            OutboundSharingStatus.Text = data.GetProperty("state").GetString() switch
            {
                "sent" => string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("WorthALookShareSentFormat"), at),
                "waiting" => LocalizationManager.Text("WorthALookShareWaiting"),
                "removing" => LocalizationManager.Text("WorthALookShareRemoving"),
                "removed" => LocalizationManager.Text("WorthALookShareRemoved"),
                "not-enrolled" => LocalizationManager.Text("WorthALookShareNotEnrolled"),
                "hub-too-old" => LocalizationManager.Text("WorthALookShareHubTooOld"),
                "insecure-url" => LocalizationManager.Text("WorthALookShareInsecure"),
                "failed" when code.Length > 0 => string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("WorthALookShareHttpFormat"), code),
                "failed" => LocalizationManager.Text("WorthALookShareUnreachable"),
                _ => LocalizationManager.Text("WorthALookShareOff"),
            };
        }
        finally { showingOutboundSharing = false; }
    }

    private async void OutboundSharing_Click(object sender, RoutedEventArgs e)
    {
        if (showingOutboundSharing) return;
        var enabled = OutboundSharingEnabled.IsChecked == true;
        var notes = enabled && OutboundSharingNotes.IsChecked == true;
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "set-outbound-sharing", enabled, includesNotes = notes }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            ShowOutboundSharing(document.RootElement.GetProperty("data"));
            // The list is sent from the service in a moment; read how it went.
            await Task.Delay(TimeSpan.FromSeconds(3), lifetime.Token);
            await RefreshOutboundSharingAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception) { OutboundSharingStatus.Text = AgentFailure.Reason(exception); await RefreshOutboundSharingAsync(); }
    }

    private async Task<OutboundCandidateEvidence?> LoadOutboundEvidenceAsync(OutboundCandidate candidate)
    {
        var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "outbound-candidate-evidence", id = candidate.Id }), lifetime.Token);
        using var document = JsonDocument.Parse(response);
        return document.RootElement.TryGetProperty("data", out var data) ? data.Deserialize<OutboundCandidateEvidence>() : null;
    }

    private async Task<OutboundCandidateDetail?> LoadOutboundDetailAsync(OutboundCandidate candidate)
    {
        var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "outbound-candidate-detail", id = candidate.Id }), lifetime.Token);
        using var document = JsonDocument.Parse(response);
        return document.RootElement.TryGetProperty("data", out var data) ? data.Deserialize<OutboundCandidateDetail>() : null;
    }

    private async Task ForgetOutboundAnswersAsync()
    {
        if (System.Windows.MessageBox.Show(this, LocalizationManager.Text("WorthALookForgetAllBody"), LocalizationManager.Text("WorthALookForgetAllTitle"),
                MessageBoxButton.OKCancel, MessageBoxImage.Warning) != MessageBoxResult.OK) return;
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "clear-outbound-answers" }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            openFindings.Remove(DailyChangesView.CheckedFold);
            currentAnalysis = null;
            shownCandidates = null;
            await RefreshInsightsAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception)
        {
            System.Windows.MessageBox.Show(this, $"{LocalizationManager.Text("WorthALookAnswerFailed")}: {AgentFailure.Reason(exception)}",
                LocalizationManager.Text("WorthALook"), MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    private void OutboundAnomalyCard_MouseLeftButtonUp(object sender, System.Windows.Input.MouseButtonEventArgs e) => OpenCandidates();

    private void OutboundAnomalyCard_KeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key is not (System.Windows.Input.Key.Enter or System.Windows.Input.Key.Space)) return;
        e.Handled = true;
        OpenCandidates();
    }

    private void OpenCandidates()
    {
        CloseInvestigation();
        MainTabs.SelectedIndex = InsightsTab;
        // The card that was pressed counts the period's anomalies, so those
        // come first where there are any.
        if (currentAnalysis is { } analysis) ShowOutboundAnomalies(analysis);
        Dispatcher.BeginInvoke(() => (OutboundAnomaliesInsight.Visibility == Visibility.Visible ? OutboundAnomaliesInsight : DailyChangesCard).BringIntoView(),
            System.Windows.Threading.DispatcherPriority.Loaded);
    }

    internal static string InsightDelta(long current, long previous)
    {
        if (previous <= 0) return LocalizationManager.Text(current > 0 ? "NoPreviousData" : "InsightNoChange");
        var percent = (long)Math.Round((current - previous) * 100d / previous, MidpointRounding.AwayFromZero);
        return percent == 0 ? LocalizationManager.Text("InsightNoChangePrevious")
            : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("InsightDeltaFormat"), percent);
    }

    internal static string InsightChangeSummaryText(long current, long previous)
    {
        if (previous <= 0) return LocalizationManager.Text(current > 0 ? "InsightNoBaseline" : "InsightNoConnections");
        var percent = (long)Math.Round((current - previous) * 100d / previous, MidpointRounding.AwayFromZero);
        var key = Math.Abs(percent) < 10 ? "InsightStable" : percent > 0 ? "InsightIncreased" : "InsightDecreased";
        return string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(key), key == "InsightDecreased" ? Math.Abs(percent) : percent);
    }

    private async Task RefreshThreatsAsync()
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "threats", minutes = selectedMinutes }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var report = document.RootElement.GetProperty("data").Deserialize<ThreatReport>() ?? throw new InvalidDataException();
            var selected = ThreatGrid.SelectedItem as ThreatRow;
            ThreatRows.Clear(); foreach (var finding in report.Findings) ThreatRows.Add(new(finding));
            if (selected is not null)
                ThreatGrid.SelectedItem = ThreatRows.FirstOrDefault(row => row.Address == selected.Address &&
                    row.IndicatorKind == selected.IndicatorKind && row.MatchedValue == selected.MatchedValue &&
                    row.Application == selected.Application && row.RequestedName == selected.RequestedName);
            var high = report.Findings.Where(item => item.Confidence == "high").Select(item => item.Destination).Distinct().Count();
            var low = report.Findings.Select(item => item.Destination).Distinct().Count() - high;
            ThreatCount.Text = report.Availability == "available" ? (high + low).ToString("N0") : "—";
            ThreatChecked.Text = report.CheckedDestinations.ToString("N0"); ThreatHigh.Text = high.ToString("N0"); ThreatLow.Text = low.ToString("N0");
            var fetched = report.FetchedAt is { } fetchedAt ? fetchedAt.ToLocalTime().ToString("g", CultureInfo.CurrentCulture) : "—";
            ThreatContext.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("ThreatContext"),
                report.IndicatorCount, fetched, PeriodChoice.SelectedItem is ComboBoxItem range ? range.Content : "—",
                report.DomainCheckedDestinations, report.DomainUncheckedDestinations);
            var status = report.Availability switch { "available" when report.Findings.Count == 0 => LocalizationManager.Text("NoThreatMatches"), "available" => string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("ThreatMatches"), report.Findings.Count), "unavailable" => LocalizationManager.Text("HubNoThreatFeeds"), _ => LocalizationManager.Text("ThreatNotChecked") };
            ThreatStatus.Text = report.Availability == "available"
                ? $"{status} {string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DomainCoverage"), report.DomainCheckedDestinations, report.DomainUncheckedDestinations)}"
                : status;
            var showMatches = report.Availability == "available" && report.Findings.Count > 0;
            ThreatStatus.Visibility = showMatches ? Visibility.Visible : Visibility.Collapsed;
            ThreatEmptyNote.Visibility = showMatches ? Visibility.Collapsed : Visibility.Visible;
            ThreatTableCard.Visibility = showMatches ? Visibility.Visible : Visibility.Collapsed;
            ThreatDetailCard.Visibility = showMatches ? Visibility.Visible : Visibility.Collapsed;
            threatReadAt = DateTimeOffset.UtcNow;
        }
        catch
        {
            ThreatStatus.Text = LocalizationManager.Text("ThreatNotChecked"); ThreatCount.Text = "—";
            ThreatStatus.Visibility = Visibility.Collapsed;
            ThreatEmptyNote.Visibility = Visibility.Visible;
            ThreatTableCard.Visibility = Visibility.Collapsed;
            ThreatDetailCard.Visibility = Visibility.Collapsed;
        }
    }

    private void ThreatGrid_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (ThreatGrid.SelectedItem is not ThreatRow row)
        {
            ThreatDetail.Text = LocalizationManager.Text("SelectThreat");
            ThreatDetail.Visibility = Visibility.Visible;
            ThreatDetailFields.Visibility = Visibility.Collapsed;
            ThreatDetailFields.ItemsSource = null;
            ThreatMute.Visibility = Visibility.Collapsed;
            return;
        }
        ThreatDetail.Visibility = Visibility.Collapsed;
        ThreatDetailFields.ItemsSource = new[]
        {
            new KeyValuePair<string, string>(LocalizationManager.Text("IpAddress"), row.Address),
            new KeyValuePair<string, string>(LocalizationManager.Text("ThreatRequestedName"), row.RequestedName),
            new KeyValuePair<string, string>(LocalizationManager.Text("Process"), row.Application),
            new KeyValuePair<string, string>(LocalizationManager.Text("ThreatIndicatorKind"), row.IndicatorKind),
            new KeyValuePair<string, string>(LocalizationManager.Text("MatchedValue"), row.MatchedValue),
            new KeyValuePair<string, string>(LocalizationManager.Text("Feed"), row.Feed),
            new KeyValuePair<string, string>(LocalizationManager.Text("Reason"), row.Reason),
            new KeyValuePair<string, string>(LocalizationManager.Text("Connections"), row.Connections),
            new KeyValuePair<string, string>(LocalizationManager.Text("DataVolume"), row.DataVolume),
            new KeyValuePair<string, string>(LocalizationManager.Text("FirstSeen"), row.FirstSeen),
            new KeyValuePair<string, string>(LocalizationManager.Text("LastSeen"), row.LastSeen),
        };
        ThreatDetailFields.Visibility = Visibility.Visible;
        ShowThreatMute(row.Finding);
    }

    /// The mutes of this PC. Set by the render check, which has no App.
    internal NotificationMutes? Mutes { get => mutes ?? (System.Windows.Application.Current as App)?.Notifications.Mutes; set => mutes = value; }
    private NotificationMutes? mutes;

    private NotificationMuteSubject? offeredThreat;
    private IReadOnlyList<NotificationMute> offeredWith = [];

    /// The table is read again while someone may be answering, and that
    /// selects the same match anew: what they chose and typed stays, unless
    /// something was muted or unmuted meanwhile.
    private void ShowThreatMute(ThreatFinding finding)
    {
        if (Mutes is not { } kept) return;
        ThreatMute.Visibility = Visibility.Visible;
        var subject = finding.Confidence == "high" ? NotificationMuteSubject.Of(finding) : null;
        var now = kept.List(DateTimeOffset.Now);
        if (subject is not null && ThreatMute.Content is not null && subject == offeredThreat && now.SequenceEqual(offeredWith)) return;
        (offeredThreat, offeredWith) = (subject, now);
        ThreatMute.Content = NotificationMuteView.ForThreat(finding, kept);
    }

    private async void LogFilter_Changed(object sender, RoutedEventArgs e)
    {
        if (!IsLoaded || fillingCountries) return;
        if (AppFilterText != chosenApplication) AppTraffic.Chosen = chosenApplication = null;
        ApplyLogFilter();
        // The filters narrow what is read, not only what is shown.
        if (LogQuestion != logReadFor) await RefreshFlowsAsync();
    }

    /// True when one row is one observation rather than one conversation.
    private bool ObservationGrain => SelectedTag(LogGrain) == "observations";

    /// Switching the reading keeps the filters and the paused state: a switch
    /// that quietly resets the view is one nobody uses twice.
    private async void LogGrain_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!IsLoaded) return;
        if (logPaused) { logPaused = false; logHeldBySelection = false; logPausedAt = null; PauseLogButton.SetResourceReference(ContentProperty, "PauseUpdates"); }
        await RefreshFlowsAsync();
    }
    private void ApplyLogFilter()
    {
        if (logQuote is not null) return;
        var question = LogQuestion;
        var from = DateTimeOffset.UtcNow.AddMinutes(-selectedMinutes);
        // Until the answer is here, what the loaded rows have of it.
        var answered = question == logReadFor;
        var filtered = rawFlows.Where(flow => flow.LastSeen >= from
            && (answered && question.Filters.Any || IsOf(flow, question) && question.Filters.Matches(flow))).ToArray();
        MergeRows(filtered.Select(flow => new FlowRow(flow, !ObservationGrain, rawFlowsReadAt)).ToArray());
        LogStatus.Text = question.Active == 0
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("LogCountStatus"), filtered.Length)
            : !answered ? LocalizationManager.Text("LogSearching")
            : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(filtered.Length >= question.Limit ? "LogNewestMatches" : "LogMatches"), filtered.Length);
        // "Updated 20:41" alone does not say whether more will arrive. Paused
        // said so and following did not, so the two states read as one.
        if (!logPaused)
            LogStatus.Text += " · " + LocalizationManager.Text("LogFollowing")
                + " · " + string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("NetworkUpdatedAt"), rawFlowsReadAt.LocalDateTime.ToString("T", CultureInfo.CurrentCulture));
        if (logOmitted > 0)
            LogStatus.Text += " · " + string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("LogOmittedStatus"), logOmitted);
        if (logPaused && logPausedAt is { } heldAt)
            LogStatus.Text += " · " + string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text(logHeldBySelection ? "LogHeldBySelectionStatus" : "LogPausedStatus"), heldAt.LocalDateTime.ToString("g"));
        else if (ObservationGrain)
            LogStatus.Text += " · " + LocalizationManager.Text("LogGrainObservationsHint");
        else if (RecentFlows.Any(row => row.StateText.Length > 0))
            LogStatus.Text += " · " + string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("StillActiveHint"), (int)FlowRow.ActiveWindow.TotalSeconds);
    }

    private async void PauseLog_Click(object sender, RoutedEventArgs e)
    {
        if (logHeldBySelection)
        {
            // Resuming from a hold the selection made lets go of the row too;
            // otherwise the next click on it would hold again at once.
            logHeldBySelection = false;
            ConnectionGrid.SelectedItem = null;
        }
        logPaused = !logPaused;
        logPausedAt = logPaused ? DateTimeOffset.UtcNow : null;
        PauseLogButton.SetResourceReference(ContentProperty, logPaused ? "ResumeUpdates" : "PauseUpdates");
        ReconcileLogStream();
        if (logPaused) ApplyLogFilter();
        else await RefreshFlowsAsync(now: true);
    }

    /// A selected row holds the log where it is (P3-107).
    ///
    /// Following inserts the newest rows at the top, so a row someone had
    /// clicked to read was pushed out of view within seconds -- at eighteen
    /// connections a second, measured 2026-09-27. Selecting now pauses the
    /// log as the pause button does, and says so; clearing the selection
    /// (Esc) or pressing resume catches up. A pause the reader made stays
    /// theirs: selecting within it, and clearing, change nothing.
    private async void ConnectionGrid_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!IsLoaded || logQuote is not null) return;
        var selected = ConnectionGrid.SelectedItem is not null;
        if (selected && !logPaused)
        {
            logHeldBySelection = true;
            logPaused = true;
            logPausedAt = DateTimeOffset.UtcNow;
            PauseLogButton.SetResourceReference(ContentProperty, "ResumeUpdates");
            ReconcileLogStream();
            ApplyLogFilter();
        }
        else if (!selected && logHeldBySelection)
        {
            logHeldBySelection = false;
            logPaused = false;
            logPausedAt = null;
            PauseLogButton.SetResourceReference(ContentProperty, "PauseUpdates");
            ReconcileLogStream();
            await RefreshFlowsAsync(now: true);
        }
    }

    private void ConnectionGrid_PreviewKeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key != System.Windows.Input.Key.Escape || ConnectionGrid.SelectedItem is null) return;
        ConnectionGrid.SelectedItem = null;
        e.Handled = true;
    }

    /// Bring the visible list to the given rows without rebuilding it.
    ///
    /// Rows are matched by key: ones that are gone are removed, new ones are
    /// inserted where they belong, and ones that are still there are replaced
    /// only when something a reader can see has changed. What survives is the
    /// selection and the scroll position -- the two things that make a list
    /// possible to read while it updates underneath.
    private void MergeRows(IReadOnlyList<FlowRow> rows)
    {
        var selected = (ConnectionGrid.SelectedItem as FlowRow)?.Key;
        var incoming = rows.Select(row => row.Key).ToHashSet(StringComparer.Ordinal);
        for (var index = RecentFlows.Count - 1; index >= 0; index--)
            if (!incoming.Contains(RecentFlows[index].Key)) RecentFlows.RemoveAt(index);

        for (var index = 0; index < rows.Count; index++)
        {
            if (index >= RecentFlows.Count) { RecentFlows.Add(rows[index]); continue; }
            if (string.Equals(RecentFlows[index].Key, rows[index].Key, StringComparison.Ordinal))
            {
                // Same conversation, later numbers: a running flow changes its
                // end time and its bytes while keeping its identity.
                if (!RecentFlows[index].LooksSameAs(rows[index])) RecentFlows[index] = rows[index];
                continue;
            }
            RecentFlows.Insert(index, rows[index]);
        }
        while (RecentFlows.Count > rows.Count) RecentFlows.RemoveAt(RecentFlows.Count - 1);

        if (selected is null) return;
        var restored = RecentFlows.FirstOrDefault(row => string.Equals(row.Key, selected, StringComparison.Ordinal));
        if (restored is not null) ConnectionGrid.SelectedItem = restored;
    }

    private static string SelectedTag(System.Windows.Controls.ComboBox combo) => combo.SelectedItem is ComboBoxItem item ? item.Tag?.ToString() ?? "all" : "all";

    private void PopulateCountryFilter()
    {
        var selected = SelectedTag(CountryFilter);
        // The chosen one stays, whether or not anything has it now: taking it
        // away would turn the filter off.
        var keys = rawFlows.Select(FlowRow.CountryKey).OfType<string>().Concat(logCountries.Keys)
            .Concat(selected is "all" or "unknown" ? [] : [selected]).ToHashSet(StringComparer.OrdinalIgnoreCase);
        // After the countries and before unknown, in a fixed order, and only
        // when the log has one: a choice that can only ever show nothing is
        // not one.
        string[] tags = ["all", .. keys.Where(key => !PrivateAddress.IsNetworkName(key)).Order(StringComparer.Ordinal), .. PrivateAddress.NetworkNames.Where(keys.Contains), "unknown"];
        var texts = tags.Select(tag => tag switch { "all" => LocalizationManager.Text("AllCountries"), "unknown" => LocalizationManager.Text("UnknownCountry"), _ => tag }).ToArray();
        if (CountryFilter.Items.Cast<ComboBoxItem>().Select(item => item.Content as string).SequenceEqual(texts)) return;
        fillingCountries = true;
        try
        {
            CountryFilter.Items.Clear();
            foreach (var (tag, text) in tags.Zip(texts)) CountryFilter.Items.Add(new ComboBoxItem { Tag = tag, Content = text });
            CountryFilter.SelectedIndex = Math.Max(0, Array.FindIndex(tags, tag => string.Equals(tag, selected, StringComparison.OrdinalIgnoreCase)));
        }
        finally { fillingCountries = false; }
    }

    private void ClearLogFilters_Click(object sender, RoutedEventArgs e)
    {
        AppFilter.Clear(); DestinationFilter.Clear(); PortFilter.Clear();
        CountryFilter.SelectedIndex = ProtocolFilter.SelectedIndex = VolumeFilter.SelectedIndex = CollectorFilter.SelectedIndex = 0;
        ApplyLogFilter();
    }

    private void GlobeViewChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!IsLoaded) return;
        var countries = GlobeViewChoice.SelectedIndex == 1;
        Globe.Visibility = countries ? Visibility.Collapsed : Visibility.Visible;
        CountryHistoryPanel.Visibility = countries ? Visibility.Visible : Visibility.Collapsed;
        GlobeControls.Visibility = countries ? Visibility.Collapsed : Visibility.Visible;
        ReconcileGlobeRecentNote();
        if (!loadingSettings) AgentSettings.GlobeView = countries ? "countries" : "globe";
    }

    private async void ExpandCountryAtlas_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            var snapshot = await ReadLogSnapshotAsync(LogAsk.Newest with { Limit = 50, Events = true }, lifetime.Token);
            countryAtlasCursor = snapshot.Cursor;
            await RefreshCountryHistoryAsync();
            NetworkDashboard.Visibility = Visibility.Collapsed;
            ExpandedCountryAtlas.Visibility = Visibility.Visible;
            ReconcileCountryAtlasStream();
        }
        catch (Exception) { ExpandedCountryCount.Text = LocalizationManager.Text("CannotConnect"); }
    }

    private void CollapseCountryAtlas_Click(object sender, RoutedEventArgs e)
    {
        ExpandedCountryAtlas.Visibility = Visibility.Collapsed;
        NetworkDashboard.Visibility = Visibility.Visible;
        ReconcileCountryAtlasStream();
    }

    private async Task StreamCountryAtlasAsync()
    {
        if (countryAtlasStreaming || !countryAtlasTimer.IsEnabled) return;
        countryAtlasStreaming = true;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "log-delta", cursor = countryAtlasCursor, limit = LogStreamBatch }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var root = document.RootElement;
            if (root.GetProperty("status").GetString() != "ok") return;
            var events = root.GetProperty("data").Deserialize<List<RecentFlow>>() ?? [];
            countryAtlasCursor = root.GetProperty("cursor").GetInt64();
            var countries = events.Where(item => item.Layer == ObservationLayer.Logical &&
                !string.IsNullOrWhiteSpace(item.CountryCode) &&
                CountryGlow.Intensity(item.LastSeen, DateTimeOffset.UtcNow) > 0)
                .GroupBy(item => item.CountryCode!, StringComparer.OrdinalIgnoreCase)
                .Select(group => (Code: group.Key, At: group.Max(item => item.LastSeen))).ToArray();
            if (countries.Any(item => !allCountryCodes.Contains(item.Code)))
                await RefreshCountryHistoryAsync(); // Only new countries trigger the full all-time read.
            foreach (var (code, at) in countries) CountryMap.MarkActivity(code, at);
        }
        catch (Exception) { /* The normal network refresh reports persistent IPC errors. */ }
        finally { countryAtlasStreaming = false; }
    }

    /// The chosen frame rate while the window is in front, at most five while
    /// it is behind another, and none while minimized (P3-130, decided
    /// 2026-09-26): a resident window left open behind others should cost
    /// little, and smoothness is for when someone is looking.
    private void ReconcileGlobeRate()
    {
        var chosen = AgentSettings.GlobeFrameRate;
        Globe.Suspended = WindowState == WindowState.Minimized;
        Globe.FramesPerSecond = IsActive ? chosen : Math.Min(chosen, 5);
    }

    private void ReconcileCountryAtlasStream()
    {
        var live = IsVisible && WindowState != WindowState.Minimized && MainTabs.SelectedIndex == 0 &&
            ExpandedCountryAtlas.Visibility == Visibility.Visible;
        if (live) countryAtlasTimer.Start(); else countryAtlasTimer.Stop();
    }

    private void SpinSpeedChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (SpinSpeedChoice.SelectedItem is not ListBoxItem item) return;
        var speed = item.Tag?.ToString() ?? "normal";
        Globe.DegreesPerSecond = speed switch { "slow" => 2, "fast" => 14, _ => 6 };
        if (!loadingSettings) AgentSettings.GlobeSpinSpeed = speed;
    }

    private async Task RefreshStatusAsync()
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"status"}""", lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var data = document.RootElement.GetProperty("data");
            var healthy = data.GetProperty("health").GetProperty("status").GetString() == "healthy";
            var monitoringEnabled = !data.TryGetProperty("monitoringEnabled", out var enabled) || enabled.GetBoolean();
            var health = data.GetProperty("health");
            var (issueCode, issueAction) = FirstHealthIssue(health);
            SetMonitoringState(healthy, monitoringEnabled, issueCode, issueAction);
            if (System.Windows.Application.Current is App trayApp) trayApp.UpdateTrayState(monitoringEnabled, healthy, issueCode, issueAction);
            loadingDeliveryState = true;
            // Remembered as well as applied: the settings tab is built the
            // first time it is shown, so the control does not exist yet when
            // the first status arrives, and a box left at its XAML default
            // would tell the person that name reading is off when it is on.
            readsHostnames = !data.TryGetProperty("readsHostnames", out var reads) || reads.GetBoolean();
            if (HostnameObservationEnabled is not null) HostnameObservationEnabled.IsChecked = readsHostnames;
            ReceiveConnectionNames(ConnectionNamesView.From(data));
            DeliveryEnabled.IsChecked = data.GetProperty("deliveryEnabled").GetBoolean();
            loadingDeliveryState = false;
            if (!healthy && System.Windows.Application.Current is App app)
                app.Notifications.Notify("Monitoring", "monitoring-health", "EgressView Agent", LocalizationManager.Text("NeedsAttention"), app.ShowNotification);
            AnnounceOutboundAnomaly(data);
            ReceiveDecoyWatch(DecoyWatchStatus.From(data));
            await RefreshDeliveryStatusAsync();
        }
        catch
        {
            var lastConfirmedAt = (System.Windows.Application.Current as App)?.MonitoringStatus.Current.LastConfirmedAt;
            SetMonitoringUnavailable(lastConfirmedAt);
            SetDecoyWatch((shownDecoyWatch ?? DecoyWatchStatus.Unknown) with { State = null });
            SetCoverage(null);
            if (System.Windows.Application.Current is App app) app.UpdateTrayUnavailable();
        }
    }

    private async Task RefreshDeliveryStatusAsync()
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"delivery-status"}""", lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var data = document.RootElement.GetProperty("data");
            var enrolled = data.GetProperty("enrolled").GetBoolean();
            var enabled = data.GetProperty("enabled").GetBoolean();
            var state = data.GetProperty("state").GetString() ?? "idle";
            HubDeliveryTarget.Text = enrolled && data.TryGetProperty("hub", out var hub) && hub.ValueKind == JsonValueKind.String
                ? hub.GetString() ?? LocalizationManager.Text("NotEnrolled") : LocalizationManager.Text("NotEnrolled");
            HubDeliveryState.Text = DeliveryStateText(state);
            ShowEnrollment(enrolled, enrolled && data.TryGetProperty("hub", out var enrolledHub) && enrolledHub.ValueKind == JsonValueKind.String
                ? enrolledHub.GetString() : null);
            var pending = data.GetProperty("pending").GetInt64();
            deliveryPending = pending;
            deliveryOldestPendingAt = data.TryGetProperty("oldestPendingAt", out var oldestPending)
                && oldestPending.ValueKind == JsonValueKind.String
                && DateTimeOffset.TryParse(oldestPending.GetString(), CultureInfo.InvariantCulture,
                    System.Globalization.DateTimeStyles.RoundtripKind, out var stuck)
                ? stuck.ToUniversalTime() : null;
            deliveryLastAcknowledgedAt = data.TryGetProperty("lastAcknowledgedAt", out var acknowledged)
                && acknowledged.ValueKind == JsonValueKind.String
                && DateTimeOffset.TryParse(acknowledged.GetString(), CultureInfo.InvariantCulture,
                    System.Globalization.DateTimeStyles.RoundtripKind, out var acknowledgedAt)
                ? acknowledgedAt.ToUniversalTime() : null;
            HubPending.Text = pending.ToString("N0", CultureInfo.CurrentCulture);
            HubLastAck.Text = DateText(data, "lastAcknowledgedAt");
            HubOldestPending.Text = $"{LocalizationManager.Text("OldestPending")}: {DateText(data, "oldestPendingAt")}";
            HubRetry.Text = $"{LocalizationManager.Text("NextRetry")}: {DateText(data, "nextRetryAt")}";
            var failure = data.TryGetProperty("lastFailure", out var failureValue) && failureValue.ValueKind == JsonValueKind.String
                ? DeliveryStateText(failureValue.GetString() ?? "") : "—";
            var statusCode = data.TryGetProperty("lastStatusCode", out var statusValue) && statusValue.ValueKind == JsonValueKind.Number
                ? $" (HTTP {statusValue.GetInt32()})" : string.Empty;
            HubLastFailure.Text = $"{LocalizationManager.Text("LastFailure")}: {failure}{statusCode}";
            ShowDeliveryReasonAndHistory(data, state);
            SendNowButton.IsEnabled = enrolled && enabled && state != "sending";
            if (System.Windows.Application.Current is App app)
                app.Notifications.ObserveHubDelivery(new(DateTimeOffset.Now, enrolled && enabled, state, pending,
                    DateValue(data, "oldestPendingAt"), DateValue(data, "lastAcknowledgedAt"),
                    data.TryGetProperty("lastStatusCode", out var noticeCode) && noticeCode.ValueKind == JsonValueKind.Number ? noticeCode.GetInt32() : null,
                    WindowsNetwork.Parse(data.TryGetProperty("network", out var noticeNetwork) && noticeNetwork.ValueKind == JsonValueKind.String ? noticeNetwork.GetString() : null)),
                    app.ShowNotification);
        }
        catch
        {
            HubDeliveryState.Text = LocalizationManager.Text("CannotConnect");
            SendNowButton.IsEnabled = false;
        }
    }

    /// Why delivery is failing, in the notice's words, and the latest changes
    /// in how it went: a notice is gone once dismissed, and the
    /// window is where someone looks afterwards.
    private void ShowDeliveryReasonAndHistory(JsonElement data, string state)
    {
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        int? code = data.TryGetProperty("lastStatusCode", out var codeValue) && codeValue.ValueKind == JsonValueKind.Number ? codeValue.GetInt32() : null;
        var network = WindowsNetwork.Parse(data.TryGetProperty("network", out var networkValue) && networkValue.ValueKind == JsonValueKind.String ? networkValue.GetString() : null);
        var reason = DeliveryNotificationTracker.IsFailure(state) ? DeliveryOutageText.Reason(state, code, network, ja).Trim() : "";
        HubFailureReason.Text = reason;
        HubFailureReason.Visibility = reason.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        DeliveryEvent[] history = [];
        try { if (data.TryGetProperty("history", out var items)) history = items.Deserialize<DeliveryEvent[]>() ?? []; }
        catch (JsonException) { }
        HubRecentChanges.Text = string.Join(Environment.NewLine, history.Select(item => DeliveryOutageText.HistoryLine(item, ja, TimeZoneInfo.Local)));
        var shown = history.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        HubRecentChanges.Visibility = shown;
        HubRecentChangesTitle.Visibility = shown;
    }

    /// The enrollment box said "Not enrolled" on a PC that was enrolled and
    /// delivering, because only the enrollment steps ever wrote to it. It now
    /// follows the Service's answer, but leaves alone a message one of those
    /// steps has just written.
    private void ShowEnrollment(bool enrolled, string? hub)
    {
        var current = EnrollmentStatus.Text;
        var enrolledPrefix = LocalizationManager.Text("EnrolledHubFormat").Split("{0}")[0];
        if (current != LocalizationManager.Text("NotEnrolled") && !current.StartsWith(enrolledPrefix, StringComparison.Ordinal)) return;
        EnrollmentStatus.Text = enrolled && hub is not null
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("EnrolledHubFormat"), hub)
            : LocalizationManager.Text("NotEnrolled");
    }

    private static string DateText(JsonElement data, string property)
    {
        return DateValue(data, property)?.ToLocalTime().ToString("g", CultureInfo.CurrentCulture) ?? "—";
    }

    private static DateTimeOffset? DateValue(JsonElement data, string property) =>
        data.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String &&
        DateTimeOffset.TryParse(value.GetString(), out var date) ? date : null;

    private static string DeliveryStateText(string state)
    {
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        return state switch
        {
            "disabled" => ja ? "送信停止" : "Delivery off",
            "not-enrolled" => ja ? "未登録" : "Not enrolled",
            "sending" => ja ? "送信中" : "Sending",
            "up-to-date" => ja ? "送信済み" : "Up to date",
            "acknowledged" => ja ? "ACK受信" : "Acknowledged",
            "authorization-required" => ja ? "認証の更新が必要" : "Authorization required",
            "rate-limited" => ja ? "送信制限中" : "Rate limited",
            "retryable" => ja ? "一時失敗・再試行予定" : "Temporary failure; retry scheduled",
            "contract-rejected" => ja ? "Hub契約で拒否" : "Rejected by Hub contract",
            "invalid-acknowledgement" => ja ? "ACKを検証できません" : "Invalid acknowledgement",
            "hub-incompatible" => ja ? "Hub更新が必要" : "Hub update required",
            _ => ja ? "待機中" : "Idle",
        };
    }

    private static (string? Code, string? Action) FirstHealthIssue(JsonElement health)
    {
        if (!health.TryGetProperty("issues", out var issues) || issues.ValueKind != JsonValueKind.Array || issues.GetArrayLength() == 0)
            return (null, null);
        var first = issues[0];
        return (
            first.TryGetProperty("code", out var code) ? code.GetString() : null,
            first.TryGetProperty("action", out var action) ? action.GetString() : null);
    }

    /// The same action the tray menu offers, in the place people look first.
    ///
    /// It delegates rather than repeating the request, so the confirmation,
    /// the failure message and the refresh stay in one piece of code.
    private async void MonitoringSettingToggle_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is not App app) return;
        MonitoringSettingToggle.IsEnabled = false;
        try { await app.ToggleMonitoringFromSettingsAsync(); }
        finally { MonitoringSettingToggle.IsEnabled = true; }
    }

    /// Tells the person when their machine sent something unlike what it
    /// usually sends.
    ///
    /// The detector has no way to reach a person by itself: it runs in the
    /// service and writes a row. Without this, an anomaly was recorded, shown
    /// nowhere, and read by nobody -- the state P3-102 was already once in.
    ///
    /// Keyed on the window, so the same finding is announced once however
    /// often the status is polled, and a window seen before a restart is not
    /// announced again.
    internal static void AnnounceOutboundAnomaly(JsonElement data)
    {
        if (System.Windows.Application.Current is not App app) return;
        if (!data.TryGetProperty("outboundAnomaly", out var anomaly) || anomaly.ValueKind != JsonValueKind.Object) return;
        if (!anomaly.TryGetProperty("windowStart", out var startValue) ||
            !DateTimeOffset.TryParse(startValue.GetString(), out var windowStart)) return;
        if (windowStart <= AgentSettings.LastAnnouncedAnomalyAt) return;
        AgentSettings.LastAnnouncedAnomalyAt = windowStart;

        // Kept with the history entry, not put in the notice: the notice can
        // show on the lock screen, and names stay inside the Agent (P3-180).
        OutboundAnomalyRecord? record = null;
        try { if (anomaly.TryGetProperty("details", out var details)) record = details.Deserialize<OutboundAnomalyRecord>(); }
        catch (JsonException) { }
        var distributed = anomaly.TryGetProperty("kind", out var kind) && kind.GetString() == "distributed-transfer";
        var bytes = anomaly.TryGetProperty("bytesOut", out var value) && value.TryGetUInt64(out var sent) ? sent : 0;
        var body = string.Format(CultureInfo.CurrentCulture,
            LocalizationManager.Text(record is { IsFewLarge: true } ? "OutboundAnomalyFewLargeFormat"
                : distributed ? "OutboundAnomalyDistributedFormat" : "OutboundAnomalyLargeFormat"),
            windowStart.ToLocalTime().ToString("t", CultureInfo.CurrentCulture), FlowRow.FormatBytes((long)Math.Min(bytes, long.MaxValue)));
        // The earlier answer goes in without the names, as the rest of the
        // notice does (P3-194).
        if (record?.Breakdown?.PreviousAnswer is { } previous)
            body += " " + string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text(previous.Verdict == "expected" ? "NoticePreviousExpectedFormat" : "NoticePreviousInvestigateFormat"),
                previous.JudgedAt.ToLocalTime().ToString("d", CultureInfo.CurrentCulture));
        if (record is not null && app.Notifications.MutesFor("OutboundAnomaly") is { } mutes
            && mutes.Explaining(record, DateTimeOffset.Now) is { Count: > 0 } explaining)
        {
            foreach (var mute in explaining) mutes.CountHeld(mute, $"{windowStart:O}", DateTimeOffset.Now);
            app.Notifications.RecordMuted("OutboundAnomaly", "EgressView Agent", body, anomaly: record);
            return;
        }
        app.Notifications.Notify("OutboundAnomaly", $"outbound-anomaly-{windowStart:O}", "EgressView Agent", body, app.ShowAnomalyNotification,
            anomaly: record);
    }

    /// Turning destination-name reading off is a request not to collect the
    /// names, so the service stops subscribing rather than collecting and
    /// discarding. That means restarting the trace session, which the wording
    /// beside the box says plainly.
    private async void HostnameObservationEnabled_Click(object sender, RoutedEventArgs e)
    {
        if (loadingDeliveryState || loadingSettings) return;
        var wanted = HostnameObservationEnabled.IsChecked == true;
        HostnameObservationEnabled.IsEnabled = false;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "set-hostname-observation", enabled = wanted }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            HostnameObservationStatus.Text = LocalizationManager.Text(wanted ? "ReadingNames" : "NotReadingNames");
            readsHostnames = wanted;
            ShowConnectionNames();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception)
        {
            HostnameObservationEnabled.IsChecked = !wanted;
            HostnameObservationStatus.Text = LocalizationManager.Text("CannotConnect");
        }
        finally { HostnameObservationEnabled.IsEnabled = true; }
    }

    private bool readsHostnames = true;

    /// Reading names from the first message of a connection, as the service
    /// last described it (P3-227).
    private ConnectionNamesView connectionNames = ConnectionNamesView.Off;

    internal void ReceiveConnectionNames(ConnectionNamesView value)
    {
        connectionNames = value;
        ShowConnectionNames();
    }

    private void ShowConnectionNames()
    {
        PacketPrivacyNote.SetResourceReference(TextBlock.TextProperty, connectionNames.Enabled ? "PacketPrivacyNames" : "PacketPrivacy");
        if (ConnectionNamesEnabled is null) return;
        ConnectionNamesEnabled.IsChecked = connectionNames.Enabled;
        // Part of reading names at all, which the box above turns off.
        ConnectionNamesEnabled.IsEnabled = readsHostnames && connectionNames.Available;
        ConnectionNamesState.Text = connectionNames.Text(readsHostnames);
        ConnectionNamesState.Visibility = ConnectionNamesState.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        ConnectionNamesState.SetResourceReference(TextBlock.ForegroundProperty, connectionNames.Failed && readsHostnames ? "WarningBrush" : "TextSecondaryBrush");
    }

    private async void ConnectionNamesEnabled_Click(object sender, RoutedEventArgs e)
    {
        if (loadingDeliveryState || loadingSettings) return;
        var wanted = ConnectionNamesEnabled.IsChecked == true;
        ConnectionNamesEnabled.IsEnabled = false;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "set-connection-names", enabled = wanted }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            ReceiveConnectionNames(connectionNames with { Enabled = wanted, State = wanted ? "starting" : "off", Failure = null });
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception)
        {
            ShowConnectionNames();
            ConnectionNamesState.Text = LocalizationManager.Text("CannotConnect");
            ConnectionNamesState.Visibility = Visibility.Visible;
        }
    }

    /// The service's last answer. Kept apart from the badge, which says
    /// nothing about the choice while the service cannot be reached.
    private bool watchesDecoyPorts = true;

    internal void ShowDecoyWatchSwitch()
    {
        // Not while the service is being asked: an answer from before the
        // change would flip the box back.
        if (DecoyWatchEnabled is { IsEnabled: true }) DecoyWatchEnabled.IsChecked = watchesDecoyPorts;
    }

    /// A status that came from the service just now. SetDecoyWatch is also
    /// called to draw an earlier one again, which says nothing new here.
    internal void ReceiveDecoyWatch(DecoyWatchStatus status)
    {
        if (status.State is not null && DecoyWatchEnabled is { IsEnabled: true })
            DecoyWatchSwitched(status.State != DecoyWatch.SwitchedOff);
        SetDecoyWatch(status);
    }

    internal void DecoyWatchSwitched(bool on)
    {
        watchesDecoyPorts = on;
        ShowDecoyWatchSwitch();
    }

    private async void DecoyWatchEnabled_Click(object sender, RoutedEventArgs e)
    {
        if (loadingSettings) return;
        var wanted = DecoyWatchEnabled.IsChecked == true;
        DecoyWatchEnabled.IsEnabled = false;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "set-decoy-watch-enabled", enabled = wanted }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            DecoyWatchSwitched(wanted);
            DecoyWatchStatusText.Text = LocalizationManager.Text(wanted ? "DecoyWatchTurnedOn" : "DecoyWatchTurnedOff");
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception)
        {
            DecoyWatchEnabled.IsChecked = !wanted;
            DecoyWatchStatusText.Text = LocalizationManager.Text("CannotConnect");
        }
        finally { DecoyWatchEnabled.IsEnabled = true; }
    }

    private bool publicThreatFeeds;

    /// Turning this on lets this PC fetch the public lists itself.
    ///
    /// Off by default and asked for explicitly, because the fetch reveals that
    /// this PC asked -- not what it asked about, but that is still a fact
    /// about the person, and the wording beside the box says so.
    private async void PublicThreatFeedsEnabled_Click(object sender, RoutedEventArgs e)
    {
        if (loadingSettings) return;
        var wanted = PublicThreatFeedsEnabled.IsChecked == true;
        PublicThreatFeedsEnabled.IsEnabled = false;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "set-public-threat-feeds", enabled = wanted }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            publicThreatFeeds = wanted;
            await RefreshEnrichmentStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { PublicThreatFeedsEnabled.IsChecked = !wanted; }
        finally { PublicThreatFeedsEnabled.IsEnabled = true; }
    }

    /// Reads the GeoIP.conf the MaxMind portal hands out.
    ///
    /// A file rather than two text boxes: the licence key is shown once, on a
    /// page you cannot revisit, and retyping forty characters from memory is
    /// where this goes wrong. The file is read here and passed straight to the
    /// service, which is what stores it; the window keeps no copy.
    private async void ChooseGeoIpConf_Click(object sender, RoutedEventArgs e)
    {
        var dialog = new Microsoft.Win32.OpenFileDialog
        {
            Filter = "GeoIP.conf|GeoIP.conf;*.conf|" + LocalizationManager.Text("AllFiles") + "|*.*",
            FileName = "GeoIP.conf",
            CheckFileExists = true,
        };
        if (dialog.ShowDialog(this) != true) return;

        ChooseGeoIpConfButton.IsEnabled = false;
        try
        {
            string configuration;
            try { configuration = await File.ReadAllTextAsync(dialog.FileName, lifetime.Token); }
            catch (Exception)
            {
                CountryTableFailure.Text = LocalizationManager.Text("CannotReadFile");
                return;
            }
            await SendCountryTableAccountAsync(configuration);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        finally { ChooseGeoIpConfButton.IsEnabled = true; }
    }

    private async void RemoveCountryTable_Click(object sender, RoutedEventArgs e)
    {
        RemoveCountryTableButton.IsEnabled = false;
        try { await SendCountryTableAccountAsync(null); }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        finally { RemoveCountryTableButton.IsEnabled = true; }
    }

    private async Task SendCountryTableAccountAsync(string? configuration)
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "set-country-table-account", configuration }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var root = document.RootElement;
            if (root.TryGetProperty("status", out var status) && status.GetString() == "rejected")
            {
                var reason = root.TryGetProperty("reason", out var value) ? value.GetString() : null;
                CountryTableFailure.Text = LocalizationManager.Text(
                    reason == "no-maxmind-account" ? "CountryTableNoAccount" : "CannotConnect");
                return;
            }
            EnsureAccepted(root);
            CountryTableFailure.Text = string.Empty;
            await RefreshEnrichmentStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { CountryTableFailure.Text = LocalizationManager.Text("CannotConnect"); }
    }

    /// Says which of the two questions is unanswered: no account, or an
    /// account with no working table. One line for both would leave the reader
    /// unable to tell "you have not set this up" from "it is broken".
    private void RenderCountryTable(JsonElement item)
    {
        if (CountryTableStatus is null) return;
        var configured = item.TryGetProperty("configured", out var set) && set.GetBoolean();
        var table = item.TryGetProperty("table", out var kind) ? kind.GetString() ?? "absent" : "absent";
        var state = item.TryGetProperty("state", out var value) ? value.GetString() ?? "idle" : "idle";
        var enabled = item.TryGetProperty("enabled", out var on) && on.GetBoolean();
        var placed = item.TryGetProperty("placed", out var count) ? count.GetInt64() : 0;

        loadingSettings = true;
        try { CountryTableEnabled.IsChecked = enabled; }
        finally { loadingSettings = false; }

        CountryTableActions.Visibility = enabled ? Visibility.Visible : Visibility.Collapsed;
        RemoveCountryTableButton.IsEnabled = configured;
        FetchCountryTableButton.IsEnabled = configured && state != "fetching";

        var accountId = item.TryGetProperty("accountId", out var id) && id.ValueKind == JsonValueKind.String
            ? id.GetString() : null;
        CountryTableAccount.Text = !enabled ? string.Empty
            : string.IsNullOrEmpty(accountId)
                ? LocalizationManager.Text("NoMaxMindAccount")
                : string.Format(LocalizationManager.Text("UsingMaxMindAccount"), accountId);

        string status;
        if (!enabled || !configured) status = string.Empty;
        else if (state == "fetching") status = LocalizationManager.Text("CountryTableFetching");
        else status = table switch
        {
            "ready" => $"{string.Format(LocalizationManager.Text("TableBuilt"), DateText(item, "builtAt"))} " +
                       $"{LocalizationManager.Text("CountryTableExpires")}: {DateText(item, "expiresAt")}",
            "expired" => LocalizationManager.Text("CountryTableExpired"),
            "unreadable" => LocalizationManager.Text("CountryTableUnreadable"),
            _ => LocalizationManager.Text("NoTableYet"),
        };
        CountryTableStatus.Text = status;

        // Said as a sentence of its own, not folded into the status line:
        // whether the table answers anything is a different question from
        // whether it loaded, and it is the one that goes wrong quietly.
        CountryTablePlacedNote.Text = enabled && table == "ready"
            ? string.Format(LocalizationManager.Text("PlacedWithoutAsking"), placed) : string.Empty;

        var failure = item.TryGetProperty("lastFailure", out var reason) && reason.ValueKind == JsonValueKind.String
            ? reason.GetString() : null;
        CountryTableFailure.Text = state == "failed" && failure is not null ? failure : string.Empty;

        // The licence requires this wherever the data is shown.
        CountryTableAttribution.Text = enabled && item.TryGetProperty("attribution", out var credit)
            ? credit.GetString() ?? string.Empty : string.Empty;
    }

    /// Turning the table off leaves the account alone.
    ///
    /// Removing the account is a separate button, because someone switching
    /// the feature off for a week should not have to find their licence key
    /// again afterwards.
    private async void CountryTableEnabled_Click(object sender, RoutedEventArgs e)
    {
        if (loadingSettings) return;
        var wanted = CountryTableEnabled.IsChecked == true;
        CountryTableEnabled.IsEnabled = false;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "set-country-table-enabled", enabled = wanted }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            await RefreshEnrichmentStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { CountryTableEnabled.IsChecked = !wanted; }
        finally { CountryTableEnabled.IsEnabled = true; }
    }

    private async void FetchCountryTable_Click(object sender, RoutedEventArgs e)
    {
        FetchCountryTableButton.IsEnabled = false;
        try
        {
            await AgentIpcClient.RequestAsync("""{"v":1,"op":"refresh-enrichment","kind":"country"}""", lifetime.Token);
            await RefreshEnrichmentStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { CountryTableFailure.Text = LocalizationManager.Text("CannotConnect"); }
        finally { FetchCountryTableButton.IsEnabled = true; }
    }

    /// One fetch now, which is not the same as agreeing to fetch from now on.
    private async void FetchPublicFeedsOnce_Click(object sender, RoutedEventArgs e)
    {
        FetchPublicFeedsOnceButton.IsEnabled = false;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                """{"v":1,"op":"fetch-public-feeds-once"}""", lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            await RefreshEnrichmentStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { ThreatEnrichmentFailure.Text = LocalizationManager.Text("CannotConnect"); }
        finally { FetchPublicFeedsOnceButton.IsEnabled = true; }
    }

    /// Which feeds the last public-feed download could not read, and why.
    ///
    /// The count on its own would read as success. Which lists are missing,
    /// and why, is the part that lets someone judge what the check is worth
    /// right now -- and whether it is theirs to fix.
    private void RenderFeedShortfall(JsonElement threat)
    {
        if (!threat.TryGetProperty("shortfall", out var shortfall) || shortfall.ValueKind != JsonValueKind.Object) return;
        static IReadOnlyList<string> Names(JsonElement item, string name) =>
            item.TryGetProperty(name, out var list) && list.ValueKind == JsonValueKind.Array
                ? [.. list.EnumerateArray().Select(source => FeedName(source.GetString() ?? string.Empty))] : [];
        var failed = Names(shortfall, "failed");
        var needingKey = Names(shortfall, "needingKey");
        var rejectingKey = Names(shortfall, "rejectingKey");
        var kept = Names(shortfall, "kept");
        var count = threat.TryGetProperty("count", out var total) ? total.GetInt64() : 0;
        var parts = new List<string> { string.Format(LocalizationManager.Text("FeedShortfallIndicators"), count) };
        if (needingKey.Count > 0) parts.Add(string.Format(LocalizationManager.Text("FeedShortfallNeedKey"), string.Join(", ", needingKey)));
        if (rejectingKey.Count > 0) parts.Add(string.Format(LocalizationManager.Text("FeedShortfallKeyRefused"), string.Join(", ", rejectingKey)));
        if (failed.Count > 0) parts.Add(string.Format(LocalizationManager.Text("FeedShortfallFailed"), string.Join(", ", failed)));
        parts.Add(kept.Count == 0 ? LocalizationManager.Text("FeedShortfallRest")
            : string.Format(LocalizationManager.Text("FeedShortfallKept"), string.Join(", ", kept)));
        ThreatEnrichmentFailure.Text = string.Join(" ", parts);
    }

    private static string FeedName(string source) => source switch
    {
        "feodo" => "Feodo Tracker",
        "threatfox" => "ThreatFox",
        "urlhaus" => "URLhaus",
        "spamhaus" => "Spamhaus DROP",
        _ => source,
    };

    private bool abuseChKeyConfigured;

    private void RenderAbuseChKey(bool configured)
    {
        if (AbuseChKeyState is null) return;
        abuseChKeyConfigured = configured;
        AbuseChKeyState.Text = LocalizationManager.Text(configured ? "AbuseChKeyStored" : "AbuseChKeyNone");
        RemoveAbuseChKeyButton.IsEnabled = configured;
    }

    private void AbuseChKeyInput_PasswordChanged(object sender, RoutedEventArgs e) =>
        SaveAbuseChKeyButton.IsEnabled = AbuseChKeyInput.Password.Trim().Length > 0;

    /// The key goes straight to the service, which stores it; the window
    /// clears the box and keeps no copy, as with the MaxMind account.
    private async void SaveAbuseChKey_Click(object sender, RoutedEventArgs e)
    {
        var key = AbuseChKeyInput.Password.Trim();
        AbuseChKeyInput.Clear();
        if (key.Length == 0) return;
        if (!AbuseChKeyStore.IsPlausible(key)) { AbuseChKeyFailure.Text = LocalizationManager.Text("AbuseChKeyInvalid"); return; }
        await SendAbuseChKeyAsync(key);
    }

    private async void RemoveAbuseChKey_Click(object sender, RoutedEventArgs e)
    {
        AbuseChKeyInput.Clear();
        await SendAbuseChKeyAsync(null);
    }

    private async Task SendAbuseChKeyAsync(string? key)
    {
        SaveAbuseChKeyButton.IsEnabled = RemoveAbuseChKeyButton.IsEnabled = false;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "set-abuse-ch-key", key }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var root = document.RootElement;
            if (root.TryGetProperty("status", out var status) && status.GetString() == "rejected")
            {
                var reason = root.TryGetProperty("reason", out var value) ? value.GetString() : null;
                AbuseChKeyFailure.Text = LocalizationManager.Text(
                    reason == "invalid-abuse-ch-key" ? "AbuseChKeyInvalid" : "AbuseChKeySaveFailed");
                return;
            }
            EnsureAccepted(root);
            AbuseChKeyFailure.Text = string.Empty;
            await RefreshEnrichmentStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { AbuseChKeyFailure.Text = LocalizationManager.Text("CannotConnect"); }
        finally { RemoveAbuseChKeyButton.IsEnabled = abuseChKeyConfigured; }
    }

    private void Hyperlink_RequestNavigate(object sender, System.Windows.Navigation.RequestNavigateEventArgs e)
    {
        try { Process.Start(new ProcessStartInfo(e.Uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception) { }
        e.Handled = true;
    }

    private void SetMonitoringState(bool healthy, bool enabled = true, string? issueCode = null, string? issueAction = null)
    {
        SetMonitoringBadgeText(enabled ? LocalizationManager.Text(healthy ? "MonitoringOn" : "NeedsAttention") : LocalizationManager.Text("MonitoringStopped"));
        var foreground = !enabled ? "TextSecondaryBrush" : healthy ? "SuccessBrush" : "ErrorBrush";
        var background = !enabled ? "SurfaceSecondaryBrush" : healthy ? "SuccessSoftBrush" : "ErrorSoftBrush";
        MonitoringStatus.Foreground = (System.Windows.Media.Brush)FindResource(foreground);
        MonitoringDot.Fill = MonitoringStatus.Foreground;
        MonitoringBadge.Background = (System.Windows.Media.Brush)FindResource(background);
        // The settings page shows the same state the badge and the tray show,
        // because there is only one. A second control with its own idea of
        // whether monitoring is on would eventually disagree with the first.
        if (MonitoringSettingState is not null)
        {
            MonitoringSettingState.Text = MonitoringStatus.Text;
            MonitoringSettingToggle.SetResourceReference(ContentProperty, enabled ? "StopMonitoring" : "StartMonitoring");
        }
        MonitoringBadge.ToolTip = !healthy && !string.IsNullOrWhiteSpace(issueCode)
            ? $"{issueCode}{(string.IsNullOrWhiteSpace(issueAction) ? string.Empty : $": {issueAction}")}" : null;
    }

    private DecoyWatchStatus? shownDecoyWatch;

    /// The badge's tooltip and name are composed in code, so they do not follow
    /// a change of language on their own.
    private void RelabelDecoyWatch()
    {
        if (shownDecoyWatch is not { } shown) return;
        shownDecoyWatch = null;
        SetDecoyWatch(shown);
    }

    /// The decoy-port badge: green only while an attempt would be seen, and
    /// pulsing yellow from an attempt until somebody has looked at it. What it
    /// stands for and who tried is in its tooltip.
    internal void SetDecoyWatch(DecoyWatchStatus status)
    {
        var shown = shownDecoyWatch;
        var sameTooltip = shown is not null && shown.SaysTheSameAs(status);
        // Asked every few seconds; replacing the tooltip would close it under
        // the pointer, so only a change in what it says does.
        var sameInternet = shown is not null && shown.SaysTheSameAboutInternetAs(status);
        var sameUnseen = sameTooltip && DecoyWatchStatus.SameAttempts(shown!.Unseen, status.Unseen);
        if (sameUnseen && sameInternet) return;
        shownDecoyWatch = status;
        if (sameUnseen)
        {
            // Directly on the internet the count moves all the time, so a
            // tooltip that is open keeps the numbers it opened with.
            if (DecoyBadge.ToolTip is not System.Windows.Controls.ToolTip { IsOpen: true }) AttachDecoyDetail(status);
            if (HoneypotCount is not null) ShowDecoyInsight(status);
            return;
        }
        var unseen = status.Unseen.Count > 0;
        var (foreground, background) = status.State switch
        {
            DecoyWatch.Watching => ("SuccessBrush", "SuccessSoftBrush"),
            DecoyWatch.NotRunning => ("WarningBrush", "WarningSoftBrush"),
            _ => ("TextSecondaryBrush", "SurfaceSecondaryBrush"),
        };
        if (unseen)
        {
            // Dark on yellow in both themes, and unlike the soft background of
            // a watch that is not running.
            DecoyShield.Fill = AttentionInk;
            DecoyText.Foreground = AttentionInk;
            DecoyAlert.Stroke = new System.Windows.Media.SolidColorBrush(AttentionStrong);
        }
        else
        {
            DecoyShield.SetResourceReference(System.Windows.Shapes.Shape.FillProperty, foreground);
            DecoyText.ClearValue(System.Windows.Controls.TextBlock.ForegroundProperty);
            DecoyAlert.SetResourceReference(System.Windows.Shapes.Shape.StrokeProperty, "SurfaceBrush");
            DecoyBadge.SetResourceReference(System.Windows.Controls.Border.BackgroundProperty, background);
        }
        PulseDecoyBadge();
        DecoyText.Text = status.BadgeText;
        DecoyCheck.Visibility = !unseen && status.State == DecoyWatch.Watching ? Visibility.Visible : Visibility.Collapsed;
        DecoyAlert.Visibility = unseen || status.State == DecoyWatch.NotRunning ? Visibility.Visible : Visibility.Collapsed;
        if (!sameTooltip || !sameInternet) AttachDecoyDetail(status);
        RenderHoneypotCard();
        System.Windows.Automation.AutomationProperties.SetName(DecoyBadge,
            $"{status.BadgeText}: {LocalizationManager.Text(status.TitleKey)}");
    }

    internal static readonly System.Windows.Media.Color AttentionStrong = System.Windows.Media.Color.FromRgb(0xFF, 0xCC, 0x00);
    /// Far enough from the yellow to be seen as a pulse, and light enough for
    /// the black words. A paler yellow moved, but nobody saw it.
    internal static readonly System.Windows.Media.Color AttentionDim = System.Windows.Media.Color.FromRgb(0xB8, 0x74, 0x00);
    internal static readonly System.Windows.Media.Brush AttentionInk = System.Windows.Media.Brushes.Black;

    /// Two seconds there and back between yellow and dark amber. Only the background
    /// moves, so the words stay readable, and nothing runs while the window is
    /// hidden or where Windows is set not to animate.
    private void PulseDecoyBadge()
    {
        if (shownDecoyWatch is not { Unseen.Count: > 0 }) return;
        var brush = new System.Windows.Media.SolidColorBrush(AttentionStrong);
        if (DecoyBadge.IsVisible && WindowsAnimates())
        {
            var pulse = new System.Windows.Media.Animation.ColorAnimation(AttentionStrong, AttentionDim, TimeSpan.FromSeconds(1))
            { AutoReverse = true, RepeatBehavior = System.Windows.Media.Animation.RepeatBehavior.Forever };
            System.Windows.Media.Animation.Timeline.SetDesiredFrameRate(pulse, 20);
            brush.BeginAnimation(System.Windows.Media.SolidColorBrush.ColorProperty, pulse);
        }
        DecoyBadge.Background = brush;
    }

    /// Replaced only by the check that cannot change the PC's own setting.
    internal static Func<bool> WindowsAnimates { get; set; } = () => SystemParameters.ClientAreaAnimation;

    /// The pulse runs for as long as the badge is yellow, so switching
    /// Windows' animation off has to reach one that has already started.
    private void SystemParameterChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(SystemParameters.ClientAreaAnimation)) PulseDecoyBadge();
    }

    private void DecoyBadge_IsVisibleChanged(object sender, DependencyPropertyChangedEventArgs e) => PulseDecoyBadge();

    /// The tooltip, and the second it has to be open before what it lists
    /// counts as seen. A tooltip opens for the keyboard's focus too.
    private void AttachDecoyDetail(DecoyWatchStatus status)
    {
        AnomalyDetailView.Attach(DecoyBadge, DecoyWatchView.Detail(status));
        if (status.Unseen.Count == 0) return;
        var tip = (System.Windows.Controls.ToolTip)DecoyBadge.ToolTip;
        var read = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        tip.Opened += (_, _) => read.Start();
        tip.Closed += (_, _) =>
        {
            read.Stop();
            // Once read, the next look no longer says "since you last looked".
            // Not before it closes: replacing it would close it.
            if (ReferenceEquals(DecoyBadge.ToolTip, tip) && shownDecoyWatch is { Unseen.Count: 0 } current) AttachDecoyDetail(current);
        };
        read.Tick += (_, _) =>
        {
            read.Stop();
            MarkDecoysSeen(status.Unseen);
        };
    }

    /// Below this header width the time of the last answer would push into the
    /// window's title, so it is left to the badge's tooltip.
    /// Wide enough for a US date beside a two-digit decoy badge.
    internal const double HeaderWidthForLastConfirmed = 1220;

    /// The badge's word, and when the service last answered if it no longer
    /// does. A screen reader is given both at any width.
    private void SetMonitoringBadgeText(string state, string? lastConfirmed = null)
    {
        MonitoringStatus.Text = state;
        MonitoringLastConfirmed.Text = lastConfirmed is null ? "" : $" · {lastConfirmed}";
        AutomationProperties.SetName(MonitoringStatus, state + MonitoringLastConfirmed.Text);
        FitHeader();
    }

    private void HeaderBar_SizeChanged(object sender, SizeChangedEventArgs e) => FitHeader();

    private void FitHeader() => MonitoringLastConfirmed.Visibility =
        MonitoringLastConfirmed.Text.Length > 0 && HeaderBar.ActualWidth >= HeaderWidthForLastConfirmed ? Visibility.Visible : Visibility.Collapsed;

    private void SetMonitoringUnavailable(DateTimeOffset? lastConfirmedAt)
    {
        SetMonitoringBadgeText(LocalizationManager.Text("StatusUnavailable"), lastConfirmedAt is { } confirmedAt
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("LastConfirmedFormat"), confirmedAt.ToLocalTime().ToString("g", CultureInfo.CurrentCulture))
            : null);
        MonitoringStatus.Foreground = (System.Windows.Media.Brush)FindResource("WarningBrush");
        MonitoringDot.Fill = MonitoringStatus.Foreground;
        MonitoringBadge.Background = (System.Windows.Media.Brush)FindResource("WarningSoftBrush");
        MonitoringBadge.ToolTip = lastConfirmedAt is { } at
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("LastConfirmedFormat"), at.ToLocalTime().ToString("g", CultureInfo.CurrentCulture))
            : LocalizationManager.Text("Checking");
    }

    /// The card widths, worked out from the height the way the Mac Agent
    /// works them out.
    ///
    /// The globe is drawn from the smaller side of its box, so a card much
    /// wider than it is tall spends the difference on nothing: it is given
    /// very nearly a square. The sankey keeps its name columns at a fixed
    /// width, so narrowing the card takes width off the ribbons and not off
    /// the names -- which is the point, the ribbons had more room than they
    /// needed once the names moved out of the canvas.
    ///
    /// No narrower than its title and the switch beside it need, though: in a
    /// low window the switch went under the title and took that height from
    /// the globe.
    ///
    /// Done here rather than in the XAML because both numbers depend on the
    /// height, and a star column cannot be told about one.
    /// The dashboard fills the height it is shown in, set here from the
    /// scroll viewer's own size rather than bound to its viewport.
    ///
    /// Bound, the grid's height depended on a viewport that depends on the
    /// grid, and after the PC woke from sleep the window was larger than the
    /// height the binding last settled on. A grid with a fixed height in a
    /// taller space sits in its middle, so the cards hung there with some 145
    /// pixels of nothing above and below them until another tab forced a new
    /// layout. Now the height follows the space it is given, and the grid is
    /// pinned to the top, so even a height that lags leaves its gap below the
    /// cards rather than between them and the controls they belong to.
    private void NetworkDashboard_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (e.HeightChanged)
            DashboardGrid.Height = Math.Max(DashboardGrid.MinHeight, e.NewSize.Height);
    }

    private void DashboardGrid_SizeChanged(object sender, SizeChangedEventArgs e)
    {
        var width = Math.Max(1, DashboardGrid.ActualWidth);
        var topHeight = DashboardTopRow.ActualHeight;
        if (topHeight > 1)
            GlobeColumn.Width = new GridLength(Math.Min(Math.Max(topHeight + 14, 344), width * 0.5));
        SankeyColumn.Width = new GridLength(Math.Min(Math.Max(width * 0.48, 336), Math.Max(340, width - 340)));
        FitTimelineLegend();
    }

    /// What the bands in the timeline mean. In a low window the sentences
    /// would take the height from the bars, so there each says only what its
    /// band is; the whole sentence is one hover away, and a screen reader
    /// always gets it.
    private void FitTimelineLegend()
    {
        if (currentAnalysis is not { } data) return;
        var low = DashboardMiddleRow.ActualHeight is > 0 and < 280;
        void Say(TextBlock text, string whole, string brief)
        {
            text.Text = low ? brief : whole;
            ToolTipService.SetToolTip(text, low ? whole : null);
            AutomationProperties.SetName(text, whole);
        }
        Say(SleepLegendText, LocalizationManager.Text("SleepLegend"), LocalizationManager.Text("SleepLegendShort"));
        var gaps = FormatDuration(data.MonitoringGapSeconds);
        Say(MonitoringGapLegendText, string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("MonitoringGapLegend"), gaps),
            string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("MonitoringGapLegendShort"), gaps));
    }

    private void Rotate_Click(object sender, RoutedEventArgs e)
    {
        Globe.IsRotating = !Globe.IsRotating;
        RotateButton.SetResourceReference(ContentProperty, Globe.IsRotating ? "Stop" : "Rotate");
    }

    private async void RowLimit_SelectionChanged(object sender, SelectionChangedEventArgs e) { if (IsLoaded) await RefreshFlowsAsync(); }
    private int SelectedLimit() => RowLimit.SelectedItem is ComboBoxItem item && int.TryParse(item.Content?.ToString(), out var value) ? value : 100;

    private static async Task<ObservationPage> ReadLogSnapshotAsync(
        LogAsk question, CancellationToken cancellationToken)
    {
        var request = new Dictionary<string, object> { ["v"] = 1, ["op"] = "log-snapshot", ["limit"] = question.Limit, ["events"] = question.Events };
        if (question.Application.Length > 0) (request["application"], request["exact"]) = (question.Application, question.Exact);
        if (question.Filters.Any) request["filters"] = question.Filters;
        if (question.Active > 0) request["minutes"] = question.Minutes;
        var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(request), cancellationToken);
        using var document = JsonDocument.Parse(response);
        var root = document.RootElement;
        return new(root.GetProperty("cursor").GetInt64(), root.GetProperty("more").GetBoolean(),
            root.GetProperty("data").Deserialize<List<RecentFlow>>() ?? []);
    }

    /// Advance the visible log by whatever has happened since it last looked.
    ///
    /// The stream carries observations, and the per-conversation reading is
    /// folded from those same observations by the store's own rule. One stream
    /// feeds both readings, so the two cannot disagree about what happened --
    /// only about how it is shown.
    private async Task StreamLogAsync()
    {
        if (logQuote is not null || logStreaming || logSnapshotReading || logPaused || !IsVisible || WindowState == WindowState.Minimized || MainTabs.SelectedIndex != 2) return;
        // Read again as a whole instead: what a filter holds back is not known
        // from the newest events alone.
        if (logReadFor.Filters.Any) return;
        logStreaming = true;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "log-delta", cursor = logCursor, limit = LogStreamBatch }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var root = document.RootElement;
            if (root.GetProperty("status").GetString() != "ok") return;
            var events = root.GetProperty("data").Deserialize<List<RecentFlow>>() ?? [];
            logCursor = root.GetProperty("cursor").GetInt64();
            // A burst larger than one batch is not silently truncated: the
            // count of what was skipped is shown, and the next full read
            // restores the whole page.
            if (root.GetProperty("more").GetBoolean()) logOmitted += events.Count;
            // The others would push the rows of this application out of the page.
            events.RemoveAll(flow => !IsOf(flow, logReadFor));
            if (events.Count == 0) return;

            var limit = SelectedLimit();
            rawFlows = ObservationGrain
                ? events.AsEnumerable().Reverse().Concat(rawFlows).Take(limit).ToArray()
                : ObservationFold.Apply(rawFlows, events, limit);
            rawFlowsReadAt = DateTimeOffset.UtcNow;
            ApplyLogFilter();
        }
        // Surface stream failure rather than silently leaving a stale table.
        // The five-second snapshot read can then reconcile when IPC recovers.
        catch (Exception exception) { if (logQuote is null) LogStatus.Text = AgentFailure.Connection(exception); }
        finally { logStreaming = false; }
        // Another application was asked for while this was being read.
        if (LogQuestion != logReadFor) await RefreshFlowsAsync();
    }

    private void ReconcileLogStream()
    {
        var live = IsVisible && WindowState != WindowState.Minimized && !logPaused && MainTabs.SelectedIndex == 2;
        logStreamTimer.Interval = IsActive ? LogStreamInterval : LogStreamBackgroundInterval;
        if (live) logStreamTimer.Start(); else logStreamTimer.Stop();
        // Pausing holds the table still for reading; the chart goes on.
        appTrafficTimer.Interval = IsActive ? TimeSpan.FromSeconds(1) : LogStreamBackgroundInterval;
        if (ShowsAppTraffic) appTrafficTimer.Start(); else appTrafficTimer.Stop();
    }

    private bool ShowsAppTraffic =>
        IsVisible && WindowState != WindowState.Minimized && MainTabs.SelectedIndex == 2 && !AppTraffic.Collapsed && logQuote is null;

    private async Task RefreshAppTrafficAsync()
    {
        if (appTrafficReading || !ShowsAppTraffic) return;
        appTrafficReading = true;
        try
        {
            AppTrafficMeasure asked;
            string? keep;
            do
            {
                (asked, keep) = (AppTraffic.SelectedMeasure, AppTraffic.Chosen);
                var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new
                {
                    v = 1, op = "app-traffic", measure = asked == AppTrafficMeasure.Bytes ? "bytes" : "transfers", keep,
                }), lifetime.Token);
                using var document = JsonDocument.Parse(response);
                var root = document.RootElement;
                if (root.GetProperty("status").GetString() == "ok")
                    AppTraffic.Show(root.GetProperty("data").Deserialize<AppTrafficReport>(), root.GetProperty("monitoring").GetBoolean());
                else AppTraffic.Show(null, false);
            }
            // Another measure or application was chosen while this was being read.
            while (asked != AppTraffic.SelectedMeasure || keep != AppTraffic.Chosen);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { AppTraffic.Show(null, false); }
        finally { appTrafficReading = false; }
    }

    private static async Task<IReadOnlyList<RecentFlow>> ReadFlowPageAsync(int limit, int offset, CancellationToken cancellationToken = default) =>
        await ReadLogPageAsync("recent-flows", limit, offset, cancellationToken);

    private static async Task<IReadOnlyList<RecentFlow>> ReadLogPageAsync(string operation, int limit, int offset, CancellationToken cancellationToken = default)
    {
        var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = operation, limit, offset }), cancellationToken);
        using var document = JsonDocument.Parse(response);
        return document.RootElement.GetProperty("data").Deserialize<List<RecentFlow>>() ?? [];
    }

    private async void ExportCsv_Click(object sender, RoutedEventArgs e)
    {
        var now = DateTimeOffset.Now;
        var from = now.AddMinutes(-selectedMinutes);
        var dialog = new Microsoft.Win32.SaveFileDialog { Filter = "CSV (*.csv)|*.csv", FileName = ObservationCsv.SuggestedFileName(from, now), AddExtension = true };
        if (dialog.ShowDialog(this) != true) return;
        try
        {
            var export = new List<RecentFlow>();
            for (var offset = 0; offset <= 1_000_000; offset += 500)
            {
                var page = await ReadLogPageAsync(ObservationGrain ? "recent-observations" : "recent-flows", 500, offset, lifetime.Token);
                export.AddRange(page.Where(item => item.LastSeen >= from && item.LastSeen <= now));
                if (page.Count < 500 || page[^1].LastSeen < from) break;
            }
            await File.WriteAllTextAsync(dialog.FileName, ObservationCsv.Export(export), lifetime.Token);
            LogStatus.Text = $"{LocalizationManager.Text("CsvComplete")} {export.Count:N0} {LocalizationManager.Text("Rows").ToLower(CultureInfo.CurrentCulture)}";
        }
        catch (Exception exception) { LogStatus.Text = $"{LocalizationManager.Text("CsvFailed")} {AgentFailure.Reason(exception)}"; }
    }

    private void LoadSettings()
    {
        loadingSettings = true;
        if (HostnameObservationEnabled is not null) HostnameObservationEnabled.IsChecked = readsHostnames;
        LanguageChoice.SelectedIndex = (int)AgentSettings.Language;
        NotificationsEnabled.IsChecked = AgentSettings.NotificationsEnabled;
        NotifyThreat.IsChecked = AgentSettings.NotificationCategoryEnabled("Threat");
        NotifyMonitoring.IsChecked = AgentSettings.NotificationCategoryEnabled("Monitoring");
        NotifyHubDelivery.IsChecked = AgentSettings.NotificationCategoryEnabled("HubDelivery");
        NotifyThreatIntel.IsChecked = AgentSettings.NotificationCategoryEnabled("ThreatIntel");
        NotifyRecovery.IsChecked = AgentSettings.NotificationCategoryEnabled("Recovery");
        NotifyOutboundAnomaly.IsChecked = AgentSettings.NotificationCategoryEnabled("OutboundAnomaly");
        NotifyUpdate.IsChecked = AgentSettings.NotificationCategoryEnabled("Update");
        DailyLimitChoice.SelectedIndex = AgentSettings.NotificationDailyLimit switch { 5 => 0, 25 => 2, 0 => 3, _ => 1 };
        FrameRateChoice.SelectedIndex = AgentSettings.GlobeFrameRate switch { 3 => 0, 5 => 1, _ => 2 };
        PopulateHomeCountryChoice();
        AutomaticUpdateChecks.IsChecked = AgentSettings.AutomaticUpdateChecks;
        StartupUiEnabled.IsChecked = AgentStartupRegistration.IsEnabled;
        selectedMinutes = AgentSettings.PeriodMinutes;
        PeriodChoice.SelectedItem = PeriodChoice.Items.OfType<ComboBoxItem>().First(item => item.Tag?.ToString() == selectedMinutes.ToString(CultureInfo.InvariantCulture));
        MetricChoice.SelectedIndex = AgentSettings.Metric == "bytes" ? 1 : 0;
        DestinationChoice.SelectedIndex = AgentSettings.DestinationUnit == "ip" ? 1 : 0;
        GlobeViewChoice.SelectedIndex = AgentSettings.GlobeView == "countries" ? 1 : 0;
        SpinSpeedChoice.SelectedIndex = AgentSettings.GlobeSpinSpeed switch { "slow" => 0, "fast" => 2, _ => 1 };
        SettingsSectionChoice.SelectedIndex = AgentSettings.SettingsSection switch { "notifications" => 1, "hub" => 2, "enrichment" => 3, "ai" => 4, "history" => 5, "diagnostics" => 6, "updates" => 7, "uninstall" => 8, "about" => 9, _ => 0 };
        DeleteHistoryBefore.SelectedDate = DateTime.Today.AddDays(-30);
        AiProviderChoice.SelectedIndex = AgentSettings.AiProvider switch { "OpenAI" => 1, "Anthropic" => 2, "Bedrock" => 3, _ => 0 };
        AiEndpoint.Text = AgentSettings.OllamaEndpoint;
        AiCloudConsent.IsChecked = AgentSettings.AiCloudConsent(AgentSettings.AiProvider);
        PopulateAiModels();
        LoadBedrockSettings();
        ShowAgentVersion();
        ReconcileGlobeRate();
        Globe.DegreesPerSecond = AgentSettings.GlobeSpinSpeed switch { "slow" => 2, "fast" => 16, _ => 6 };
        loadingSettings = false;
    }

    private void SettingsSectionChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (GeneralSettingsSection is null || NotificationSettingsSection is null || EnrichmentSettingsSection is null || AiSettingsSection is null || HistorySettingsSection is null || DiagnosticsSettingsSection is null || UpdateSettingsSection is null || HubSettingsSection is null || UninstallSettingsSection is null || AboutSettingsSection is null ||
            SettingsSectionChoice.SelectedItem is not ListBoxItem item) return;
        var section = item.Tag?.ToString() ?? "general";
        // Sections are built when first shown, so a control that was not
        // there for the last status has to be told the state now.
        if (section == "enrichment" && HostnameObservationEnabled is not null)
        {
            HostnameObservationEnabled.IsChecked = readsHostnames;
            ShowConnectionNames();
        }
        if (section == "enrichment") ShowDecoyWatchSwitch();
        if (section == "enrichment" && PublicThreatFeedsEnabled is not null)
            PublicThreatFeedsEnabled.IsChecked = publicThreatFeeds;
        GeneralSettingsSection.Visibility = section == "general" ? Visibility.Visible : Visibility.Collapsed;
        NotificationSettingsSection.Visibility = section == "notifications" ? Visibility.Visible : Visibility.Collapsed;
        // Read when it is opened: a notice in the history may have added one.
        if (section == "notifications") ShowMutes();
        EnrichmentSettingsSection.Visibility = section == "enrichment" ? Visibility.Visible : Visibility.Collapsed;
        AiSettingsSection.Visibility = section == "ai" ? Visibility.Visible : Visibility.Collapsed;
        HistorySettingsSection.Visibility = section == "history" ? Visibility.Visible : Visibility.Collapsed;
        DiagnosticsSettingsSection.Visibility = section == "diagnostics" ? Visibility.Visible : Visibility.Collapsed;
        UpdateSettingsSection.Visibility = section == "updates" ? Visibility.Visible : Visibility.Collapsed;
        HubSettingsSection.Visibility = section == "hub" ? Visibility.Visible : Visibility.Collapsed;
        UninstallSettingsSection.Visibility = section == "uninstall" ? Visibility.Visible : Visibility.Collapsed;
        AboutSettingsSection.Visibility = section == "about" ? Visibility.Visible : Visibility.Collapsed;
        if (!loadingSettings) AgentSettings.SettingsSection = section;
        if (section == "enrichment") _ = RefreshEnrichmentStatusAsync();
        if (section == "history") _ = RefreshHistoryStatusAsync();
        if (section == "updates") RefreshUpdateStatus();
    }

    internal void SelectSettingsSection(string section)
    {
        var match = SettingsSectionChoice.Items.OfType<ListBoxItem>().FirstOrDefault(item => item.Tag?.ToString() == section);
        if (match is not null) SettingsSectionChoice.SelectedItem = match;
    }

    internal void RefreshUpdateStatus()
    {
        if (System.Windows.Application.Current is not App app || InstalledVersion is null) return;
        var state = app.Updates.State;
        InstalledVersion.Text = state.CurrentVersion;
        AvailableVersion.Text = state.AvailableVersion ?? "—";
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        UpdateStatus.Text = state.Kind switch
        {
            UpdateStateKind.Checking => ja ? "更新情報を確認しています…" : "Checking release information…",
            UpdateStateKind.Downloading => ja ? "更新をダウンロードして検証しています…" : "Downloading and verifying the update…",
            UpdateStateKind.UpToDate => ja ? "最新です。" : "Up to date.",
            UpdateStateKind.Verified => ja ? "更新を検証しました。インストールできます。" : "The update is verified and ready to install.",
            UpdateStateKind.Launching => ja ? "Windows Installerを起動しています…" : "Starting Windows Installer…",
            UpdateStateKind.DownloadManually => string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("UpdateDownloadManually"), state.AvailableVersion ?? "—"),
            UpdateStateKind.Failed => state.Detail switch
            {
                "verification-failed" => ja ? "署名またはSHA-256の検証に失敗しました。インストールしません。" : "Signature or SHA-256 verification failed. Nothing will be installed.",
                "network-error" => ja ? "更新サーバーへ接続できませんでした。監視は継続します。" : "Could not reach the update server. Monitoring continues.",
                _ => ja ? "更新情報を安全に検証できませんでした。" : "The release could not be validated safely.",
            },
            _ => state.CheckedAt is null
                ? ja ? "まだ更新を確認していません。" : "Updates have not been checked yet."
                : ja ? "起動してからは、まだ確認していません。前回の確認は下の時刻です。" : "Not checked since this window started. The last check is shown below.",
        };
        var checkedText = state.CheckedAt?.ToLocalTime().ToString("g", CultureInfo.CurrentCulture) ?? "—";
        UpdateVerification.Text = state.Publisher is { } publisher
            ? $"{(ja ? "発行元" : "Publisher")}: {publisher} · {state.Detail} · {(ja ? "最終確認" : "Last checked")}: {checkedText}"
            : $"{(ja ? "最終確認" : "Last checked")}: {checkedText}";
        CheckUpdateButton.IsEnabled = state.Kind is not UpdateStateKind.Checking and not UpdateStateKind.Downloading and not UpdateStateKind.Launching;
        InstallUpdateButton.IsEnabled = app.Updates.CanInstall;
        // Offered only when there is something to fetch. A button that opens a
        // page with nothing newer on it wastes the one action the reader has.
        OpenDownloadPageButton.Visibility = state.Kind == UpdateStateKind.DownloadManually
            ? Visibility.Visible : Visibility.Collapsed;
    }

    /// Opens the page the manifest was read from, not a address typed here.
    ///
    /// The origin is pinned to HTTPS in the update client, so this cannot be
    /// pointed somewhere else by anything the manifest says.
    /// Across the top of every tab, so a newer version is seen without
    /// opening Settings, and gone once it is installed or closed.
    internal void RefreshUpdateBanner()
    {
        if (System.Windows.Application.Current is not App app) return;
        var version = app.Updates.AnnouncedVersion;
        UpdateBanner.Visibility = version is null ? Visibility.Collapsed : Visibility.Visible;
        if (version is not null)
            UpdateBannerText.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("UpdateBannerFormat"), version, app.Updates.CurrentVersion);
    }

    private void DismissUpdateBanner_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is App app) app.Updates.DismissAnnouncement();
    }

    private void OpenDownloadPage_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is not App app) return;
        try { Process.Start(new ProcessStartInfo(app.Updates.DownloadPage.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception) { }
    }

    private void AutomaticUpdateChecks_Click(object sender, RoutedEventArgs e)
    {
        if (!loadingSettings) AgentSettings.AutomaticUpdateChecks = AutomaticUpdateChecks.IsChecked == true;
    }

    private void StartupUiEnabled_Click(object sender, RoutedEventArgs e)
    {
        if (loadingSettings) return;
        try
        {
            AgentStartupRegistration.SetEnabled(StartupUiEnabled.IsChecked == true);
            PortableSettingsStatus.Text = LocalizationManager.Text("StartupSettingApplied");
        }
        catch (Exception exception)
        {
            StartupUiEnabled.IsChecked = AgentStartupRegistration.IsEnabled;
            PortableSettingsStatus.Text = $"{LocalizationManager.Text("SettingsOperationFailed")} Diagnostic: {exception.GetType().Name}";
        }
    }

    private async void ExportSettings_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            var history = await ReadHistoryStatusAsync();
            var value = new AgentSettingsFile(AgentSettingsFile.CurrentSchemaVersion,
                AgentSettings.Language.ToString().ToLowerInvariant(), AgentSettings.NotificationsEnabled,
                AgentSettings.NotificationCategoryEnabled("Threat"), AgentSettings.NotificationCategoryEnabled("Monitoring"),
                AgentSettings.NotificationCategoryEnabled("HubDelivery"), AgentSettings.NotificationCategoryEnabled("ThreatIntel"),
                AgentSettings.NotificationCategoryEnabled("Recovery"), AgentSettings.NotificationDailyLimit, AgentSettings.GlobeFrameRate,
                AgentSettings.PeriodMinutes, AgentSettings.Metric, AgentSettings.DestinationUnit, AgentSettings.GlobeView,
                history.RetentionDays, AgentSettings.AutomaticUpdateChecks, AgentSettings.GlobeSpinSpeed);
            var dialog = new Microsoft.Win32.SaveFileDialog
            {
                Filter = "EgressView settings (*.json)|*.json",
                FileName = AgentSettingsFile.SuggestedFileName(DateTimeOffset.UtcNow),
                AddExtension = true,
                DefaultExt = ".json",
            };
            if (dialog.ShowDialog(this) != true) { PortableSettingsStatus.Text = LocalizationManager.Text("SettingsExportCancelled"); return; }
            await File.WriteAllBytesAsync(dialog.FileName, AgentSettingsFile.Encode(value), lifetime.Token);
            PortableSettingsStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("SettingsExportedFormat"), dialog.FileName);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception) { PortableSettingsStatus.Text = $"{LocalizationManager.Text("SettingsOperationFailed")} Diagnostic: {exception.GetType().Name}"; }
    }

    private async void ImportSettings_Click(object sender, RoutedEventArgs e)
    {
        var dialog = new Microsoft.Win32.OpenFileDialog { Filter = "EgressView settings (*.json)|*.json", CheckFileExists = true, Multiselect = false };
        if (dialog.ShowDialog(this) != true) { PortableSettingsStatus.Text = LocalizationManager.Text("SettingsImportCancelled"); return; }
        try
        {
            var bytes = await File.ReadAllBytesAsync(dialog.FileName, lifetime.Token);
            var (value, ignored) = AgentSettingsFile.Read(bytes);
            var fields = AgentSettingsFile.PresentFields(value);
            var preview = SettingsImportPreview.Text(value);
            // Named before the file is applied, not after: someone deciding
            // whether to go ahead needs to know what will not travel.
            if (ignored.Count > 0)
                preview += Environment.NewLine + Environment.NewLine + string.Format(CultureInfo.CurrentCulture,
                    LocalizationManager.Text("SettingsImportIgnoredFormat"), string.Join(", ", ignored));
            var message = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("SettingsImportPreviewFormat"), preview);
            if (System.Windows.MessageBox.Show(this, message, LocalizationManager.Text("ImportSettings"), MessageBoxButton.OKCancel, MessageBoxImage.Question) != MessageBoxResult.OK)
            { PortableSettingsStatus.Text = LocalizationManager.Text("SettingsImportCancelled"); return; }

            if (value.RetentionDays is { } retentionDays)
            {
                var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "set-history-retention", days = retentionDays }), lifetime.Token);
                using var responseDocument = JsonDocument.Parse(response);
                EnsureAccepted(responseDocument.RootElement);
            }
            ApplyPortableSettings(value);
            LoadSettings();
            LocalizationManager.Apply(System.Windows.Application.Current.Resources); RefreshUpdateBanner();
            ApplyAccessibilityLabels();
            PortableSettingsStatus.Text = ignored.Count == 0
                ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("SettingsImportedFormat"), fields.Count)
                : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("SettingsImportedWithIgnoredFormat"),
                    fields.Count, string.Join(", ", ignored));
            await RefreshAllAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception)
        {
            PortableSettingsStatus.Text = $"{LocalizationManager.Text("SettingsFileRejected")} Diagnostic: {exception.GetType().Name}";
        }
    }

    private static void ApplyPortableSettings(AgentSettingsFile value)
    {
        if (value.Language is { } language && Enum.TryParse<AgentLanguage>(language, true, out var parsedLanguage)) AgentSettings.Language = parsedLanguage;
        if (value.NotificationsEnabled is { } notifications) AgentSettings.NotificationsEnabled = notifications;
        if (value.NotifyThreat is { } threat) AgentSettings.SetNotificationCategory("Threat", threat);
        if (value.NotifyMonitoring is { } monitoring) AgentSettings.SetNotificationCategory("Monitoring", monitoring);
        if (value.NotifyHubDelivery is { } hubDelivery) AgentSettings.SetNotificationCategory("HubDelivery", hubDelivery);
        if (value.NotifyThreatIntel is { } threatIntel) AgentSettings.SetNotificationCategory("ThreatIntel", threatIntel);
        if (value.NotifyRecovery is { } recovery) AgentSettings.SetNotificationCategory("Recovery", recovery);
        if (value.NotificationDailyLimit is { } dailyLimit) AgentSettings.NotificationDailyLimit = dailyLimit;
        if (value.GlobeFrameRate is { } frameRate) AgentSettings.GlobeFrameRate = frameRate;
        if (value.PeriodMinutes is { } period) AgentSettings.PeriodMinutes = period;
        if (value.Metric is { } metric) AgentSettings.Metric = metric;
        if (value.DestinationUnit is { } destination) AgentSettings.DestinationUnit = destination;
        if (value.GlobeView is { } globeView) AgentSettings.GlobeView = globeView;
        if (value.GlobeSpinSpeed is { } spinSpeed) AgentSettings.GlobeSpinSpeed = spinSpeed;
        if (value.AutomaticUpdateChecks is { } updates) AgentSettings.AutomaticUpdateChecks = updates;
    }

    private async Task<LocalHistoryStatus> ReadHistoryStatusAsync()
    {
        var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"history-status"}""", lifetime.Token);
        using var document = JsonDocument.Parse(response);
        EnsureAccepted(document.RootElement);
        return document.RootElement.GetProperty("data").Deserialize<LocalHistoryStatus>() ?? throw new InvalidDataException();
    }

    private async void PrepareUninstall_Click(object sender, RoutedEventArgs e)
    {
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        var delete = DeleteHistoryOnUninstall.IsChecked == true;
        var confirmation = delete
            ? (ja ? "監視を停止し、Hub登録・資格情報・送信待ちqueueと、このPCの全履歴を削除します。Hubが受理済みのデータは削除されません。続けますか？" : "Monitoring will stop. Hub registration, credentials, pending delivery queue, and all local history will be removed. Hub-accepted data is unaffected. Continue?")
            : (ja ? "監視を停止し、Hub登録・資格情報・送信待ちqueueを削除します。ローカル履歴とHubが受理済みのデータは残ります。続けますか？" : "Monitoring will stop. Hub registration, credentials, and pending delivery queue will be removed. Local history and Hub-accepted data remain. Continue?");
        if (System.Windows.MessageBox.Show(confirmation, LocalizationManager.Text("PrepareUninstall"), MessageBoxButton.YesNo, MessageBoxImage.Warning) != MessageBoxResult.Yes) return;
        await PrepareUninstallAsync(continueWithoutRevocation: false);
    }

    private async void ContinueWithoutRevoke_Click(object sender, RoutedEventArgs e)
    {
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        if (System.Windows.MessageBox.Show(ja ? "Hub登録は残ります。Hub管理者が手動で失効させる必要があります。それでも続けますか？" : "The Hub registration will remain and must be revoked manually by a Hub administrator. Continue anyway?",
            LocalizationManager.Text("ContinueWithoutRevoke"), MessageBoxButton.YesNo, MessageBoxImage.Warning) != MessageBoxResult.Yes) return;
        await PrepareUninstallAsync(continueWithoutRevocation: true);
    }

    private async Task PrepareUninstallAsync(bool continueWithoutRevocation)
    {
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        PrepareUninstallButton.IsEnabled = ContinueWithoutRevokeButton.IsEnabled = false;
        UninstallStatus.Text = ja ? "監視と送信を停止し、Hub登録を失効しています…" : "Stopping monitoring and delivery, then revoking Hub registration…";
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new
            {
                v = 1,
                op = "prepare-uninstall",
                removeHistory = DeleteHistoryOnUninstall.IsChecked == true,
                continueWithoutRevocation,
            }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var root = document.RootElement;
            if (root.GetProperty("status").GetString() != "ok")
            {
                var reason = root.TryGetProperty("reason", out var value) ? value.GetString() : "uninstall-preparation-failed";
                var statusCode = root.TryGetProperty("statusCode", out var code) && code.ValueKind == JsonValueKind.Number ? $" (HTTP {code.GetInt32()})" : string.Empty;
                UninstallStatus.Text = (ja ? "Hub登録を失効できませんでした。監視／送信は停止したまま、資格情報と送信queueは残してあります。接続を確認して再試行するか、Hub管理者による手動失効を選んでください。" : "Hub registration could not be revoked. Monitoring and delivery remain paused; credentials and the delivery queue were preserved. Check the connection and retry, or choose manual Hub revocation.") + $"\r\nDiagnostic: {reason}{statusCode}";
                ContinueWithoutRevokeButton.Visibility = Visibility.Visible;
                return;
            }
            ContinueWithoutRevokeButton.Visibility = Visibility.Collapsed;
            AgentStartupRegistration.RemoveForUninstall();
            UninstallStatus.Text = ja ? "アンインストール準備が完了しました。Windowsの「インストールされているアプリ」でEgressView Agentを選んでください。キャンセルした場合、Hubへ再登録するまで送信は再開しません。" : "Preparation is complete. Select EgressView Agent in Windows Installed apps. If you cancel, delivery will not resume until the Agent is enrolled again.";
            Process.Start(new ProcessStartInfo("ms-settings:appsfeatures-app") { UseShellExecute = true });
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception)
        {
            UninstallStatus.Text = (ja ? "Serviceへ接続できず、何も削除しませんでした。" : "The Service could not be reached; nothing was removed.") + $"\r\nDiagnostic: {exception.GetType().Name}";
        }
        finally { PrepareUninstallButton.IsEnabled = ContinueWithoutRevokeButton.IsEnabled = true; }
    }

    private async void CheckUpdate_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is App app) await app.Updates.CheckNowAsync(lifetime.Token);
    }

    private async void InstallUpdate_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is not App app) return;
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        var message = ja
            ? "署名とSHA-256を再検証してWindows Installerを起動します。監視は一時停止し、完了後に再開します。続けますか？"
            : "The signature and SHA-256 will be verified again before Windows Installer starts. Monitoring pauses briefly and resumes after setup. Continue?";
        if (System.Windows.MessageBox.Show(message, "EgressView Agent", MessageBoxButton.OKCancel, MessageBoxImage.Question) == MessageBoxResult.OK)
            await app.Updates.LaunchInstallerAsync(lifetime.Token);
    }

    private async void SaveDiagnostics_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is not App app) return;
        SaveDiagnosticsButton.IsEnabled = false;
        DiagnosticsStatus.Text = LocalizationManager.Text("PreparingDiagnostics");
        try
        {
            var result = await app.SaveDiagnosticsAsync();
            DiagnosticsStatus.Text = result is null ? LocalizationManager.Text("DiagnosticsCancelled") :
                result.ServiceReportIncluded ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DiagnosticsSavedFormat"), result.Path) :
                string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("DiagnosticsLimitedFormat"), result.Path);
        }
        finally { SaveDiagnosticsButton.IsEnabled = true; }
    }

    private void LanguageChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (loadingSettings || LanguageChoice.SelectedItem is not ComboBoxItem item || !Enum.TryParse<AgentLanguage>(item.Tag?.ToString(), out var language)) return;
        AgentSettings.Language = language;
        LocalizationManager.Apply(System.Windows.Application.Current.Resources); RefreshUpdateBanner();
        if (System.Windows.Application.Current is App app) app.RefreshTrayText();
        ApplyAccessibilityLabels();
        // The log's status line is composed in code, so it does not follow the
        // resource swap on its own.
        if (IsLoaded) ApplyLogFilter();
        // Country names are composed in code too.
        var wasLoading = loadingSettings; loadingSettings = true;
        try { PopulateHomeCountryChoice(); } finally { loadingSettings = wasLoading; }
        _ = RefreshStatusAsync();
        RefreshNotifications();
    }

    /// "Follow Windows (Japan)" and then every country on the map, in the
    /// order of their names in the language on screen (P3-178).
    private void PopulateHomeCountryChoice()
    {
        var language = LocalizationManager.EffectiveLanguage;
        var windows = EgressView.Agent.Core.HomeLocation.WindowsRegion();
        HomeCountryChoice.Items.Clear();
        HomeCountryChoice.Items.Add(new ComboBoxItem
        {
            Tag = string.Empty,
            Content = windows is null ? LocalizationManager.Text("HomeCountryFollowWindowsNotSet")
                : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("HomeCountryFollowWindows"),
                    CountryHistoryDisplayRow.LocalizedCountryName(windows, language)),
        });
        var culture = CultureInfo.GetCultureInfo(language == "ja" ? "ja-JP" : "en-US");
        foreach (var (code, name) in WorldAtlas.CountryCodes
                     .Select(code => (Code: code, Name: CountryHistoryDisplayRow.LocalizedCountryName(code, language)))
                     .OrderBy(entry => entry.Name, StringComparer.Create(culture, ignoreCase: true)))
            HomeCountryChoice.Items.Add(new ComboBoxItem { Tag = code, Content = name });
        var chosen = AgentSettings.HomeCountry;
        HomeCountryChoice.SelectedItem = HomeCountryChoice.Items.OfType<ComboBoxItem>()
            .FirstOrDefault(item => string.Equals(item.Tag as string, chosen, StringComparison.OrdinalIgnoreCase))
            ?? HomeCountryChoice.Items[0];
        ReconcileGlobeHome();
    }

    private void HomeCountryChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (loadingSettings || HomeCountryChoice.SelectedItem is not ComboBoxItem item) return;
        AgentSettings.HomeCountry = item.Tag as string ?? string.Empty;
        ReconcileGlobeHome();
    }

    /// Redraws the globe from the country now in force, without a restart,
    /// and says so when there is none.
    private void ReconcileGlobeHome()
    {
        Globe.ReloadHome();
        GlobeNoHome.Visibility = Globe.HasHome ? Visibility.Collapsed : Visibility.Visible;
        ReconcileGlobeRecentNote();
    }

    internal void ApplyAccessibilityLabels()
    {
        RelabelDecoyWatch();
        static void Name(FrameworkElement element, string key) => AutomationProperties.SetName(element, LocalizationManager.Text(key));
        Name(PeriodChoice, "Period");
        Name(LogGrain, "LogGrain");
        Name(PauseLogButton, logPaused ? "ResumeUpdates" : "PauseUpdates");
        Name(MetricChoice, "Measure");
        Name(DestinationChoice, "DestinationsBy");
        Name(GlobeViewChoice, "CommunicationDestinations");
        Name(Globe, "Globe");
        Name(CountryList, "DestinationCountries");
        Name(ExpandedCountryList, "DestinationCountries");
        Name(FlowDiagram, "WhichAppWhere");
        Name(Timeline, "WhenTraffic");
        Name(AiConversation, "AiConversation");
        Name(AiQuestion, "AiQuestion");
        Name(AiPreview, "ExactPreview");
        Name(AppTraffic, "AppTrafficTitle");
        Name(AppFilter, "Process");
        Name(DestinationFilter, "Destination");
        Name(PortFilter, "Port");
        Name(CountryFilter, "Country");
        Name(ProtocolFilter, "Protocol");
        Name(VolumeFilter, "DataVolume");
        Name(CollectorFilter, "Collector");
        Name(RowLimit, "Rows");
        Name(ConnectionGrid, "ConnectionLog");
        Name(ThreatGrid, "Threats");
        Name(NotificationList, "NotificationHistory");
        Name(EnrollmentCode, "EnrollmentCode");
        Name(LanguageChoice, "Language");
        Name(NotificationsEnabled, "NotificationsEnabled");
        Name(DailyLimitChoice, "DailyLimit");
        Name(FrameRateChoice, "GlobeFrameRate");
        Name(HomeCountryChoice, "HomeCountry");
        Name(SettingsSectionChoice, "SettingsSections");
        Name(AiProviderChoice, "Provider");
        Name(AiModelChoice, "Model");
        Name(AiEndpoint, "OllamaEndpoint");
        Name(AiApiKey, "ApiKey");
        Name(HistoryRetentionChoice, "KeepHistory");
        Name(SaveDiagnosticsButton, "SaveDiagnostics");
        Name(AutomaticUpdateChecks, "AutomaticUpdateChecks");
        Name(CheckUpdateButton, "CheckForUpdates");
        Name(InstallUpdateButton, "InstallVerifiedUpdate");
        Name(DeleteHistoryBefore, "DeleteBefore");
        Name(RefreshGeoButton, "FetchNow");
        Name(RefreshThreatButton, "RetryHub");
        AutomationProperties.SetName(HubUrl, "Hub URL");
        foreach (var status in new[] { MonitoringStatus, CoverageNote, LogStatus, ThreatStatus, NotificationSummary, EnrollmentStatus })
            AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
    }

    /// The build someone is actually running, on the screen they open to find
    /// out. It was only in the diagnostics bundle and the update section --
    /// neither of which is where a person looks to answer "which version is
    /// this?", and both of which are a worse place to be told.
    private void ShowAgentVersion()
    {
        if (AboutVersion is null) return;
        // The same number the update check compares against, read the same
        // way, so the screen cannot disagree with it.
        var version = System.Reflection.Assembly.GetExecutingAssembly().GetName().Version?.ToString(3) ?? "0.0.0";
        AboutVersion.Text = string.Format(LocalizationManager.Text("VersionFormat"), version);
    }

    private async Task RefreshEnrichmentStatusAsync()
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"enrichment-status"}""", lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var data = document.RootElement.GetProperty("data");
            var enrolled = data.GetProperty("enrolled").GetBoolean();
            var source = enrolled && data.TryGetProperty("source", out var sourceValue) && sourceValue.ValueKind == JsonValueKind.String
                ? sourceValue.GetString() : LocalizationManager.Text("NotEnrolled");
            EnrichmentSource.Text = $"{LocalizationManager.Text("ActiveSource")}: {source}";
            RenderEnrichment(data.GetProperty("geo"), GeoEnrichmentStatus, GeoEnrichmentFailure);
            RenderEnrichment(data.GetProperty("threat"), ThreatEnrichmentStatus, ThreatEnrichmentFailure);

            var countryTableOn = false;
            if (data.TryGetProperty("countryTable", out var countryTable))
            {
                RenderCountryTable(countryTable);
                countryTableOn = countryTable.TryGetProperty("enabled", out var on) && on.GetBoolean();
            }

            RenderFeedShortfall(data.GetProperty("threat"));
            RenderAbuseChKey(data.TryGetProperty("abuseChKeyConfigured", out var keyed) && keyed.GetBoolean());

            publicThreatFeeds = data.TryGetProperty("publicFeedsEnabled", out var feeds) && feeds.GetBoolean();
            if (PublicThreatFeedsEnabled is not null) PublicThreatFeedsEnabled.IsChecked = publicThreatFeeds;
            RenderEnrichmentPrivacy(publicThreatFeeds, countryTableOn,
                data.TryGetProperty("thirdPartyLookup", out var outside) && outside.GetBoolean());
            RenderThreatSource(data);
            RenderGeoLookupSource(data);

            // The Hub is what "retry" retries. Fetching once from the public
            // lists is its own button and does not need one.
            RefreshThreatButton.IsEnabled = enrolled;
            RefreshGeoButton.IsEnabled = enrolled;
        }
        catch
        {
            EnrichmentSource.Text = LocalizationManager.Text("CannotConnect");
            RefreshGeoButton.IsEnabled = RefreshThreatButton.IsEnabled = false;
        }
    }

    /// The three answers to "what should happen to an address the cache does
    /// not have", and what each one costs.
    ///
    /// The note under the choice is part of the choice, not decoration: one of
    /// these three sends watched destinations to a company neither the reader
    /// nor EgressView controls, and that sentence is the only place the screen
    /// says so.
    private void RenderGeoLookupSource(JsonElement data)
    {
        if (LookupHub is null) return;
        var source = data.TryGetProperty("lookupSource", out var value) ? value.GetString() ?? "hub" : "hub";
        var budget = data.TryGetProperty("thirdPartyBudget", out var total) ? total.GetInt64() : 0;
        var remaining = data.TryGetProperty("thirdPartyRemaining", out var left) ? left.GetInt64() : 0;

        loadingSettings = true;
        try
        {
            LookupCacheOnly.IsChecked = source == "cache-only";
            LookupHub.IsChecked = source == "hub";
            LookupHubThenThirdParty.IsChecked = source == "hub-then-third-party";
        }
        finally { loadingSettings = false; }

        GeoLookupSourceNote.Text = source switch
        {
            "cache-only" => LocalizationManager.Text("LookupCacheOnlyNote"),
            "hub-then-third-party" => string.Format(LocalizationManager.Text("LookupThirdPartyNote"), budget),
            _ => LocalizationManager.Text("LookupHubNote"),
        };
        // Only the third-party choice is a warning. Saying "nothing leaves
        // your network" in the same colour as "this sends addresses outside"
        // would make the colour mean nothing.
        GeoLookupSourceNote.Foreground = (System.Windows.Media.Brush)FindResource(
            source == "hub-then-third-party" ? "WarningBrush" : "TextSecondaryBrush");

        var placed = data.TryGetProperty("thirdPartyPlaced", out var bought) ? bought.GetInt64() : 0;
        // What the allowance bought, beside what is left of it. A number that
        // only counts down says how much was spent and never whether it
        // worked, and those are the two different ways this goes wrong.
        ThirdPartyBudgetNote.Text = source != "hub-then-third-party" ? string.Empty
            : (remaining > 0
                ? string.Format(LocalizationManager.Text("LookupsLeft"), remaining, budget)
                : string.Format(LocalizationManager.Text("LookupsUsedUp"), budget))
              + " " + string.Format(LocalizationManager.Text("LookupsPlaced"), placed);
    }

    private async void GeoLookupSource_Click(object sender, RoutedEventArgs e)
    {
        if (loadingSettings || sender is not System.Windows.Controls.RadioButton { Tag: string source }) return;
        try
        {
            var response = await AgentIpcClient.RequestAsync(
                JsonSerializer.Serialize(new { v = 1, op = "set-geo-lookup-source", source }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            await RefreshEnrichmentStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception) { GeoEnrichmentFailure.Text = LocalizationManager.Text("CannotConnect"); }
    }

    /// Where the threat information in use right now actually came from.
    ///
    /// A count and a timestamp do not say this, and the difference matters:
    /// indicators from a saved cache, from the Hub, and from the public lists
    /// after the Hub could not be reached are three different situations that
    /// otherwise look identical on this screen.
    private void RenderThreatSource(JsonElement data)
    {
        if (ThreatSource is null) return;
        var source = data.TryGetProperty("threat", out var threat)
            && threat.TryGetProperty("source", out var value) ? value.GetString() : null;
        ThreatSource.Text = LocalizationManager.Text(source switch
        {
            "hub" => "CurrentSourceHub",
            "public-feeds" => "CurrentSourcePublic",
            "public-feeds-fallback" => "CurrentSourcePublicFallback",
            "cache" => "CurrentSourceCache",
            _ => "CurrentSourceNone",
        });
    }

    /// Says what this PC contacts directly, because sometimes it does.
    ///
    /// The line above this used to read "Hub only" whatever the settings said.
    /// Turning on the public feeds, or setting a MaxMind account, makes this
    /// Agent fetch from abuse.ch, Spamhaus or MaxMind itself -- and a privacy
    /// note that stays the same while the behaviour changes underneath it is
    /// worse than none, because it is the line a reader would rely on.
    private void RenderEnrichmentPrivacy(bool publicFeeds, bool countryTable, bool thirdPartyLookup = false)
    {
        // Remembered because the globe's caption makes the same claim from
        // the other side of the window, and the two disagreeing is the defect
        // this pair of lines exists to stop.
        enrichmentThirdParty = thirdPartyLookup;
        enrichmentPublicFeeds = publicFeeds;
        enrichmentCountryTable = countryTable;
        if (EnrichmentPrivacyNote is null) return;
        var claim = EnrichmentDisclosure.Describe(thirdPartyLookup, publicFeeds, countryTable,
            LocalizationManager.Text("SourceIpwho"), LocalizationManager.Text("SourcePublicFeeds"),
            LocalizationManager.Text("SourceMaxMind"));
        EnrichmentPrivacyNote.Text = claim.Sources.Count == 0
            ? LocalizationManager.Text(claim.Key)
            : string.Format(LocalizationManager.Text(claim.Key), string.Join(" / ", claim.Sources));
    }

    private long deliveryPending;
    private DateTimeOffset? deliveryOldestPendingAt;
    private DateTimeOffset? deliveryLastAcknowledgedAt;
    private bool enrichmentThirdParty;
    private bool enrichmentPublicFeeds;
    private bool enrichmentCountryTable;

    /// What to say when the globe has nothing to show.
    ///
    /// It used to say "connect to a Hub" and "no external map or location
    /// service is contacted by this app" -- the first when there are now two
    /// ways to place an address without a Hub, and the second while the
    /// settings screen was already qualifying the very same claim. The screen
    /// that makes a promise and the screen that qualifies it have to be the
    /// same screen.
    private string GlobeUnavailableText()
    {
        var claim = EnrichmentDisclosure.Describe(enrichmentThirdParty, enrichmentPublicFeeds,
            enrichmentCountryTable, LocalizationManager.Text("SourceIpwho"),
            LocalizationManager.Text("SourcePublicFeeds"), LocalizationManager.Text("SourceMaxMind"));
        return claim.Sources.Count == 0
            ? LocalizationManager.Text("GlobeUnavailable")
            : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("GlobeUnavailableDirect"),
                string.Join(" / ", claim.Sources));
    }

    private static void RenderEnrichment(JsonElement item, TextBlock status, TextBlock failure)
    {
        var state = item.GetProperty("state").GetString() ?? "idle";
        var freshness = item.GetProperty("freshness").GetString() ?? "not-fetched";
        var count = item.GetProperty("count").GetInt64();
        status.Text = $"{LocalizationManager.Text("LastSuccess")}: {DateText(item, "lastSuccessAt")} · {LocalizationManager.Text("Items")}: {count:N0} · {EnrichmentStateText(state, freshness)}";
        failure.Text = item.TryGetProperty("lastFailure", out var value) && value.ValueKind == JsonValueKind.String
            ? $"{LocalizationManager.Text("LastFailure")}: {value.GetString()}" : string.Empty;
    }

    private static string EnrichmentStateText(string state, string freshness)
    {
        var ja = LocalizationManager.EffectiveLanguage == "ja";
        if (state == "fetching") return ja ? "取得中" : "Fetching";
        if (state == "queued") return ja ? "取得待ち" : "Queued";
        if (state == "not-enrolled") return ja ? "Hub未登録" : "Not enrolled";
        if (state == "failed") return ja ? "取得失敗" : "Fetch failed";
        return freshness switch { "current" => ja ? "最新" : "Current", "stale" => ja ? "期限切れ" : "Stale", _ => ja ? "未取得" : "Not fetched" };
    }

    private async void RefreshGeo_Click(object sender, RoutedEventArgs e) => await RequestEnrichmentAsync("geo");
    private async void RefreshThreat_Click(object sender, RoutedEventArgs e) => await RequestEnrichmentAsync("threat");

    private async Task RequestEnrichmentAsync(string kind)
    {
        RefreshGeoButton.IsEnabled = RefreshThreatButton.IsEnabled = false;
        try
        {
            await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "refresh-enrichment", kind }), lifetime.Token);
            await Task.Delay(500, lifetime.Token);
            await RefreshEnrichmentStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch { await RefreshEnrichmentStatusAsync(); }
    }

    private void NotificationSettings_Changed(object sender, RoutedEventArgs e)
    {
        if (loadingSettings) return;
        AgentSettings.NotificationsEnabled = NotificationsEnabled.IsChecked == true;
        foreach (var box in new[] { NotifyThreat, NotifyMonitoring, NotifyHubDelivery, NotifyThreatIntel, NotifyRecovery, NotifyOutboundAnomaly, NotifyUpdate })
            if (box.Tag is string kind) AgentSettings.SetNotificationCategory(kind, box.IsChecked == true);
        if (DailyLimitChoice.SelectedItem is ComboBoxItem item && int.TryParse(item.Tag?.ToString(), out var value)) AgentSettings.NotificationDailyLimit = value;
        RefreshNotifications();
    }

    private void FrameRateChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (loadingSettings || FrameRateChoice.SelectedItem is not ComboBoxItem item || !int.TryParse(item.Tag?.ToString(), out var value)) return;
        AgentSettings.GlobeFrameRate = value; ReconcileGlobeRate();
    }

    private void SendTestNotification_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is not App app) return;
        app.Notifications.Notify("Monitoring", Guid.NewGuid().ToString(), "EgressView Agent", LocalizationManager.Text("Monitoring"), app.ShowNotification, true);
        RefreshNotifications();
    }

    private void ClearNotifications_Click(object sender, RoutedEventArgs e) { if (System.Windows.Application.Current is App app) app.Notifications.Clear(); RefreshNotifications(); }
    private void ShowMutes()
    {
        if (System.Windows.Application.Current is not App app) return;
        shownMutes = app.Notifications.Mutes.List(DateTimeOffset.Now);
        NotificationMuteList.Content = NotificationMuteView.List(app.Notifications.Mutes, ShowMutes);
        ShowMuteSharing(app.MuteSharing);
    }

    private IReadOnlyList<NotificationMute> shownMutes = [];

    /// From the Hub, while the list may be on screen. Redrawn only for a
    /// change, so that what is being read or pressed stays.
    private void MuteSharingChanged()
    {
        if (!NotificationSettingsSection.IsVisible || System.Windows.Application.Current is not App app) return;
        if (!shownMutes.SequenceEqual(app.Notifications.Mutes.List(DateTimeOffset.Now)) || MuteSharingEnabled.IsChecked != app.MuteSharing?.Enabled) ShowMutes();
        else ShowMuteSharing(app.MuteSharing);
    }

    /// The switch for keeping mutes the same on the Hub (P3-216 C2-S).
    private void ShowMuteSharing(App.MuteSharingStatus? sharing)
    {
        MuteSharingEnabled.IsChecked = sharing?.Enabled == true;
        MuteSharingStatus.Text = NotificationMuteView.Sharing(sharing);
    }

    private async void MuteSharing_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is not App app) return;
        MuteSharingEnabled.IsEnabled = false;
        string? failure = null;
        try { await app.SetMuteSharingAsync(MuteSharingEnabled.IsChecked == true); }
        catch (Exception exception) { failure = AgentFailure.Reason(exception); }
        MuteSharingEnabled.IsEnabled = true;
        ShowMutes();
        if (failure is not null) MuteSharingStatus.Text = failure;
    }

    private void RefreshNotifications()
    {
        if (System.Windows.Application.Current is not App app) return;
        ShowMutes();
        notificationsShownFor = DateTime.Today;
        NotificationPermission.Text = AgentSettings.NotificationsEnabled ? LocalizationManager.Text("NotificationPermissionOn") : LocalizationManager.Text("NotificationPermissionOff");
        NotificationSummary.Text = $"{LocalizationManager.Text("AttemptsToday")}: {app.Notifications.AttemptsToday:N0} · {LocalizationManager.Text("NotificationsToday")}: {app.Notifications.SentToday:N0} · {LocalizationManager.Text("SuppressedToday")}: {app.Notifications.SuppressedToday:N0}";
        NotificationSentToday.Text = app.Notifications.SentToday.ToString("N0", CultureInfo.CurrentCulture);
        NotificationSuppressedToday.Text = app.Notifications.SuppressedToday.ToString("N0", CultureInfo.CurrentCulture);
        NotificationPermissionCard.Text = AgentSettings.NotificationsEnabled
            ? LocalizationManager.Text("NotificationPermissionOn") : LocalizationManager.Text("NotificationPermissionOff");
        NotificationEmptyNote.Visibility = app.Notifications.History.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        notificationRows ??= new(NotificationList, () => MainTabs.SelectedIndex == NotificationHistoryTab,
            item => new(item, record => OpenInvestigation(new(Anomaly: record)), app.Notifications.Mutes));
        notificationRows.Show(app.Notifications.History, shownMutes, openedNotice);
    }

    private NotificationRows? notificationRows;

    /// Built when the pointer rests on the notice: most are never pointed at,
    /// and together they took a third of the time the history took to draw.
    private void NoticeCard_ToolTipOpening(object sender, ToolTipEventArgs e)
    {
        if (sender is FrameworkElement { ToolTip: System.Windows.Controls.ToolTip { Content: null } tip, DataContext: NotificationRow row }) tip.Content = AnomalyDetailView.Notice(row.Entry);
    }

    /// The notice a press on it opened. Kept rather than set on the row: the
    /// first time the window is shown everything is read again, which redraws
    /// the list just after the press.
    private NotificationHistoryEntry? openedNotice;

    /// Pressing an anomaly notice opens the history with that notice's
    /// breakdown already open, which is what the notice asks the reader to
    /// look at.
    internal void ShowNewestAnomalyNotice()
    {
        SelectTab(NotificationHistoryTab);
        openedNotice = (System.Windows.Application.Current as App)?.Notifications.History.FirstOrDefault(item => item.Kind == "OutboundAnomaly");
        RefreshNotifications();
    }

    private async Task RefreshHistoryStatusAsync()
    {
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"history-status"}""", lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            RenderHistoryStatus(document.RootElement.GetProperty("data").Deserialize<LocalHistoryStatus>() ?? throw new InvalidDataException());
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception) { HistoryOperationStatus.Text = AgentFailure.Connection(exception); }
    }

    private void RenderHistoryStatus(LocalHistoryStatus status)
    {
        loadingHistorySettings = true;
        HistoryRetentionChoice.SelectedIndex = status.RetentionDays switch { 1 => 0, 7 => 1, 90 => 3, _ => 2 };
        loadingHistorySettings = false;
        historyOldestRaw = status.OldestRawAt;
        HistoryRetentionPolicy.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("RawHistoryPolicy"), status.RawDays, status.RetentionDays);
        HistoryDiskUsage.Text = FlowRow.FormatBytes(status.StorageBytes);
        HistoryNextCleanup.Text = status.NextCleanupAt.ToLocalTime().ToString("g", CultureInfo.CurrentCulture);
        var raw = status.OldestRawAt?.ToLocalTime().ToString("g", CultureInfo.CurrentCulture) ?? "—";
        var aggregate = status.OldestAggregateAt?.ToLocalTime().ToString("g", CultureInfo.CurrentCulture) ?? "—";
        var last = status.LastCleanupAt?.ToLocalTime().ToString("g", CultureInfo.CurrentCulture) ?? LocalizationManager.Text("NotYet");
        HistoryStoredRange.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("HistoryStoredRangeFormat"), raw, aggregate, last);
    }

    private async void HistoryRetentionChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!IsLoaded || loadingSettings || loadingHistorySettings || HistoryRetentionChoice.SelectedItem is not ComboBoxItem item ||
            !int.TryParse(item.Tag?.ToString(), out var days)) return;
        SetHistoryBusy(true);
        HistoryOperationStatus.Text = LocalizationManager.Text("ApplyingRetention");
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "set-history-retention", days }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            RenderHistoryStatus(document.RootElement.GetProperty("data").Deserialize<LocalHistoryStatus>() ?? throw new InvalidDataException());
            HistoryOperationStatus.Text = LocalizationManager.Text("RetentionApplied");
            await RefreshAllAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception) { HistoryOperationStatus.Text = $"{LocalizationManager.Text("HistoryOperationFailed")} {AgentFailure.Reason(exception)}"; await RefreshHistoryStatusAsync(); }
        finally { SetHistoryBusy(false); }
    }

    private async void DeleteHistoryBefore_Click(object sender, RoutedEventArgs e)
    {
        if (DeleteHistoryBefore.SelectedDate is not { } date) return;
        var cutoff = new DateTimeOffset(date.Date, TimeZoneInfo.Local.GetUtcOffset(date.Date));
        await ConfirmAndDeleteHistoryAsync(cutoff);
    }

    private async void DeleteAllHistory_Click(object sender, RoutedEventArgs e) => await ConfirmAndDeleteHistoryAsync(null);

    private async Task ConfirmAndDeleteHistoryAsync(DateTimeOffset? cutoff)
    {
        var prompt = cutoff is null ? LocalizationManager.Text("ConfirmDeleteAllHistory") : LocalizationManager.Text("ConfirmDeleteBeforeHistory");
        var choice = System.Windows.MessageBox.Show(this, prompt, LocalizationManager.Text("DeleteHistory"), MessageBoxButton.YesNoCancel, MessageBoxImage.Warning);
        if (choice == MessageBoxResult.Cancel) return;
        SetHistoryBusy(true);
        try
        {
            if (choice == MessageBoxResult.Yes && !await ExportHistoryAsync(cutoff)) return;
            HistoryOperationStatus.Text = LocalizationManager.Text("DeletingHistory");
            var request = cutoff is null
                ? JsonSerializer.Serialize(new { v = 1, op = "delete-history", scope = "all" })
                : JsonSerializer.Serialize(new { v = 1, op = "delete-history", scope = "before", before = cutoff.Value.ToUniversalTime() });
            var response = await AgentIpcClient.RequestAsync(request, lifetime.Token);
            using var document = JsonDocument.Parse(response);
            EnsureAccepted(document.RootElement);
            var result = document.RootElement.GetProperty("data").Deserialize<LocalHistoryDeletionResult>() ?? throw new InvalidDataException();
            HistoryOperationStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("HistoryDeleted"), result.TotalDeleted);
            await RefreshAllAsync();
            await RefreshHistoryStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception exception) { HistoryOperationStatus.Text = $"{LocalizationManager.Text("HistoryOperationFailed")} {AgentFailure.Reason(exception)}"; }
        finally { SetHistoryBusy(false); }
    }

    private async Task<bool> ExportHistoryAsync(DateTimeOffset? cutoff)
    {
        var end = cutoff ?? DateTimeOffset.Now;
        var start = historyOldestRaw ?? end;
        var dialog = new Microsoft.Win32.SaveFileDialog
        {
            Title = LocalizationManager.Text("SaveCopyBeforeDeleting"),
            Filter = "CSV (*.csv)|*.csv",
            FileName = ObservationCsv.SuggestedFileName(start, end),
            AddExtension = true,
        };
        if (dialog.ShowDialog(this) != true) return false;
        var temporary = $"{dialog.FileName}.tmp-{Guid.NewGuid():N}";
        try
        {
            await using (var writer = new StreamWriter(temporary, false, new System.Text.UTF8Encoding(false)))
            {
                await writer.WriteAsync(ObservationCsv.Header);
                var total = 0;
                for (var offset = 0; offset <= 10_000_000; offset += 500)
                {
                    var page = await ReadHistoryExportPageAsync(cutoff, 500, offset);
                    await writer.WriteAsync(ObservationCsv.ExportRows(page));
                    total += page.Count;
                    HistoryOperationStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("SavingHistory"), total);
                    if (page.Count < 500) break;
                }
                await writer.FlushAsync(lifetime.Token);
            }
            File.Move(temporary, dialog.FileName, true);
            return true;
        }
        catch (Exception exception)
        {
            try { File.Delete(temporary); } catch { }
            HistoryOperationStatus.Text = $"{LocalizationManager.Text("CsvFailed")} {AgentFailure.Reason(exception)}";
            return false;
        }
    }

    internal static void EnsureAccepted(JsonElement root)
    {
        if (root.TryGetProperty("status", out var status) && status.GetString() == "ok") return;
        var reason = root.TryGetProperty("reason", out var value) ? value.GetString() : "unknown";
        throw new InvalidOperationException(reason);
    }

    private async Task<IReadOnlyList<RecentFlow>> ReadHistoryExportPageAsync(DateTimeOffset? cutoff, int limit, int offset)
    {
        var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "history-export", before = cutoff?.ToUniversalTime(), limit, offset }), lifetime.Token);
        using var document = JsonDocument.Parse(response);
        EnsureAccepted(document.RootElement);
        return document.RootElement.GetProperty("data").Deserialize<List<RecentFlow>>() ?? [];
    }

    private void SetHistoryBusy(bool busy)
    {
        HistoryRetentionChoice.IsEnabled = !busy;
        DeleteHistoryBeforeButton.IsEnabled = !busy;
        DeleteAllHistoryButton.IsEnabled = !busy;
    }

    private AiProviderKind SelectedAiProvider() => AiProviderChoice.SelectedItem is ComboBoxItem item &&
        Enum.TryParse<AiProviderKind>(item.Tag?.ToString(), out var provider) ? provider : AiProviderKind.Ollama;

    private string SelectedAiModel() => SelectedAiProvider() == AiProviderKind.Bedrock
        ? SelectedBedrockModel() : (AiModelChoice.Text ?? string.Empty).Trim();

    private void AiProviderChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (AiModelChoice is null || AiEndpoint is null || AiApiKey is null || AiCloudConsent is null) return;
        PopulateAiModels();
        var local = SelectedAiProvider() == AiProviderKind.Ollama;
        AiEndpoint.IsEnabled = local;
        AiApiKey.IsEnabled = AiCloudConsent.IsEnabled = !local;
        // Bedrock has no key and no fixed model list: its own three steps
        // stand in for the model, endpoint and key rows.
        var bedrock = SelectedAiProvider() == AiProviderKind.Bedrock;
        var generic = bedrock ? Visibility.Collapsed : Visibility.Visible;
        AiModelLabel.Visibility = AiModelChoice.Visibility = AiEndpointLabel.Visibility = AiEndpoint.Visibility = generic;
        AiApiKeyLabel.Visibility = AiApiKey.Visibility = AiPriceCatalogNote.Visibility = generic;
        BedrockPanel.Visibility = bedrock ? Visibility.Visible : Visibility.Collapsed;
        RefreshBedrockSteps();
        AiCloudConsent.IsChecked = AgentSettings.AiCloudConsent(SelectedAiProvider().ToString());
        if (!loadingSettings && !AgentSettings.AiEnabled(SelectedAiProvider().ToString())) AiSettingsStatus.Text = LocalizationManager.Text("SaveTestRequired");
        RefreshAiSurface();
    }

    private void PopulateAiModels()
    {
        if (AiModelChoice is null) return;
        var provider = SelectedAiProvider();
        if (provider == AiProviderKind.Bedrock) return;
        var saved = AgentSettings.AiModel(provider.ToString());
        var models = provider switch
        {
            AiProviderKind.OpenAI => AgentAiClient.OpenAiModels,
            AiProviderKind.Anthropic => AgentAiClient.AnthropicModels,
            _ => Array.Empty<string>(),
        };
        AiModelChoice.ItemsSource = models;
        // Still typable for Ollama: a model can be pulled while this window is
        // open, and refusing a name the list has not caught up with would be
        // worse than accepting one that turns out not to exist -- the save
        // button checks it either way.
        AiModelChoice.IsEditable = provider == AiProviderKind.Ollama;
        AiModelChoice.Text = saved.Length > 0 ? saved : models.FirstOrDefault() ?? string.Empty;
        if (provider != AiProviderKind.Ollama) return;
        lastOllamaEndpointLoaded = (AiEndpoint?.Text ?? string.Empty).Trim();
        _ = LoadOllamaModelsAsync(saved);
    }

    /// Fills the list with what this PC actually has.
    ///
    /// Until now the box was empty and editable, so using it correctly meant
    /// typing "qwen:latest" -- tag and all -- from memory, and a name one
    /// character out failed the connection test with nothing to compare it
    /// against. The names are on the machine; asking for them is one request
    /// to a loopback address.
    private async Task LoadOllamaModelsAsync(string preferred)
    {
        var endpoint = (AiEndpoint?.Text ?? string.Empty).Trim();
        if (endpoint.Length == 0) return;
        var generation = ++ollamaModelGeneration;
        try
        {
            var models = await aiClient.ListOllamaModelsAsync(endpoint, lifetime.Token);
            // A slower earlier request must not overwrite a newer answer, for
            // example after the endpoint was edited twice.
            if (generation != ollamaModelGeneration || SelectedAiProvider() != AiProviderKind.Ollama) return;
            // Whatever is in the box wins over the saved setting. Clicking the
            // model list takes focus off the endpoint, which reloads the list;
            // preferring the saved value here put the old model back the
            // instant a new one was chosen.
            //
            // Read before ItemsSource is assigned, because assigning it clears
            // the text of an editable box.
            var chosen = (AiModelChoice.Text ?? string.Empty).Trim();
            if (chosen.Length == 0) chosen = preferred;
            // Replacing the list with an identical one is not harmless: the
            // items become different objects, and if the drop-down is open --
            // which it is, because opening it is what took focus off the
            // endpoint and started this reload -- the item the person is
            // reaching for is swapped out from under the click.
            var unchanged = AiModelChoice.ItemsSource is IEnumerable<string> existing && existing.SequenceEqual(models);
            if (!unchanged && !AiModelChoice.IsDropDownOpen)
            {
                // Filling the list is not a change to a setup that works.
                var wasLoading = loadingSettings; loadingSettings = true;
                AiModelChoice.ItemsSource = models;
                AiModelChoice.Text = chosen.Length > 0 ? chosen : models.FirstOrDefault() ?? string.Empty;
                loadingSettings = wasLoading;
            }
            RefreshAiPickers();
            if (models.Count == 0) AiSettingsStatus.Text = LocalizationManager.Text("OllamaNoModels");
            else if (!AgentSettings.AiEnabled(AiProviderKind.Ollama.ToString()))
                AiSettingsStatus.Text = string.Format(LocalizationManager.Text("OllamaModelsFound"), models.Count);
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception)
        {
            if (generation != ollamaModelGeneration || SelectedAiProvider() != AiProviderKind.Ollama) return;
            // Said plainly, because an empty list from an Ollama that is not
            // running looks exactly like an Ollama with nothing installed.
            AiSettingsStatus.Text = LocalizationManager.Text("OllamaUnreachable");
        }
    }

    private int ollamaModelGeneration;

    /// The endpoint is the address the list comes from, so changing it changes
    /// the list. Leaving the box without changing it changes nothing, and
    /// reloading anyway is work that can only do harm: clicking the model
    /// drop-down is what takes focus off this box.
    private string lastOllamaEndpointLoaded = string.Empty;

    private void AiEndpoint_LostKeyboardFocus(object sender, System.Windows.Input.KeyboardFocusChangedEventArgs e)
    {
        InvalidateSelectedAiConfiguration();
        if (loadingSettings || SelectedAiProvider() != AiProviderKind.Ollama) return;
        var endpoint = (AiEndpoint.Text ?? string.Empty).Trim();
        if (string.Equals(endpoint, lastOllamaEndpointLoaded, StringComparison.Ordinal)) return;
        lastOllamaEndpointLoaded = endpoint;
        _ = LoadOllamaModelsAsync(AgentSettings.AiModel(AiProviderKind.Ollama.ToString()));
    }

    private void InvalidateSelectedAiConfiguration()
    {
        if (loadingSettings || AiProviderChoice is null) return;
        AgentSettings.SetAiEnabled(SelectedAiProvider().ToString(), false);
        if (AiSettingsStatus is not null) AiSettingsStatus.Text = LocalizationManager.Text("SaveTestRequired");
        RefreshAiSurface();
    }

    private void AiModelChoice_SelectionChanged(object sender, SelectionChangedEventArgs e) => InvalidateSelectedAiConfiguration();
    private void AiModelChoice_LostKeyboardFocus(object sender, System.Windows.Input.KeyboardFocusChangedEventArgs e) => InvalidateSelectedAiConfiguration();
    private void AiEndpoint_TextChanged(object sender, TextChangedEventArgs e)
    { if (SelectedAiProvider() == AiProviderKind.Ollama) InvalidateSelectedAiConfiguration(); }
    private void AiCloudConsent_Unchecked(object sender, RoutedEventArgs e) => InvalidateSelectedAiConfiguration();

    private async void SaveTestAi_Click(object sender, RoutedEventArgs e) => await SaveTestAiAsync();

    private async Task SaveTestAiAsync()
    {
        if (SelectedAiProvider() == AiProviderKind.Bedrock) { await SaveTestBedrockAsync(); return; }
        var provider = SelectedAiProvider();
        var model = SelectedAiModel();
        var entered = AiApiKey.Password.Trim();
        if (provider != AiProviderKind.Ollama && AiCloudConsent.IsChecked != true)
        { AiSettingsStatus.Text = LocalizationManager.Text("CloudConsentRequired"); return; }
        var key = provider == AiProviderKind.Ollama ? null : entered.Length > 0 ? entered : WindowsCredentialVault.Load(provider.ToString());
        AiSettingsStatus.Text = LocalizationManager.Text("TestingConnection");
        try
        {
            await aiClient.ValidateAsync(provider, model, key, AiEndpoint.Text.Trim(), lifetime.Token);
            if (provider != AiProviderKind.Ollama && entered.Length > 0) WindowsCredentialVault.Save(provider.ToString(), entered);
            AgentSettings.AiProvider = provider.ToString(); AgentSettings.SetAiModel(provider.ToString(), model);
            AgentSettings.OllamaEndpoint = AiEndpoint.Text.Trim(); AgentSettings.SetAiCloudConsent(provider.ToString(), AiCloudConsent.IsChecked == true);
            AgentSettings.SetAiEnabled(provider.ToString(), true); AiApiKey.Clear();
            AiSettingsStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AiReady"), provider, model);
        }
        catch (Exception exception) { AgentSettings.SetAiEnabled(provider.ToString(), false); AiSettingsStatus.Text = DescribeAiFailure(exception, provider); }
        RefreshAiSurface();
    }

    private void RemoveAi_Click(object sender, RoutedEventArgs e)
    {
        var provider = SelectedAiProvider();
        if (provider == AiProviderKind.Bedrock)
        {
            // Bedrock's credential is the AWS sign-in, so removing it signs out.
            if (!SignOutOfAws()) { AiSettingsStatus.Text = LocalizationManager.Text("BedrockSignOutFailed"); return; }
            AgentSettings.SetAiCloudConsent(provider.ToString(), false); AiCloudConsent.IsChecked = false;
            AiSettingsStatus.Text = LocalizationManager.Text("BedrockRemoved"); RefreshBedrockSteps(); RefreshAiSurface();
            return;
        }
        try { if (provider != AiProviderKind.Ollama) WindowsCredentialVault.Delete(provider.ToString()); }
        // Not an AI failure: the credential store refused. The exception's own
        // text names the vault and the entry, which is the kind of detail the
        // status line is supposed to keep out.
        catch (Exception) { AiSettingsStatus.Text = LocalizationManager.Text("AiRemoveFailed"); return; }
        AgentSettings.SetAiEnabled(provider.ToString(), false); AgentSettings.SetAiCloudConsent(provider.ToString(), false); AiCloudConsent.IsChecked = false; AiApiKey.Clear();
        AiSettingsStatus.Text = LocalizationManager.Text("AiRemoved"); RefreshAiSurface();
    }

    /// The latest exchange on top, so the answer just given is the one on
    /// screen rather than the one at the end of a scroll.
    ///
    /// Exchanges are reversed, not messages. Reversing messages would put
    /// every answer above the question it answers, which reads as nonsense the
    /// longer a conversation gets. An exchange is a question and whatever came
    /// back for it, and inside one the order still runs forwards.
    ///
    /// Only the display is reordered. What is sent to the model comes from
    /// CurrentConversation, which stays in the order things were actually
    /// said; a conversation handed over backwards is a different conversation.
    private static AiMessageRow[] NewestExchangeFirst(IEnumerable<AiConversationMessage> chronological, Action<AiQuote>? open = null)
    {
        var exchanges = new List<List<AiConversationMessage>>();
        foreach (var message in chronological)
        {
            // Anything before the first question -- a reply whose question was
            // deleted, say -- still needs somewhere to go.
            if (exchanges.Count == 0 || string.Equals(message.Role, "user", StringComparison.OrdinalIgnoreCase))
                exchanges.Add([]);
            exchanges[^1].Add(message);
        }
        exchanges.Reverse();
        return [.. exchanges.SelectMany(exchange => exchange).Select(message => new AiMessageRow(message, open))];
    }

    private IReadOnlyList<AiConversationMessage> CurrentConversation() =>
        aiHistory.Read().Where(item => item.ConversationId == activeConversationId).OrderBy(item => item.CreatedAt).ToArray();

    private void RefreshAiSurface()
    {
        if (AiProviderStatus is null || AiConversation is null) return;
        if (periodNoteFor != activeConversationId) ShowPeriodNote(null);
        var provider = SelectedAiProvider();
        if (AgentSettings.AiEnabled(provider.ToString()) && !switchingAi) aiPickerNote = null;
        var pickerNote = AiPickerNote;
        AiProviderBadge.SetResourceReference(Border.BackgroundProperty, pickerNote is null || switchingAi ? "SurfaceSecondaryBrush" : "WarningSoftBrush");
        AiProviderStatus.ToolTip = pickerNote;
        AiProviderStatus.Text = pickerNote ?? (BedrockNeedsSignIn ? LocalizationManager.Text("AwsSignInRequired")
            : AgentSettings.AiEnabled(provider.ToString())
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AiReady"), ProviderName(provider), AgentSettings.AiModel(provider.ToString()))
            : LocalizationManager.Text("AiOffNotSent"));
        InsightFirstUseNote.Text = provider == AiProviderKind.Bedrock && pickerNote is null && !BedrockNeedsSignIn ? BedrockFirstUseNote ?? "" : "";
        InsightFirstUseNote.Visibility = InsightFirstUseNote.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        // Asking sends at once, so who gets it is said where it is asked.
        AiAskHint.Text = provider == AiProviderKind.Ollama || !AgentSettings.AiEnabled(provider.ToString()) ? LocalizationManager.Text("AiConversationHint")
            : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AiConversationHintCloudFormat"), ProviderName(provider));
        var all = aiHistory.Read();
        var choices = all.GroupBy(item => item.ConversationId).Select(group => new AiConversationRow(
            group.Key, group.OrderBy(item => item.CreatedAt).First().Body, group.Max(item => item.CreatedAt)))
            .OrderByDescending(item => item.UpdatedAt).ToList();
        if (choices.All(item => item.Id != activeConversationId)) choices.Insert(0, new AiConversationRow(activeConversationId, LocalizationManager.Text("NewConversation"), DateTimeOffset.Now));
        loadingAiConversation = true;
        AiConversationChoice.ItemsSource = choices;
        AiConversationChoice.SelectedItem = choices.First(item => item.Id == activeConversationId);
        loadingAiConversation = false;
        var messages = NewestExchangeFirst(
            all.Where(item => item.ConversationId == activeConversationId).OrderBy(item => item.CreatedAt), OpenAiEvidence);
        ShowConversation(messages);
        AiConversation.Visibility = messages.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        AiConversationEmptyNote.Visibility = messages.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        RefreshAiBedrockSignIn();
        RefreshAiPickers();
    }

    private void AiConversationChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (loadingAiConversation || AiConversationChoice.SelectedItem is not AiConversationRow row) return;
        activeConversationId = row.Id; RefreshAiSurface();
    }

    /// What happened, in the reader's language, without the exception's words.
    ///
    /// A raw message is written once in English by whoever threw it, and can
    /// carry an endpoint, a model name or a path -- none of which belong on a
    /// status line. The same nine kinds are used for every provider, so the
    /// experience does not change depending on which one is configured.
    private static string DescribeAiFailure(Exception exception, AiProviderKind provider)
    {
        if (exception is AwsException aws) return DescribeAwsFailure(aws);
        var name = ProviderName(provider);
        var kind = AiRequestException.Classify(exception);
        var status = (exception as AiRequestException)?.StatusCode;
        var key = kind switch
        {
            // A local model that has not answered is usually still reading its
            // weights off disk, and telling someone to check their connection
            // would send them looking in the wrong place.
            AiFailureKind.Timeout => provider == AiProviderKind.Ollama ? "AiTimeoutOllama" : "AiTimeout",
            AiFailureKind.Empty => "AiEmpty",
            AiFailureKind.HttpStatus => "AiHttpStatus",
            AiFailureKind.TooLarge => "AiTooLarge",
            AiFailureKind.InvalidKey => "AiInvalidKey",
            AiFailureKind.MissingKey => "AiMissingKey",
            AiFailureKind.ModelUnavailable => "AiModelUnavailable",
            AiFailureKind.RequestRejected => "AiRequestRejected",
            _ => "AiUnreadable",
        };
        return kind == AiFailureKind.HttpStatus && status is { } code
            ? string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(key), name, code)
            : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(key), name);
    }

    /// Say what each chart shows, in numbers, for a reader who cannot see it.
    ///
    /// A drawn control has nothing a screen reader can read: it is one opaque
    /// rectangle. A name alone ("Network flow") says what the picture is about
    /// and none of what it says, which is the part worth having. The summary is
    /// rebuilt whenever the data is, because a description that stops matching
    /// the picture is worse than none.
    private void DescribeCharts(PeriodAnalysis data)
    {
        var metric = IsByteMetric
            ? FlowRow.FormatBytes(data.Bytes)
            : string.Format(CultureInfo.CurrentCulture, "{0:N0}", data.Connections);

        static void Describe(FrameworkElement element, string text) =>
            AutomationProperties.SetName(element, text);

        if (data.Links.Count == 0)
        {
            Describe(FlowDiagram, string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("ChartSummaryEmpty"), LocalizationManager.Text("WhichAppWhere")));
        }
        else
        {
            var top = data.Links
                .GroupBy(link => LocalizationManager.Application(link.Application))
                .Select(group => (Name: group.Key, Value: group.Sum(link => IsByteMetric ? link.Bytes : link.Connections)))
                .OrderByDescending(entry => entry.Value).First();
            var total = Math.Max(1, data.Links.Sum(link => IsByteMetric ? link.Bytes : link.Connections));
            Describe(FlowDiagram, string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("ChartSummaryFlow"),
                metric, data.Applications, data.Destinations, top.Name, top.Value / (double)total));
        }

        if (data.Timeline.Count == 0)
        {
            Describe(Timeline, string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("ChartSummaryEmpty"), LocalizationManager.Text("WhenTraffic")));
        }
        else
        {
            var buckets = data.Timeline.GroupBy(item => item.Bucket)
                .Select(group => (Bucket: group.Key, Value: group.Sum(item => IsByteMetric ? item.Bytes : item.Connections)))
                .ToArray();
            var busiest = buckets.OrderByDescending(bucket => bucket.Value).First();
            var span = (data.To - data.From).TotalSeconds / Math.Max(1, buckets.Length);
            var at = data.From.AddSeconds(span * busiest.Bucket).LocalDateTime;
            Describe(Timeline, string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("ChartSummaryTimeline"),
                metric, buckets.Length, at.ToString("g", CultureInfo.CurrentCulture)));
        }

        DescribeGlobe();
    }

    private void DescribeGlobe()
    {
        if (currentGlobePoints.Count == 0)
        {
            AutomationProperties.SetName(Globe, string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("ChartSummaryEmpty"), LocalizationManager.Text("CommunicationDestinations")));
        }
        else
        {
            var top = currentGlobePoints.OrderByDescending(point => point.Connections).First();
            var whole = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("ChartSummaryGlobe"),
                currentGlobePoints.Count, top.City ?? top.CountryCode ?? LocalizationManager.Text("Unknown"),
                top.Connections.ToString("N0", CultureInfo.CurrentCulture));
            AutomationProperties.SetName(Globe, lastHourGlobePoints is null ? whole : whole + " " + string.Format(CultureInfo.CurrentCulture,
                LocalizationManager.Text("ChartSummaryGlobeRecent"), GlobeLastHour.Order(currentGlobePoints, lastHourGlobePoints).Recent));
        }
    }

    private void StopAi_Click(object sender, RoutedEventArgs e) => aiRequest?.Cancel();
    private void NewConversation_Click(object sender, RoutedEventArgs e) { activeConversationId = Guid.NewGuid(); AiQuestion.Clear(); RefreshAiSurface(); }
    private void DeleteConversation_Click(object sender, RoutedEventArgs e) { aiHistory.Delete(activeConversationId); activeConversationId = Guid.NewGuid(); RefreshAiSurface(); }
    private void DeleteAllConversations_Click(object sender, RoutedEventArgs e) { aiHistory.DeleteAll(); activeConversationId = Guid.NewGuid(); RefreshAiSurface(); }
    private void CopyAi_Click(object sender, RoutedEventArgs e)
    {
        if (CurrentConversation().LastOrDefault(item => item.Role == "assistant") is not { } answer) return;
        var text = AiVerdictView.CopyText(new(answer));
        if (!string.IsNullOrWhiteSpace(text)) System.Windows.Clipboard.SetText(text);
    }

    /// The period picker is hidden on the tab it does not act on.
    ///
    /// Notification history is the newest hundred entries, whatever period is
    /// selected. Leaving a working-looking control above a list it does not
    /// filter is the same fault as a privacy note that no longer matches the
    /// setting under it: the reader has no way to tell it is being ignored.
    /// Hidden rather than disabled, because a greyed-out control still reads
    /// as belonging to this screen and merely unavailable right now.
    private void ShowPeriodWhereItApplies()
    {
        if (PeriodChoice is null || PeriodNotApplicable is null) return;
        // Notification history is the last tab. Its list is the newest
        // hundred entries and no period narrows it.
        var notifications = MainTabs.SelectedIndex == 4;
        // A record of an AI answer has a period of its own, said above its rows.
        var evidence = logQuote is not null && MainTabs.SelectedIndex == ConnectionLogTab;
        PeriodChoice.Visibility = notifications || evidence ? Visibility.Collapsed : Visibility.Visible;
        PeriodLabel.Visibility = PeriodChoice.Visibility;
        PeriodNotApplicable.Visibility = notifications ? Visibility.Visible : Visibility.Collapsed;
    }

    private async void MainTabs_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!IsLoaded || e.Source != MainTabs) return;
        ShowPeriodWhereItApplies();
        ReconcileLogStream();
        ReconcileCountryAtlasStream();
        // A notice that went out since the list was last drawn is the one the
        // reader comes here for.
        openedNotice = null;
        if (MainTabs.SelectedIndex == NotificationHistoryTab) RefreshNotifications();
        await RefreshVisibleAsync();
    }

    /// Enrolling is the moment this PC starts sending anything anywhere, so it
    /// is the moment to ask.
    ///
    /// The list of fields was already on the screen; reading it was optional
    /// and enrolling was one click. The Mac has required this tick since
    /// before the Windows Agent existed, and the cloud AI provider here
    /// already requires one -- so the only path that sent data off this PC
    /// without an explicit yes was the Hub.
    ///
    /// Not remembered: the tick is about this enrolment, and an Agent that
    /// re-enrolled later would ask again.
    private void HubConsent_Click(object sender, RoutedEventArgs e)
    {
        if (EnrollButton is null) return;
        EnrollButton.IsEnabled = HubConsent.IsChecked == true;
        if (EnrollButton.IsEnabled && EnrollmentStatus.Text == LocalizationManager.Text("HubConsentRequired"))
            EnrollmentStatus.Text = LocalizationManager.Text("NotEnrolled");
    }

    private async void Enroll_Click(object sender, RoutedEventArgs e)
    {
        if (HubConsent.IsChecked != true) { EnrollmentStatus.Text = LocalizationManager.Text("HubConsentRequired"); return; }
        if (!Uri.TryCreate(HubUrl.Text.Trim(), UriKind.Absolute, out var hubUrl)) { EnrollmentStatus.Text = EnrollmentMessage("invalid-hub-url"); return; }
        EnrollButton.IsEnabled = HubUrl.IsEnabled = EnrollmentCode.IsEnabled = false;
        try
        {
            EnrollmentStatus.Text = LocalizationManager.EffectiveLanguage == "ja" ? "登録を申請しています…" : "Requesting enrollment…";
            var metadata = new AgentEnrollmentMetadata(Environment.MachineName, "windows", Environment.OSVersion.VersionString, DiagnosticsReport.CurrentVersion);
            var ticket = await enrollment.ApplyAsync(hubUrl, EnrollmentCode.Password, metadata, lifetime.Token);
            EnrollmentCode.Clear();
            while (DateTimeOffset.UtcNow <= ticket.ExpiresAt)
            {
                EnrollmentStatus.Text = LocalizationManager.EffectiveLanguage == "ja" ? "Hub管理者の承認を待っています…" : "Waiting for Hub administrator approval…";
                var claim = await enrollment.ClaimOnceAsync(ticket, lifetime.Token);
                if (claim.Status == EnrollmentClaimStatus.Pending) { await Task.Delay(TimeSpan.FromSeconds(3), lifetime.Token); continue; }
                if (claim.Status == EnrollmentClaimStatus.Rejected) throw new AgentEnrollmentException("declined");
                if (claim.Status == EnrollmentClaimStatus.Expired || claim.Credential is null) throw new AgentEnrollmentException("expired");
                var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "save-enrollment", credential = claim.Credential }), lifetime.Token);
                using var document = JsonDocument.Parse(response);
                if (document.RootElement.GetProperty("status").GetString() != "ok") throw new AgentEnrollmentException(document.RootElement.TryGetProperty("reason", out var reason) ? reason.GetString() ?? "credential-storage-failed" : "credential-storage-failed");
                EnrollmentStatus.Text = LocalizationManager.EffectiveLanguage == "ja" ? "登録が完了しました。資格情報はServiceが安全に保存しました。" : "Enrollment complete. The Service stored the credential securely.";
                await RefreshDeliveryStatusAsync();
                return;
            }
            throw new AgentEnrollmentException("expired");
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (AgentEnrollmentException exception) { EnrollmentStatus.Text = EnrollmentDiagnostic(exception); }
        catch (Exception exception) { EnrollmentStatus.Text = $"{(LocalizationManager.EffectiveLanguage == "ja" ? "登録に失敗しました。Hubへの接続を確認してください。" : "Enrollment failed. Check the Hub connection.")}\r\nDiagnostic: {exception.GetType().Name}"; }
        finally { EnrollButton.IsEnabled = HubUrl.IsEnabled = EnrollmentCode.IsEnabled = true; }
    }

    private async void DeliveryEnabled_Click(object sender, RoutedEventArgs e)
    {
        if (loadingDeliveryState) return;
        var enabled = DeliveryEnabled.IsChecked == true;
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "set-delivery-enabled", enabled }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            if (document.RootElement.GetProperty("status").GetString() != "ok") throw new InvalidOperationException();
            EnrollmentStatus.Text = LocalizationManager.EffectiveLanguage == "ja" ? (enabled ? "観測データのHub送信を開始しました。" : "観測データのHub送信を停止しました。") : (enabled ? "Hub observation delivery is on." : "Hub observation delivery is off.");
            await RefreshDeliveryStatusAsync();
        }
        catch { loadingDeliveryState = true; DeliveryEnabled.IsChecked = !enabled; loadingDeliveryState = false; EnrollmentStatus.Text = LocalizationManager.EffectiveLanguage == "ja" ? "送信設定を変更できませんでした。" : "Could not change delivery setting."; }
    }

    private async void SendNow_Click(object sender, RoutedEventArgs e)
    {
        SendNowButton.IsEnabled = false;
        try
        {
            var response = await AgentIpcClient.RequestAsync("""{"v":1,"op":"send-delivery-now"}""", lifetime.Token);
            using var document = JsonDocument.Parse(response);
            if (document.RootElement.GetProperty("status").GetString() != "ok") throw new InvalidOperationException();
            HubDeliveryState.Text = DeliveryStateText("sending");
            await Task.Delay(600, lifetime.Token);
            await RefreshDeliveryStatusAsync();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch
        {
            HubDeliveryState.Text = LocalizationManager.EffectiveLanguage == "ja" ? "送信を開始できませんでした" : "Could not start delivery";
            await RefreshDeliveryStatusAsync();
        }
    }

    internal static string EnrollmentMessage(string reason)
    {
        var japanese = LocalizationManager.EffectiveLanguage == "ja";
        return reason switch
        {
            "invalid-hub-url" => japanese ? "HTTPSのHub URLを入力してください。HTTPはこのPC内だけ使用できます。" : "Enter an HTTPS Hub URL. HTTP is allowed only on this PC.",
            "invalid-enrollment-code" => japanese ? "6文字の登録コードを確認してください。" : "Check the six-character enrollment code.",
            "plaintext-not-accepted" => japanese ? "Hubが暗号化されていないAgent通信を許可していません。" : "The Hub does not accept unencrypted Agent traffic.",
            "declined" => japanese ? "Hub管理者がこの申請を拒否しました。" : "The Hub administrator declined this request.",
            "expired" => japanese ? "登録申請の有効期限が切れました。新しいコードでやり直してください。" : "The enrollment request expired. Try again with a new code.",
            "credential-storage-failed" => japanese ? "資格情報をServiceへ保存できませんでした。" : "Could not store the credential. Check the Agent Service.",
            _ => japanese ? "登録に失敗しました。コードとHubの状態を確認してください。" : "Enrollment failed. Check the code and Hub status.",
        };
    }
    internal static string EnrollmentDiagnostic(AgentEnrollmentException exception) => EnrollmentMessage(exception.Reason) + $"\r\nDiagnostic: {exception.Reason}{(exception.StatusCode is { } status ? $" (HTTP {status})" : string.Empty)}";

    private void OpenAbout_Click(object sender, RoutedEventArgs e)
    {
        if (System.Windows.Application.Current is App app) app.ShowAbout();
    }
}

/// <param name="readAt">
/// When this page was read from the service. The active mark is judged
/// against it rather than against the wall clock at paint time, so a row that
/// has not changed does not lose its mark merely because a timer ticked.
/// </param>
public sealed class FlowRow(RecentFlow value, bool spansTime = true, DateTimeOffset readAt = default)
{
    /// How recently data must have flowed for a row to be called active.
    ///
    /// The mark is about data, not about the connection being open: a TCP
    /// row that has an end says so in its own column (P3-108), and a UDP row
    /// has no end to say. So this says only that something crossed it lately.
    ///
    /// Derived from how often the log is read, not written as a number.
    /// Between two reads the screen cannot learn anything new, so a window
    /// shorter than that would drop the mark off flows that are still running.
    /// A literal would go stale the moment the refresh cadence changed, and
    /// then live connections would be shown as finished -- the same shape as
    /// the chart defects.
    internal static TimeSpan ActiveWindow => MainWindow.LogRefreshInterval * 2;

    public DateTimeOffset FirstSeen => value.FirstSeen;
    public string FirstSeenText => value.FirstSeen.LocalDateTime.ToString("G", CultureInfo.CurrentCulture);
    public DateTimeOffset LastSeen => value.LastSeen;
    public string LastSeenText => value.LastSeen.LocalDateTime.ToString("G", CultureInfo.CurrentCulture);
    /// When the TCP connection closed. Empty when there is no end to show:
    /// UDP, a single observation, or an end Windows did not report.
    public string EndedText => value.EndedAt?.LocalDateTime.ToString("G", CultureInfo.CurrentCulture) ?? string.Empty;
    public DateTimeOffset EndedSort => value.EndedAt ?? DateTimeOffset.MinValue;

    /// Empty rather than a second word for finished flows: a column where
    /// most rows say nothing reads as a flag, and one where every row says
    /// something reads as noise.
    public string StateText { get; } = spansTime && value.BytesSent == 0 && value.BytesReceived == 0
        // A connection attempt that never opened (P3-191): kept with no bytes
        // either way, which nothing else is -- traffic seen by ETW always
        // carries its size, and a snapshot row carries none at all.
        ? LocalizationManager.Text("ConnectFailed")
        : spansTime && value.EndedAt is null && readAt - value.LastSeen <= ActiveWindow
            ? LocalizationManager.Text("StillActive")
            : string.Empty;

    /// Identifies the same row across refreshes so the list can be updated in
    /// place. Rebuilding it wholesale throws away the selection and the scroll
    /// position every time, which at fifteen seconds is an irritation and at
    /// one second would make the log unreadable.
    public string Key { get; } = spansTime
        ? $"{value.Protocol}|{value.LocalAddress}|{value.LocalPort}|{value.RemoteAddress}|{value.RemotePort}|{value.ProcessId}"
        : $"{value.LastSeen.UtcTicks}|{value.Protocol}|{value.LocalAddress}|{value.LocalPort}|{value.RemoteAddress}|{value.RemotePort}|{value.ProcessId}";
    public string ProcessName => value.ProcessName ?? $"PID {value.ProcessId}";
    public string Destination
    {
        get
        {
            return string.IsNullOrWhiteSpace(value.RemoteHostname)
                ? value.HostnameSource == HostnameSources.Hidden ? $"{value.RemoteAddress} · {LocalizationManager.Text("NameOriginShortHidden")}" : value.RemoteAddress
                : $"{value.RemoteHostname} ({value.RemoteAddress})";
        }
    }
    /// How the name was learned, and what that leaves open (P3-227). Empty for
    /// a single observation, which is shown without a name.
    public string NameOrigin => !spansTime ? string.Empty
        : HostnameSourceText.Sentences(value.RemoteHostname, value.HostnameSource);
    public string DestinationHint => NameOrigin.Length == 0 ? Destination : Destination + "\n" + NameOrigin;
    public int Port => value.RemotePort;
    public string Country => CountryKey(value) switch
    {
        null => LocalizationManager.Text("Unknown"),
        var name when PrivateAddress.IsNetworkName(name) => name,
        var code => CountryHistoryDisplayRow.LocalizedCountryName(code, LocalizationManager.EffectiveLanguage),
    };

    /// What the country column and its filter both go by: "LAN", "loopback"
    /// or "CGNAT" for those destinations, otherwise the two-letter country,
    /// otherwise null. The network comes first -- a LAN address has no
    /// country, whatever a table might say about it (P3-174).
    public static string? CountryKey(RecentFlow flow) =>
        LogFilters.CountryKey(flow.RemoteAddress, flow.CountryCode);
    public string Protocol => value.Protocol;
    public string BytesReceivedText => FormatBytes(value.BytesReceived);
    public string BytesSentText => FormatBytes(value.BytesSent);
    public long DataVolumeSort => value.BytesSent is { } sent && value.BytesReceived is { } received
        ? sent > long.MaxValue - received ? long.MaxValue : sent + received : -1;
    public string DataVolumeText => (value.BytesSent, value.BytesReceived) switch
    {
        (null, null) => "—",
        ({ } sent, null) => $"≥ {FormatBytes(sent)}",
        (null, { } received) => $"≥ {FormatBytes(received)}",
        _ => FormatBytes(DataVolumeSort),
    };
    public string Origin => value.Origin;
    /// What a screen reader calls the row; without it, the name of this class.
    public override string ToString() => $"{ProcessName} → {Destination}, {LastSeenText}";
    /// Whether a reader would see any difference between the two rows.
    internal bool LooksSameAs(FlowRow other) =>
        LastSeenText == other.LastSeenText && FirstSeenText == other.FirstSeenText && StateText == other.StateText &&
        // An end arrives a few seconds after the row's last traffic and
        // changes nothing else, so without this the row kept its empty cell.
        EndedText == other.EndedText &&
        BytesSentText == other.BytesSentText && BytesReceivedText == other.BytesReceivedText &&
        DestinationHint == other.DestinationHint && Country == other.Country && ProcessName == other.ProcessName;

    internal static string FormatBytes(long? bytes) => bytes is { } value ? ByteText.Of(value) : "—";
}

internal sealed class CountryHistoryDisplayRow
{
    public required string Code { get; init; }
    public required string Country { get; init; }
    public required string CountWithUnit { get; init; }
    public required string First { get; init; }
    public required string Last { get; init; }
    public required string RecentApp { get; init; }
    /// What a screen reader calls the row: the card it is drawn as is nothing
    /// a name can be given to.
    public override string ToString() => $"{Country}, {CountWithUnit}, {LocalizationManager.Text("CountryLastAccess")} {Last}";

    internal static CountryHistoryDisplayRow From(CountryHistoryRow value)
    {
        return new()
        {
            Code = value.CountryCode.ToUpperInvariant(),
            Country = LocalizedCountryName(value.CountryCode, LocalizationManager.EffectiveLanguage),
            CountWithUnit = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("CountryTimes"), value.Connections),
            First = value.FirstObservedAt.LocalDateTime.ToString("g", CultureInfo.CurrentCulture),
            Last = value.LastObservedAt.LocalDateTime.ToString("g", CultureInfo.CurrentCulture),
            RecentApp = value.RecentApplication ?? LocalizationManager.Text("Unknown"),
        };
    }

    internal static string LocalizedCountryName(string countryCode, string language)
    {
        try { return new RegionInfo($"{language}-{countryCode.ToUpperInvariant()}").DisplayName; }
        catch
        {
            try { return new RegionInfo(countryCode).EnglishName; }
            catch { return countryCode; }
        }
    }
}

public sealed class ThreatRow(ThreatFinding value)
{
    internal ThreatFinding Finding => value;
    public string Confidence => LocalizationManager.Text(value.Confidence == "high" ? "HighAction" : "LowAction");
    public string Destination => value.Destination;
    public string Address => value.Address;
    public string RequestedName => value.RequestedName ?? LocalizationManager.Text("Unavailable");
    public string Application => value.Application;
    public string Connections => value.Connections.ToString("N0");
    public string Feed => value.Source ?? "—";
    public string Reason => ReasonText(value.Tag) ?? $"{value.IndicatorKind}: {value.MatchedValue}";
    /// Why it is on the list, with the note in the language of the screen.
    internal static string? ReasonText(string? tag) =>
        tag is null ? null : ThreatTagNote.With(tag, note => LocalizationManager.Text($"ThreatNote{note}"));
    public string IndicatorKind => value.IndicatorKind.ToUpperInvariant();
    public string MatchedValue => value.MatchedValue;
    public string DataVolume => value.ConnectionsWithoutBytes == 0 ? FlowRow.FormatBytes(value.Bytes) :
        $"{FlowRow.FormatBytes(value.Bytes)} + {value.ConnectionsWithoutBytes:N0} {LocalizationManager.Text("Unmeasured").ToLower(CultureInfo.CurrentCulture)}";
    public string FirstSeen => value.FirstSeen.LocalDateTime.ToString("g");
    public string LastSeen => value.LastSeen.LocalDateTime.ToString("g");
    /// What a screen reader calls the row.
    public override string ToString() => $"{Confidence}: {Application} → {Destination}";
}

internal sealed class NotificationRow(NotificationHistoryEntry value, Action<OutboundAnomalyRecord>? openDetail = null, NotificationMutes? mutes = null)
{
    public string DateText => value.Date.LocalDateTime.ToString("g");
    public string Kind => value.Kind switch
    {
        "Threat" or "DecoyPort" or "InternetArrivals" => LocalizationManager.Text("NotificationKindThreat"),
        "Monitoring" => LocalizationManager.Text("NotificationKindMonitoring"),
        "HubDelivery" => LocalizationManager.Text("NotificationKindHubDelivery"),
        "ThreatIntelChange" => LocalizationManager.Text("NotificationKindThreatIntelChange"),
        "Recovery" => LocalizationManager.Text("NotificationKindRecovery"),
        "OutboundAnomaly" => LocalizationManager.Text("NotificationKindOutboundAnomaly"),
        "Update" => LocalizationManager.Text("NotificationKindUpdate"),
        _ => value.Kind,
    };
    public string Title => value.Title;
    public string Body => value.Body;
    internal NotificationHistoryEntry Entry => value;
    /// What the notice was about, where the pointer rests on it (P3-180).
    /// Empty until it does (NoticeCard_ToolTipOpening).
    public System.Windows.Controls.ToolTip Detail => AnomalyDetailView.Wrap(null);
    /// The same, opened by a press, so a keyboard or a touch screen reaches it
    /// and the row says it is there.
    public FrameworkElement? Explanation => AnomalyDetailView.Explanation(value, openDetail, mutes);
    public Visibility DetailVisibility => AnomalyDetailView.HasExplanation(value) ? Visibility.Visible : Visibility.Collapsed;
    /// Whether the breakdown is open, or is to be when the row is drawn.
    public bool OpensExpanded { get; set; }
    /// What a screen reader calls the row, and its button, which reads the
    /// same on every row.
    public override string ToString() => $"{Kind}, {Title}, {DateText}";
    /// To the second, because two of a kind can come within a minute.
    public string DetailSays => $"{LocalizationManager.Text("ShowNoticeDetail")}: {Kind}, {Title}, {value.Date.LocalDateTime:G}";
    public string Outcome => LocalizationManager.Text(value.Outcome switch
    {
        "shown" => "Delivered",
        "delivery-failed" => "NotDelivered",
        "suppressed-disabled" => "NotificationSuppressedDisabled",
        "suppressed-category" => "NotificationSuppressedCategory",
        "suppressed-cooldown" => "NotificationSuppressedCooldown",
        "suppressed-daily-limit" => "NotificationSuppressedDailyLimit",
        "suppressed-muted" => "NotificationSuppressedMuted",
        _ => "Suppressed",
    });
}

internal sealed class AiMessageRow(AiConversationMessage value, Action<AiQuote>? open = null)
{
    public Guid Id => value.Id;
    public DateTimeOffset CreatedAt => value.CreatedAt;
    public AiAnswerEvidence? Evidence => value.Evidence;
    public AiVerdict? Verdict => value.Verdict;
    /// Opens the record behind a sentence.
    public Action<AiQuote>? Open => open;
    public string Header => $"{value.Role} · {value.Provider} / {value.Model} · {value.CreatedAt.LocalDateTime:g}";
    /// What a screen reader calls the message.
    public override string ToString() => Header;
    public string Body => value.Body;
    /// An answer from the model, whose **bold** runs are shown in bold; the
    /// person's own questions are shown as typed.
    public bool IsAnswer => string.Equals(value.Role, "assistant", StringComparison.OrdinalIgnoreCase);
    public string Usage => value.InputTokens is null && value.OutputTokens is null ? string.Empty :
        $"{value.InputTokens:N0} in / {value.OutputTokens:N0} out" + (value.EstimatedCostUsd is { } cost ? $" · est. ${cost:F6}" : string.Empty);
}

internal sealed class AiConversationRow(Guid id, string firstQuestion, DateTimeOffset updatedAt)
{
    public Guid Id { get; } = id;
    public string FirstQuestion { get; } = firstQuestion;
    public DateTimeOffset UpdatedAt { get; } = updatedAt;
    public override string ToString() => $"{FirstQuestion[..Math.Min(FirstQuestion.Length, 28)]} · {UpdatedAt.LocalDateTime:g}";
}
