using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Peers;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using EgressView.Agent.Core;
using EgressView.Agent.Ui;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using Application = System.Windows.Application;
using Brushes = System.Windows.Media.Brushes;
using Color = System.Windows.Media.Color;
using Size = System.Windows.Size;
using Control = System.Windows.Controls.Control;
using DataGrid = System.Windows.Controls.DataGrid;
using ListBox = System.Windows.Controls.ListBox;

namespace RenderCheck;

/// Renders the drawn controls offscreen so their layout can be checked
/// without installing a build and looking at the screen.
///
/// A screenshot of the running agent cannot say whether a ribbon overflows
/// its control or the window merely sits off the edge of the display, and it
/// costs an install cycle per attempt.
internal static class Entry
{
    [STAThread]
    private static int Main(string[] args)
    {
        // As in the app: what a view was waiting for comes back on this thread.
        // Without it a read that takes time ends on another one, as those
        // that open a window do on a PC without the agent.
        SynchronizationContext.SetSynchronizationContext(new System.Windows.Threading.DispatcherSynchronizationContext());
        var output = args.Length > 0 ? args[0] : "render-check";
        // A leading dash is never a directory anybody meant.
        //
        // "dotnet run --project x -v q --nologo" hands --nologo straight to
        // here, and this used to create a directory called "--nologo" beside
        // the sources and write thirty-five images into it. .gitignore covers
        // render-check*/ and not that, so the images were staged and
        // committed. Refusing the argument costs a line; noticing the
        // directory afterwards cost rather more.
        if (output.StartsWith('-'))
        {
            Console.Error.WriteLine($"render-check: '{output}' is a flag, not an output directory. "
                + "Pass the directory after '--', as in: dotnet run --project ... -- render-check");
            return 2;
        }
        // A relative path means the same directory wherever this is run from.
        //
        // It used to mean "relative to the shell", so running it from the
        // repository root scattered a second copy of every image there --
        // outside the one ignore rule, and straight into a commit. The
        // .gitignore beside that rule already says the tool "writes a
        // dot-less directory when run from the solution root", which is a
        // note about a defect kept as a note. The output belongs to the tool,
        // not to whoever invoked it.
        output = Path.GetFullPath(Path.IsPathRooted(output) ? output : Path.Combine(AgentRoot(), output));
        Directory.CreateDirectory(output);
        var application = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        application.Resources.MergedDictionaries.Add(new ResourceDictionary
        { Source = new Uri("pack://application:,,,/EgressView.Agent.Ui;component/Themes/Fluent.xaml") });
        application.Resources.MergedDictionaries.Add(new ResourceDictionary
        { Source = new Uri("pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.ja.xaml") });
        ThemeManager.ApplySystemTheme(application.Resources);
        var accent = (SolidColorBrush)application.Resources["AccentBrush"];
        Console.WriteLine($"system theme dark={ThemeManager.IsDark} accent={accent.Color}");

        // Shaped like the real thing: one destination taking most of the
        // volume, a long tail past the top few, and a couple of shares too
        // small to draw. Those are the cases that overflowed.
        var links = new List<AppDestinationAggregate>
        {
            new("zabbix_agent2", "192.0.2.22", "192.0.2.22", 17900, 2_362_232_012, 0),
            new("64DriverLoad", "192.0.2.60", "192.0.2.60", 6122, 149_100_134, 0),
            new("svchost", "192.0.2.93", "192.0.2.93", 2409, 97_400_112, 0),
            new("Creative Cloud UI Helper", "127.0.0.1", "127.0.0.1", 1223, 48_700_000, 0),
            new("tailscaled", "239.255.255.250", "239.255.255.250", 876, 46_400_000, 0),
            new("codex", "255.255.255.255", "255.255.255.255", 783, 43_800_000, 0),
            new("chrome", "142.250.196.100", "Tokyo", 640, 21_000_000, 0),
            new("msedge", "20.190.160.14", "Washington", 410, 9_400_000, 0),
            new("OneDrive", "13.107.42.12", "Redmond", 260, 5_100_000, 0),
            new("Teams", "52.113.194.132", "Dublin", 130, 2_200_000, 0),
            new("SearchApp", "23.62.61.24", "Osaka", 90, 900_000, 0),
            new("tiny", "1.1.1.1", "Sydney", 3, 40, 0),
            new("tinier", "8.8.8.8", "Mountain View", 1, 1, 0),
        };
        // Past the thirty names the card keeps on each side, so the scroll
        // extent asserted below is exercised rather than assumed. Thirteen
        // fitted the old fixed-height card with room to spare, which is why
        // the check passed while the card could not scroll at all.
        // Documentation ranges: this file is published.
        for (var filler = 0; filler < 22; filler++)
            links.Add(new($"filler{filler:D2}", $"198.51.100.{filler + 1}", $"host{filler:D2}.example",
                60 - filler, 800_000 - filler * 10_000, 0));

        // The card is half the window wide and only just taller than its
        // minimum, so the tight sizes are the ones that have to hold.
        foreach (var (label, bytes) in new[] { ("connections", false), ("bytes", true) })
            foreach (var (w, h) in ChartSizes())
            {
                var flow = new NetworkFlowControl();
                VerifyAutomationPeer(flow, "Application to destination flow");
                flow.SetItems(links, bytes, false);
                Save(flow, w, h, Path.Combine(output, $"sankey-{label}-{w}x{h}.png"));
            }

        var globe = new WorldGlobeControl { IsRotating = false };
        VerifyAutomationPeer(globe, "Globe");
        var atlasCountries = WorldAtlas.Load();
        if (!atlasCountries.Any(country => country.Code == "JP") || !atlasCountries.Any(country => country.Code == "US"))
            throw new InvalidOperationException($"Bundled atlas country names did not resolve to ISO codes: count={atlasCountries.Count}, " +
                string.Join(", ", atlasCountries.Where(country => country.Name is "Japan" or "United States of America").Select(country => $"{country.Name}={country.Code ?? "null"}")));
        globe.SetVisitedCountries(["JP", "US", "AU", "GB", "BR"]);
        globe.SetPoints(
        [
            new GlobePoint(35.68, 139.69, "JP", "Tokyo", 17900, 0),
            new GlobePoint(37.77, -122.42, "US", "San Francisco", 640, 0),
            new GlobePoint(-33.87, 151.21, "AU", "Sydney", 90, 0),
            new GlobePoint(51.50, -0.12, "GB", "London", 260, 0),
            new GlobePoint(-23.55, -46.63, "BR", "Sao Paulo", 40, 0),
        ]);
        Save(globe, 330, 260, Path.Combine(output, "globe.png"));

        // How many drawing instructions one frame is (P3-130). The globe drew
        // its coastline and grid one DrawLine per segment -- 4,577 for this
        // globe, 36 since -- and while it rotates every one is issued and
        // composed again each frame: 38% of a core on the network tab of 0.1.127, 1.2% with the
        // globe stopped. The picture was right and render-cost's 80 ms budget
        // was met the whole time, so neither check could see it. This counts
        // what the frame asks the render thread to do.
        {
            static int Instructions(Drawing? drawing) => drawing switch
            {
                DrawingGroup group => group.Children.Sum(Instructions),
                null => 0,
                _ => 1,
            };
            var instructions = Instructions(VisualTreeHelper.GetDrawing(globe));
            // Five points: two arcs each, a marker each, the visited land, the
            // rim, the home marker, and one geometry for the grid and one for
            // the coastline. Five hundred is generous; per-segment drawing
            // measured 4,577.
            if (instructions > 500)
                throw new InvalidOperationException(
                    $"the globe issues {instructions:N0} drawing instructions a frame; draw each pen's lines as one geometry");
            // And how many vertices those instructions carry, since one
            // geometry can still be expensive: after the change above the
            // rotating globe still cost 21.6% of a core at 15 frames a second,
            // stroking every vertex every frame when most of the coastline's
            // points landed within a pixel of the one before.
            static int Vertices(Drawing? drawing) => drawing switch
            {
                DrawingGroup group => group.Children.Sum(Vertices),
                GeometryDrawing { Geometry: { } geometry } => PathGeometry.CreateFromGeometry(geometry).Figures
                    .Sum(figure => 1 + figure.Segments.Sum(segment => segment switch
                    {
                        PolyLineSegment poly => poly.Points.Count,
                        LineSegment => 1,
                        _ => 1,
                    })),
                _ => 0,
            };
            var vertices = Vertices(VisualTreeHelper.GetDrawing(globe));
            // 3,701 with points closer than a pixel dropped, 5,287 without,
            // for this 330x260 globe. The gate sits between them.
            if (vertices > 4_500)
                throw new InvalidOperationException(
                    $"the globe strokes {vertices:N0} vertices a frame; drop points closer than a pixel to the last one kept");
            Console.WriteLine($"globe: {instructions} drawing instructions, {vertices:N0} vertices a frame");
        }
        VerifyGlobeOnSphere(output);

        var countryMap = new WorldCountryMapControl();
        VerifyAutomationPeer(countryMap, "All-time destination countries");
        countryMap.SetVisitedCountries(["JP", "US", "AU", "GB", "BR"]);
        if (countryMap.MappedCountryCount != 5)
            throw new InvalidOperationException("The map and all-time country list disagree on mapped countries.");
        Save(countryMap, 700, 360, Path.Combine(output, "country-atlas.png"));
        var glowAt = DateTimeOffset.UtcNow;
        foreach (var (label, elapsed) in new[] { ("full", 0), ("half", 3), ("ended", 6) })
        {
            var glowingMap = new WorldCountryMapControl();
            glowingMap.SetVisitedCountries(["JP", "US", "AU", "GB", "BR"]);
            glowingMap.MarkActivity("JP", glowAt);
            glowingMap.RenderMoment = glowAt.AddSeconds(elapsed);
            Save(glowingMap, 700, 360, Path.Combine(output, $"country-atlas-glow-{label}.png"));
        }

        // The legend is the exact half of a disclosure whose other half is
        // deliberately inexact. On the machine this was first seen on, two
        // five-second service restarts were reported as "1 minute".
        foreach (var (seconds, expected) in new[]
                 {
                     (11d, "11秒"), (5d, "5秒"), (0.4d, "1秒"), (59d, "59秒"),
                     (60d, "1分"), (90d, "2分"), (3900d, "1時間5分"),
                 })
        {
            var actual = MainWindow.FormatDuration(seconds);
            if (actual != expected)
                throw new InvalidOperationException($"FormatDuration({seconds}) was \"{actual}\", expected \"{expected}\"");
        }
        Console.WriteLine("duration formatting: seconds stay seconds");

        // .NET's own words for these are English on every Windows.
        foreach (var (failure, expected) in new (Exception, string)[]
                 {
                     (new TimeoutException(), "Agentに接続できません: サービスから時間内に応答がありませんでした。"),
                     (new IOException("Pipe is broken."), "Agentに接続できません: 応答が届く前に接続が切れました。"),
                 })
        {
            var actual = AgentFailure.Connection(failure);
            if (actual != expected) throw new InvalidOperationException($"A failed request read \"{actual}\", expected \"{expected}\"");
        }
        Console.WriteLine("failed requests: said in the window's language");

        // "Cannot read state" is what the window says when the service is
        // broken, and it was also what it said during a two and a half minute
        // migration. Only one of those is worth acting on.
        {
            var db = MigrationProgress.ServiceDatabaseFrom(AppContext.BaseDirectory);
            Directory.CreateDirectory(Path.GetDirectoryName(db)!);
            MigrationProgress.Clear(db);
            var broken = MigrationDisplay.Or("cannot-read-state");
            if (broken != "cannot-read-state")
                throw new InvalidOperationException(
                    $"with no migration in progress the window keeps its own message, not \"{broken}\"");

            MigrationProgress.Write(db, new(25, 26, MigrationProgress.MovingRows, 31_387_127, DateTimeOffset.UtcNow));
            var migrating = MigrationDisplay.Or("cannot-read-state");
            MigrationProgress.Clear(db);
            if (migrating == "cannot-read-state")
                throw new InvalidOperationException("a migration in progress still reads as a broken service");
            if (!migrating.Contains("31,387,127", StringComparison.Ordinal))
                throw new InvalidOperationException($"and it does not say how much there is to move: \"{migrating}\"");
            if (MigrationDisplay.Failed())
                throw new InvalidOperationException("a migration in progress must not read as a failed one");

            // A migration that stopped is a different state from one that is
            // working, and the chip must not use the same word for both.
            MigrationProgress.Write(db, new(25, 26, MigrationProgress.Failed, 31_387_127, DateTimeOffset.UtcNow));
            var failed = MigrationDisplay.Or("cannot-read-state");
            var flagged = MigrationDisplay.Failed();
            MigrationProgress.Clear(db);
            if (!flagged) throw new InvalidOperationException("a stopped migration does not read as stopped");
            if (failed == migrating)
                throw new InvalidOperationException("and it says the same thing as one still running");

            // A migration whose writer is gone. On 2026-09-23 the service was
            // stopped mid-migration and the tray said "updating" for as long
            // as anyone looked. A heartbeat older than StaleAfter is how the
            // window knows, whoever holds the PID now.
            var now = DateTimeOffset.UtcNow;
            MigrationProgress.Write(db, new(28, 29, MigrationProgress.MovingRows, 31_647_027, now.AddMinutes(-26),
                6, 8, Environment.ProcessId, now - MigrationProgress.StaleAfter - TimeSpan.FromSeconds(5)));
            var interrupted = MigrationDisplay.Describe();
            MigrationProgress.Clear(db);
            if (interrupted?.State != MigrationState.Interrupted)
                throw new InvalidOperationException($"a migration with no heartbeat for a minute reads as {interrupted?.State}, not interrupted");
            if (interrupted.Text == migrating || interrupted.Text == failed)
                throw new InvalidOperationException("and it says the same thing as a running or a failed one");

            // And one that is running says where it is. "Step 6 of 8, 26
            // minutes" beside steps that took a minute each is what would have
            // told a stuck migration from a slow one.
            MigrationProgress.Write(db, new(28, 29, MigrationProgress.MovingRows, 31_647_027, now.AddMinutes(-26),
                6, 8, Environment.ProcessId, now));
            var positioned = MigrationDisplay.Describe();
            MigrationProgress.Write(db, new(28, 29, MigrationProgress.MovingRows, 31_647_027, now.AddMinutes(-26)));
            var unpositioned = MigrationDisplay.Describe();
            MigrationProgress.Clear(db);
            if (positioned?.State != MigrationState.Running)
                throw new InvalidOperationException($"a migration that beat just now reads as {positioned?.State}");
            if (positioned.Text == unpositioned?.Text
                || !positioned.Text.Contains('6') || !positioned.Text.Contains('8')
                || !positioned.Text.Contains(MainWindow.FormatDuration(26 * 60), StringComparison.Ordinal))
                throw new InvalidOperationException($"and it does not say which step of how many, or for how long: \"{positioned.Text}\"");
            Console.WriteLine("unavailable text: a migration is not a broken service, a stopped one is not a running one, and an abandoned one is neither");
            Console.WriteLine($"  running:     {positioned.Text}");
            Console.WriteLine($"  interrupted: {interrupted.Text}");
        }

        var timelineStart = new DateTimeOffset(2026, 9, 6, 10, 0, 0, TimeSpan.FromHours(9));
        var timeline = new List<AppTimelineAggregate>();
        var applications = new[] { "chrome", "codex", "svchost", "tailscaled", "zabbix_agent2", "Other" };
        for (var bucket = 0; bucket < 60; bucket++)
            for (var index = 0; index < applications.Length; index++)
            {
                var connections = Math.Max(0, (bucket * 17 + index * 31) % 95 - index * 7);
                if (connections > 0)
                    timeline.Add(new AppTimelineAggregate(bucket, applications[index], connections,
                        connections * (32_768L + index * 8_192L), 0));
            }
        foreach (var (label, bytes) in new[] { ("connections", false), ("bytes", true) })
            foreach (var (w, h) in ChartSizes())
            {
                var chart = new TrafficTimelineControl();
                VerifyAutomationPeer(chart, "Traffic timeline");
                chart.SetItems(timeline, bytes, timelineStart, timelineStart.AddHours(6),
                    [new SleepPeriod(timelineStart.AddHours(1.5), timelineStart.AddHours(2.25))],
                    gaps: [new MonitoringGap(timelineStart.AddHours(3), timelineStart.AddHours(3.4))]);
                Save(chart, w, h, Path.Combine(output, $"timeline-{label}-{w}x{h}.png"));
            }

        VerifyTimelineAxisLabelsApart(timeline, timelineStart);

        // An outage far shorter than one bucket must still reach the screen.
        //
        // Six hours over sixty buckets is six minutes a bar, so half a minute
        // is a twelfth of one bar: drawn to scale it is a fraction of a pixel
        // and rounds to nothing. That is the whole defect -- a chart that
        // draws only what it has shows an unmonitored half minute exactly
        // like a quiet one. Rendering the same chart with and without the gap
        // and requiring the pixels to differ is the only way to see it; no
        // assertion about the data can, because the data was always right.
        {
            const int width = 663, height = 200;
            var quiet = new TrafficTimelineControl();
            quiet.SetItems(timeline, false, timelineStart, timelineStart.AddHours(6));
            var baseline = RenderPixels(quiet, width, height);

            List<int> GapColumns(double atHours)
            {
                var marked = new TrafficTimelineControl();
                var at = timelineStart.AddHours(atHours);
                marked.SetItems(timeline, false, timelineStart, timelineStart.AddHours(6),
                    gaps: [new MonitoringGap(at, at.AddSeconds(30))]);
                var pixels = RenderPixels(marked, width, height);
                var columns = new List<int>();
                for (var x = 0; x < width; x++)
                    for (var y = 0; y < height; y++)
                    {
                        var i = y * width * 4 + x * 4;
                        if (baseline[i] != pixels[i] || baseline[i + 1] != pixels[i + 1] || baseline[i + 2] != pixels[i + 2])
                        {
                            columns.Add(x);
                            break;
                        }
                    }
                return columns;
            }

            var early = GapColumns(1.5);
            var late = GapColumns(4.5);
            Console.WriteLine($"timeline-short-gap: {early.Count} columns at 25%, {late.Count} at 75%");
            // Six, not one. Drawn to scale this gap is under a pixel, and its
            // two edge lines alone would still change three columns -- enough
            // for a pixel comparison to pass while a person sees a tick mark
            // rather than the hatching that means "no record". The bar is one
            // stroke's width, because that is where the band stops carrying
            // the meaning the rest of the chart gives it.
            if (early.Count < 6 || late.Count < 6)
                throw new InvalidOperationException(
                    $"a 30-second monitoring gap changed only {Math.Min(early.Count, late.Count)} columns: "
                    + "an outage shorter than one bucket is drawn too narrow to read as missing time");

            // And it has to be drawn where it happened. A band wide enough to
            // see but fixed in place would be worse than nothing: it would
            // accuse the wrong half hour. Half the period apart must move it
            // half the plot, which says so without this file having to know
            // the plot's own margins.
            var moved = late.Min() - early.Min();
            if (moved < width * 0.4)
                throw new InvalidOperationException(
                    $"gaps three hours apart were drawn {moved} columns apart ({early.Min()} and {late.Min()}): the band does not follow its own time");
        }

        foreach (var selectedIndex in new[] { 0, 1 })
        {
            var segmented = new System.Windows.Controls.ListBox
            {
                Style = (Style)application.FindResource("SegmentedSelectorStyle"),
                SelectedIndex = selectedIndex,
            };
            segmented.Items.Add(new ListBoxItem { Content = "接続" });
            segmented.Items.Add(new ListBoxItem { Content = "データ転送量" });
            Save(segmented, 210, 40, Path.Combine(output, $"segmented-metric-{selectedIndex}.png"));
        }
        var globeSegmented = new System.Windows.Controls.ListBox
        {
            Style = (Style)application.FindResource("GlobeSelectorStyle"),
            SelectedIndex = 1,
        };
        globeSegmented.Items.Add(new ListBoxItem { Content = "地球儀" });
        globeSegmented.Items.Add(new ListBoxItem { Content = "アクセス先の国" });
        Save(globeSegmented, 190, 28, Path.Combine(output, "segmented-globe.png"));

        ThemeManager.ApplyTheme(application.Resources, false, Color.FromRgb(0xD1, 0x34, 0x38));
        var lightSegmented = new System.Windows.Controls.ListBox
        {
            Style = (Style)application.FindResource("SegmentedSelectorStyle"),
            SelectedIndex = 0,
        };
        lightSegmented.Items.Add(new ListBoxItem { Content = "Connections" });
        lightSegmented.Items.Add(new ListBoxItem { Content = "Data volume" });
        Save(lightSegmented, 210, 40, Path.Combine(output, "segmented-light-accent.png"));

        var dashboard = new MainWindow();
        if (dashboard.FindName("ExpandedCountryAtlas") is not Grid ||
            dashboard.FindName("ExpandedCountryList") is not ItemsControl)
            throw new InvalidOperationException("The expandable country atlas is missing from the Windows dashboard.");
        if (MainWindow.LogRefreshInterval != TimeSpan.FromSeconds(5) ||
            MainWindow.LogStreamInterval > TimeSpan.FromSeconds(5))
            throw new InvalidOperationException("The visible dashboard and log must refresh within five seconds.");

        var flowScroll = (ScrollViewer)dashboard.FindName("FlowDiagramScroll")!;
        var dashboardFlow = (NetworkFlowControl)dashboard.FindName("FlowDiagram")!;
        if (flowScroll.VerticalScrollBarVisibility != ScrollBarVisibility.Auto ||
            flowScroll.HorizontalScrollBarVisibility != ScrollBarVisibility.Disabled)
            throw new InvalidOperationException("The application-to-destination chart must scroll vertically, not horizontally.");
        dashboardFlow.SetItems(links, false, false);
        ((Grid)flowScroll.Parent).Children.Remove(flowScroll);
        flowScroll.Margin = new Thickness(0);
        Save(flowScroll, 630, 220, Path.Combine(output, "dashboard-flow-scroll-630x220.png"));
        if (flowScroll.ScrollableHeight < 100)
            throw new InvalidOperationException("The application-to-destination chart has no usable vertical scroll extent.");

        var globeDashboard = new MainWindow();
        var globeCard = (Border)globeDashboard.FindName("CountryGlobeCard")!;
        var globeFooter = (TextBlock)globeDashboard.FindName("GlobeCaption")!;
        var globeControls = (Border)globeDashboard.FindName("GlobeControls")!;
        var spinSpeed = (ListBox)globeDashboard.FindName("SpinSpeedChoice")!;
        globeFooter.Text = "宛先48地点 · ローカルの全期間履歴にある33か国を薄く表示。位置情報がない宛先も含みます。";
        ((Grid)globeCard.Parent).Children.Remove(globeCard);
        Save(globeCard, 340, 510, Path.Combine(output, "globe-controls-340x510.png"));
        // The segments must not stretch, and the panel that holds them must
        // stay a panel: it is overlaid on the globe now, and a control that
        // grows to the height of what it is laid over covers the thing it is
        // meant to sit on.
        if (spinSpeed.ActualHeight > 30 || globeControls.ActualHeight > 44)
            throw new InvalidOperationException("Globe rotation controls stretched to the card they are overlaid on.");
        if (globeControls.HorizontalAlignment != System.Windows.HorizontalAlignment.Right ||
            globeControls.VerticalAlignment != VerticalAlignment.Bottom)
            throw new InvalidOperationException("Globe rotation controls must sit in a corner of the globe, not fill it.");

        ThemeManager.ApplyTheme(application.Resources, true, Color.FromRgb(0x4D, 0x94, 0xFF));
        // The scrim was the light theme's white in the dark theme too, a pale
        // slab over the map.
        if (((SolidColorBrush)((Border)new MainWindow().FindName("GlobeControls")!).Background).Color is not { A: < 128, R: < 64 })
            throw new InvalidOperationException("The globe's controls must lie on a dark, translucent scrim in the dark theme.");
        var darkInputSample = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal, Margin = new Thickness(8) };
        var darkTextBox = new System.Windows.Controls.TextBox { Text = "質問を入力", Width = 170, Height = 36 };
        var darkChoice = new System.Windows.Controls.ComboBox { Width = 150, Height = 36, Margin = new Thickness(8, 0, 0, 0) };
        darkChoice.Items.Add(new ComboBoxItem { Content = "7日以内" });
        darkChoice.Items.Add(new ComboBoxItem { Content = "30日以内" });
        darkChoice.SelectedIndex = 0;
        darkInputSample.Children.Add(darkTextBox);
        darkInputSample.Children.Add(darkChoice);
        Save(darkInputSample, 350, 60, Path.Combine(output, "dark-input-controls.png"));
        var darkSurface = ((SolidColorBrush)application.Resources["SurfaceSecondaryBrush"]).Color;
        if (((SolidColorBrush)darkTextBox.Background).Color != darkSurface ||
            ((SolidColorBrush)darkChoice.Background).Color != darkSurface ||
            darkChoice.SelectedIndex != 0)
            throw new InvalidOperationException("Input controls lost their dark theme or selection.");
        VerifyDropDownsOpenAcrossTheirWidth();
        VerifyLabelsNotCutInEitherLanguage(application);
        VerifyGridHeadingsFollowTheLanguage();
        VerifyHeaderFits(application, output);
        VerifyAppTraffic(application, output);
        VerifyTextSurvivesAScaleChange(application);
        VerifyGlobeHeaderSettles(application);
        // Closing a window keeps its size for the next start of the Agent on
        // this computer. The ones shown here are not the person's.
        var (keptWidth, keptHeight) = (AgentSettings.WindowWidth, AgentSettings.WindowHeight);
        try
        {
            VerifyDashboardFollowsWindowHeight();
            VerifySettingsSectionsLineUp(application, output);
            VerifyAwsSettingsFollowTheSignIn();
            VerifyAiPickers(output);
            VerifyLogKeepsItsRows();
            VerifyNotificationHistoryIsNotRedrawn();
            VerifyUpdateBringsTheWindowBack();
            VerifyFindingCardOpens();
            VerifyChangeTicker();
            VerifyInvestigationGoesBack();
            VerifyInsightsRedrawKeepsWhatIsOpen();
            foreach (var language in new[] { "ja", "en" })
            {
                var words = application.Resources.MergedDictionaries;
                words.Remove(words.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true));
                words.Add(new ResourceDictionary { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") });
                VerifyFindingsFilter(Path.Combine(output, $"findings-filter-{language}.png"));
                if (language == "en") VerifyMutesOffered(output, language);
            }
            VerifyAiAnswer(output);
            VerifyDecoyPulseCanBeSeen(output);
            VerifyGlobeTurnsWhileTheMouseMoves();
        }
        finally { (AgentSettings.WindowWidth, AgentSettings.WindowHeight) = (keptWidth, keptHeight); }
        foreach (var width in new[] { 630, 340 })
        {
            var countryDashboard = new MainWindow();
            var card = (Border)countryDashboard.FindName("CountryGlobeCard")!;
            var panel = (Grid)countryDashboard.FindName("CountryHistoryPanel")!;
            var globeInCard = (WorldGlobeControl)countryDashboard.FindName("Globe")!;
            var list = (ItemsControl)countryDashboard.FindName("CountryList")!;
            var listScroll = (ScrollViewer)countryDashboard.FindName("CountryListScroll")!;
            var footer = (TextBlock)countryDashboard.FindName("GlobeCaption")!;
            var controls = (Border)countryDashboard.FindName("GlobeControls")!;
            if (listScroll.HorizontalScrollBarVisibility != ScrollBarVisibility.Disabled)
                throw new InvalidOperationException("The country list must not scroll horizontally.");
            list.ItemsSource = Enumerable.Range(0, 20).Select(index => new CountryHistoryDisplayRow
            {
                Code = index == 1 ? "GB" : "IE",
                Country = index == 1 ? "グレートブリテンおよび北アイルランド連合王国" : "アイルランド",
                CountWithUnit = $"{index + 1}回",
                First = "2026/09/13 18:50",
                Last = "2026/09/13 19:34",
                RecentApp = "Creative Cloud UI Helper",
            }).ToArray();
            globeInCard.Visibility = Visibility.Collapsed;
            panel.Visibility = Visibility.Visible;
            controls.Visibility = Visibility.Collapsed;
            footer.Text = "宛先48地点 · ローカルの全期間履歴にある33か国を薄く表示";
            ((Grid)card.Parent).Children.Remove(card);
            Save(card, width, 510, Path.Combine(output, $"country-list-{width}x510.png"));
            VerifyPartsAreNamed(list, "アイルランド, 1回, ");
            var viewportBottom = listScroll.TransformToAncestor(card).Transform(new System.Windows.Point(0, listScroll.ActualHeight)).Y;
            var footerTop = footer.TransformToAncestor(card).Transform(new System.Windows.Point(0, 0)).Y;
            var footerBottom = footerTop + footer.ActualHeight;
            Console.WriteLine($"country-list-{width}: viewportBottom={viewportBottom:F1} footerTop={footerTop:F1} footerBottom={footerBottom:F1} cardHeight={card.ActualHeight:F1}");
            // The title and the line under it are read whole at any width the
            // card takes. On a short window the card narrows with the globe
            // column, and the fixed-width view switch used to leave the title
            // as "通信の行" and the line below it as half a sentence.
            foreach (var name in new[] { "GlobeCardTitle", "GlobeCardSubtitle" })
            {
                // A TextBlock keeps its own width when its column is narrower
                // and simply is not drawn past the column, so its size says
                // nothing. What it needs is set against the columns it was given.
                var text = (TextBlock)countryDashboard.FindName(name)!;
                var header = (Grid)text.Parent;
                var given = header.ColumnDefinitions.Skip(Grid.GetColumn(text)).Take(Grid.GetColumnSpan(text)).Sum(column => column.ActualWidth);
                var probe = new TextBlock { Text = text.Text, FontSize = text.FontSize, FontWeight = text.FontWeight, FontFamily = text.FontFamily, TextWrapping = text.TextWrapping };
                probe.Measure(new Size(text.TextWrapping == TextWrapping.NoWrap ? double.PositiveInfinity : given, double.PositiveInfinity));
                if (probe.DesiredSize.Width > given + 0.5)
                    throw new InvalidOperationException($"The globe card's {name} needs {probe.DesiredSize.Width:F0}px and is given {given:F0}px at width {width}.");
            }
            Console.WriteLine($"globe-card-header-{width}: title and subtitle whole; switch on row {Grid.GetRow((UIElement)countryDashboard.FindName("GlobeViewChoice")!)}");
            if (viewportBottom > footerTop)
                throw new InvalidOperationException($"Country list overlaps footer at width {width}: {viewportBottom} > {footerTop}");
            if (footerBottom > card.ActualHeight - 12)
                throw new InvalidOperationException($"Country list footer is clipped at width {width}: {footerBottom} > {card.ActualHeight - 12}");
        }

        if (CountryHistoryDisplayRow.LocalizedCountryName("IE", "ja") != "アイルランド" ||
            CountryHistoryDisplayRow.LocalizedCountryName("IE", "en") != "Ireland")
            throw new InvalidOperationException("Country names do not follow the selected UI language.");

        foreach (var (width, height) in new[] { (1400, 930), (960, 680) })
        {
            var insightsWindow = new MainWindow();
            var insightsTab = (TabItem)insightsWindow.MainTabs.Items[1];
            var insights = insightsWindow.InsightsList;
            if (insights.HorizontalScrollBarVisibility != ScrollBarVisibility.Disabled)
                throw new InvalidOperationException("Insights must not scroll horizontally.");
            ((TextBlock)insightsWindow.FindName("InsightConnections")!).Text = "11,415";
            ((TextBlock)insightsWindow.FindName("InsightApplications")!).Text = "44";
            ((TextBlock)insightsWindow.FindName("InsightDestinations")!).Text = "188";
            ((TextBlock)insightsWindow.FindName("InsightBytes")!).Text = "359.9 MiB";
            ((TextBlock)insightsWindow.FindName("InsightConnectionsDelta")!).Text = "前期間比 -31%";
            ((TextBlock)insightsWindow.FindName("InsightApplicationsDelta")!).Text = "前期間比 +4%";
            ((TextBlock)insightsWindow.FindName("InsightDestinationsDelta")!).Text = "前期間比 +12%";
            ((TextBlock)insightsWindow.FindName("InsightUnmeasured")!).Text = "123件はデータ量未計測";
            insightsWindow.InsightChanges.Show("接続数は前期間より31%減りました。", [new("svchost", 5_120, 7_400), new("Creative Cloud UI Helper", 1_420, 1_420), new("new-tool", 12, 0)],
                [new("edge-mqtt.facebook.com", 2_311, 1_900), new("a-rather-long-name.of-some-region.example.com", 1_043, 900)], true);
            insightsWindow.SetDecoyWatch(new(DecoyWatch.Watching, [new(new DateTimeOffset(2026, 12, 20, 12, 0, 0, TimeSpan.Zero), "192.0.2.93", [3389])], []));
            // Which period a question was answered from, when it named one.
            var asked = new AiQuestionPeriod(new DateTime(2026, 12, 19), new DateTime(2026, 12, 20), false);
            PeriodAnalysis Read(DateTimeOffset from, DateTimeOffset to, DateTimeOffset? connections, DateTimeOffset? bytes) =>
                new(from, to, 0, 0, 0, 0, 0, 1, null, 0, [], []) { ConnectionsRecordedFrom = connections, BytesRecordedFrom = bytes };
            insightsWindow.ShowPeriodNote(MainWindow.PeriodNote(asked, Read(asked.From, asked.To, null, null)));
            var note = (TextBlock)insightsWindow.FindName("AiPeriodNote")!;
            if (note.Visibility != Visibility.Visible || note.Text.Contains('\n') || !note.Text.Contains("19", StringComparison.Ordinal))
                throw new InvalidOperationException($"An answer must say which period it is about: {note.Text}");
            // A month of which the connections are kept for two weeks, and the
            // bytes since this PC was first watched.
            var month = Read(asked.To.AddDays(-30), asked.To, new DateTime(2026, 12, 6, 11, 15, 0), new DateTime(2026, 11, 27, 17, 4, 0));
            foreach (var (what, analysis, key) in new[]
            {
                ("both", month, "RecordsFromApart"), ("one start", month with { BytesRecordedFrom = month.ConnectionsRecordedFrom }, "RecordsFrom"),
                ("bytes only", month with { ConnectionsRecordedFrom = month.To }, "RecordsBytesOnly"), ("nothing", month with { ConnectionsRecordedFrom = month.To, BytesRecordedFrom = month.To }, "RecordsNone"),
            })
            {
                var said = MainWindow.RecordedFromNote(analysis);
                if (said is null || !said.StartsWith(LocalizationManager.Text(key).Split('{')[0], StringComparison.Ordinal) || said.Contains('{')
                    || !MainWindow.PeriodNote(asked with { Clamped = true }, analysis).EndsWith(said, StringComparison.Ordinal))
                    throw new InvalidOperationException($"A period with missing records ({what}) must say so: {said}");
            }
            insightsWindow.ShowRecordedFrom(month with { ConnectionsRecordedFrom = null, BytesRecordedFrom = null });
            if (insightsWindow.InsightRecordedFrom.Visibility == Visibility.Visible) throw new InvalidOperationException("A whole period must not mention missing records.");
            insightsWindow.ShowRecordedFrom(month);
            foreach (var delta in new[] { "InsightConnectionsDelta", "InsightApplicationsDelta", "InsightDestinationsDelta" })
                ((TextBlock)insightsWindow.FindName(delta)!).Text = LocalizationManager.Text("NoPreviousData");
            insightsWindow.InsightChanges.Show(LocalizationManager.Text("InsightNoBaseline"), [new("svchost", 5_120, 0), new("Creative Cloud UI Helper", 1_420, 0)], [new("edge-mqtt.facebook.com", 2_311, 0)], false);
            insightsWindow.ShowPeriodNote(MainWindow.PeriodNote(asked with { From = month.From, Clamped = true }, month));
            ((Grid)insightsTab.Content).Children.Clear();
            insights.SetResourceReference(Control.ForegroundProperty, "TextPrimaryBrush");
            insights.SetResourceReference(Control.BackgroundProperty, "AppBackgroundBrush");
            Save(insights, width, height, Path.Combine(output, $"insights-{width}x{height}.png"));
        }

        var logRows = Enumerable.Range(0, 60).Select(index => new FlowRow(new RecentFlow(
            new DateTimeOffset(2026, 9, 13, 11, 28, index % 60, TimeSpan.FromHours(9)),
            new DateTimeOffset(2026, 9, 13, 19, 51, index % 60, TimeSpan.FromHours(9)),
            index % 2 == 0 ? "UDP" : "TCP", "192.0.2.1", 50_000, "224.0.0.251", 5353, index,
            index % 3 == 0 ? "Creative Cloud UI Helper" : "ChatGPT", 256 + index, 1_024 + index,
            ObservationLayer.Logical, null, "etw", index % 4 == 1 ? "egressviewagentdistribution-artifacts.s3.ap-northeast-1.amazonaws.com" : "edge-mqtt.facebook.com", "IE",
            EndedAt: new DateTimeOffset(2026, 12, 20, 23, 59, index % 60, TimeSpan.FromHours(9)),
            HostnameSource: (index % 4) switch { 0 => HostnameSources.Connection, 1 => HostnameSources.Dns, 2 => HostnameSources.DnsSeveral, _ => null }))).ToArray();
        // One that hides its destination has an address and no name.
        logRows[4] = new FlowRow(new RecentFlow(logRows[4].FirstSeen, logRows[4].LastSeen, "TCP", "192.0.2.1", 50_000, "203.0.113.9", 443, 4, "chrome", 256, 1_024,
            ObservationLayer.Logical, null, "etw", HostnameSource: HostnameSources.Hidden));
        if (!logRows[4].Destination.StartsWith("203.0.113.9 ", StringComparison.Ordinal) || logRows[4].NameOrigin != LocalizationManager.Text("NameOriginHidden"))
            throw new InvalidOperationException("The log does not say that a destination is hidden.");
        VerifyLogFilters();
        void UseStrings(string language)
        {
            application.Resources.MergedDictionaries.Remove(application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true));
            application.Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") });
        }
        // At the usual and the smallest window width, with the longest dates.
        var logCulture = System.Globalization.CultureInfo.CurrentCulture;
        foreach (var (width, height) in new[] { (1400, 900), ((int)MainWindow.MinimumWindowWidth - 64, 600) })
        foreach (var culture in new[] { "ja-JP", "en-US" })
        {
            System.Globalization.CultureInfo.CurrentCulture = new(culture);
            UseStrings(culture == "ja-JP" ? "ja" : "en");
            var logWindow = new MainWindow();
            var logTab = (TabItem)logWindow.MainTabs.Items[2];
            var logPage = (Grid)logTab.Content;
            var log = (DataGrid)logWindow.FindName("ConnectionGrid")!;
            log.ItemsSource = logRows;
            ((TextBlock)logWindow.FindName("LogStatus")!).Text = "最新の 60 件";
            logTab.Content = null;
            logPage.SetValue(System.Windows.Documents.TextElement.ForegroundProperty, application.Resources["TextPrimaryBrush"]);
            Save(logPage, width, height, Path.Combine(output, $"connection-log-{width}x{height}{(culture == "ja-JP" ? "" : $"-{culture}")}.png"));
            VerifyPartsAreNamed(logPage, "chrome → 203.0.113.9", LocalizationManager.Text("AppTrafficTitle"), LocalizationManager.Text("AppTrafficMeasure"));
            // A selected row says how its name was learned, in every way there is.
            var origin = (TextBlock)logWindow.FindName("LogNameOrigin")!;
            if (origin.Visibility != Visibility.Collapsed) throw new InvalidOperationException("The log speaks of a name before a row is selected.");
            foreach (var (row, key) in new[] { (0, "NameOriginConnection"), (1, "NameOriginDns"), (2, "NameOriginDnsSeveral"), (3, "NameOriginUnknown"), (4, "NameOriginHidden") })
            {
                log.SelectedIndex = row;
                ((Grid)logPage.Parent).Children.Remove(logPage);
                Save(logPage, width, height, Path.Combine(output, $"connection-log-{key}-{width}x{height}{(culture == "ja-JP" ? "" : $"-{culture}")}.png"));
                if (origin.Text != LocalizationManager.Text(key) || origin.Visibility != Visibility.Visible)
                    throw new InvalidOperationException($"The log does not show {key}.");
            }
            log.SelectedItem = null;
            log.UpdateLayout();
            var sideways = (ScrollViewer)log.Template.FindName("DG_ScrollViewer", log);
            if (log.Columns.Sum(column => column.ActualWidth) > log.ActualWidth && sideways.ComputedHorizontalScrollBarVisibility != Visibility.Visible)
                throw new InvalidOperationException($"The log's last columns cannot be reached at {width} wide.");
            foreach (var column in log.Columns)
            {
                // Columns scrolled out of sight have no cells yet.
                log.ScrollIntoView(log.Items[1], column);
                log.UpdateLayout();
                var cell = (TextBlock)column.GetCellContent(log.Items[1]);
                double Whole(string text, FontWeight weight)
                {
                    var whole = new TextBlock { Text = text, FontSize = cell.FontSize, FontFamily = cell.FontFamily, FontWeight = weight };
                    whole.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                    return whole.DesiredSize.Width;
                }
                var heading = column.Header as string ?? ((TextBlock)column.Header).Text;
                if (Whole(heading, FontWeights.SemiBold) + 12 > column.ActualWidth)
                    throw new InvalidOperationException($"The log cuts the heading \"{heading}\" short at {width} wide.");
                if (Whole(cell.Text, cell.FontWeight) > column.ActualWidth - cell.Margin.Left - cell.Margin.Right && (cell.TextTrimming == TextTrimming.None || (cell.ToolTip as string)?.StartsWith(cell.Text, StringComparison.Ordinal) != true))
                    throw new InvalidOperationException($"The log cuts \"{cell.Text}\" short at {width} wide without saying so.");
            }
        }
        System.Globalization.CultureInfo.CurrentCulture = logCulture;
        // Read from the built program: a manifest left out of the project file
        // builds and runs, and only blurs on a screen with another scale.
        if (!System.Text.Encoding.UTF8.GetString(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "EgressView.Agent.Ui.exe"))).Contains("PerMonitorV2", StringComparison.Ordinal))
            throw new InvalidOperationException("The window is not declared to follow the scale of its monitor.");
        if (logRows[0].Country != CountryHistoryDisplayRow.LocalizedCountryName("IE", LocalizationManager.EffectiveLanguage)
            || logRows[0].DataVolumeText == "—")
            throw new InvalidOperationException("The log must show localized country names and total data volume.");

        foreach (var (width, height) in new[] { (1400, 900), (960, 680) })
        {
            var threatWindow = new MainWindow();
            var threatTab = (TabItem)threatWindow.MainTabs.Items[3];
            var threatPage = (ScrollViewer)threatTab.Content;
            ((Border)threatWindow.FindName("ThreatEmptyNote")!).Visibility = Visibility.Collapsed;
            ((Border)threatWindow.FindName("ThreatTableCard")!).Visibility = Visibility.Visible;
            ((Border)threatWindow.FindName("ThreatDetailCard")!).Visibility = Visibility.Visible;
            ((DataGrid)threatWindow.FindName("ThreatGrid")!).ItemsSource = new[] { new ThreatRow(new ThreatFinding(
                "api.github.com", "20.27.177.116", "api.github.com", "chrome", 12, 28_672, 0,
                DateTimeOffset.Now.AddHours(-2), DateTimeOffset.Now, "domain", "github.com", "Sample feed", "listed", "low")),
                new ThreatRow(new ThreatFinding(
                "release-assets.githubusercontent.com (2606:50c0:8003::154)", "2606:50c0:8003::154", "release-assets.githubusercontent.com", "Creative Cloud UI Helper", 1_204, 1_987_000_000, 3,
                DateTimeOffset.Now.AddHours(-2), DateTimeOffset.Now, "domain", "release-assets.githubusercontent.com", "URLhaus", "malware hosted on a shared service", "low")) };
            ((TextBlock)threatWindow.FindName("ThreatStatus")!).Text = "脅威情報と一致する通信を1件確認しました。";
            ((TextBlock)threatWindow.FindName("ThreatStatus")!).Visibility = Visibility.Visible;
            ((DataGrid)threatWindow.FindName("ThreatGrid")!).SelectedIndex = 0;
            var threatFields = (ItemsControl)threatWindow.FindName("ThreatDetailFields")!;
            if (threatFields.Items.Count != 11 || threatFields.Visibility != Visibility.Visible)
                throw new InvalidOperationException("Threat evidence must render as eleven vertical fields.");
            threatTab.Content = null;
            threatPage.SetResourceReference(Control.ForegroundProperty, "TextPrimaryBrush");
            threatPage.SetResourceReference(Control.BackgroundProperty, "AppBackgroundBrush");
            Save(threatPage, width, height, Path.Combine(output, $"threats-{width}x{height}.png"));
            VerifyPartsAreNamed(threatPage, $"{LocalizationManager.Text("LowAction")}: chrome → api.github.com");
            {
                // Whole values in the table, not only in the details below it.
                var grid = (DataGrid)threatWindow.FindName("ThreatGrid")!;
                foreach (var column in Enumerable.Range(0, grid.Columns.Count))
                {
                    var cell = (TextBlock)grid.Columns[column].GetCellContent(grid.Items[1]);
                    var needed = new TextBlock { Text = cell.Text, FontSize = cell.FontSize, FontFamily = cell.FontFamily, TextWrapping = TextWrapping.Wrap };
                    needed.Measure(new Size(cell.ActualWidth, double.PositiveInfinity));
                    if (cell.ActualHeight + 0.5 < needed.DesiredSize.Height || cell.ActualWidth < WidestWord(cell.Text, cell, FontWeights.Normal))
                        throw new InvalidOperationException($"Threat column {column} cuts \"{cell.Text}\" short.");
                    foreach (var heading in new[] { grid.Columns[column].Header as string ?? ((TextBlock)grid.Columns[column].Header).Text, column == 6 ? "Connections" : "" })
                        if (grid.Columns[column].ActualWidth < WidestWord(heading, cell, FontWeights.SemiBold) + 12)
                            throw new InvalidOperationException($"Threat column {column} cuts its heading \"{heading}\" short.");
                }
            }
        }

        // A primary button must look different under the pointer, and its label
        // must stay readable, for any accent in either theme.
        foreach (var (dark, suffix) in new[] { (false, "light"), (true, "dark") })
        {
            var samples = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal, Margin = new Thickness(12) };
            foreach (var tint in new[] { Color.FromRgb(0x00, 0x67, 0xC0), Color.FromRgb(0x4D, 0x94, 0xFF), Color.FromRgb(0xFF, 0xB9, 0x00), Color.FromRgb(0x10, 0x7C, 0x10), Color.FromRgb(0x80, 0x80, 0x80) })
            {
                ThemeManager.ApplyTheme(application.Resources, dark, tint);
                Color Brush(string key) => ((SolidColorBrush)application.Resources[key]).Color;
                var (text, rest, hover) = (Brush("PrimaryButtonTextBrush"), Brush("AccentBrush"), Brush("AccentHoverBrush"));
                if (Contrast(text, hover) < 4.5 || Contrast(rest, hover) < 1.1)
                    throw new InvalidOperationException($"The hover of a primary button is unreadable or looks the same ({tint}, {suffix}).");
                foreach (var over in new[] { false, true })
                {
                    var button = new System.Windows.Controls.Button { Content = over ? "Hover" : "Rest", Style = (Style)application.Resources["PrimaryButtonStyle"], Margin = new Thickness(0, 0, 8, 0) };
                    button.Measure(new Size(200, 60));
                    // The pointer is not here, so its effect is set directly.
                    if (over)
                    {
                        var key = (DependencyPropertyKey)typeof(UIElement).GetField("IsMouseOverPropertyKey",
                            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)!.GetValue(null)!;
                        button.SetValue(key, true);
                    }
                    if (((SolidColorBrush)button.Background).Color != (over ? hover : rest))
                        throw new InvalidOperationException("A primary button does not show the pointer over it.");
                    button.Background = button.Background.CloneCurrentValue();
                    button.Foreground = button.Foreground.CloneCurrentValue();
                    button.BorderBrush = button.BorderBrush.CloneCurrentValue();
                    samples.Children.Add(button);
                }
            }
            samples.SetResourceReference(System.Windows.Controls.Panel.BackgroundProperty, "AppBackgroundBrush");
            Save(samples, 860, 58, Path.Combine(output, $"primary-button-hover-{suffix}.png"));
        }

        // The notice of a newer version, as it sits across the top of every tab,
        // at a full window's width and at a narrow one where its text wraps.
        foreach (var (dark, suffix) in new[] { (false, "light"), (true, "dark") })
        {
            ThemeManager.ApplyTheme(application.Resources, dark, Color.FromRgb(0x4D, 0x94, 0xFF));
            foreach (var (width, height) in new[] { (1300, 60), (620, 96) })
            {
                var bannerWindow = new MainWindow();
                var banner = (Border)bannerWindow.FindName("UpdateBanner")!;
                ((TextBlock)bannerWindow.FindName("UpdateBannerText")!).Text = string.Format(
                    System.Globalization.CultureInfo.CurrentCulture, LocalizationManager.Text("UpdateBannerFormat"), "0.1.173", "0.1.172");
                banner.Visibility = Visibility.Visible;
                ((Grid)banner.Parent).Children.Remove(banner);
                banner.Margin = new Thickness(0);
                Save(banner, width, height, Path.Combine(output, $"update-banner-{width}-{suffix}.png"));
            }
        }

        var notificationWindow = new MainWindow();
        var notificationTab = (TabItem)notificationWindow.MainTabs.Items[4];
        var notificationPage = (ScrollViewer)notificationTab.Content;
        ((TextBlock)notificationWindow.FindName("NotificationSentToday")!).Text = "3";
        ((TextBlock)notificationWindow.FindName("NotificationSuppressedToday")!).Text = "1";
        ((TextBlock)notificationWindow.FindName("NotificationPermissionCard")!).Text = "有効";
        ((TextBlock)notificationWindow.FindName("NotificationSummary")!).Text = "今日の試行: 4 · 今日の表示: 3 · 今日の抑制: 1";
        ((ItemsControl)notificationWindow.FindName("NotificationList")!).ItemsSource = Enumerable.Range(0, 6).Select(index =>
            new NotificationRow(new NotificationHistoryEntry(DateTimeOffset.Now.AddMinutes(-index * 25),
                "HubDelivery", "EgressView Agent", $"Hubへの送信が完了していません。未送信 {index + 97} 件。",
                false, "suppressed-daily-limit"))).ToArray();
        notificationTab.Content = null;
        notificationPage.SetResourceReference(Control.ForegroundProperty, "TextPrimaryBrush");
        notificationPage.SetResourceReference(Control.BackgroundProperty, "AppBackgroundBrush");
        Save(notificationPage, 1400, 900, Path.Combine(output, "notifications-1400x900.png"));

        // An AI answer with its **bold** runs in bold, and the question that
        // asked it exactly as typed (#1001's rule).
        {
            var conversation = Guid.NewGuid();
            var asked = DateTimeOffset.Now;
            var panel = new StackPanel { Margin = new Thickness(16) };
            foreach (var (role, body) in new[]
            {
                ("user", "**これは**質問です。[link](https://example.com)"),
                ("assistant", "- 今週は、**通信量は減った**一方、**warn 62**です。\n- **最優先：** chrome.exe → [x](https://evil.example)\n- 対にならない ** はそのまま。"),
            })
            {
                var text = new TextBlock { TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 12) };
                text.SetResourceReference(TextBlock.ForegroundProperty, "TextPrimaryBrush");
                AiAnswerText.SetMessage(text, new AiMessageRow(new AiConversationMessage(Guid.NewGuid(), conversation, role, body, asked, "Bedrock", "m")));
                panel.Children.Add(text);
            }
            panel.SetResourceReference(System.Windows.Controls.Panel.BackgroundProperty, "AppBackgroundBrush");
            Save(panel, 620, 170, Path.Combine(output, "ai-answer-bold.png"));
            var message = new AiMessageRow(new AiConversationMessage(Guid.NewGuid(), conversation, "assistant", "OK", asked, "Bedrock", "m"));
            var messages = new ItemsControl { Focusable = false, ItemsSource = new[] { message } };
            Save(messages, 620, 60, Path.Combine(output, "ai-message-row.png"));
            VerifyPartsAreNamed(messages, message.Header);
        }

        // Settings > AI with Amazon Bedrock, in both languages: step 1 alone
        // (signed out, nothing typed yet, so the button says why it is grey),
        // then all three steps as they look once signed in. The section is
        // taken out of the window rather than selected, because selecting a
        // section is remembered in this user's settings.
        foreach (var language in new[] { "en", "ja" })
        {
            var strings = application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
            application.Resources.MergedDictionaries.Remove(strings);
            application.Resources.MergedDictionaries.Add(new ResourceDictionary
            { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") });
            foreach (var signedIn in new[] { false, true })
            {
                var aiWindow = new MainWindow();
                var section = (StackPanel)aiWindow.FindName("AiSettingsSection")!;
                ((System.Windows.Controls.ComboBox)aiWindow.FindName("AiProviderChoice")!).SelectedIndex = 3;
                ((System.Windows.Controls.TextBox)aiWindow.FindName("BedrockStartUrl")!).Text = signedIn ? "https://d-1234567890.awsapps.com/start" : "";
                if (signedIn)
                {
                    // The Region lists are filled when the window loads, which
                    // it does not here.
                    foreach (var name in new[] { "BedrockSsoRegionChoice", "BedrockRegionChoice" })
                    {
                        var region = (System.Windows.Controls.ComboBox)aiWindow.FindName(name)!;
                        region.DisplayMemberPath = null;
                        region.ItemsSource = new[] { "Asia Pacific (Tokyo) · ap-northeast-1" };
                        region.SelectedIndex = 0;
                    }
                    var account = (System.Windows.Controls.ComboBox)aiWindow.FindName("BedrockAccountChoice")!;
                    account.DisplayMemberPath = null;
                    account.ItemsSource = new[] { "Sandbox (123456789012)" };
                    account.SelectedIndex = 0;
                    var role = (System.Windows.Controls.ComboBox)aiWindow.FindName("BedrockRoleChoice")!;
                    role.ItemsSource = new[] { "BedrockUser" };
                    role.SelectedIndex = 0;
                    var model = (System.Windows.Controls.ComboBox)aiWindow.FindName("BedrockModelChoice")!;
                    model.Text = "global.anthropic.claude-sonnet-5-v1:0";
                    ((TextBlock)aiWindow.FindName("BedrockModelStatus")!).Text = "42 models in ap-northeast-1.";
                    // Last, because choosing an account and role asks the
                    // window, which knows nobody is signed in here.
                    foreach (var name in new[] { "BedrockStep2", "BedrockStep3", "BedrockSignOutButton" })
                        ((FrameworkElement)aiWindow.FindName(name)!).Visibility = Visibility.Visible;
                    ((FrameworkElement)aiWindow.FindName("BedrockSignInButton")!).Visibility = Visibility.Collapsed;
                    ((FrameworkElement)aiWindow.FindName("BedrockSignInFields")!).IsEnabled = false;
                    foreach (var (name, number, key) in new[] { ("BedrockStep1Title", 1, "BedrockStepSignIn"), ("BedrockStep2Title", 2, "BedrockStepRole") })
                        ((TextBlock)aiWindow.FindName(name)!).Text = $"✓ {number}. {application.Resources[key]}";
                    ((TextBlock)aiWindow.FindName("BedrockSignInStatus")!).Text = "Signed in to https://d-1234567890.awsapps.com/start.";
                }
                ((System.Windows.Controls.Panel)section.Parent).Children.Remove(section);
                section.Visibility = Visibility.Visible;
                var page = new ScrollViewer { Content = section, Padding = new Thickness(24) };
                page.SetResourceReference(Control.ForegroundProperty, "TextPrimaryBrush");
                page.SetResourceReference(Control.BackgroundProperty, "AppBackgroundBrush");
                Save(page, 900, signedIn ? 1500 : 1100, Path.Combine(output, $"settings-ai-bedrock-{(signedIn ? "signed-in" : "start")}-{language}.png"));
            }
        }

        // What the outbound-anomaly card and a notice show where the pointer
        // rests (P3-180): one anomaly with its breakdown, one found before
        // breakdowns were kept, and the notices, in both themes.
        {
            var at = new DateTimeOffset(2026, 9, 27, 8, 0, 0, TimeSpan.Zero);
            var explained = new OutboundAnomalyRecord(OutboundAnomalyKind.LargeTransfer, at, 416_000_000, 7, 31,
                new OutboundAnomalyBreakdown(38_000_000,
                    [new("aws.exe", 398_000_000), new("chrome.exe", 9_100_000), new("OneDrive.exe", 4_400_000),
                     new("Teams.exe", 2_100_000), new("svchost.exe", 900_000)],
                    [new("uploads.storage.example.com (203.0.113.10)", 398_000_000),
                     new("www.example.com (198.51.100.20)", 6_000_000), new("192.0.2.12", 4_400_000),
                     new("chat.example.net (198.51.100.32)", 2_100_000), new("198.51.100.4", 800_000)], 31,
                    [new("aws.exe", "uploads.storage.example.com (203.0.113.10)", 398_000_000),
                     new("chrome.exe", "www.example.com (198.51.100.20)", 6_000_000),
                     new("OneDrive.exe", "192.0.2.12", 4_400_000),
                     new("chrome.exe", "chat.example.net (198.51.100.32)", 2_100_000),
                     new("Teams.exe", "198.51.100.4", 800_000)]));
            var unexplained = new OutboundAnomalyRecord(OutboundAnomalyKind.DistributedTransfer, at.AddHours(-3), 140_000_000, 4, 18, null);
            foreach (var (dark, suffix) in new[] { (false, "light"), (true, "dark") })
            {
                ThemeManager.ApplyTheme(application.Resources, dark, Color.FromRgb(0x4D, 0x94, 0xFF));
                SaveDetail(AnomalyDetailView.List([explained, unexplained], 7, true), Path.Combine(output, $"anomaly-card-detail-{suffix}.png"));
                SaveDetail(AnomalyDetailView.Card([explained, unexplained], 7)!, Path.Combine(output, $"anomaly-insight-{suffix}.png"));
                if (AnomalyDetailView.Card([], 0) is not null)
                    throw new InvalidOperationException("Insights must not show an anomaly card for a period without one.");
                // The history with an anomaly notice opened: the press, not the
                // hover, so it must hold the breakdown and drop the tooltip.
                {
                    var historyWindow = new MainWindow();
                    var historyTab = (TabItem)historyWindow.MainTabs.Items[4];
                    var historyPage = (ScrollViewer)historyTab.Content;
                    var list = (ItemsControl)historyWindow.FindName("NotificationList")!;
                    list.ItemsSource = new[]
                    {
                        new NotificationRow(new NotificationHistoryEntry(at.AddMinutes(20), "OutboundAnomaly", "EgressView Agent",
                            "17:00 に通常と異なる外向き通信がありました。送信 396.7 MiB。このPCの通常より大幅に多い量です。送ったアプリと宛先は、Agentの「通知履歴」で確認できます。",
                            true, Anomaly: explained)) { OpensExpanded = true },
                        new NotificationRow(new NotificationHistoryEntry(at, "OutboundAnomaly", "EgressView Agent", "14:00 に通常と異なる外向き通信がありました。", true, Anomaly: explained)),
                        new NotificationRow(new NotificationHistoryEntry(at, "HubDelivery", "EgressView Agent", "Hubへの送信が完了していません。", true)),
                    };
                    historyTab.Content = null;
                    historyPage.SetResourceReference(Control.ForegroundProperty, "TextPrimaryBrush");
                    historyPage.SetResourceReference(Control.BackgroundProperty, "AppBackgroundBrush");
                    Save(historyPage, 1100, 1000, Path.Combine(output, $"notifications-opened-{suffix}.png"));
                    VerifyPartsAreNamed(historyPage, $"{LocalizationManager.Text("NotificationKindHubDelivery")}, EgressView Agent, ");
                    VerifyNoTwoButtonsAlike(historyPage, LocalizationManager.Text("ShowNoticeDetail"), 2);
                    string Says(int seconds) => new NotificationRow(new NotificationHistoryEntry(at.AddSeconds(seconds), "Threat", "EgressView Agent", "", true)).DetailSays;
                    if (Says(0) == Says(1)) throw new InvalidOperationException($"Two notices of one minute both read out as \"{Says(0)}\".");
                    (Expander Detail, Border Card) Row(int index)
                    {
                        var container = (ContentPresenter)list.ItemContainerGenerator.ContainerFromIndex(index);
                        return ((Expander)container.ContentTemplate.FindName("NoticeDetail", container), (Border)container.ContentTemplate.FindName("NoticeCard", container));
                    }
                    if (Row(0) is not { Detail: { IsExpanded: true, Content: not null }, Card.ToolTip: null })
                        throw new InvalidOperationException("An opened notice must show its breakdown and no tooltip.");
                    if (Row(1) is not { Detail: { IsExpanded: false, Content: null, Visibility: Visibility.Visible }, Card.ToolTip: not null })
                        throw new InvalidOperationException("A closed anomaly notice must offer its breakdown and keep its tooltip.");
                    if (Row(2).Detail.Visibility != Visibility.Collapsed)
                        throw new InvalidOperationException("A notice with nothing more to say must not offer details.");
                }
                VerifyAbout(output, suffix);
                VerifyNotificationMutes(output, suffix);
                VerifyMutesOffered(output, suffix);
                foreach (var state in new[] { DecoyWatch.Watching, DecoyWatch.SwitchedOff, DecoyWatch.MonitoringOff, DecoyWatch.NotRunning, "checking" })
                    SaveDetail(DecoyWatchView.Detail(new(state, [new(at, "192.0.2.93", [3389]), new(at.AddDays(-1), "192.0.2.50", [23, 5985])],
                            state == DecoyWatch.Watching ? [new(at, "192.0.2.93", [3389])] : [])),
                        Path.Combine(output, $"decoy-{state}-{suffix}.png"));
                foreach (var state in new[] { DecoyWatch.Watching, DecoyWatch.SwitchedOff, DecoyWatch.NotRunning })
                    SaveDetail(new Border { Width = 700, Child = DecoyWatchView.Insight(new(state, [new(at, "192.0.2.93", [3389]), new(at.AddDays(-1), "192.0.2.50", [23, 5985])],
                            state == DecoyWatch.Watching ? [new(at, "192.0.2.93", [3389])] : [])) },
                        Path.Combine(output, $"decoy-insight-{state}-{suffix}.png"));
                VerifyInternet(output, suffix, at);
                SaveDetail(AnomalyDetailView.List([], 0, false), Path.Combine(output, $"anomaly-card-learning-{suffix}.png"));
                SaveDetail(AnomalyDetailView.List([], 0, false, new OutboundBaselineSummary(3.5, 5, 2, at.AddDays(-12),
                    13UL * 1024 * 1024, 57UL * 1024 * 1024, 317UL * 1024 * 1024, 0.446, 1.0, 1_249)),
                    Path.Combine(output, $"anomaly-card-usual-{suffix}.png"));
                SaveDetail(AnomalyDetailView.List([], 0, false, new OutboundBaselineSummary(0, 0, 0, null, 0, 0, 0, null, null, 0)),
                    Path.Combine(output, $"anomaly-card-usual-empty-{suffix}.png"));

                // One finding on its own (P3-218): each kind, with evidence
                // that could not see everything, answered, and off the list.
                foreach (var language in new[] { "ja", "en" })
                {
                    var strings = application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
                    application.Resources.MergedDictionaries.Remove(strings);
                    application.Resources.MergedDictionaries.Add(new ResourceDictionary
                    { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") });
                    var pair = new OutboundCandidate(OutboundCandidateKind.AboveUsual, new(at.Year, at.Month, at.Day, 0, 0, 0, TimeSpan.Zero),
                        "OneDrive.Sync.Service", "a-rather-long-destination-name.sharepoint.example.com", 734_003_200, 41_943_040);
                    var atNight = new OutboundCandidate(OutboundCandidateKind.UnusualHour, at, "a-sync-tool", "storage.example.com", 734_003_200, 9_000_000) { UnusualHours = [at.AddHours(2), at.AddHours(3), at.AddHours(5)] };
                    var behind = new OutboundCandidateEvidence(pair.At, pair.At.AddHours(8),
                        [new(pair.Application!, "a-rather-long-destination-name.sharepoint.example.com", "203.0.113.10", 700_000_000, 412, pair.At.AddHours(1), pair.At.AddHours(7), "connection,dns-several"),
                         new(pair.Application!, null, "203.0.113.11", 34_003_200, 12, pair.At.AddHours(2), pair.At.AddHours(3))],
                        2, 734_003_200, 21_600, 0.9, false);
                    var month = Enumerable.Range(0, OutboundCandidateDetail.DayCount).Select(index => new OutboundCandidateDay(pair.At.AddDays(index - 29),
                        index is 3 or 4 ? null : index == 29 ? 734_003_200UL : (ulong)(index * 1_300_000), index == 29)).ToList();
                    var known = new OutboundCandidateDetail(behind, month, [new("a", pair.At.AddDays(-3), OutboundCandidateVerdict.Expected, "週次のバックアップ"), new("b", pair.At.AddDays(-9), OutboundCandidateVerdict.Investigate, "")]);
                    Task<OutboundCandidateDetail?> Read(OutboundCandidate _) => Task.FromResult<OutboundCandidateDetail?>(known);
                    foreach (var width in new[] { 420d, 860d })
                    {
                        void Page(string name, InvestigationSubject subject, OutboundCandidateJudgment? judgment, bool listed, Func<OutboundCandidate, Task<OutboundCandidateDetail?>>? read = null)
                        {
                            var content = InvestigationDetailView.Build(subject, judgment, listed, at.AddHours(9), _ => { }, (_, _, _) => { }, read ?? Read, new Dictionary<string, string>());
                            content.Width = width;
                            SaveDetail(content, Path.Combine(output, $"investigation-{name}-{language}-{width:F0}-{suffix}.png"));
                            VerifyPartsAreNamed(content);
                        }
                        Page("open", new(pair), null, true);
                        Page("answered", new(pair), new(pair.Id, pair.At, OutboundCandidateVerdict.Expected, "週次のバックアップ", at), true);
                        Page("gone", new(pair), null, false, _ => Task.FromResult<OutboundCandidateDetail?>(null));
                        Page("reading", new(pair), null, true, _ => new TaskCompletionSource<OutboundCandidateDetail?>().Task);
                        // Every reason for a shortfall, a pair with no usual amount, and no earlier answer.
                        Page("new-short", new(pair with { Kind = OutboundCandidateKind.NewPair, UsualBytesOut = null }), null, true, _ => Task.FromResult<OutboundCandidateDetail?>(known with
                        {
                            EarlierAnswers = [], Days = [.. month.Select((day, index) => day with { IsCounted = index > 22 })],
                            Evidence = behind with { MonitoredSeconds = 9_000, ByteShare = 0.6, RawHistoryIsPartial = true, RawHistoryFrom = pair.At.AddHours(1), FlowTotal = 31 },
                        }));
                        Page("machine", new(pair with { Kind = OutboundCandidateKind.Machine, Application = null, Destination = null }), null, true);
                        Page("unusual", new(atNight), null, true, _ => Task.FromResult<OutboundCandidateDetail?>(new(behind with { CountedSeconds = 10_800, MonitoredSeconds = 10_800 }, [], [])
                            { Hours = [.. Enumerable.Range(0, 24).Select(hour => new OutboundCandidateHour(hour, hour is >= 8 and < 20 ? 14 - Math.Abs(13 - hour) : 0, hour is 2 or 3 or 5))] }));
                        Page("anomaly", new(Anomaly: explained), null, true);
                    }
                    // The day's card: what is asked about, then the unusual
                    // hours, the small ones folded; then opened, with answers;
                    // then with only small ones; then unread; then what opens.
                    DailyChange Hour(string name, ulong bytes, int hour, long unmeasured = 0) =>
                        new(DailyChangeKind.UnusualHour, name, null, bytes, null, at.AddHours(hour), at.AddHours(hour + 1), 13, null, unmeasured);
                    DailyChange Sent(DailyChangeKind kind, string? name, string? destination, ulong bytes, ulong? usual) =>
                        new(kind, name, destination, bytes, usual, at.AddHours(-9), at.AddHours(9), null, $"{kind}-{name}-{destination}");
                    DailyChange[] few = [Hour("git-remote-https", 68_000, 7), Hour("MicrosoftEdgeUpdate", 68_000, 3), Hour("copilotapp", 900, 4, 2), Hour("svchost", 0, 5, 12)];
                    DailyChangeReview Day(params DailyChange[] large) => new(OutboundCandidateState.Ready, 400, true, 0.98, at, at.AddHours(9), large, few);
                    var unusual = new DailyChange(DailyChangeKind.UnusualHourSend, atNight.Application, atNight.Destination, atNight.BytesOut, atNight.UsualBytesOut, at, at.AddHours(9), null, atNight.Id) { UnusualHours = atNight.UnusualHours };
                    var full = Day(unusual, Sent(DailyChangeKind.Machine, null, null, 9_000_000_000, 2_000_000_000),
                        Sent(DailyChangeKind.AboveUsual, "OneDrive", "storage.example.com", 800_000_000, 20_000_000), Sent(DailyChangeKind.AboveUsual, "OneDrive", "upload.example.net", 500_000_000, 9_000_000),
                        Sent(DailyChangeKind.NewPair, "a-tool-with-a-rather-long-name-for-its-card", "a-long-host-name.of-some-region.cdn.example.com", 3_000_000, null),
                        Hour("aws", 441_000_000, 0), Hour("git-remote-https", 9_000_000, 1), Hour("git-remote-https", 4_000_000, 2), Hour("git-remote-https", 3_000_000, 5, 1));
                    OutboundCandidate From(DailyChange change) => change.CandidateId == atNight.Id ? atNight
                        : new(OutboundCandidateKind.AboveUsual, at, change.Application, change.Destination, change.Bytes, change.UsualBytes);
                    // The made-up changes have ids of their own, so they are tied to candidates by the real one.
                    full = full with { Changes = [.. full.Changes.Select(change => change.CandidateId is null ? change : change with { CandidateId = From(change).Id })] };
                    var asked = new OutboundCandidateReport(OutboundCandidateState.Ready, 412.5, 1, [.. full.Changes.Where(change => change.CandidateId is not null).Select(change =>
                        change.UnusualHours is null ? new OutboundCandidate(OutboundCandidateKind.AboveUsual, at, change.Application, change.Destination, change.Bytes, change.UsualBytes) : atNight)], 5);
                    var answeredSome = asked with { Judgments = [new(atNight.Id, at, OutboundCandidateVerdict.Expected, "", at),
                        .. asked.Candidates.Where(item => item.Application is null || item.Destination == "storage.example.com" && item.Id != atNight.Id).Select(item => new OutboundCandidateJudgment(item.Id, at, OutboundCandidateVerdict.Investigate, "", at))] };
                    var actions = new DailyChangesView.Actions(_ => { }, _ => { }, (_, _, _) => { }, new Dictionary<string, string>());
                    foreach (var width in new[] { 420d, 860d })
                        foreach (var (name, review, report, open) in new (string, DailyChangeReview?, OutboundCandidateReport, string[])[]
                            { ("folded", full, asked, []), ("opened", full, answeredSome, [DailyChangesView.SmallerFold]), ("only-smaller", Day(), asked, [DailyChangesView.SmallerFold]), ("unread", null, asked, []) })
                        {
                            var card = DailyChangesView.Build(review, report, actions, new HashSet<string>(open));
                            card.Width = width;
                            SaveDetail(card, Path.Combine(output, $"daily-{name}-{language}-{width:F0}-{suffix}.png"));
                        }
                    foreach (var section in DailyChangeSection.From(full))
                        foreach (var item in section.Applications.Where(item => item.Name is "a-sync-tool" or "OneDrive" or "git-remote-https"))
                        {
                            var opened = new FindingCard("", new TextBlock(), "", false, _ => new TextBlock()).Panel(section.Topic == DailyChangeTopic.UnusualHour
                                ? DailyChangesView.Hours(item, _ => { }) : DailyChangesView.Asked(section.Topic, item, full, asked, new Dictionary<string, OutboundCandidateJudgment>(), actions, () => { }));
                            ((ScrollViewer)opened.Child).MaxHeight = double.PositiveInfinity;
                            SaveDetail(opened, Path.Combine(output, $"daily-card-{item.Name}-{language}-{suffix}.png"));
                            if (item.Name != "OneDrive") continue;
                            // One card, two destinations: the same buttons and
                            // the same note twice, before and after an answer.
                            VerifyPartsAreNamed(opened);
                            foreach (var key in new[] { "WorthALookExpected", "WorthALookInvestigate", "InvestigationOpen" }) VerifyNoTwoButtonsAlike(opened, LocalizationManager.Text(key), 2);
                            var each = asked.Candidates.ToDictionary(candidate => candidate.Id, candidate => new OutboundCandidateJudgment(candidate.Id, at, OutboundCandidateVerdict.Expected, "", at));
                            var answered = DailyChangesView.Asked(section.Topic, item, full, asked, each, actions, () => { });
                            foreach (var key in new[] { "WorthALookSaveNote", "WorthALookTakeBack" }) VerifyNoTwoButtonsAlike(answered, LocalizationManager.Text(key), 2);
                            var notes = Descendants<System.Windows.Controls.TextBox>(opened).Where(box => !box.IsReadOnly).Select(NameOf).ToArray();
                            if (notes.Length != 2 || notes[0] == notes[1]) throw new InvalidOperationException($"The notes of one card read out as \"{string.Join("\", \"", notes)}\".");
                        }
                    // The fold remembers being closed.
                    var kept = new HashSet<string> { DailyChangesView.SmallerFold };
                    DailyChangesView.Body(Day(), asked, actions, kept, FindingFilter.None).Children.OfType<Expander>().Single().IsExpanded = false;
                    if (kept.Count != 0) throw new InvalidOperationException("Closing the fold must be remembered.");
                    // The card says what is still open in it.
                    var judged = answeredSome.Judgments.ToDictionary(judgment => judgment.CandidateId, StringComparer.Ordinal);
                    var states = DailyChangeSection.From(full).Where(section => section.Topic != DailyChangeTopic.UnusualHour).SelectMany(section => section.Applications)
                        .ToDictionary(item => item.Name ?? "", item => DailyChangesView.Answered(item, judged));
                    if (states["a-sync-tool"] != DailyChangesView.CardAnswer.Expected || states["OneDrive"] != DailyChangesView.CardAnswer.Open || states[""] != DailyChangesView.CardAnswer.Investigate)
                        throw new InvalidOperationException("A card must say what is still open in it.");
                    // In a wide window the page starts at the left, under Back.
                    var wide = InvestigationDetailView.Build(new(pair), null, true, at.AddHours(9), _ => { }, (_, _, _) => { }, Read, new Dictionary<string, string>());
                    wide.Width = 1600;
                    SaveDetail(wide, Path.Combine(output, $"investigation-open-{language}-1600-{suffix}.png"));
                    static System.Windows.Controls.TextBox? FirstText(DependencyObject root)
                    {
                        for (var index = 0; index < System.Windows.Media.VisualTreeHelper.GetChildrenCount(root); index++)
                        {
                            var child = System.Windows.Media.VisualTreeHelper.GetChild(root, index);
                            if ((child as System.Windows.Controls.TextBox ?? FirstText(child)) is { } text) return text;
                        }
                        return null;
                    }
                    if (FirstText(wide)?.TranslatePoint(new System.Windows.Point(0, 0), wide).X is not (> -3 and < 1))
                        throw new InvalidOperationException("The detail page must start at the left of a wide window.");
                    foreach (var state in new[] { DecoyWatch.Watching, DecoyWatch.SwitchedOff, DecoyWatch.NotRunning, "seen", "none" })
                    {
                        // As wide as it is in the narrowest window.
                        IReadOnlyList<DecoyAttempt> tried = state == "none" ? [] : [new(at, "192.168.100.193", [5985]), new(at.AddDays(-1), "192.0.2.50", [23, 3389])];
                        SaveDetail(new FindingCard("", DecoyWatchView.Glance(new(state is "seen" or "none" ? DecoyWatch.Watching : state, tried, state == DecoyWatch.Watching ? tried : []), state == DecoyWatch.SwitchedOff ? "—" : "≥ 500"), "", false, _ => new Grid()) { Width = 410 },
                            Path.Combine(output, $"decoy-glance-{state}-{language}-{suffix}.png"));
                    }
                    var ticker = new ChangeTicker();
                    ticker.Show("接続数は前期間より31%減りました。", [new("svchost", 5_120, 7_400), new("Creative Cloud UI Helper", 1_420, 1_420), new("new-tool", 12, 0)],
                        [new("edge-mqtt.facebook.com", 2_311, 1_900), new("a-rather-long-name.of-some-region.cdn.example.com", 1_043, 900)], true);
                    SaveDetail(ticker.Card.Panel(ticker.List()), Path.Combine(output, $"changes-{language}-{suffix}.png"));
                    if (language == "en") continue;
                    if (new InvestigationSubject(pair).LogApplication(at.AddHours(9)) != pair.Application || new InvestigationSubject(pair).LogApplication(at.AddDays(5)) is not null)
                        throw new InvalidOperationException("The detail page must offer the log only while the log's 24 hours still hold the traffic.");
                }
                {
                    var english = application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
                    application.Resources.MergedDictionaries.Remove(english);
                    application.Resources.MergedDictionaries.Add(new ResourceDictionary
                    { Source = new Uri("pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.ja.xaml") });
                }

                // The list, opening short, then in the states that say why it is empty.
                var day = new DateTimeOffset(at.Year, at.Month, at.Day, 0, 0, 0, TimeSpan.Zero);
                OutboundCandidate[] found =
                [
                    new(OutboundCandidateKind.Machine, day, null, null, 9_200_000_000, 2_100_000_000),
                    new(OutboundCandidateKind.AboveUsual, day.AddDays(-1), "OneDrive.Sync.Service", "sharepoint.com", 734_003_200, 41_943_040),
                    .. Enumerable.Range(2, 10).Select(index => new OutboundCandidate(OutboundCandidateKind.NewPair, day.AddDays(-index),
                        "Creative Cloud UI Helper", $"a-rather-long-destination-name-{index}.example.com", 1_572_864, null)),
                ];
                var listed = new OutboundCandidateReport(OutboundCandidateState.Ready, 412.5, 1, found, found.Length);
                HashSet<string> unfolded = [DailyChangesView.EarlierFold, DailyChangesView.CheckedFold];
                FrameworkElement Earlier(OutboundCandidateReport report, bool showsAll) => Width(OutboundCandidatesView.Build(report, new HashSet<string>(), showsAll, () => { }, unfolded));
                SaveDetail(Earlier(listed, false), Path.Combine(output, $"candidates-collapsed-{suffix}.png"));
                SaveDetail(Earlier(listed with { Total = 63 }, true), Path.Combine(output, $"candidates-all-{suffix}.png"));
                {
                    // The same pair on two days must still be told apart.
                    OutboundCandidate[] twice = [found[1], found[1] with { At = found[1].At.AddDays(-1) }, .. found.Skip(2)];
                    var rows = Width(OutboundCandidatesView.Build(listed with { Candidates = twice }, new HashSet<string>(), true, () => { }, unfolded,
                        (_, _, _) => { }, null, _ => Task.FromResult<OutboundCandidateEvidence?>(null), _ => { }));
                    Save(rows, 700, 2_400, Path.Combine(output, $"candidates-answers-{suffix}.png"));
                    VerifyPartsAreNamed(rows, LocalizationManager.Text("WorthALookCandidate"));
                    foreach (var key in new[] { "WorthALookExpected", "WorthALookInvestigate", "WorthALookEvidence", "WorthALookAddNote", "InvestigationOpen" })
                        VerifyNoTwoButtonsAlike(rows, LocalizationManager.Text(key), twice.Length);
                }
                FrameworkElement Today(OutboundCandidateReport report) => Width(DailyChangesView.Build(new(report.State, 0, false, null, at, at, [], []), report,
                    new(_ => { }, _ => { }, (_, _, _) => { }, new Dictionary<string, string>()), unfolded));
                SaveDetail(Today(new(OutboundCandidateState.Learning, 128.4, 0, [], 0)),
                    Path.Combine(output, $"candidates-learning-{suffix}.png"));
                SaveDetail(Earlier(new(OutboundCandidateState.Ready, 412.5, 1, [], 0), false),
                    Path.Combine(output, $"candidates-nothing-{suffix}.png"));
                SaveDetail(Today(new(OutboundCandidateState.LowByteCoverage, 412.5, 0.42, [found[0]], 1)),
                    Path.Combine(output, $"candidates-low-coverage-{suffix}.png"));
                SaveDetail(AnomalyDetailView.List([], 0, true, new OutboundBaselineSummary(412.5, 430, 320, at.AddDays(-20),
                    13UL * 1024 * 1024, 57UL * 1024 * 1024, 317UL * 1024 * 1024, 0.626, 1.0, 1_594), listed),
                    Path.Combine(output, $"anomaly-card-candidates-{suffix}.png"));
                SaveDetail(AnomalyDetailView.Notice(new NotificationHistoryEntry(at.AddMinutes(20), "OutboundAnomaly", "EgressView Agent",
                    "17:00 に通常と異なる外向き通信がありました。送信 396.7 MiB。このPCの通常より大幅に多い量です。送ったアプリと宛先は、Agentの「通知履歴」で確認できます。",
                    true, Anomaly: explained)), Path.Combine(output, $"notice-anomaly-{suffix}.png"));
                SaveDetail(AnomalyDetailView.Notice(new NotificationHistoryEntry(at.AddHours(-2), "OutboundAnomaly", "EgressView Agent",
                    "14:00 に通常と異なる外向き通信がありました。送信 133.5 MiB。複数のアプリと宛先に分散しています。送ったアプリと宛先は、Agentの「通知履歴」で確認できます。",
                    true)), Path.Combine(output, $"notice-anomaly-before-{suffix}.png"));
                SaveDetail(AnomalyDetailView.Notice(new NotificationHistoryEntry(at.AddMinutes(-5), "HubDelivery", "EgressView Agent",
                    "Hubへの送信が完了していません。未送信 1,204 件。Agentを開いて確認してください。", false, "suppressed-daily-limit")),
                    Path.Combine(output, $"notice-other-{suffix}.png"));
                SaveDetail(AnomalyDetailView.Notice(new NotificationHistoryEntry(at.AddMinutes(-9), "Threat", "新しい脅威の一致を検出しました",
                    "直近の照合で、まだ通知していない2件の宛先が脅威情報と一致しました。脅威タブを開いて確認してください。アドレスとホスト名は通知に表示しません。",
                    true, Threats:
                    [
                        new("bad.example (203.0.113.40)", "203.0.113.40", "bad.example", "chrome.exe", 4, 18_400, 0, at.AddMinutes(-30), at.AddMinutes(-10),
                            "domain", "bad.example", "URLhaus", "malware download", "high"),
                        new("198.51.100.23", "198.51.100.23", null, "svchost.exe", 1, 0, 1, at.AddMinutes(-12), at.AddMinutes(-12),
                            "ip", "198.51.100.23", "abuse.ch Feodo Tracker", "botnet C2", "high"),
                    ], MoreThreats: 3)), Path.Combine(output, $"notice-threat-{suffix}.png"));
            }
        }

        Console.WriteLine($"wrote {output}");
        return 0;
    }

    /// A detail panel as its tooltip draws it: the card's ground and edge,
    /// as tall as its content.
    /// The width of the longest run without a space, up to a name long enough
    /// to be broken inside.
    private static double WidestWord(string text, TextBlock like, FontWeight weight) => text.Split(' ').Where(word => word.Length <= 12).Select(word =>
    {
        var block = new TextBlock { Text = word, FontSize = like.FontSize, FontFamily = like.FontFamily, FontWeight = weight };
        block.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
        return block.DesiredSize.Width;
    }).DefaultIfEmpty(0).Max();

    /// The globe card's header settles at every width: the switch beside the
    /// title or under it, not one after the other without end.
    private static void VerifyGlobeHeaderSettles(System.Windows.Application application)
    {
        var strings = application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
        void Use(ResourceDictionary words)
        {
            application.Resources.MergedDictionaries.Remove(application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true));
            application.Resources.MergedDictionaries.Add(words);
        }
        foreach (var each in new[] { "en", "ja" })
        {
            Use(new ResourceDictionary { Source = new Uri($"/EgressView.Agent.Ui;component/Resources/Strings.{each}.xaml", UriKind.Relative) });
            var window = new MainWindow();
            var header = (Grid)window.FindName("GlobeCardHeader")!;
            ((Grid)header.Parent).Children.Remove(header);
            // As on the card, its height is its own, and changes with the rows.
            header.VerticalAlignment = VerticalAlignment.Top;
            // Only a shown window tells its parts that their size changed.
            var host = new Window { Content = header, Width = 900, Height = 300, Left = -20000, Top = -20000, ShowActivated = false, ShowInTaskbar = false };
            host.Show();
            var changes = 0;
            header.SizeChanged += (_, _) => changes++;
            var (beside, under) = (0, 0);
            for (var width = 200; width <= 800; width++)
            {
                changes = 0;
                header.Width = width;
                host.UpdateLayout();
                if (changes > 4) throw new InvalidOperationException($"The globe card's header does not settle at {width} wide ({each}).");
                if (Grid.GetRow((UIElement)window.FindName("GlobeViewChoice")!) == 0) beside++; else under++;
            }
            Console.WriteLine($"globe-header-{each}: switch beside the title at {beside} widths, under it at {under}");
            host.Close();
            if (beside == 0 || under == 0) throw new InvalidOperationException("The globe card's header was not seen both ways.");
        }
        // The language changed while the card is open, at a width where only
        // the Japanese title fits beside the switch.
        var open = new MainWindow();
        var top = (Grid)open.FindName("GlobeCardHeader")!;
        ((Grid)top.Parent).Children.Remove(top);
        top.VerticalAlignment = VerticalAlignment.Top;
        top.Width = 350;
        var shown = new Window { Content = top, Width = 900, Height = 300, Left = -20000, Top = -20000, ShowActivated = false, ShowInTaskbar = false };
        shown.Show();
        int Row() { shown.UpdateLayout(); return Grid.GetRow((UIElement)open.FindName("GlobeViewChoice")!); }
        var japanese = Row();
        Use(new ResourceDictionary { Source = new Uri("/EgressView.Agent.Ui;component/Resources/Strings.en.xaml", UriKind.Relative) });
        var english = Row();
        shown.Close();
        Console.WriteLine($"globe-header language change: switch on row {japanese}, then {english}");
        if (japanese != 0 || english != 1) throw new InvalidOperationException("The globe card's header does not settle again when the language changes.");
        Use(strings);
    }

    /// The badge's pulse goes far enough to be seen as one, its words stay
    /// readable at both ends, and it does run where Windows animates.
    /// Every state of the line about the internet, on the card, opened and in
    /// the history, and that it is absent where there is nothing to say.
    private static void VerifyInternet(string output, string suffix, DateTimeOffset at)
    {
        static string Said(DependencyObject root) => string.Join("\n", LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()
            .Select(child => (child as TextBlock)?.Text + "\n" + Said(child)));
        void Must(bool holds, string what) { if (!holds) throw new InvalidOperationException(what); }
        var came = new InternetArrivals(1284, 402, true, [new(23, 410), new(3389, 96)], [new(445, 220), new(22, 140), new(8080, 61), new(80, 44), new(5900, 30)], at);
        var none = new InternetArrivals(0, 0, false, [], [], null);
        DecoyAttempt[] tried = [new(at, "192.168.100.193", [5985])];
        foreach (var (name, internet) in new (string, InternetStatus)[] { ("direct-arrivals", new(true, came, "192.0.2")), ("routed-arrivals", new(false, came with { IsAtLeast = false }, null)),
            ("direct-none", new(true, none, null)), ("direct-uncounted", new(true, null, null)) })
        {
            var status = new DecoyWatchStatus(name == "direct-uncounted" ? DecoyWatch.NotRunning : DecoyWatch.Watching, tried, []) { Internet = internet };
            SaveDetail(new FindingCard("", DecoyWatchView.Glance(status, "1"), "", false, _ => new Grid()) { Width = 410 }, Path.Combine(output, $"internet-glance-{name}-{suffix}.png"));
            SaveDetail(new Border { Width = 700, Child = DecoyWatchView.Insight(status) }, Path.Combine(output, $"internet-insight-{name}-{suffix}.png"));
            SaveDetail(DecoyWatchView.Detail(status), Path.Combine(output, $"internet-tooltip-{name}-{suffix}.png"));
            Must(Said(DecoyWatchView.Glance(status, "1")).Contains(LocalizationManager.Text(internet.HasArrivals ? "InternetArrivingTitle" : "InternetDirectTitle")), "The honeypot card must say what is known about the internet.");
        }
        foreach (var quiet in new DecoyWatchStatus[] { new(DecoyWatch.Watching, tried, []) { Internet = new(false, none, null) }, new(DecoyWatch.SwitchedOff, tried, []) { Internet = new(true, came, null) },
            new(null, tried, []) { Internet = new(true, came, null) }, new(DecoyWatch.Watching, tried, []) })
            Must(quiet.ShownInternet is null && DecoyWatchView.Glance(quiet, "1").Children.Count == 2, "Nothing may be said about the internet on an ordinary network, with the watch off, or with no answer.");
        var entry = new NotificationHistoryEntry(at, "InternetArrivals", LocalizationManager.Text("InternetArrivingTitle"), LocalizationManager.Text("InternetNoticeBody"), true, Internet: came);
        SaveDetail(AnomalyDetailView.Notice(entry), Path.Combine(output, $"internet-notice-{suffix}.png"));
        Must(new NotificationRow(entry).Kind == LocalizationManager.Text("NotificationKindThreat"), "The notice must follow the threat setting and carry its name.");
        var answer = System.Text.Json.JsonSerializer.SerializeToElement(new { decoyWatch = new { state = DecoyWatch.Watching, attempts = tried, internet = new InternetStatus(true, came, "192.0.2") } });
        Must(DecoyWatchStatus.From(answer).ShownInternet is { Direct: true, Network: "192.0.2", Arrivals: { Requests: 1284, DecoyPorts.Count: 2 } }, "The window must read what the service says about the internet.");
        Must(DecoyWatchStatus.From(System.Text.Json.JsonSerializer.SerializeToElement(new { decoyWatch = new { state = DecoyWatch.Watching, attempts = tried } })).Internet is null, "An older service says nothing about the internet.");
    }

    /// A moving mouse keeps input waiting. The globe turned on a timer that
    /// ran only when none was, and all but stopped.
    private static void VerifyGlobeTurnsWhileTheMouseMoves()
    {
        var globe = new WorldGlobeControl { FramesPerSecond = 5 };
        var host = new Window { Content = globe, Width = 400, Height = 400, Left = -20000, Top = -20000, ShowActivated = false, ShowInTaskbar = false };
        host.Show();
        try
        {
            host.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle);
            var before = globe.FramesTurned;
            var frame = new System.Windows.Threading.DispatcherFrame();
            var clock = System.Diagnostics.Stopwatch.StartNew();
            void Move()
            {
                if (clock.Elapsed < TimeSpan.FromSeconds(2)) host.Dispatcher.BeginInvoke(System.Windows.Threading.DispatcherPriority.Input, Move);
                else frame.Continue = false;
            }
            Move();
            System.Windows.Threading.Dispatcher.PushFrame(frame);
            var turned = globe.FramesTurned - before;
            Console.WriteLine($"globe-under-input: {turned} frames in 2 seconds of input");
            // Ten are asked for; a slow CI machine may manage fewer.
            if (turned < 4) throw new InvalidOperationException($"The globe turned {turned} times in two seconds while input kept coming.");
        }
        finally { host.Close(); }
    }

    private static void VerifyDecoyPulseCanBeSeen(string output)
    {
        var ink = ((SolidColorBrush)MainWindow.AttentionInk).Color;
        var step = Contrast(MainWindow.AttentionStrong, MainWindow.AttentionDim);
        if (step < 2) throw new InvalidOperationException($"The honeypot badge's pulse is too faint to see ({step:F2}:1).");
        foreach (var end in new[] { MainWindow.AttentionStrong, MainWindow.AttentionDim })
            if (Contrast(ink, end) < 4.5) throw new InvalidOperationException($"The honeypot badge's words cannot be read on {end}.");

        var window = new MainWindow { WindowStartupLocation = WindowStartupLocation.Manual, Left = -20000, Top = -20000, Width = 1440, Height = 900, ShowActivated = false, ShowInTaskbar = false };
        window.Show();
        try
        {
            DecoyAttempt[] tried = [new(DateTimeOffset.UtcNow, "192.0.2.93", [2323])];
            window.SetDecoyWatch(new(DecoyWatch.Watching, tried, tried));
            window.UpdateLayout();
            var badge = (Border)window.FindName("DecoyBadge")!;
            var seen = new List<Color>();
            var clock = System.Diagnostics.Stopwatch.StartNew();
            while (clock.Elapsed < TimeSpan.FromSeconds(2.2))
            {
                window.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle);
                seen.Add(((SolidColorBrush)badge.Background).Color);
                Thread.Sleep(20);
            }
            var reached = seen.Max(color => Contrast(MainWindow.AttentionStrong, color));
            Console.WriteLine($"decoy-pulse: {step:F2}:1 between the ends, {reached:F2}:1 seen in one cycle, Windows animates: {SystemParameters.ClientAreaAnimation}");
            if (SystemParameters.ClientAreaAnimation ? reached < 2 : reached > 1.01)
                throw new InvalidOperationException($"The honeypot badge's pulse reached {reached:F2}:1 while Windows {(SystemParameters.ClientAreaAnimation ? "animates" : "does not animate")}.");

            // Switched off and on again while the badge is yellow. The notice
            // is the one Windows sends; only the answer is made up, as a check
            // must not change the setting of the PC it runs on.
            var animates = MainWindow.WindowsAnimates;
            try
            {
                foreach (var allowed in new[] { true, false, true })
                {
                    MainWindow.WindowsAnimates = () => allowed;
                    _ = SystemParameters.ClientAreaAnimation;
                    TellAnimationSettingChanged();
                    window.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle);
                    if (((SolidColorBrush)badge.Background).HasAnimatedProperties != allowed)
                        throw new InvalidOperationException($"The honeypot badge {(allowed ? "does not pulse" : "still pulses")} after Windows' animation was switched {(allowed ? "on" : "off")}.");
                }
            }
            finally { MainWindow.WindowsAnimates = animates; }

            // Both ends, as a still picture.
            var ends = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal };
            foreach (var end in new[] { MainWindow.AttentionStrong, MainWindow.AttentionDim })
            {
                badge.Background = new SolidColorBrush(end);
                window.UpdateLayout();
                var still = new RenderTargetBitmap((int)Math.Ceiling(badge.ActualWidth * 2), (int)Math.Ceiling(badge.ActualHeight * 2), 192, 192, PixelFormats.Pbgra32);
                var drawing = new DrawingVisual();
                using (var context = drawing.RenderOpen())
                    context.DrawRectangle(new VisualBrush(badge), null, new Rect(0, 0, badge.ActualWidth, badge.ActualHeight));
                still.Render(drawing);
                ends.Children.Add(new System.Windows.Controls.Image { Source = still, Width = badge.ActualWidth, Height = badge.ActualHeight, Margin = new Thickness(8) });
            }
            Save(ends, (int)(badge.ActualWidth + 16) * 2, (int)badge.ActualHeight + 16, Path.Combine(output, "decoy-pulse-ends.png"));
        }
        finally { window.Close(); }
    }

    /// WM_SETTINGCHANGE for the animation setting, to this thread's windows only.
    private static void TellAnimationSettingChanged() =>
        EnumThreadWindows(GetCurrentThreadId(), (handle, _) => { SendMessage(handle, 0x001A, 0x1043, 0); return true; }, 0);

    private delegate bool ThreadWindow(nint handle, nint parameter);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool EnumThreadWindows(uint thread, ThreadWindow visit, nint parameter);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "SendMessageW")] private static extern nint SendMessage(nint handle, uint message, nint first, nint second);

    private static double Contrast(Color first, Color second)
    {
        static double Luminance(Color color)
        {
            static double Channel(byte value) => value / 255.0 is var part && part <= 0.04045 ? part / 12.92 : Math.Pow((part + 0.055) / 1.055, 2.4);
            return 0.2126 * Channel(color.R) + 0.7152 * Channel(color.G) + 0.0722 * Channel(color.B);
        }
        var (a, b) = (Luminance(first), Luminance(second));
        return (Math.Max(a, b) + 0.05) / (Math.Min(a, b) + 0.05);
    }

    private static FrameworkElement Width(FrameworkElement content)
    {
        content.Width = 640;
        return content;
    }

    /// The chart above the connection log, at the usual and the smallest window
    /// width, with each measure, and with nothing to show for each reason there can be.
    private static void VerifyAppTraffic(Application application, string output)
    {
        var at = new DateTimeOffset(2026, 12, 20, 12, 30, 0, TimeSpan.Zero);
        const int steps = 359;
        string[] names = ["chrome.exe", "OneDrive.exe", "Teams.exe", "Code.exe", "svchost.exe", "steam.exe", "Spotify.exe",
            "a-very-long-program-name-from-somewhere.exe", "powershell.exe", "explorer.exe"];
        AppTrafficSeries Series(string name, int rank)
        {
            var bytes = Enumerable.Range(0, steps).Select(step => (long)(Math.Abs(Math.Sin((step + rank * 17) / (6.0 + rank))) * 4_000_000 / (rank + 1))).ToArray();
            var sent = bytes.Select(value => value / 12).ToArray();
            var transfers = bytes.Select(value => value / 1_200).ToArray();
            return new(name, new(bytes.Sum(), sent.Sum(), transfers.Sum()), bytes, sent, transfers);
        }
        var full = new AppTrafficReport(at, at.AddMinutes(-45), at.AddMinutes(-30), names.Select(Series).ToArray(), new(48_000, 1_200, 31));
        var recent = full with { Since = at.AddMinutes(-4), Gaps = [new(0, 311)], Applications = full.Applications.Take(3).ToArray() };
        // As after an update: 130 steps of it stopped in the middle.
        var broken = full with { Gaps = [new(150, 280)] };
        var empty = full with { Since = null, Applications = [], Unnamed = new(0, 0, 0) };
        var strings = application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
        foreach (var language in new[] { "ja", "en" })
        {
            application.Resources.MergedDictionaries.Remove(strings);
            strings = new ResourceDictionary { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") };
            application.Resources.MergedDictionaries.Add(strings);
            void Draw(string name, int width, int height, AppTrafficReport? report, bool monitoring = true,
                AppTrafficMeasure measure = AppTrafficMeasure.Bytes, bool collapsed = false, string? chosen = null)
            {
                var panel = new AppTrafficPanel { Chosen = chosen };
                panel.SetCollapsed(collapsed);
                panel.Choose(measure);
                panel.Show(report, monitoring);
                panel.Width = width;
                panel.Measure(new Size(width, double.PositiveInfinity));
                if (panel.DesiredSize.Height > height)
                    throw new InvalidOperationException($"The app traffic chart needs {panel.DesiredSize.Height:N0} px, not {height} ({name}, {language}).");
                Save(panel, width, height, Path.Combine(output, $"app-traffic-{name}-{language}.png"));
            }
            Draw("wide", 1360, 260, full);
            Draw("wide-transfers", 1360, 260, full, measure: AppTrafficMeasure.Transfers);
            Draw("narrow", (int)MainWindow.MinimumWindowWidth - 80, 260, full);
            // An eleventh row: chosen, and no longer among the ten.
            var kept = full with { Applications = [.. full.Applications, Series("left-the-ten.exe", 10)] };
            Draw("chosen", 1360, 290, kept, chosen: "left-the-ten.exe");
            Draw("chosen-narrow", (int)MainWindow.MinimumWindowWidth - 80, 290, full, chosen: "Teams.exe");
            Draw("break", 1360, 260, broken);
            Draw("break-narrow", (int)MainWindow.MinimumWindowWidth - 80, 270, broken);
            Draw("recent", 1360, 200, recent);
            Draw("nothing-yet", 1360, 120, empty);
            Draw("monitoring-off", 1360, 120, empty, monitoring: false);
            Draw("unavailable", 1360, 120, null);
            Draw("folded", 1360, 70, full, collapsed: true);
        }
    }

    private static void SaveDetail(FrameworkElement content, string path)
    {
        var tip = new Border { Child = content, Padding = new Thickness(14), BorderThickness = new Thickness(1) };
        tip.SetResourceReference(Border.BackgroundProperty, "SurfaceBrush");
        tip.SetResourceReference(Border.BorderBrushProperty, "StrokeBrush");
        tip.SetResourceReference(System.Windows.Documents.TextElement.ForegroundProperty, "TextPrimaryBrush");
        tip.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
        tip.Arrange(new Rect(tip.DesiredSize));
        tip.UpdateLayout();
        var bitmap = new RenderTargetBitmap((int)Math.Ceiling(tip.ActualWidth), (int)Math.Ceiling(tip.ActualHeight), 96, 96, PixelFormats.Pbgra32);
        bitmap.Render(tip);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using (var stream = File.Create(path)) encoder.Save(stream);
        Console.WriteLine($"{Path.GetFileName(path)}: {bitmap.PixelWidth}x{bitmap.PixelHeight}");
    }

    /// The apps/agent-windows directory, found by walking up from the binary.
    private static string AgentRoot()
    {
        for (var candidate = AppContext.BaseDirectory; candidate is not null;
             candidate = Path.GetDirectoryName(candidate.TrimEnd(Path.DirectorySeparatorChar)))
            if (Directory.Exists(Path.Combine(candidate, "tools", "render-check")))
                return candidate;
        // Running from somewhere unrecognisable is not a reason to fail a
        // render check; it only means the images land where they used to.
        return Directory.GetCurrentDirectory();
    }

    private static string NameOf(UIElement element) => UIElementAutomationPeer.CreatePeerForElement(element)?.GetName() ?? "";

    /// What a screen reader is told about a page that has been laid out: no
    /// row reads out as the name of a class, and nothing the keyboard reaches
    /// is without a name. Scroll areas and the bars inside them are left out.
    /// <param name="expected">What the name of some part must start with.</param>
    private static void VerifyPartsAreNamed(FrameworkElement page, params string[] expected)
    {
        var names = new List<string>();
        var faults = new SortedSet<string>(StringComparer.Ordinal);
        void Walk(AutomationPeer peer)
        {
            var (name, type) = (peer.GetName(), peer.GetAutomationControlType());
            names.Add(name);
            // Asked of the element: drawn off the screen, a peer says that the
            // keyboard reaches nothing.
            if (name.StartsWith("EgressView.Agent.", StringComparison.Ordinal)) faults.Add($"{type} reads out as {name}");
            else if (string.IsNullOrWhiteSpace(name) && (type == AutomationControlType.DataItem
                || peer is UIElementAutomationPeer { Owner: { Focusable: true, Visibility: Visibility.Visible } } && type is not (AutomationControlType.Pane or AutomationControlType.Tab))) faults.Add($"{type} {peer.GetClassName()} has no name");
            foreach (var child in peer.GetChildren() ?? []) Walk(child);
        }
        Walk(UIElementAutomationPeer.CreatePeerForElement(page) ?? new FrameworkElementAutomationPeer(page));
        foreach (var start in expected.Where(start => !names.Any(name => name.StartsWith(start, StringComparison.Ordinal)))) faults.Add($"nothing reads out as \"{start}\"");
        Console.WriteLine($"names: {names.Count} parts");
        if (faults.Count > 0) throw new InvalidOperationException($"A screen reader cannot tell what these are: {string.Join("; ", faults)}");
    }

    /// Every field and choice of a window has a name, shown or not: some are
    /// there only for one provider or one answer, which no picture is taken of.
    private static void VerifyFieldsAreNamed(Window window, int least)
    {
        var (read, faults) = (0, new List<string>());
        void Walk(DependencyObject node)
        {
            if (node is System.Windows.Controls.Primitives.TextBoxBase or System.Windows.Controls.PasswordBox or System.Windows.Controls.ComboBox)
            {
                var field = (Control)node;
                read++;
                if (string.IsNullOrWhiteSpace(NameOf(field))) faults.Add($"{field.GetType().Name} {field.Name}");
                // Typing goes to the box inside.
                if (field is System.Windows.Controls.ComboBox { IsEditable: true })
                {
                    field.ApplyTemplate();
                    if (field.Template.FindName("PART_EditableTextBox", field) is not System.Windows.Controls.TextBox inside || NameOf(inside) != NameOf(field)) faults.Add($"the box inside {field.Name}");
                }
            }
            foreach (var child in LogicalTreeHelper.GetChildren(node).OfType<DependencyObject>()) Walk(child);
        }
        Walk(window);
        Console.WriteLine($"fields: {read} of {window.GetType().Name}");
        if (read < least) throw new InvalidOperationException($"Only {read} fields of {window.GetType().Name} were read; {least} expected.");
        if (faults.Count > 0) throw new InvalidOperationException($"A screen reader has no name for: {string.Join("; ", faults)}");
    }

    /// Buttons that show the same word are told apart by what is read out.
    private static void VerifyNoTwoButtonsAlike(FrameworkElement page, string word, int count)
    {
        var names = Descendants<System.Windows.Controls.Primitives.ButtonBase>(page).Where(button => button.IsVisible || button.Visibility == Visibility.Visible)
            .Select(NameOf).Where(name => name.StartsWith(word, StringComparison.Ordinal)).ToArray();
        if (names.Length < count || names.Distinct().Count() != names.Length)
            throw new InvalidOperationException($"{names.Length} buttons read out as \"{word}\", {names.Distinct().Count()} of them different; {count} expected.");
    }

    private static void VerifyAutomationPeer(FrameworkElement element, string name)
    {
        AutomationProperties.SetName(element, name);
        var peer = UIElementAutomationPeer.CreatePeerForElement(element)
            ?? throw new InvalidOperationException($"No automation peer: {element.GetType().Name}");
        if (peer.GetName() != name)
            throw new InvalidOperationException($"Automation name mismatch: {element.GetType().Name}");
    }

    /// Whether anything was painted outside the control's own bounds, in
    /// pixels. Reading it off a picture is guesswork; counting it is not.
    private static IReadOnlyList<(int Width, int Height)> ChartSizes()
    {
        // The lower bound comes from the window's actual MinWidth and the
        // two equally sized bottom cards (outer margin, gap and card padding).
        // The remaining cases exercise larger windows and compressed heights.
        var minimumCardWidth = (MainWindow.MinimumWindowWidth - 64 - 14) / 2 - 48;
        var minimum = (int)Math.Floor(minimumCardWidth);
        return [(minimum, 170), (minimum - 30, 150), (minimum - 90, 120), (minimum + 240, 200)];
    }

    private static void Report(RenderTargetBitmap bitmap, int width, int height, int bleed, string name)
    {
        var stride = bitmap.PixelWidth * 4;
        var pixels = new byte[stride * bitmap.PixelHeight];
        bitmap.CopyPixels(pixels, stride, 0);
        bool Painted(int x, int y)
        {
            var i = y * stride + x * 4;
            // The host's own ground, and the red frame drawn on top of it.
            var isGround = pixels[i] == 0x14 && pixels[i + 1] == 0x10 && pixels[i + 2] == 0x10;
            var isFrame = pixels[i + 2] > 0xC0 && pixels[i + 1] < 0x40 && pixels[i] < 0x40;
            return !isGround && !isFrame;
        }
        int above = 0, below = 0, left = 0, right = 0;
        for (var y = 0; y < bitmap.PixelHeight; y++)
            for (var x = 0; x < bitmap.PixelWidth; x++)
            {
                if (!Painted(x, y)) continue;
                if (y < bleed) above = Math.Max(above, bleed - y);
                if (y >= bleed + height) below = Math.Max(below, y - (bleed + height) + 1);
                if (x < bleed) left = Math.Max(left, bleed - x);
                if (x >= bleed + width) right = Math.Max(right, x - (bleed + width) + 1);
            }
        Console.WriteLine($"{name}: {width}x{height} overflow above={above} below={below} left={left} right={right}");
        if (above != 0 || below != 0 || left != 0 || right != 0)
            throw new InvalidOperationException($"{name} painted outside its {width}x{height} bounds");
    }

    /// P3-104: the timeline's axis labels never run into each other.
    ///
    /// The overflow check only asks whether a label leaves the card, and a
    /// label that lands on its neighbour stays inside it. So the label band
    /// -- the strip left of the plot, where nothing but those labels is drawn
    /// -- is read row by row, the inked rows are joined into blocks, and every
    /// block must be one label tall with clear space above and below. Heights
    /// are swept a pixel at a time from where one label fits to well past
    /// where three do, in both cultures the window is shown in. The drawing
    /// from before the fix, three labels at every height, must fail the same
    /// check, or the check is not looking at anything.
    private static void VerifyTimelineAxisLabelsApart(IReadOnlyList<AppTimelineAggregate> timeline, DateTimeOffset start)
    {
        const int width = 420;
        var original = System.Globalization.CultureInfo.CurrentCulture;
        try
        {
            var faults = new List<string>();
            foreach (var culture in new[] { "ja-JP", "en-US" })
            {
                System.Globalization.CultureInfo.CurrentCulture = new System.Globalization.CultureInfo(culture);
                var oneLabel = Blocks(timeline, start, width, 400).Max(block => block.Height);
                for (var height = 46; height <= 260; height++)
                {
                    var blocks = Blocks(timeline, start, width, height);
                    if (blocks.Count == 0) { faults.Add($"{culture} {width}x{height}: no axis label at all"); continue; }
                    for (var index = 0; index < blocks.Count; index++)
                    {
                        if (blocks[index].Height > oneLabel + 1)
                            faults.Add($"{culture} {width}x{height}: labels merged into one {blocks[index].Height}px block (one label is {oneLabel}px)");
                        if (index > 0 && blocks[index].Top - (blocks[index - 1].Top + blocks[index - 1].Height) < 2)
                            faults.Add($"{culture} {width}x{height}: labels {blocks[index].Top - (blocks[index - 1].Top + blocks[index - 1].Height)}px apart");
                    }
                }
            }
            if (faults.Count > 0)
                throw new InvalidOperationException($"Timeline axis labels collide (P3-104): {string.Join("; ", faults.Take(5))}");

            System.Globalization.CultureInfo.CurrentCulture = new System.Globalization.CultureInfo("ja-JP");
            var single = Blocks(timeline, start, width, 400).Max(block => block.Height);
            TrafficTimelineControl.LabelEveryTickForTesting = true;
            var caught = Enumerable.Range(46, 215).Where(height =>
            {
                var blocks = Blocks(timeline, start, width, height);
                return blocks.Any(block => block.Height > single + 1)
                    || blocks.Zip(blocks.Skip(1)).Any(pair => pair.Second.Top - (pair.First.Top + pair.First.Height) < 2);
            }).ToList();
            if (caught.Count == 0)
                throw new InvalidOperationException("The axis-label check passed three labels at every height, the drawing P3-104 fixed, so it would not catch it again.");
            Console.WriteLine($"timeline-axis-labels: apart at every height 46-260 in ja-JP and en-US; three labels at every height collide at {caught.Count} heights ({caught.Min()}-{caught.Max()}px)");
        }
        finally
        {
            TrafficTimelineControl.LabelEveryTickForTesting = false;
            System.Globalization.CultureInfo.CurrentCulture = original;
        }

        static List<(int Top, int Height)> Blocks(IReadOnlyList<AppTimelineAggregate> items, DateTimeOffset from, int w, int h)
        {
            var chart = new TrafficTimelineControl();
            chart.SetItems(items, true, from, from.AddHours(6), [], gaps: []);
            var pixels = RenderPixels(chart, w, h);
            // Left of the plot, which begins at the smaller of 58px and a
            // quarter of the width; the labels end seven pixels before it.
            var band = (int)Math.Min(58, w * 0.24) - 3;
            var blocks = new List<(int Top, int Height)>();
            int? top = null;
            for (var y = 0; y <= h; y++)
            {
                var inked = y < h && Enumerable.Range(0, band).Any(x => pixels[(y * w + x) * 4 + 3] > 40);
                if (inked && top is null) top = y;
                if (!inked && top is { } t) { blocks.Add((t, y - t)); top = null; }
            }
            return blocks;
        }
    }

    /// Renders a control to raw pixels, with no host, frame or bleed.
    ///
    /// Save's image is deliberately framed and padded so overflow shows up.
    /// Comparing two renders needs the opposite: only what the control drew.
    private static byte[] RenderPixels(FrameworkElement element, int width, int height)
    {
        element.Width = width;
        element.Height = height;
        element.Measure(new Size(width, height));
        element.Arrange(new Rect(0, 0, width, height));
        element.UpdateLayout();
        var bitmap = new RenderTargetBitmap(width, height, 96, 96, PixelFormats.Pbgra32);
        bitmap.Render(element);
        var pixels = new byte[width * 4 * height];
        bitmap.CopyPixels(pixels, width * 4, 0);
        return pixels;
    }

    /// P3-136: a click anywhere across a drop-down must open it.
    ///
    /// The defect this guards against passed the build, the tests and every
    /// picture here: the control was drawn right, and the middle of it was
    /// dead. Only the toggle opens the list, so each of five points across the
    /// width is hit-tested and must land inside the toggle. The template that
    /// shipped with the defect is checked as well, and must fail: an earlier
    /// attempt at this test passed with the broken template too, and a gate
    /// that cannot fail is worse than none.
    private static void VerifyDropDownsOpenAcrossTheirWidth()
    {
        var dead = DeadPointsAcrossWidth(new System.Windows.Controls.ComboBox());
        if (dead.Count > 0)
            throw new InvalidOperationException(
                $"A drop-down does not open when pressed at {string.Join(", ", dead)} of its width (P3-136).");
        var broken = (ControlTemplate)System.Windows.Markup.XamlReader.Parse(BrokenComboTemplate);
        var brokenDead = DeadPointsAcrossWidth(new System.Windows.Controls.ComboBox { Template = broken });
        if (brokenDead.Count == 0)
            throw new InvalidOperationException(
                "The drop-down check passed the template that shipped with P3-136, so it would not catch it again.");
        Console.WriteLine($"drop-downs: open at 5 of 5 points; the pre-#529 template does not at {string.Join(", ", brokenDead)}");
    }

    /// Segmented switches and chart legends read whole in Japanese and English.
    ///
    /// The switches had fixed widths sized to the Japanese words, so English
    /// showed "Connection:", "Data volum" and "Norm"; the legends under the
    /// timeline sat in a horizontal stack, which never gives text a width to
    /// wrap at, and ran off the card. A switch is laid out with all the room it
    /// wants, and each segment must then hold its label; a legend is laid out
    /// at 300 wide, and its text must stay inside that.
    /// The title is whole beside the badges at the smallest window, in every
    /// state and language, and the decoy badge follows a change of language.
    private static void VerifyHeaderFits(Application application, string output)
    {
        var originalCulture = System.Globalization.CultureInfo.CurrentCulture;
        void Use(string language)
        {
            var strings = application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
            application.Resources.MergedDictionaries.Remove(strings);
            application.Resources.MergedDictionaries.Add(new ResourceDictionary
            { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") });
        }
        foreach (var language in new[] { "en", "ja" })
        {
            Use(language);
            // The date's format is Windows', not the app's language, and the
            // American one is the longer.
            foreach (var culture in new[] { "ja-JP", "en-US" })
            foreach (var width in new[] { (int)MainWindow.MinimumWindowWidth - 16, 1184, (int)MainWindow.HeaderWidthForLastConfirmed, 1400 })
            foreach (var state in new[] { DecoyWatch.Watching, DecoyWatch.SwitchedOff, DecoyWatch.MonitoringOff, DecoyWatch.NotRunning, "unavailable", "unseen", "unseen-unavailable" })
            {
                System.Globalization.CultureInfo.CurrentCulture = new System.Globalization.CultureInfo(culture);
                var window = new MainWindow();
                // Two digits, the widest the badge gets: the service keeps 20.
                DecoyAttempt[] tried = [.. Enumerable.Range(1, 20).Select(index => new DecoyAttempt(
                    new DateTimeOffset(2026, 12, 20, 12, index, 0, TimeSpan.Zero), $"192.0.2.{index}", [3389]))];
                if (state.StartsWith("unseen", StringComparison.Ordinal)) window.SetDecoyWatch(new(DecoyWatch.Watching, tried, tried));
                if (state.EndsWith("unavailable", StringComparison.Ordinal)) window.ApplyMonitoringUnavailableFromTray(new DateTimeOffset(2026, 12, 20, 22, 45, 0, TimeSpan.Zero));
                else if (state == "unseen") window.ApplyMonitoringStatusFromTray(true, true, true, null, null);
                else
                {
                    window.ApplyMonitoringStatusFromTray(state != DecoyWatch.MonitoringOff, state != DecoyWatch.NotRunning, true, null, null);
                    window.SetDecoyWatch(new(state, [], []));
                }
                var header = (Border)window.FindName("HeaderBar")!;
                ((Grid)window.Content).Children.Remove(header);
                header.SetValue(System.Windows.Documents.TextElement.ForegroundProperty, application.Resources["TextPrimaryBrush"]);
                header.SetValue(System.Windows.Documents.TextElement.FontFamilyProperty, new System.Windows.Media.FontFamily("Segoe UI Variable Text"));
                header.SetValue(System.Windows.Documents.TextElement.FontSizeProperty, 14.0);
                Save(header, width, 84, Path.Combine(output, $"header-{state}-{language}-{culture}-{width}.png"));
                var title = (StackPanel)((Grid)header.Child).Children[1];
                foreach (var line in title.Children.OfType<TextBlock>())
                {
                    var whole = new TextBlock { Text = line.Text, FontSize = line.FontSize, FontFamily = line.FontFamily, FontWeight = line.FontWeight };
                    whole.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                    if (whole.DesiredSize.Width > title.ActualWidth)
                        throw new InvalidOperationException($"The header cuts \"{line.Text}\" short ({state}, {language}, {width}).");
                }
                var time = (TextBlock)window.FindName("MonitoringLastConfirmed")!;
                if ((time.Visibility == Visibility.Visible) != (state.EndsWith("unavailable", StringComparison.Ordinal) && width >= MainWindow.HeaderWidthForLastConfirmed))
                    throw new InvalidOperationException($"The last confirmed time is shown or hidden wrongly ({state}, {language}, {width}).");
            }
        }
        System.Globalization.CultureInfo.CurrentCulture = originalCulture;
        var relabelled = new MainWindow();
        relabelled.SetDecoyWatch(new(DecoyWatch.Watching, [], []));
        var badge = (FrameworkElement)relabelled.FindName("DecoyBadge")!;
        var (name, tip) = (System.Windows.Automation.AutomationProperties.GetName(badge), badge.ToolTip);
        relabelled.SetDecoyWatch(new(DecoyWatch.Watching, [], []));
        if (!ReferenceEquals(tip, badge.ToolTip)) throw new InvalidOperationException("The decoy tooltip is replaced with nothing changed, which closes it.");
        Use("en");
        relabelled.ApplyAccessibilityLabels();
        if (name == System.Windows.Automation.AutomationProperties.GetName(badge) || ReferenceEquals(tip, badge.ToolTip))
            throw new InvalidOperationException("The decoy badge stays in the previous language.");
        DecoyAttempt[] one = [new(new DateTimeOffset(2026, 12, 20, 12, 0, 0, TimeSpan.Zero), "192.0.2.93", [3389])];
        var text = (TextBlock)relabelled.FindName("DecoyText")!;
        relabelled.SetDecoyWatch(new(DecoyWatch.Watching, one, one));
        var (waiting, open) = (text.Text, badge.ToolTip);
        relabelled.SetDecoyWatch(new(DecoyWatch.Watching, one, []));
        if (waiting == text.Text || !ReferenceEquals(open, badge.ToolTip))
            throw new InvalidOperationException("Reading the decoy tooltip has to clear the badge and leave the tooltip open.");
        // The card on the Insights tab says what the badge knows: who tried,
        // and that nobody has looked yet only while that is so.
        string InsightWords() => string.Join("\n", Words((DependencyObject)((Border)relabelled.FindName("DecoyInsight")!).Child!));
        static IEnumerable<string> Words(DependencyObject root) => (root is TextBlock block ? new[] { block.Text } : Array.Empty<string>())
            .Concat(LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>().SelectMany(Words));
        var hint = string.Format(LocalizationManager.Text("DecoyNewFormat"), 1);
        if (!InsightWords().Contains("192.0.2.93") || InsightWords().Contains(hint))
            throw new InvalidOperationException("The honeypot card on the Insights tab does not match the badge after a look.");
        relabelled.SetDecoyWatch(new(DecoyWatch.Watching, one, one));
        if (!InsightWords().Contains(hint)) throw new InvalidOperationException("The honeypot card does not say that an attempt waits to be looked at.");
        relabelled.SetDecoyWatch(new(DecoyWatch.Watching, one, []));
        // The box in Settings follows the service's last answer, not the badge.
        var decoySwitch = (System.Windows.Controls.CheckBox)relabelled.FindName("DecoyWatchEnabled")!;
        void ExpectSwitch(bool on, string when)
        {
            relabelled.ShowDecoyWatchSwitch();
            if (decoySwitch.IsChecked != on) throw new InvalidOperationException($"The honeypot switch shows the wrong choice {when}.");
        }
        relabelled.ReceiveDecoyWatch(new(DecoyWatch.SwitchedOff, one, []));
        ExpectSwitch(false, "after the service said it is off");
        relabelled.ReceiveDecoyWatch(new(null, [], []));
        ExpectSwitch(false, "while the service does not answer");
        relabelled.ReceiveDecoyWatch(new(DecoyWatch.Watching, one, []));
        relabelled.DecoyWatchSwitched(false);
        ExpectSwitch(false, "after a click and before the next status");
        relabelled.ApplyAccessibilityLabels();
        ExpectSwitch(false, "after the badge was drawn again from the earlier status");
        relabelled.ReceiveDecoyWatch(new(DecoyWatch.Watching, one, []));
        ExpectSwitch(true, "after the service said it is on");
        foreach (var state in new[] { DecoyWatch.Watching, DecoyWatch.NotRunning, DecoyWatch.SwitchedOff })
        {
            Use("ja");
            relabelled.SetDecoyWatch(new(state, one, state == DecoyWatch.Watching ? one : []));
            relabelled.ApplyAccessibilityLabels();
            var japanese = text.Text;
            Use("en");
            relabelled.ApplyAccessibilityLabels();
            if (japanese == text.Text) throw new InvalidOperationException($"The decoy badge's words stay in the previous language ({state}).");
        }
        var markedIcons = new Dictionary<string, string>();
        foreach (var name16 in new[] { "tray-monitoring", "tray-attention", "tray-stopped", "tray-unavailable" })
        {
            using var source = Application.GetResourceStream(new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Assets/{name16}.ico"))!.Stream;
            using var plain = new System.Drawing.Icon(source, 16, 16);
            // Through an icon handle as the marked one is, which alone changes
            // the color of the half-transparent pixels at the rim.
            using var drawn = plain.ToBitmap();
            using var before = System.Drawing.Icon.FromHandle(drawn.GetHicon()).ToBitmap();
            using var marked = App.MarkedIcon(plain).ToBitmap();
            marked.Save(Path.Combine(output, $"{name16}-attempt.png"));
            if (marked.GetPixel(12, 12).B > 0x60 || marked.GetPixel(12, 12).R < 0xC0) throw new InvalidOperationException("The tray icon has no yellow mark.");
            // The state is told by the upper half, which the mark leaves as it is.
            var upper = "";
            for (var y = 0; y < 8; y++)
            for (var x = 0; x < 16; x++)
            {
                if (marked.GetPixel(x, y) != before.GetPixel(x, y)) throw new InvalidOperationException($"The yellow mark covers the state in {name16}.");
                upper += marked.GetPixel(x, y).ToArgb().ToString("x8", System.Globalization.CultureInfo.InvariantCulture);
            }
            if (!markedIcons.TryAdd(upper, name16)) throw new InvalidOperationException($"{name16} looks like {markedIcons[upper]} with the yellow mark.");
        }
        Use("ja");
    }

    /// Text measured at one scale and shown at another has to look like text
    /// that was only ever at the second. Otherwise the last character of a
    /// wrapped line goes missing.
    private static void VerifyTextSurvivesAScaleChange(Application application)
    {
        var words = (string)application.Resources["UpdatePrivacy"];
        foreach (var scale in new[] { 1.25, 1.5 })
        for (var width = 640; width <= 760; width += 8)
        {
            byte[] Drawn(bool changed)
            {
                var text = new TextBlock { Text = words, TextWrapping = TextWrapping.Wrap, FontSize = 13, FontFamily = new System.Windows.Media.FontFamily("Segoe UI Variable Text"), Foreground = Brushes.Black };
                TextOptions.SetTextFormattingMode(text, TextFormattingMode.Display);
                var box = new Border { Width = width, Child = text };
                void Lay()
                {
                    box.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                    box.Arrange(new Rect(box.DesiredSize));
                    box.UpdateLayout();
                }
                if (changed) { VisualTreeHelper.SetRootDpi(box, new DpiScale(1, 1)); Lay(); }
                VisualTreeHelper.SetRootDpi(box, new DpiScale(scale, scale));
                if (changed) ScaledText.MeasureAgain(box);
                Lay();
                var bitmap = new RenderTargetBitmap((int)(800 * scale), (int)(80 * scale), 96 * scale, 96 * scale, PixelFormats.Pbgra32);
                bitmap.Render(box);
                var pixels = new byte[bitmap.PixelWidth * bitmap.PixelHeight * 4];
                bitmap.CopyPixels(pixels, bitmap.PixelWidth * 4, 0);
                return pixels;
            }
            if (!Drawn(changed: true).AsSpan().SequenceEqual(Drawn(changed: false)))
                throw new InvalidOperationException($"Text {width} wide is not drawn anew when the scale becomes {scale:P0}.");
        }
    }

    /// Switching the language in Settings left the log's headings in the old
    /// one until the window was opened again: a DataGrid column is not in the
    /// element tree, so a string Header="{DynamicResource ...}" is looked up
    /// once. A TextBlock header follows the switch, as "Ended" always did.
    private static void VerifyGridHeadingsFollowTheLanguage()
    {
        var window = new MainWindow();
        foreach (var name in new[] { "ConnectionGrid", "ThreatGrid" })
            foreach (var column in ((DataGrid)window.FindName(name)!).Columns)
                if (column.Header is string heading)
                    throw new InvalidOperationException($"The {name} heading \"{heading}\" is a string and stays in the old language after a switch.");
    }

    private static void VerifyLabelsNotCutInEitherLanguage(Application application)
    {
        var faults = new List<string>();
        foreach (var language in new[] { "en", "ja" })
        {
            var strings = application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
            application.Resources.MergedDictionaries.Remove(strings);
            application.Resources.MergedDictionaries.Add(new ResourceDictionary
            { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") });
            // The theme's window style (Segoe UI Variable Text at 14), which the
            // app shows with; a window that is never shown here keeps 12.
            var window = new MainWindow();
            window.Style ??= (Style)application.Resources[typeof(Window)];
            // The globe/countries switch is also laid out as it is on a narrow
            // card, where it has the card's width and no more: about 300 at the
            // narrowest. Measured only with all the room it wanted, it passed
            // while "Destination countries" was cut on the device.
            foreach (var (name, room) in new[] { ("MetricChoice", double.PositiveInfinity), ("DestinationChoice", double.PositiveInfinity),
                ("SpinSpeedChoice", double.PositiveInfinity), ("GlobeViewChoice", double.PositiveInfinity), ("GlobeViewChoice", 300d) })
            {
                var choice = (ListBox)window.FindName(name)!;
                if (choice.Parent is System.Windows.Controls.Panel holder) holder.Children.Remove(choice);
                // The window's own font, which the switch inherits in place.
                // Taken out of the window it would fall back to 12, and
                // "Connections" fits at 12 where it does not at the app's size.
                var host = new Grid { HorizontalAlignment = System.Windows.HorizontalAlignment.Left };
                if (!double.IsInfinity(room)) host.Width = room;
                System.Windows.Documents.TextElement.SetFontSize(host, window.FontSize);
                System.Windows.Documents.TextElement.SetFontFamily(host, window.FontFamily);
                host.Children.Add(choice);
                host.Measure(new Size(room, double.PositiveInfinity));
                host.Arrange(new Rect(host.DesiredSize));
                host.UpdateLayout();
                foreach (var item in choice.Items.OfType<ListBoxItem>())
                {
                    // Where the segment wraps its label, each word must fit its
                    // width and the lines its height; elsewhere, the whole label.
                    var wraps = FindVisual<TextBlock>(item)?.TextWrapping == TextWrapping.Wrap;
                    var text = item.Content as string ?? string.Empty;
                    // The segment's border is a pixel each side inside the item.
                    var segment = item.ActualWidth - item.Padding.Left - item.Padding.Right - 2;
                    var lines = item.ActualHeight - item.Padding.Top - item.Padding.Bottom - 2;
                    Size Needs(string value, double width)
                    {
                        var probe = new TextBlock { Text = value, FontSize = item.FontSize, FontWeight = item.FontWeight, FontFamily = item.FontFamily,
                            TextWrapping = double.IsInfinity(width) ? TextWrapping.NoWrap : TextWrapping.Wrap };
                        probe.Measure(new Size(width, double.PositiveInfinity));
                        return probe.DesiredSize;
                    }
                    var widest = wraps ? text.Split(' ').Max(word => Needs(word, double.PositiveInfinity).Width) : Needs(text, double.PositiveInfinity).Width;
                    var tall = wraps ? Needs(text, segment).Height : Needs(text, double.PositiveInfinity).Height;
                    if (widest > segment + 0.5 || tall > lines + 0.5)
                        faults.Add($"{language} {name}{(double.IsInfinity(room) ? "" : $" in {room}")} \"{text}\" needs {widest:F0}x{tall:F0}px, has {segment:F0}x{lines:F0}px");
                }
            }
            foreach (var name in new[] { "ProtocolFilter", "VolumeFilter", "CollectorFilter", "CountryFilter", "LogGrain" })
            {
                var combo = (System.Windows.Controls.ComboBox)window.FindName(name)!;
                var labels = combo.Items.OfType<ComboBoxItem>().Select(item => item.Content as string ?? "").ToArray();
                ((System.Windows.Controls.Panel)combo.Parent).Children.Remove(combo);
                var host = new Grid { HorizontalAlignment = System.Windows.HorizontalAlignment.Left };
                System.Windows.Documents.TextElement.SetFontSize(host, window.FontSize);
                System.Windows.Documents.TextElement.SetFontFamily(host, window.FontFamily);
                foreach (var label in labels)
                {
                    // Plain items, so that choosing one asks the service nothing.
                    var copy = new System.Windows.Controls.ComboBox { MinWidth = combo.MinWidth, MaxWidth = combo.MaxWidth, Width = combo.Width, ItemsSource = new[] { label }, SelectedIndex = 0 };
                    host.Children.Clear();
                    host.Children.Add(copy);
                    host.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                    host.Arrange(new Rect(host.DesiredSize));
                    host.UpdateLayout();
                    var shown = FindVisual<TextBlock>(copy);
                    if (shown is null || shown.Text != label) { faults.Add($"{language} {name} does not show \"{label}\""); continue; }
                    var whole = new TextBlock { Text = label, FontSize = shown.FontSize, FontFamily = shown.FontFamily, FontWeight = shown.FontWeight };
                    whole.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                    var room = LayoutInformation.GetLayoutSlot(shown).Width;
                    if (whole.DesiredSize.Width > room + 0.5) faults.Add($"{language} {name} \"{label}\" needs {whole.DesiredSize.Width:F0}px, has {room:F0}px");
                }
            }
            foreach (var (legendName, textSample) in new[] { ("SleepLegend", (string?)null), ("MonitoringGapLegend", "MonitoringGapLegend") })
            {
                var legend = (FrameworkElement)window.FindName(legendName)!;
                var text = ((System.Windows.Controls.Panel)legend).Children.OfType<TextBlock>().Single();
                if (textSample is not null)
                    text.Text = string.Format(System.Globalization.CultureInfo.CurrentCulture, (string)application.Resources[textSample], "9s");
                legend.Visibility = Visibility.Visible;
                if (legend.Parent is System.Windows.Controls.Panel holder) holder.Children.Remove(legend);
                var card = new Grid { Width = 300 };
                System.Windows.Documents.TextElement.SetFontSize(card, window.FontSize);
                System.Windows.Documents.TextElement.SetFontFamily(card, window.FontFamily);
                card.Children.Add(legend);
                card.Measure(new Size(300, double.PositiveInfinity));
                card.Arrange(new Rect(0, 0, 300, card.DesiredSize.Height));
                card.UpdateLayout();
                var right = text.TranslatePoint(new System.Windows.Point(text.ActualWidth, 0), card).X;
                if (right > 300.5)
                    faults.Add($"{language} {legendName} runs to {right:F0}px in a 300px card");
            }
            // The log's State column holds one of two words. At 110 wide
            // "Recently communicated" was cut with no ellipsis in English.
            var state = ((DataGrid)window.FindName("ConnectionGrid")!).Columns
                .First(column => ((column as DataGridTextColumn)?.Binding as System.Windows.Data.Binding)?.Path.Path == "StateText");
            foreach (var key in new[] { "StillActive", "ConnectFailed" })
            {
                var value = (string)application.Resources[key];
                var whole = new TextBlock { Text = value, FontSize = 12.5, FontFamily = window.FontFamily };
                whole.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                // The cell's own margin (2 + 6) and a little room for the grid line.
                if (whole.DesiredSize.Width + 12 > state.MinWidth)
                    faults.Add($"{language} log State \"{value}\" needs {whole.DesiredSize.Width + 12:F0}px, has {state.MinWidth:F0}px");
            }
        }
        if (faults.Count > 0)
            throw new InvalidOperationException($"Labels are cut: {string.Join("; ", faults)}");
        Console.WriteLine("labels: switches, timeline legends and the log's State values whole in en and ja");
    }

    private static T? FindVisual<T>(DependencyObject root) where T : DependencyObject
    {
        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(root); i++)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            if (child is T found) return found;
            if (FindVisual<T>(child) is { } deeper) return deeper;
        }
        return null;
    }

    /// The network dashboard starts right under its controls and fills the
    /// height it is shown in, after the window grows as well as at first.
    ///
    /// Seen after the PC woke from sleep: the cards hung in the middle of a
    /// taller window, some 145 pixels below the controls, until another tab
    /// was opened. A real window is shown off screen, grown from 900 to 1300
    /// high, and the cards must stay at the top and take the new height.
    private static void VerifyDashboardFollowsWindowHeight()
    {
        var window = new MainWindow { WindowStartupLocation = WindowStartupLocation.Manual, Left = -20000, Top = -20000, Width = 1440, Height = 900, ShowActivated = false, ShowInTaskbar = false };
        window.Show();
        try
        {
            var faults = new List<string>();
            foreach (var height in new[] { 900, 1300 })
            {
                window.Height = height;
                window.UpdateLayout();
                var dashboard = (ScrollViewer)window.FindName("NetworkDashboard")!;
                var grid = (Grid)window.FindName("DashboardGrid")!;
                var top = grid.TranslatePoint(new System.Windows.Point(0, 0), dashboard).Y;
                var expected = Math.Max(grid.MinHeight, dashboard.ActualHeight);
                if (Math.Abs(top) > 0.5) faults.Add($"at {height}: the cards start {top:F0}px below the controls");
                if (Math.Abs(grid.ActualHeight - expected) > 1) faults.Add($"at {height}: the cards are {grid.ActualHeight:F0}px high in a {dashboard.ActualHeight:F0}px space");
                Console.WriteLine($"dashboard-{height}: top {top:F0}, cards {grid.ActualHeight:F0} of {dashboard.ActualHeight:F0}");
            }
            // A 1920 x 1080 screen at 150% leaves about 690 for the window. All
            // four cards show there without scrolling, down to the last line.
            window.Width = MainWindow.MinimumWindowWidth;
            window.Height = 690;
            window.UpdateLayout();
            var low = (ScrollViewer)window.FindName("NetworkDashboard")!;
            Console.WriteLine($"dashboard-690: cards {low.ExtentHeight:F0} of {low.ViewportHeight:F0}");
            if (low.ScrollableHeight > 0.5) faults.Add($"at 690: {low.ScrollableHeight:F0}px of the cards are out of sight");
            if (((FrameworkElement)window.FindName("CoverageNote")!).Parent is FrameworkElement overview && System.Windows.Controls.Primitives.LayoutInformation.GetLayoutClip(overview) is not null)
                faults.Add("at 690: the foot of the overview is cut off");
            if (faults.Count > 0) throw new InvalidOperationException($"The network dashboard does not follow the window: {string.Join("; ", faults)}");
        }
        finally { window.Close(); }
    }

    /// Who made it and how it is licensed, with links that lead somewhere.
    private static void VerifyAbout(string output, string suffix)
    {
        var window = new AboutWindow(new("0.0.0", "0.0.0+render-check"), new("0.0.0", "0.0.0+render-check"));
        var details = (TextBlock)window.FindName("ProductDetails")!;
        var links = details.Inlines.OfType<System.Windows.Documents.Hyperlink>().Select(link => link.NavigateUri.AbsoluteUri).ToArray();
        if (links.Length != 3 || !links.All(link => link.StartsWith("https://www.egressview.com/", StringComparison.Ordinal) || link.StartsWith("https://github.com/yo1t/egressview", StringComparison.Ordinal)))
            throw new InvalidOperationException($"About must link to the website, the source and the license: {string.Join(", ", links)}");
        if (!string.Concat(details.Inlines.OfType<System.Windows.Documents.Run>().Select(run => run.Text)).Contains(AboutWindow.Copyright, StringComparison.Ordinal))
            throw new InvalidOperationException("About must name the copyright holder.");
        if (!LocalizationManager.Text("AboutProductFormat").Contains('\n'))
            throw new InvalidOperationException("Product, publisher and architecture must each be on a line of their own.");
        if (!LocalizationManager.Text("SettingsImportPreviewFormat").Contains("\n\n{0}", StringComparison.Ordinal))
            throw new InvalidOperationException("The settings to import must start below the question, not run on from it.");
        VerifyImportPreview(output, suffix);
        VerifyFieldsAreNamed(window, 2);
        var page = (FrameworkElement)window.Content;
        window.Content = null;
        page.SetResourceReference(System.Windows.Documents.TextElement.ForegroundProperty, "TextPrimaryBrush");
        Save(page, 712, 630, Path.Combine(output, $"about-{suffix}.png"));
        window.Close();
    }

    /// The settings to import are named as the window names them, in both
    /// languages and for every choice the file may hold.
    private static void VerifyImportPreview(string output, string suffix)
    {
        var merged = System.Windows.Application.Current.Resources.MergedDictionaries;
        var strings = merged.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
        merged.Remove(strings);
        try
        {
            foreach (var language in new[] { "ja", "en" })
            {
                var words = new ResourceDictionary { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") };
                merged.Add(words);
                try
                {
                    var full = new AgentSettingsFile(1, "system", true, true, false, true, true, true, 12, 15, 1440, "connections", "name", "globe", 30, true, "normal");
                    var names = AgentSettingsFile.PresentFields(full);
                    var lines = SettingsImportPreview.Text(full).Split("\r\n");
                    if (lines.Length != names.Count || names.Zip(lines).Any(pair => pair.Second.Contains(pair.First + ":", StringComparison.Ordinal) && pair.First is not "Language"))
                        throw new InvalidOperationException($"Every setting to import needs a name people know: {string.Join(" / ", lines)}");
                    string[] expected = language == "ja"
                        ? ["• 言語: システム既定", "• 通知「新しい脅威の一致」: オン", "• 通知「監視状態」: オフ", "• 期間: 24時間以内", "• 履歴を保持: 30日", "• 地球儀の回転速度: 標準"]
                        : ["• Language: System default", "• Notifications: New threat matches: On", "• Notifications: Monitoring state: Off", "• Period: Last 24 hours", "• Keep history: 30 days", "• Globe rotation speed: Normal"];
                    if (expected.FirstOrDefault(line => !lines.Contains(line)) is { } missing)
                        throw new InvalidOperationException($"Expected \"{missing}\" among the settings to import: {string.Join(" / ", lines)}");
                    AgentSettingsFile Only(string field, object choice) { var one = new AgentSettingsFile(1); typeof(AgentSettingsFile).GetProperty(field)!.SetValue(one, choice); return one; }
                    foreach (var (field, choices) in new (string, object[])[]
                    {
                        ("Language", ["system", "english", "japanese"]), ("NotificationDailyLimit", [0, 5, 12, 25]), ("GlobeFrameRate", [3, 5, 15]),
                        ("PeriodMinutes", [60, 360, 1440, 10080, 43200]), ("Metric", ["connections", "bytes"]), ("DestinationUnit", ["name", "ip"]),
                        ("GlobeView", ["globe", "countries"]), ("GlobeSpinSpeed", ["slow", "normal", "fast"]), ("RetentionDays", [.. ObservationStore.AllowedRetentionDays.Cast<object>()]),
                        ("NotificationsEnabled", [true, false]), ("AutomaticUpdateChecks", [true, false]),
                    })
                    {
                        var said = choices.Select(choice => SettingsImportPreview.Text(Only(field, choice))).ToArray();
                        if (said.Distinct().Count() != choices.Length || said.Any(line => line.Contains("True", StringComparison.Ordinal) || line.Contains("False", StringComparison.Ordinal) || line.EndsWith(": ", StringComparison.Ordinal)))
                            throw new InvalidOperationException($"Every choice of {field} needs words of its own: {string.Join(" / ", said)}");
                    }
                    SaveDetail(new TextBlock { Text = string.Format(System.Globalization.CultureInfo.CurrentCulture, LocalizationManager.Text("SettingsImportPreviewFormat"), SettingsImportPreview.Text(full)), TextWrapping = TextWrapping.Wrap, Width = 420 },
                        Path.Combine(output, $"import-preview-{language}-{suffix}.png"));
                }
                finally { merged.Remove(words); }
            }
        }
        finally { merged.Add(strings); }
    }

    /// The same list while mutes are kept the same on the Hub (C2-S), with one
    /// of each kind of row. Works on a copy, with a Hub's answer made up here.
    private static void VerifySharedMutes(NotificationMutes from, string directory, OutboundPair anomaly, DateTimeOffset now, string output, string suffix)
    {
        void Must(bool condition, string message) { if (!condition) throw new InvalidOperationException(message); }
        string Said(DependencyObject root) => string.Join("\n", Descendants<TextBlock>(root).Select(text => text.Text));
        T Shown<T>(T element) where T : FrameworkElement { element.Measure(new Size(720, 4000)); element.Arrange(new Rect(element.DesiredSize)); element.UpdateLayout(); return element; }
        var copy = Path.Combine(directory, "shared");
        Directory.CreateDirectory(copy);
        File.Copy(Path.Combine(directory, NotificationMutes.FileName), Path.Combine(copy, NotificationMutes.FileName));
        var mutes = new NotificationMutes(copy);
        var sync = new NotificationMuteSync(mutes, copy);
        mutes.Sharing = sync;
        var match = new NotificationMuteSubject(NotificationMuteSubject.Threat, "sync.exe", "files.example.com");
        var other = new NotificationMuteSubject(NotificationMuteSubject.Threat, "chat.exe", "talk.example.com");
        mutes.Add(match, 7, "", now);
        sync.SetOn(true, now);
        var sent = sync.Changes(now);
        SharedMuteEntry Theirs(NotificationMuteSubject subject, string state, long revision) => new(Guid.NewGuid().ToString("D"), SharedMuteSubject.Of(subject)!, state,
            now.AddMinutes(-5), state == "muted" ? now.AddDays(7) : null, "hub", revision);
        var refused = sent.Single(change => change.Subject.Kind == SharedMuteSubject.DecoyPort);
        SharedMuteEntry[] held = [Theirs(other, "muted", 1), Theirs(match with { Application = "old.exe" }, "muted", 2)];
        sync.TakeIn(new(true, 2, now, held, [.. sent.Select(change => new SharedMuteResult(change.ChangeId, change == refused ? "rejected" : "taken", change == refused ? "full" : null))]), sent, now);
        sync.TakeIn(new(true, 3, now, [held[0], Theirs(match with { Application = "old.exe" }, "removed", 3)]), [], now);
        var window = new MainWindow();
        ((ContentControl)window.FindName("NotificationMuteList")!).Content = NotificationMuteView.List(mutes, () => { });
        ((System.Windows.Controls.CheckBox)window.FindName("MuteSharingEnabled")!).IsChecked = true;
        ((TextBlock)window.FindName("MuteSharingStatus")!).Text = NotificationMuteView.Sharing(new(true, "synced", now, null, 3));
        var section = (StackPanel)window.FindName("NotificationSettingsSection")!;
        section.Visibility = Visibility.Visible;
        ((System.Windows.Controls.Panel)section.Parent).Children.Remove(section);
        section.SetResourceReference(System.Windows.Documents.TextElement.ForegroundProperty, "TextPrimaryBrush");
        foreach (var fold in Descendants<Expander>(section)) fold.IsExpanded = true;
        var page = new Border { Padding = new Thickness(20), Child = section };
        page.SetResourceReference(Border.BackgroundProperty, "AppBackgroundBrush");
        Save(page, 800, 1500, Path.Combine(output, $"mute-shared-{suffix}.png"));
        Must(Descendants<System.Windows.Controls.CheckBox>(page).All(box => Equals(box.Foreground, System.Windows.Application.Current.FindResource("TextPrimaryBrush"))), "The switches must be readable in both themes.");
        var said = Said(page);
        foreach (var key in new[] { "MuteFromHub", "MuteOnlyThisPc", "MuteNotOnHub", "MuteShareHint" })
            Must(said.Contains(LocalizationManager.Text(key)), $"The shared list must show {key}.");
        var control = (StackPanel)NotificationMuteView.Control(match with { Application = "new.exe" }, mutes);
        Shown(control);
        control.Children.OfType<TextBlock>().SelectMany(text => text.Inlines).OfType<System.Windows.Documents.Hyperlink>().Single()
            .RaiseEvent(new RoutedEventArgs(System.Windows.Documents.Hyperlink.ClickEvent));
        Must(Said(Shown(control)).Contains(LocalizationManager.Text("MuteKeepsShared")), "The question must say that the Hub mutes it too.");
        foreach (var state in new[] { "off", "removed", "removing", "failed", "insecure-url" })
            Must(NotificationMuteView.Sharing(new(false, state, null, null, null)).Length > 0, "Every state has words.");
        Must(NotificationMuteView.Sharing(new(false, "failed", now, 503, null)) == LocalizationManager.Text("MuteShareRemoving"), "Turned off but not told must say so.");
    }

    /// Muting from a notice and unmuting from Settings (P3-216 C2-A), on a
    /// file of its own: never the one the installed Agent keeps.
    /// The same question from the Threats tab and the honeypot card, where it
    /// can be asked while the Hub does the telling.
    private static void VerifyMutesOffered(string output, string suffix)
    {
        void Must(bool condition, string message) { if (!condition) throw new InvalidOperationException(message); }
        System.Windows.Documents.Hyperlink[] Links(DependencyObject root) => [.. Descendants<TextBlock>(root).SelectMany(text => text.Inlines).OfType<System.Windows.Documents.Hyperlink>()];
        void Follow(System.Windows.Documents.Hyperlink link) => link.RaiseEvent(new RoutedEventArgs(System.Windows.Documents.Hyperlink.ClickEvent));
        var directory = Path.Combine(Path.GetTempPath(), "egressview-render-offers-" + Guid.NewGuid().ToString("N"));
        try
        {
            var mutes = new NotificationMutes(directory);
            var now = DateTimeOffset.Now;
            ThreatFinding Match(string app, string name, string address, string confidence) => new($"{name} ({address})", address, name, app, 3, 20_480, 0,
                now.AddHours(-2), now, "domain", name, confidence == "high" ? "ThreatFox" : "URLhaus", confidence == "high" ? "botnet C2" : "URLhaus: malware hosted on share.example.net (正規サービス — 要パス確認)", confidence);
            var window = new MainWindow { Mutes = mutes };
            var tab = (TabItem)window.MainTabs.Items[3];
            var page = (ScrollViewer)tab.Content;
            foreach (var (name, shown) in new[] { ("ThreatEmptyNote", false), ("ThreatTableCard", true), ("ThreatDetailCard", true) })
                ((Border)window.FindName(name)!).Visibility = shown ? Visibility.Visible : Visibility.Collapsed;
            foreach (var (name, text) in new[] { ("ThreatChecked", "1,204"), ("ThreatHigh", "1"), ("ThreatLow", "1") }) ((TextBlock)window.FindName(name)!).Text = text;
            var grid = (DataGrid)window.FindName("ThreatGrid")!;
            ThreatRow High() => new(Match("sync.exe", "files.example.com", "192.0.2.10", "high"));
            ThreatRow Low() => new(Match("chat.exe", "share.example.net", "192.0.2.20", "low"));
            grid.ItemsSource = new[] { High(), Low() };
            // Why it is listed, in the language of the screen whichever Hub sent it.
            foreach (var (key, spellings) in new[] { ("ThreatNoteShared", new[] { "正規サービス — 要パス確認", "正規サービス上 — 要パス確認", "legitimate service — check the URL path" }),
                ("ThreatNoteCompromised", ["改ざんされた正規サイト", "compromised legitimate site"]), ("ThreatNoteFileHosting", ["file hosting service"]) })
                foreach (var spelling in spellings)
                {
                    var finding = Match("chat.exe", "share.example.net", "192.0.2.20", "low") with { Tag = $"URLhaus: malware ({spelling})" };
                    var expected = $"URLhaus: malware ({LocalizationManager.Text(key)})";
                    Must(new ThreatRow(finding).Reason == expected && Descendants<TextBlock>(AnomalyDetailView.Explanation(
                        new(now, "Threat", "EgressView Agent", "-", true, Threats: [finding]))!).Any(text => text.Text == expected), $"The note must be shown as {expected}.");
                }
            var offer = (ContentControl)window.FindName("ThreatMute")!;
            tab.Content = null;
            page.SetResourceReference(Control.ForegroundProperty, "TextPrimaryBrush");
            page.SetResourceReference(Control.BackgroundProperty, "AppBackgroundBrush");
            void Snap(string name) { page.UpdateLayout(); (page.Parent as System.Windows.Controls.Panel)?.Children.Remove(page); Save(page, 1100, 760, Path.Combine(output, $"offer-threat-{name}-{suffix}.png")); }
            grid.SelectedIndex = 1;
            Snap("low");
            Must(Links(offer).Length == 0, "A match this PC never tells about must not offer a mute.");
            grid.SelectedIndex = 0;
            Snap("link");
            Follow(Links(offer).Single());
            Snap("question");
            Descendants<System.Windows.Controls.TextBox>(offer).Single().Text = "typed";
            grid.ItemsSource = new[] { High(), Low() };
            grid.SelectedIndex = 0;
            Must(Descendants<System.Windows.Controls.TextBox>(offer).SingleOrDefault()?.Text == "typed", "Reading the table again must keep what was typed.");
            Descendants<System.Windows.Controls.Button>(offer).First().RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Must(mutes.List(DateTimeOffset.Now).Single().Subject is { Kind: "Threat", Application: "sync.exe", Destination: "files.example.com" }, "The mute must be of the selected match.");
            Snap("muted");
            mutes.Remove(mutes.List(DateTimeOffset.Now).Single().Id, DateTimeOffset.Now);
            grid.ItemsSource = new[] { High(), Low() };
            grid.SelectedIndex = 0;
            page.UpdateLayout();
            Must(mutes.For(NotificationMuteSubject.Of(High().Finding)!, DateTimeOffset.Now) is null && Links(offer).Length == 1
                && ((System.Windows.Documents.Run)Links(offer)[0].Inlines.First()).Text.Contains("files.example.com"), "One unmuted elsewhere must be offered again.");

            var status = new DecoyWatchStatus(DecoyWatch.Watching, [new(now.AddMinutes(-4), "192.0.2.93", [3389]), new(now.AddDays(-1), "192.0.2.50", [23, 5985]), new(now.AddDays(-2), "192.0.2.93", [3389])], []);
            var card = new Border { Width = 432, Child = DecoyWatchView.Insight(status, mutes) };
            SaveDetail(card, Path.Combine(output, $"offer-decoy-link-{suffix}.png"));
            Must(Links(card).Length == 2, "Each device must be offered once.");
            Follow(Links(card)[0]);
            card.UpdateLayout();
            ((Border)card.Parent).Child = null;
            SaveDetail(card, Path.Combine(output, $"offer-decoy-question-{suffix}.png"));

            // While the Hub does the telling and mutes are not shared, muting
            // here changes nothing the person sees: say so, and what does.
            string Asked(NotificationMuteSubject subject, string? name = null)
            {
                var frame = new Border { Width = 432, Child = NotificationMuteView.Control(subject, mutes) };
                Follow(Links(frame).Single());
                if (name is null) frame.UpdateLayout(); else SaveDetail(frame, Path.Combine(output, $"offer-hub-{name}-{suffix}.png"));
                return string.Join("\n", Descendants<TextBlock>(frame).Select(text => text.Text));
            }
            var misses = string.Format(System.Globalization.CultureInfo.CurrentCulture, LocalizationManager.Text("MuteMissesHubFormat"), LocalizationManager.Text("MuteShare"));
            var threat = NotificationMuteSubject.Of(High().Finding)!;
            var device = NotificationMuteSubject.Of(status.Attempts[0])!;
            var anomaly = new NotificationMuteSubject(NotificationMuteSubject.OutboundAnomaly, "backup.exe", "store.example.com");
            Must(!Asked(threat).Contains(misses), "With no Hub telling, the question must not speak of one that does.");
            mutes.ToldByHub = subject => subject.Kind != NotificationMuteSubject.OutboundAnomaly;
            Must(Asked(threat, "threat").Contains(misses) && Asked(device, "decoy").Contains(misses), "While the Hub tells, the question must say how to mute it there too.");
            Must(Asked(anomaly).Contains(LocalizationManager.Text("MuteKeeps")), "What this PC tells itself must not be put down to the Hub.");
            mutes.Sharing = new NotificationMuteSync(mutes, directory);
            mutes.Sharing.SetOn(true, now);
            Must(Asked(threat).Contains(LocalizationManager.Text("MuteKeepsShared")), "With sharing on, the question must not ask to turn it on.");
            Must(!Links(DecoyWatchView.Period(status, status.Attempts, false)).Any() && !Links(DecoyWatchView.Detail(status)).Any(), "A tooltip must not offer what cannot be pressed.");
        }
        finally { try { Directory.Delete(directory, true); } catch (IOException) { } }
    }

    private static void VerifyNotificationMutes(string output, string suffix)
    {
        void Must(bool condition, string message) { if (!condition) throw new InvalidOperationException(message); }
        void Press(System.Windows.Controls.Button button) => button.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
        IEnumerable<System.Windows.Documents.Hyperlink> Links(DependencyObject root) => Descendants<TextBlock>(root).SelectMany(text => text.Inlines).OfType<System.Windows.Documents.Hyperlink>();
        void Follow(System.Windows.Documents.Hyperlink link) => link.RaiseEvent(new RoutedEventArgs(System.Windows.Documents.Hyperlink.ClickEvent));
        string Said(DependencyObject root) => string.Join("\n", Descendants<TextBlock>(root).Select(text => text.Text));
        void Snap(FrameworkElement element, string name) { var frame = new Border { Width = 720, Child = element }; SaveDetail(frame, Path.Combine(output, name)); frame.Child = null; }
        T Shown<T>(T element) where T : FrameworkElement { element.Measure(new Size(720, 4000)); element.Arrange(new Rect(element.DesiredSize)); element.UpdateLayout(); return element; }

        var directory = Path.Combine(Path.GetTempPath(), "egressview-render-mutes-" + Guid.NewGuid().ToString("N"));
        try
        {
            var mutes = new NotificationMutes(directory);
            var now = DateTimeOffset.Now;
            ThreatFinding Match(string app, string name) => new(name, "192.0.2.1", name, app, 3, 2048, 0, now, now, "domain", name, "abuse.ch ThreatFox", "botnet C2", "high");
            var threat = new NotificationHistoryEntry(now, "Threat", "EgressView Agent", "-", true, Threats: [Match("sync.exe", "files.example.com"), Match("Unknown", "other.example.com")]);
            var asked = Shown(AnomalyDetailView.Explanation(threat, null, mutes)!);
            Must(!Links(AnomalyDetailView.Explanation(threat)!).Any(), "A tooltip must not offer to mute: nothing in it can be pressed.");
            Must(Links(asked).Count() == 1 && Said(asked).Contains(LocalizationManager.Text("MuteUnknownApplication")), "A match with an unknown application must say it cannot be muted.");
            Follow(Links(asked).Single());
            Shown(asked);
            Must(Descendants<System.Windows.Controls.RadioButton>(asked).Count() == 3 && Descendants<System.Windows.Controls.RadioButton>(asked).Single(option => option.IsChecked == true).Tag is 1, "The question must offer three periods and start at the shortest.");
            Must(Descendants<System.Windows.Controls.RadioButton>(asked).All(option => Equals(option.Foreground, System.Windows.Application.Current.FindResource("TextPrimaryBrush"))), "The periods must be readable in both themes.");
            Must(mutes.List(now).Count == 0, "Opening the question must not mute anything.");
            Snap(asked, $"mute-question-{suffix}.png");
            Descendants<System.Windows.Controls.RadioButton>(asked).Last(option => option.Tag is 7).IsChecked = true;
            Descendants<System.Windows.Controls.TextBox>(asked).Single().Text = "社内の同期サーバー";
            Press(Descendants<System.Windows.Controls.Button>(asked).First());
            var made = mutes.List(DateTimeOffset.Now).Single();
            Must(made.Subject is { Kind: "Threat", Application: "sync.exe", Destination: "files.example.com" } && made.Reason == "社内の同期サーバー"
                && made.ExpiresAt - made.MutedAt == TimeSpan.FromDays(7), "The mute must be what was asked for.");
            Shown(asked);
            Must(!Descendants<System.Windows.Controls.RadioButton>(asked).Any() && Links(asked).Count() == 1, "A muted match must say so and offer to unmute.");
            Snap(asked, $"mute-active-{suffix}.png");
            Follow(Links(asked).Single());
            Must(mutes.List(DateTimeOffset.Now).Single().RemovedAt is not null, "The link must unmute.");

            var pairs = new[] { new OutboundPair("backup.exe", "store.example.com (192.0.2.80)", 450), new OutboundPair("backup.exe", "store.example.com (192.0.2.81)", 450), new OutboundPair("chat.exe", "small.example.com", 5) };
            NotificationHistoryEntry Sent(OutboundAnomalyKind kind) => new(now, "OutboundAnomaly", "EgressView Agent", "-", true, Anomaly: new(kind, now, 1000, 2, 2, new(10, [], [], 2, pairs)));
            Must(Links(NotificationMuteView.For(Sent(OutboundAnomalyKind.LargeTransfer), mutes)!).Count() == 1, "Only what made up a good part of an anomaly is offered.");
            NotificationHistoryEntry Spread(params OutboundPair[] sent) => new(now, "OutboundAnomaly", "EgressView Agent", "-", true,
                Anomaly: new(OutboundAnomalyKind.DistributedTransfer, now, 1000, 30, 74, new(10, [], [], 74, sent)));
            var four = Enumerable.Range(1, 4).Select(index => new OutboundPair("backup.exe", $"store{index}.example.com", 240)).ToArray();
            Must(!Links(NotificationMuteView.For(Spread(four), mutes)!).Any() && Said(AnomalyDetailView.Anomaly(Spread(four).Anomaly!)).Contains(LocalizationManager.Text("AnomalyDistributedTransfer")),
                "One spread over many destinations must say so and not offer a mute.");
            var few = Shown(AnomalyDetailView.Explanation(Spread(new("backup.exe", "store.example.com (192.0.2.80)", 490), new("sync.exe", "files.example.net (198.51.100.7)", 480)), null, mutes)!);
            Must(Links(few).Count() == 2 && Said(few).Contains(LocalizationManager.Text("AnomalyFewLargeTransfers")), "A few large transfers must be called that, each with its own mute.");
            Snap(few, $"mute-few-large-{suffix}.png");
            var tries = new NotificationHistoryEntry(now, "DecoyPort", "EgressView Agent", "-", true, Decoys: [new(now, "192.0.2.50", [23, 3389]), new(now, "192.0.2.50", [23])]);
            var decoy = Shown((StackPanel)NotificationMuteView.For(tries, mutes)!);
            Must(Links(decoy).Count() == 1, "One device is offered once.");
            Follow(Links(decoy).Single());
            Snap(decoy, $"mute-question-decoy-{suffix}.png");
            Must(NotificationMuteView.For(new(now, "HubDelivery", "EgressView Agent", "-", true), mutes) is null, "Trouble with the Hub must not offer a mute.");

            var backup = mutes.Add(NotificationMuteSubject.Of(pairs[0])!, 30, "毎週のバックアップ", now)!;
            mutes.CountHeld(backup, "a", now); mutes.CountHeld(backup, "b", now);
            mutes.Add(NotificationMuteSubject.Of(tries.Decoys![0])!, 1, "", now);
            var changed = 0;
            var list = Shown(NotificationMuteView.List(mutes, () => changed++));
            Must(Descendants<System.Windows.Controls.Button>(list).Count(button => Equals(button.Content, LocalizationManager.Text("MuteRemove"))) == 2, "Each active mute must have its own button.");
            var window = new MainWindow();
            var section = (StackPanel)window.FindName("NotificationSettingsSection")!;
            ((ContentControl)window.FindName("NotificationMuteList")!).Content = NotificationMuteView.List(mutes, () => { });
            section.Visibility = Visibility.Visible;
            ((System.Windows.Controls.Panel)section.Parent).Children.Remove(section);
            section.SetResourceReference(System.Windows.Documents.TextElement.ForegroundProperty, "TextPrimaryBrush");
            var page = new Border { Padding = new Thickness(20), Child = section };
            page.SetResourceReference(Border.BackgroundProperty, "AppBackgroundBrush");
            Save(page, 800, 1000, Path.Combine(output, $"mute-settings-{suffix}.png"));
            VerifySharedMutes(mutes, directory, pairs[0], now, output, suffix);
            Press(Descendants<System.Windows.Controls.Button>(list).First());
            Must(changed == 1 && mutes.List(DateTimeOffset.Now).Count(mute => mute.RemovedAt is null) == 1, "The button must unmute that one and redraw the list.");

            var historyWindow = new MainWindow();
            var tab = (TabItem)historyWindow.MainTabs.Items[4];
            var history = (ScrollViewer)tab.Content;
            ((ItemsControl)historyWindow.FindName("NotificationList")!).ItemsSource = new[]
            {
                new NotificationRow(threat with { Title = LocalizationManager.Text("ThreatNoticeTitle"), Body = string.Format(LocalizationManager.Text("ThreatNoticeFormat"), 2) }, null, mutes) { OpensExpanded = true },
                new NotificationRow(threat with { Title = LocalizationManager.Text("ThreatNoticeTitle"), Body = string.Format(LocalizationManager.Text("MutedThreatFormat"), 1), Delivered = false, Outcome = "suppressed-muted" }, null, mutes),
            };
            tab.Content = null;
            history.SetResourceReference(Control.ForegroundProperty, "TextPrimaryBrush");
            history.SetResourceReference(Control.BackgroundProperty, "AppBackgroundBrush");
            Save(history, 1100, 1000, Path.Combine(output, $"mute-history-{suffix}.png"));
        }
        finally { try { Directory.Delete(directory, true); } catch (IOException) { } }
    }

    private static IEnumerable<T> Descendants<T>(DependencyObject parent) where T : DependencyObject
    {
        for (var index = 0; index < VisualTreeHelper.GetChildrenCount(parent); index++)
        {
            var child = VisualTreeHelper.GetChild(parent, index);
            if (child is T match) yield return match;
            foreach (var below in Descendants<T>(child)) yield return below;
        }
    }

    /// A part of a window as it stands, without taking it out of the window.
    private static void SaveShown(FrameworkElement part, string path)
    {
        var size = new Size(part.ActualWidth, part.ActualHeight);
        var drawing = new DrawingVisual();
        using (var context = drawing.RenderOpen())
        {
            context.DrawRectangle((System.Windows.Media.Brush)part.FindResource("AppBackgroundBrush"), null, new Rect(size));
            context.DrawRectangle(new VisualBrush(part) { Stretch = Stretch.None, AlignmentX = AlignmentX.Left, AlignmentY = AlignmentY.Top }, null, new Rect(size));
        }
        var bitmap = new RenderTargetBitmap((int)Math.Ceiling(size.Width), (int)Math.Ceiling(size.Height), 96, 96, PixelFormats.Pbgra32);
        bitmap.Render(drawing);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using var file = File.Create(path);
        encoder.Save(file);
    }

    /// A filter's answer is counted as one of the whole period, "0" is not
    /// said before it is there, and choosing a country keeps the others.
    private static void VerifyLogFilters()
    {
        var window = new MainWindow();
        var countries = (System.Windows.Controls.ComboBox)window.FindName("CountryFilter")!;
        RecentFlow Row(int port, string? country) => new(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow, "TCP", "192.0.2.1", port, "203.0.113.9", 443, 5, "Browser", 1, 1, ObservationLayer.Logical, null, "etw", null, country);
        void Must(string said, string key, string what)
        {
            if (!said.StartsWith(LocalizationManager.Text(key).Split("{0")[0], StringComparison.Ordinal) || said.Contains("{0")) throw new InvalidOperationException($"The log must say {what}: {said}");
        }
        Must(window.ShowLogRows([Row(1, "JP"), Row(2, "US")], true, ["JP", "LAN", "US"]), "LogCountStatus", "how many are shown");
        countries.SelectedItem = countries.Items.Cast<ComboBoxItem>().Single(item => Equals(item.Tag, "JP"));
        Must(window.ShowLogRows([Row(2, "US")], false, ["JP", "LAN", "US"]), "LogSearching", "that it is still looking");
        Must(window.ShowLogRows([Row(1, "JP")], true, ["JP", "LAN", "US"]), "LogMatches", "how many match");
        Must(window.ShowLogRows(Enumerable.Range(1, 500).Select(port => Row(port, "JP")).ToArray(), true, ["JP", "LAN", "US"]), "LogNewestMatches", "that there may be more");
        var offered = string.Join(' ', countries.Items.Cast<ComboBoxItem>().Select(item => item.Tag));
        if (offered != "all JP US LAN unknown" || !Equals(((ComboBoxItem)countries.SelectedItem).Tag, "JP")) throw new InvalidOperationException($"Choosing a country must keep it and the others: {offered}");
        window.ShowLogRows([], true, []);
        if (!Equals(((ComboBoxItem)countries.SelectedItem).Tag, "JP")) throw new InvalidOperationException("A country nothing has now must stay chosen.");
        Console.WriteLine("log filters: whole period, searching, matches, countries");
    }

    /// Every settings section starts at the same place and is as wide as the
    /// others, its cards stand apart, no option or consent text is cut off, and the list
    /// of sections fits its column.
    ///
    /// The sections are shown and hidden directly rather than selected, because
    /// selecting one is remembered in this user's settings.
    private static void VerifySettingsSectionsLineUp(Application application, string settingsOutput)
    {
        var original = application.Resources.MergedDictionaries.First(dictionary => dictionary.Source?.OriginalString.Contains("Strings.", StringComparison.Ordinal) == true);
        var strings = original;
        var window = new MainWindow { WindowStartupLocation = WindowStartupLocation.Manual, Left = -20000, Top = -20000, Width = 1280, Height = 690, ShowActivated = false, ShowInTaskbar = false };
        window.Show();
        try
        {
            var faults = new List<string>();
            var toggles = new HashSet<string>();
            ((System.Windows.Controls.TabControl)window.FindName("MainTabs")!).SelectedIndex = 5;
            var sections = new[] { "General", "Notification", "Hub", "Enrichment", "Ai", "History", "Diagnostics", "Update", "Uninstall", "About" }
                .Select(name => (Name: name, Panel: (StackPanel)window.FindName(name + "SettingsSection")!)).ToArray();
            var list = (System.Windows.Controls.ListBox)window.FindName("SettingsSectionChoice")!;
            foreach (var language in new[] { "en", "ja" })
            {
                application.Resources.MergedDictionaries.Remove(strings);
                strings = new ResourceDictionary { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") };
                application.Resources.MergedDictionaries.Add(strings);
                window.ApplyAccessibilityLabels();
                VerifyFieldsAreNamed(window, 20);
                foreach (var width in new[] { MainWindow.MinimumWindowWidth, 1440d })
                {
                    window.Width = width;
                    var places = new List<(string Name, double Left, double Width)>();
                    foreach (var shown in sections)
                    {
                        foreach (var section in sections) section.Panel.Visibility = section == shown ? Visibility.Visible : Visibility.Collapsed;
                        window.UpdateLayout();
                        if (shown.Name == "Enrichment")
                            foreach (var (state, view) in new[] { ("off", new ConnectionNamesView(true, false, "off", null, 0)), ("on", new(true, true, "reading", null, 128)), ("failed", new(true, true, "unavailable", "not-in-this-windows", 0)) })
                            {
                                window.ReceiveConnectionNames(view);
                                shown.Panel.SetResourceReference(System.Windows.Documents.TextElement.ForegroundProperty, "TextPrimaryBrush");
                                window.UpdateLayout();
                                if (window.PacketPrivacyNote.Text != LocalizationManager.Text(view.Enabled ? "PacketPrivacyNames" : "PacketPrivacy")) faults.Add($"{language} {state}: the network tab must say what is taken from packets");
                                SaveShown(shown.Panel, Path.Combine(settingsOutput, $"settings-names-{state}-{language}-{width:F0}.png"));
                            }
                        places.Add((shown.Name, shown.Panel.TranslatePoint(new System.Windows.Point(0, 0), window).X, shown.Panel.ActualWidth));
                        foreach (var toggle in Descendants<System.Windows.Controls.Primitives.ToggleButton>(shown.Panel).Where(toggle => toggle.IsVisible && toggle is System.Windows.Controls.CheckBox or System.Windows.Controls.RadioButton))
                            foreach (var text in Descendants<TextBlock>(toggle).Where(text => text.IsVisible && text.Text.Length > 0))
                            {
                                // The words are measured afresh: a cut line reports only the room it was given.
                                var words = new TextBlock { Text = text.Text, FontFamily = text.FontFamily, FontSize = text.FontSize, FontWeight = text.FontWeight, TextWrapping = text.TextWrapping };
                                var room = toggle.ActualWidth - text.TranslatePoint(new System.Windows.Point(0, 0), toggle).X;
                                words.Measure(new Size(text.TextWrapping == TextWrapping.NoWrap ? double.PositiveInfinity : room, double.PositiveInfinity));
                                if (words.DesiredSize.Width > room + 1 || words.DesiredSize.Height > toggle.ActualHeight + 1)
                                    faults.Add($"{language} {width:F0} {shown.Name}: {toggle.Name} is cut, {words.DesiredSize.Width:F0}px of words in {room:F0}px");
                                toggles.Add(toggle.Name);
                            }
                        var cards = shown.Panel.Children.OfType<Border>().Where(card => card.IsVisible).ToArray();
                        foreach (var (above, below) in cards.Zip(cards.Skip(1)))
                        {
                            var gap = below.TranslatePoint(new System.Windows.Point(0, 0), above).Y - above.ActualHeight;
                            if (gap < 8) faults.Add($"{language} {width:F0} {shown.Name}: {gap:F0}px between two cards");
                        }
                    }
                    foreach (var place in places.Where(place => Math.Abs(place.Left - places[0].Left) > 0.5 || Math.Abs(place.Width - places[0].Width) > 0.5))
                        faults.Add($"{language} {width:F0} {place.Name}: at {place.Left:F0}, {place.Width:F0} wide; {places[0].Name} is at {places[0].Left:F0}, {places[0].Width:F0} wide");
                    var viewer = Descendants<ScrollViewer>(list).First();
                    foreach (var item in list.Items.OfType<ListBoxItem>())
                    {
                        item.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                        if (item.DesiredSize.Width > viewer.ViewportWidth + 0.5) faults.Add($"{language} {width:F0}: \"{item.Content}\" needs {item.DesiredSize.Width:F0}px in a {viewer.ViewportWidth:F0}px list");
                        item.InvalidateMeasure();
                    }
                    Console.WriteLine($"settings-{language}-{width:F0}: sections at {places[0].Left:F0}, {places[0].Width:F0} wide");
                }
            }
            Console.WriteLine($"settings-options: {toggles.Count} read");
            if (!toggles.IsSupersetOf(["AiCloudConsent", "HubConsent"])) faults.Add("the consent texts were not checked");
            if (faults.Count > 0) throw new InvalidOperationException($"The settings sections do not line up: {string.Join("; ", faults)}");
        }
        finally
        {
            window.Close();
            application.Resources.MergedDictionaries.Remove(strings);
            application.Resources.MergedDictionaries.Add(original);
        }
    }

    private sealed class AwsAnswers : System.Net.Http.HttpMessageHandler
    {
        public string? Unreachable { get; set; }

        protected override Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (Unreachable == request.RequestUri!.AbsolutePath) throw new System.Net.Http.HttpRequestException("No connection");
            // Role credentials are refused, so nothing goes on to a model.
            var (status, body) = request.RequestUri.AbsolutePath switch
            {
                "/assignment/accounts" => (200, """{"accountList":[{"accountId":"123456789012","accountName":"Sandbox"}]}"""),
                "/assignment/roles" => (200, """{"roleList":[{"roleName":"RenderCheckA"},{"roleName":"RenderCheckB"}]}"""),
                _ => (403, "{}"),
            };
            return Task.FromResult(new System.Net.Http.HttpResponseMessage((System.Net.HttpStatusCode)status) { Content = new System.Net.Http.StringContent(body) });
        }
    }

    private sealed class AwsSignInInMemory(string value) : IAwsSignInStore
    {
        private string? value = value;
        public string? Load() => value;
        public void Save(string text) => value = text;
        public void Delete() => value = null;
    }

    /// Settings > AI analysis says the same about the AWS sign-in as Insights.
    ///
    /// Seen on an installed copy: after signing in again from Insights, Settings
    /// still said that the sign-in had ended, beside a Sign out button, and the
    /// account and role were empty. AWS is not contacted here, and with
    /// loadingSettings on nothing is remembered in this user's settings.
    private static void VerifyAwsSettingsFollowTheSignIn()
    {
        const System.Reflection.BindingFlags Hidden = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance;
        const string Portal = "https://d-1234567890.awsapps.com/start";
        var window = new MainWindow();
        void Set(string name, object value) => typeof(MainWindow).GetField(name, Hidden)!.SetValue(window, value);
        object? Call(string name) { var result = typeof(MainWindow).GetMethod(name, Hidden)!.Invoke(window, null); window.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle); return result; }
        Set("loadingSettings", true);
        var answers = new AwsAnswers();
        var until = DateTimeOffset.UtcNow.AddHours(8);
        var session = new AwsSsoStoredSession(new AwsSsoConfiguration(Portal, "us-east-1"), new AwsSsoRegistration("client", "secret", until), new AwsSsoToken("token", until, null));
        var json = System.Text.Json.JsonSerializer.Serialize(session, new System.Text.Json.JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase });
        Set("awsSessionValue", new AwsSsoSession(new AwsSsoClient(new AwsHttp(answers)), new AwsSignInInMemory(json)));
        ((System.Windows.Controls.ComboBox)window.FindName("AiProviderChoice")!).SelectedIndex = 3;
        var status = (TextBlock)window.FindName("BedrockSignInStatus")!;
        var signIn = (FrameworkElement)window.FindName("BedrockSignInButton")!;
        var signOut = (FrameworkElement)window.FindName("BedrockSignOutButton")!;
        var accounts = (System.Windows.Controls.ComboBox)window.FindName("BedrockAccountChoice")!;
        var roles = (System.Windows.Controls.ComboBox)window.FindName("BedrockRoleChoice")!;
        var faults = new List<string>();
        Call("LoadBedrockSettings");
        void Empty() { Set("loadingBedrock", true); accounts.ItemsSource = null; roles.ItemsSource = null; Set("loadingBedrock", false); }
        Empty();

        // Insights finds that the sign-in has ended.
        Call("MarkBedrockSignInEnded");
        if (status.Text != LocalizationManager.Text("AwsSignInRequired")) faults.Add($"ended, but Settings says \"{status.Text}\"");
        if (signIn.Visibility != Visibility.Visible || signOut.Visibility == Visibility.Visible) faults.Add("ended, but Settings does not offer to sign in");

        var badge = (System.Windows.Controls.Button)window.FindName("AwsSignInBadge")!;
        if (NameOf(badge) != $"{LocalizationManager.Text("AwsSignInEndedShort")} {LocalizationManager.Text("AwsClickToSignIn")}")
            faults.Add($"ended, but the badge is read out as \"{NameOf(badge)}\"");

        // The person signs in again from Insights.
        status.Text = LocalizationManager.Text("AwsSignInRequired");
        Set("bedrockSignInEnded", false);
        if (Call("ResumeBedrockAfterSignInAsync") is not Task { IsCompletedSuccessfully: true }) faults.Add("the sign-in was not taken up");
        if (status.Text != string.Format(System.Globalization.CultureInfo.CurrentCulture, LocalizationManager.Text("BedrockSignedInTo"), Portal)) faults.Add($"signed in again, but Settings says \"{status.Text}\"");
        if (signOut.Visibility != Visibility.Visible) faults.Add("signed in again, but Settings does not offer to sign out");
        if (accounts.SelectedItem is null || roles.Items.Count != 2) faults.Add($"signed in again, but Settings lists {accounts.Items.Count} accounts and {roles.Items.Count} roles");
        // Without a connection the page says so, and the app stays open.
        foreach (var path in new[] { "/assignment/accounts", "/assignment/roles" })
        {
            answers.Unreachable = path;
            Empty();
            if (Call("ResumeBedrockAfterSignInAsync") is not Task { IsCompletedSuccessfully: true }) faults.Add($"no connection for {path} was not handled");
            if (status.Text != LocalizationManager.Text("AwsNotReached")) faults.Add($"no connection for {path}, but Settings says \"{status.Text}\"");
        }
        answers.Unreachable = null;
        Empty();
        Call("ResumeBedrockAfterSignInAsync");
        Console.WriteLine($"aws-settings: {accounts.Items.Count} accounts, {roles.Items.Count} roles, \"{status.Text}\"");
        if (faults.Count > 0) throw new InvalidOperationException($"Settings and Insights disagree about the AWS sign-in: {string.Join("; ", faults)}");
    }

    /// A made-up AWS with three Regions: Virginia offers the model as us.,
    /// Ireland only as global., and Nova has not been enabled in the account.
    private sealed class BedrockRegions : System.Net.Http.HttpMessageHandler
    {
        public List<string> Tests { get; } = [];
        public bool RefuseAll { get; set; }

        protected override Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var uri = request.RequestUri!;
            string Profiles(params string[] geographies) => "{\"inferenceProfileSummaries\":[" + string.Join(',', geographies.Select(item => $"{{\"inferenceProfileId\":\"{item}.anthropic.claude-sonnet-5\"}}")) + "]}";
            var (status, body) = uri.AbsolutePath switch
            {
                "/assignment/accounts" => (200, """{"accountList":[{"accountId":"123456789012","accountName":"Sandbox"}]}"""),
                "/assignment/roles" => (200, """{"roleList":[{"roleName":"RenderCheck"}]}"""),
                "/federation/credentials" => (200, """{"roleCredentials":{"accessKeyId":"ASIAROLE","secretAccessKey":"made-up","sessionToken":"made-up","expiration":4102444800000}}"""),
                "/foundation-models" => (200, """{"modelSummaries":[{"modelId":"amazon.nova-pro-v1:0"}]}"""),
                "/inference-profiles" => (200, uri.Host.Contains("us-east-1") ? Profiles("global", "us") : uri.Host.Contains("eu-west-1") ? Profiles("global") : Profiles("global", "jp")),
                var path when path.EndsWith("/converse", StringComparison.Ordinal) => Converse(uri),
                _ => (404, "{}"),
            };
            return Task.FromResult(new System.Net.Http.HttpResponseMessage((System.Net.HttpStatusCode)status) { Content = new System.Net.Http.StringContent(body) });
        }

        private (int, string) Converse(Uri uri)
        {
            Tests.Add($"{uri.Host.Split('.')[1]} {Uri.UnescapeDataString(uri.AbsolutePath.Split('/')[2])}");
            return RefuseAll || Tests[^1].Contains("nova", StringComparison.Ordinal)
                ? (403, """{"message":"Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe) to enable access to this model. Refer to the Amazon Bedrock documentation for further details."}""")
                : (200, """{"output":{"message":{"role":"assistant","content":[{"text":"OK"}]}},"usage":{"inputTokens":1,"outputTokens":1}}""");
        }
    }

    /// The boxes at the top of Insights change what answers, and test it only
    /// where sending was agreed to. Neither AWS nor this user's settings are
    /// touched: both are stand-ins.
    private static void VerifyAiPickers(string output)
    {
        const System.Reflection.BindingFlags Hidden = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance;
        const string Portal = "https://d-1234567890.awsapps.com/start", Tokyo = "ap-northeast-1", Virginia = "us-east-1", Ireland = "eu-west-1";
        const string Sonnet = "anthropic.claude-sonnet-5";
        var saved = AgentSettings.Substitute = new Dictionary<string, string>
        {
            ["AiProvider"] = "Bedrock", ["AiEnabledBedrock"] = "1", ["AiCloudConsentBedrock"] = "1", ["AiModelBedrock"] = "jp." + Sonnet,
            ["BedrockStartUrl"] = Portal, ["BedrockSsoRegion"] = Tokyo, ["BedrockRegion"] = Tokyo, ["BedrockAccountId"] = "123456789012", ["BedrockRoleName"] = "RenderCheck",
        };
        try
        {
            var window = new MainWindow();
            void Set(string name, object value) => typeof(MainWindow).GetField(name, Hidden)!.SetValue(window, value);
            object? Get(string name) => typeof(MainWindow).GetField(name, Hidden)!.GetValue(window);
            T Find<T>(string name) => (T)window.FindName(name)!;
            void Settle() { do window.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle); while ((bool)Get("switchingAi")!); }
            var aws = new BedrockRegions();
            var until = DateTimeOffset.UtcNow.AddHours(8);
            var session = new AwsSsoStoredSession(new AwsSsoConfiguration(Portal, Tokyo), new AwsSsoRegistration("client", "secret", until), new AwsSsoToken("token", until, null));
            var json = System.Text.Json.JsonSerializer.Serialize(session, new System.Text.Json.JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase });
            Set("awsSessionValue", new AwsSsoSession(new AwsSsoClient(new AwsHttp(aws)), new AwsSignInInMemory(json)));
            Set("bedrockClientValue", new BedrockClient(new AwsHttp(aws)));
            Set("loadingSettings", true);
            Find<System.Windows.Controls.ComboBox>("AiProviderChoice").SelectedIndex = 3;
            typeof(MainWindow).GetMethod("LoadBedrockSettings", Hidden)!.Invoke(window, null);
            Set("loadingSettings", false);
            Settle();

            var provider = Find<System.Windows.Controls.ComboBox>("InsightProviderChoice");
            var region = Find<System.Windows.Controls.ComboBox>("InsightRegionChoice");
            var model = Find<System.Windows.Controls.ComboBox>("InsightModelChoice");
            var badge = Find<TextBlock>("AiProviderStatus");
            var faults = new List<string>();
            void Expect(string when, string wantRegion, string? wantModel, bool enabled, int tests)
            {
                var code = System.Text.RegularExpressions.Regex.Match(region.SelectedItem?.ToString() ?? "", "Code = ([a-z0-9-]+)").Groups[1].Value;
                if (code != wantRegion || model.SelectedItem as string != wantModel || AgentSettings.AiEnabled("Bedrock") != enabled || aws.Tests.Count != tests)
                    faults.Add($"{when}: {code} {model.SelectedItem ?? "no model"}, enabled {AgentSettings.AiEnabled("Bedrock")}, tests [{string.Join(", ", aws.Tests)}], \"{badge.Text}\"");
            }
            void Region(string code) { region.SelectedItem = region.Items.Cast<object>().First(item => item.ToString()!.Contains($"Code = {code},", StringComparison.Ordinal)); Settle(); }
            string Words(string key, params object[] values) => string.Format(System.Globalization.CultureInfo.CurrentCulture, LocalizationManager.Text(key), values);

            var firstUse = window.InsightFirstUseNote;
            void Note(string when, bool shown)
            {
                if ((firstUse.Visibility == Visibility.Visible) != shown || shown && firstUse.Text != LocalizationManager.Text("BedrockJustStarted"))
                    faults.Add($"{when}: the note about a model just started says \"{firstUse.Text}\", {firstUse.Visibility}");
            }
            Expect("opened", Tokyo, "jp." + Sonnet, true, 0);
            Note("a model that has worked before this version", false);
            if (region.Visibility != Visibility.Visible || !region.IsEnabled) faults.Add("the Region cannot be chosen");
            SaveHeader("ready");
            Region(Virginia);
            Expect("to Virginia", Virginia, "us." + Sonnet, true, 1);
            Note("a model that just answered for the first time", true);
            SaveHeader("just-started");
            if (saved["BedrockRegion"] != Virginia || saved["AiModelBedrock"] != "us." + Sonnet) faults.Add("the change was not kept");
            Region(Ireland);
            Expect("to Ireland, which has it only as global.", Ireland, null, false, 1);
            if (badge.Text != Words("AiModelNotInRegion", Ireland)) faults.Add($"Ireland says \"{badge.Text}\"");
            SaveHeader("not-offered");
            Region(Tokyo);
            Expect("back to Tokyo", Tokyo, "jp." + Sonnet, true, 2);
            model.SelectedItem = "amazon.nova-pro-v1:0"; Settle();
            Expect("a model nobody has enabled", Tokyo, "amazon.nova-pro-v1:0", false, 3);
            if (!badge.Text.StartsWith(LocalizationManager.Text("AwsModelNotEnabled").Split('\n')[0], StringComparison.Ordinal)) faults.Add($"not enabled says \"{badge.Text}\"");
            SaveHeader("not-enabled");
            Note("not enabled", false);

            // Without the agreement nothing is sent; Settings asks for it.
            saved["AiCloudConsentBedrock"] = "0";
            model.SelectedItem = "jp." + Sonnet; Settle();
            Expect("without consent", Tokyo, "jp." + Sonnet, false, 3);
            if (badge.Text != LocalizationManager.Text("AiSwitchFinishInSettings")) faults.Add($"without consent says \"{badge.Text}\"");

            // A look at another provider leaves one that works switched on.
            saved["AiCloudConsentBedrock"] = "1";
            model.SelectedItem = "global." + Sonnet; Settle();
            Expect("global. chosen by the person", Tokyo, "global." + Sonnet, true, 4);
            void Refresh() => typeof(MainWindow).GetMethod("RefreshAiSurface", Hidden)!.Invoke(window, null);
            saved["BedrockFirstAnswers"] = System.Text.RegularExpressions.Regex.Replace(saved["BedrockFirstAnswers"], ":[0-9]+", $":{DateTimeOffset.UtcNow.AddMinutes(-15).ToUnixTimeSeconds()}");
            Refresh();
            Note("15 minutes later", false);
            // Refused at the first question, though the test had passed.
            var empty = new PeriodAnalysis(DateTimeOffset.UtcNow.AddHours(-1), DateTimeOffset.UtcNow, 0, 0, 0, 0, 0, 1, null, 0, [], []);
            Set("currentAnalysis", empty); Set("previousAnalysis", empty); Set("activeConversationId", Guid.NewGuid());
            aws.RefuseAll = true;
            var asked = (Task)typeof(MainWindow).GetMethod("AskAiAsync", Hidden)!.Invoke(window, ["?", false])!;
            for (var wait = System.Diagnostics.Stopwatch.StartNew(); !asked.IsCompleted && wait.Elapsed < TimeSpan.FromSeconds(30);) window.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle);
            aws.RefuseAll = false;
            if (!asked.IsCompletedSuccessfully || !Find<TextBlock>("AiStatus").Text.StartsWith(LocalizationManager.Text("AwsModelNotEnabled").Split('\n')[0], StringComparison.Ordinal))
                faults.Add($"a refused question says \"{Find<TextBlock>("AiStatus").Text}\"");
            Expect("refused at a question", Tokyo, "global." + Sonnet, true, 5);
            Note("refused at a question", true);
            saved["AiEnabledAnthropic"] = "1"; saved["AiModelAnthropic"] = AgentAiClient.AnthropicModels[^1];
            provider.SelectedIndex = 2; Settle();
            if (saved["AiProvider"] != "Anthropic" || saved["AiEnabledAnthropic"] != "1" || region.Visibility == Visibility.Visible || model.SelectedItem as string != AgentAiClient.AnthropicModels[^1])
                faults.Add($"Anthropic: provider {saved["AiProvider"]}, enabled {saved["AiEnabledAnthropic"]}, {model.SelectedItem}");
            provider.SelectedIndex = 1; Settle();
            if (saved["AiProvider"] != "Anthropic" || badge.Text != LocalizationManager.Text("AiSwitchFinishInSettings")) faults.Add($"OpenAI, not set up: \"{badge.Text}\"");
            provider.SelectedIndex = 3; Settle();
            Expect("back to Bedrock", Tokyo, "global." + Sonnet, true, 5);
            if (saved["AiProvider"] != "Bedrock") faults.Add("Bedrock was not kept");
            Console.WriteLine($"ai-pickers: {string.Join(", ", aws.Tests)}");
            if (faults.Count > 0) throw new InvalidOperationException($"The boxes at the top of Insights are wrong: {string.Join("; ", faults)}");

            // The tab as it is now, at both sizes.
            void SaveHeader(string name)
            {
                foreach (var (width, height) in new[] { (1400, 420), (960, 420) })
                {
                    var insights = window.InsightsList;
                    var parent = (Grid)insights.Parent;
                    parent.Children.Remove(insights);
                    insights.SetResourceReference(Control.ForegroundProperty, "TextPrimaryBrush");
                    insights.SetResourceReference(Control.BackgroundProperty, "AppBackgroundBrush");
                    Save(insights, width, height, Path.Combine(output, $"ai-pickers-{name}-{width}.png"));
                    ((Grid)insights.Parent).Children.Remove(insights);
                    insights.Width = insights.Height = double.NaN;
                    parent.Children.Insert(0, insights);
                }
            }
        }
        finally { AgentSettings.Substitute = null; }
    }

    /// After an update the agent comes back the way it was: with its window if
    /// that was open, and only in the notification area if it was not. Asks
    /// Windows what it was told, not the code that told it.
    private static void VerifyUpdateBringsTheWindowBack()
    {
        static void Registered(string expected, string when)
        {
            var text = new System.Text.StringBuilder(256);
            var size = (uint)text.Capacity;
            var result = GetApplicationRestartSettings(GetCurrentProcess(), text, ref size, out _);
            if (result != 0 || text.ToString() != expected)
                throw new InvalidOperationException($"After an update Windows would start the agent with '{text}' (0x{result:x}), not '{expected}', {when}.");
        }
        var window = new Window { Width = 1, Height = 1, Left = -30000, Top = -30000, WindowStyle = WindowStyle.None, ShowInTaskbar = false, ShowActivated = false };
        var restart = new WindowsApplicationRestart(window);
        try
        {
            Registered("--tray", "before the window is opened");
            window.Show();
            Registered("--window", "with the window open");
            window.WindowState = WindowState.Minimized;
            Registered("--window", "with the window minimized");
            window.Hide();
            Registered("--tray", "with the window closed to the notification area");
            window.Show();
            restart.Closing();
            window.Hide();
            Registered("--window", "when the installer closed the open window");
            window.Show();
            window.Hide();
            Registered("--tray", "when closing was called off and the user closed the window");
        }
        finally
        {
            window.Close();
            _ = UnregisterApplicationRestart();
        }
    }

    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern int GetApplicationRestartSettings(IntPtr process, System.Text.StringBuilder commandLine, ref uint size, out uint flags);

    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern int UnregisterApplicationRestart();

    /// The notification history draws what changed, a few rows at a time, and
    /// nothing on a visit that finds it as it was. Redrawing a hundred notices
    /// on every visit held the window for more than a second.
    private static void VerifyNotificationHistoryIsNotRedrawn()
    {
        var window = new MainWindow();
        var page = (FrameworkElement)window.Content;
        window.Content = null;
        var list = (ItemsControl)window.FindName("NotificationList")!;
        void Settle()
        {
            page.Measure(new Size(1300, 850));
            page.Arrange(new Rect(0, 0, 1300, 850));
            page.UpdateLayout();
        }
        void Idle() { page.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle); Settle(); }
        static void Must(bool holds, string otherwise) { if (!holds) throw new InvalidOperationException(otherwise); }
        var at = DateTimeOffset.Now;
        NotificationHistoryEntry Entry(int index) => new(at.AddMinutes(-index), index % 2 == 0 ? "OutboundAnomaly" : "HubDelivery", "EgressView Agent", $"{index}", true);
        var history = Enumerable.Range(0, 100).Select(Entry).ToList();
        IReadOnlyList<NotificationMute> mutes = [];
        var rows = new NotificationRows(list, () => window.MainTabs.SelectedIndex == 4, entry => new(entry));
        void Show(NotificationHistoryEntry? open = null) { rows.Show(history, mutes, open); Settle(); }
        NotificationRow[] Drawn() => [.. list.Items.Cast<NotificationRow>()];
        void Complete(string when) => Must(Drawn().Select(row => row.Entry).SequenceEqual(history, ReferenceEqualityComparer.Instance), $"The notification history is not whole and in order {when}.");
        Expander Detail(int index)
        {
            var container = (ContentPresenter)list.ItemContainerGenerator.ContainerFromIndex(index);
            return (Expander)container.ContentTemplate.FindName("NoticeDetail", container);
        }

        window.MainTabs.SelectedIndex = 0;
        Settle();
        Show();
        Must(list.Items.Count == 0, "The notification history was drawn behind another tab.");
        window.MainTabs.SelectedIndex = 4;
        Show();
        Must(list.Items.Count == NotificationRows.AtOnce, $"{list.Items.Count} notices were drawn before the window could answer.");
        // Left before the rest was drawn, and come back to.
        window.MainTabs.SelectedIndex = 0;
        Idle();
        Must(list.Items.Count == NotificationRows.AtOnce, "The notification history went on being drawn behind another tab.");
        window.MainTabs.SelectedIndex = 4;
        Show();
        Idle();
        Complete("when it is drawn in parts");

        var before = Drawn();
        Detail(2).IsExpanded = true;
        Must(Detail(2).Content is not null, "An opened notice has no breakdown.");
        window.MainTabs.SelectedIndex = 0;
        Settle();
        window.MainTabs.SelectedIndex = 4;
        Show();
        Must(Drawn().SequenceEqual(before) && Detail(2).IsExpanded, "The notification history was drawn again although nothing had changed.");

        // A new notice, the newest one counted up, and the oldest gone.
        history[0] = history[0] with { Repeats = 2 };
        history.Insert(0, Entry(-1));
        history.RemoveAt(history.Count - 1);
        Show();
        Complete("after a new notice");
        Must(Drawn().Except(before).Count() == 2, "More than what changed was drawn again.");

        // An open breakdown says whether it is muted, so it is made again.
        before = Drawn();
        mutes = [new("m", new("OutboundAnomaly", "app.exe", "example.com"), "", at, at.AddDays(1))];
        Show();
        Complete("after a mute");
        Must(Drawn().Except(before).Count() == 1 && Drawn()[3].OpensExpanded && Detail(3).IsExpanded, "A mute must redraw the open notice, and leave it open.");

        // Pressing a notice on the desktop opens its breakdown, far down too.
        before = Drawn();
        Show(history[61]);
        Complete("after opening a notice");
        Must(Detail(61).IsExpanded && Drawn().Except(before).Count() == 1, "The notice that was pressed is not open.");
        list.ItemsSource = null;
        rows = new(list, () => true, entry => new(entry));
        Show(history[61]);
        Must(list.Items.Count == 62 && Detail(61).IsExpanded, "The notice that was pressed is not there at once.");
        Idle();
        Complete("after starting with an open notice");

        // What the pointer shows is made when it does.
        var card = Descendants<Border>(list).First(border => border.Name == "NoticeCard");
        var tip = (System.Windows.Controls.ToolTip)card.ToolTip;
        Must(tip.Content is null, "What the pointer shows was made before it was asked for.");
        typeof(MainWindow).GetMethod("NoticeCard_ToolTipOpening", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!.Invoke(window, [card, null]);
        Must(tip.Content is FrameworkElement, "Resting the pointer on a notice shows nothing.");
        Console.WriteLine($"notification history: {list.Items.Count} rows, {NotificationRows.AtOnce} at once");
    }

    /// The connection log stays readable under the chart of the busiest apps:
    /// in a low window the chart folds by itself, and is back in a taller one.
    ///
    /// The window itself is never shown: Windows keeps a shown one within the
    /// screen, and a build machine's screen is lower than 900 px.
    private static void VerifyLogKeepsItsRows()
    {
        var window = new MainWindow();
        var page = (FrameworkElement)window.Content;
        window.Content = null;
        ((System.Windows.Controls.TabControl)window.FindName("MainTabs")!).SelectedIndex = 2;
        var chart = (AppTrafficPanel)window.FindName("AppTraffic")!;
        var table = (DataGrid)window.FindName("ConnectionGrid")!;
        chart.SetCollapsed(false);
        var counts = new AppTrafficCounts(1, 1, 1);
        long[] steps = [0, 1, 0];
        var now = DateTimeOffset.UtcNow;
        chart.Show(new(now, now, now, Enumerable.Range(0, 10).Select(index => new AppTrafficSeries($"app{index}.exe", counts, steps, steps, steps)).ToArray(), counts), true);
        foreach (var (width, height, open) in new[]
        {
            (1440d, 900d, true), (MainWindow.MinimumWindowWidth, 700d, false), (MainWindow.MinimumWindowWidth, AppTrafficPanel.MinimumWindowHeight, true),
        })
        {
            chart.FitWindow(height);
            // What the title bar and the frame take from the window.
            var size = new Size(width - 16, height - 39);
            page.Measure(size);
            page.Arrange(new Rect(size));
            page.UpdateLayout();
            Console.WriteLine($"log-{width}x{height}: chart {chart.ActualHeight:F0}, table {table.ActualHeight:F0}");
            if (chart.Collapsed == open) throw new InvalidOperationException($"The app traffic chart is {(open ? "folded" : "open")} at {width}x{height}.");
            if (chart.ActualHeight < (open ? 150 : 30)) throw new InvalidOperationException($"The app traffic chart was not laid out at {width}x{height}.");
            if (table.ActualHeight < 160) throw new InvalidOperationException($"The connection log is only {table.ActualHeight:F0} px high at {width}x{height}.");
        }
    }

    /// Opening a finding hides the list and going back finds it as it was: the
    /// same place, and the same tab when it was opened from a notice.
    /// Insights reads again while it is open, so a redraw must not take away a
    /// note being written or close the anomaly being read.
    private static void VerifyInsightsRedrawKeepsWhatIsOpen()
    {
        static IEnumerable<T> All<T>(DependencyObject root) where T : DependencyObject => LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()
            .SelectMany(child => (child is T match ? new[] { match } : []).Concat(All<T>(child)));
        var window = new MainWindow();
        var day = new DateTimeOffset(DateTime.UtcNow.Date, TimeSpan.Zero);
        OutboundCandidateReport Report(double hours, OutboundCandidateVerdict? verdict = null)
        {
            var candidate = new OutboundCandidate(OutboundCandidateKind.NewPair, day, "tool.exe", "example.com", 2_000_000, null);
            return new(OutboundCandidateState.Ready, hours, 1, [candidate], 1)
            { Judgments = verdict is { } given ? [new(candidate.Id, candidate.At, given, "", day)] : [] };
        }
        window.ShowFindings(Report(400), null);
        var first = window.OutboundCandidatesCard.Child;
        window.ShowFindings(Report(401), null);
        var second = window.OutboundCandidatesCard.Child;
        if (ReferenceEquals(first, second)) throw new InvalidOperationException("Worth a look must follow a new reading.");
        var note = All<System.Windows.Controls.TextBox>(second).Single(box => !box.IsReadOnly);
        ((FrameworkElement)note.Parent).Visibility = Visibility.Visible;
        note.Text = "half a sentence";
        window.ShowFindings(Report(402), null);
        if (!ReferenceEquals(second, window.OutboundCandidatesCard.Child)) throw new InvalidOperationException("A new reading must not take away a note being written.");
        ((FrameworkElement)note.Parent).Visibility = Visibility.Collapsed;
        window.ShowFindings(Report(403), null);
        if (ReferenceEquals(second, window.OutboundCandidatesCard.Child)) throw new InvalidOperationException("Worth a look must follow again once the note is closed.");

        OutboundAnomalyRecord Anomaly(int minutes) => new(default, day.AddMinutes(minutes), 50_000_000, 1, 1, null);
        var open = new Dictionary<DateTimeOffset, bool>();
        var rows = All<Expander>(AnomalyDetailView.Card([Anomaly(15), Anomaly(0)], 2, open)!).ToList();
        rows[1].IsExpanded = true;
        rows[0].IsExpanded = false;
        var again = All<Expander>(AnomalyDetailView.Card([Anomaly(30), Anomaly(15), Anomaly(0)], 3, open)!).Select(row => row.IsExpanded);
        if (!again.SequenceEqual([true, false, true])) throw new InvalidOperationException("A new anomaly must not open or close the others.");
        Console.WriteLine("insights: a new reading keeps an open note and the anomalies as they were");
    }

    /// The filter above the findings: it stays while the list is drawn again,
    /// says when nothing matches, and hides no count of what has no answer.
    private static void VerifyFindingsFilter(string picture)
    {
        static IEnumerable<T> All<T>(DependencyObject root) where T : DependencyObject => LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()
            .SelectMany(child => (child is T match ? new[] { match } : []).Concat(All<T>(child)));
        var utc = new DateTimeOffset(DateTime.UtcNow.Date, TimeSpan.Zero);
        OutboundCandidate Found(string application, string destination, int daysAgo) => new(OutboundCandidateKind.NewPair, utc.AddDays(-daysAgo), application, destination, 2_000_000, null);
        OutboundCandidate[] candidates = [Found("Slack", "files.example.com", 0), Found("backup-tool", "storage.example.net", 0), Found("Slack", "old.example.org", 3), Found("another-tool", "files.example.com", 10), Found("Slack", "answered.example", 9)];
        var report = new OutboundCandidateReport(OutboundCandidateState.Ready, 400, 1, candidates, candidates.Length)
            { Judgments = [new(candidates[4].Id, candidates[4].At, OutboundCandidateVerdict.Expected, "", utc)] };
        var review = new DailyChangeReview(OutboundCandidateState.Ready, 400, true, 1, utc, utc,
            [.. candidates.Take(2).Select(item => new DailyChange(DailyChangeKind.NewPair, item.Application, item.Destination, item.BytesOut, null, utc, utc.AddHours(1), null, item.Id))], []);
        var window = new MainWindow();
        if (window.FindingsFilter.Visibility == Visibility.Visible && window.DailyChangesCard.Visibility == Visibility.Visible) throw new InvalidOperationException("There is nothing to filter yet.");
        window.ShowFindings(report, review);
        var box = window.FindingsText;
        string Said(DependencyObject root) => string.Join("\n", All<FrameworkElement>(root).Select(item => item switch
            { System.Windows.Controls.TextBox written => written.Text, TextBlock text => new System.Windows.Documents.TextRange(text.ContentStart, text.ContentEnd).Text, _ => "" }));
        void Expect(int cards, int rows, string when)
        {
            var shown = All<FindingCard>(window.TodayChanges).Count();
            var listed = candidates.Skip(2).Count(item => Said(window.OutboundCandidatesCard).Contains(item.Destination!, StringComparison.Ordinal));
            if (shown != cards || listed != rows) throw new InvalidOperationException($"The filter must keep {cards} cards and {rows} rows {when}, not {shown} and {listed}.");
            if (!Said(window.FindingsHead).Contains(string.Format(LocalizationManager.Text("DailyChangesUnansweredFormat"), 2), StringComparison.Ordinal)) throw new InvalidOperationException($"What has no answer must be counted whole {when}.");
            if (!ReferenceEquals(box, window.FindingsText) || !ReferenceEquals(((FrameworkElement)box.Parent).Parent, window.FindingsFilter)) throw new InvalidOperationException("The box must stay where it is.");
            if ((window.FindingsClear.Visibility == Visibility.Visible) != (box.Text.Length > 0 || window.FindingsPeriod.SelectedIndex > 0)) throw new InvalidOperationException($"The button that clears must follow the filter {when}.");
        }
        Expect(2, 2, "with no filter");
        window.openFindings.Add(DailyChangesView.CheckedFold);
        box.Text = "slack"; Expect(1, 2, "for an application");
        if (Said(window.OutboundCandidatesCard).Contains(LocalizationManager.Text("WorthALookForgetAll"), StringComparison.Ordinal)) throw new InvalidOperationException("Forgetting every answer must not be offered beside some of them.");
        window.FindingsPeriod.SelectedIndex = 1; Expect(1, 1, "for an application this week");
        window.ShowFindings(report with { MonitoredHours = 401 }, review); Expect(1, 1, "after a new reading");
        var page = (FrameworkElement)window.DailyChangesCard;
        ((System.Windows.Controls.Panel)page.Parent).Children.Remove(page);
        page.Width = 860;
        SaveDetail(page, picture);
        box.Text = "files.example"; window.FindingsPeriod.SelectedIndex = 0; Expect(1, 1, "for a destination");
        box.Text = "nowhere"; Expect(0, 0, "for what is not there");
        if (!Said(window.TodayChanges).Contains(LocalizationManager.Text("FindingsNoMatchToday"), StringComparison.Ordinal) || !Said(window.OutboundCandidatesCard).Contains(LocalizationManager.Text("FindingsNoMatchEarlier"), StringComparison.Ordinal))
            throw new InvalidOperationException("A filter that matches nothing must say so.");
        window.FindingsClear.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent)); Expect(2, 3, "once cleared");
        Console.WriteLine("findings: the filter keeps what it is asked for and stays in place");
    }

    /// A card opens beside itself, a reading that arrives while it is open
    /// does not close it, and answering in it closes it.
    private static void VerifyFindingCardOpens()
    {
        static IEnumerable<T> All<T>(DependencyObject root) where T : DependencyObject => LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()
            .SelectMany(child => (child is T match ? new[] { match } : []).Concat(All<T>(child)));
        static void Press(System.Windows.Controls.Button button) => button.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
        var utc = new DateTimeOffset(DateTime.UtcNow.Date, TimeSpan.Zero);
        var candidate = new OutboundCandidate(OutboundCandidateKind.NewPair, utc, "render-check-tool", "one.example", 2_000_000, null);
        var review = new DailyChangeReview(OutboundCandidateState.Ready, 400, true, 1, utc, utc,
            [new(DailyChangeKind.NewPair, candidate.Application, candidate.Destination, candidate.BytesOut, null, utc, utc.AddHours(1), null, candidate.Id)], []);
        OutboundCandidateReport Report(double hours) => new(OutboundCandidateState.Ready, hours, 1, [candidate], 1);

        // Its answers go nowhere: this window is not the agent's.
        var given = new List<(OutboundCandidateVerdict?, string?)>();
        var notes = new Dictionary<string, string>();
        var content = DailyChangesView.Build(review, Report(400), new(_ => { }, _ => { }, (_, verdict, note) => given.Add((verdict, note)), notes), new HashSet<string>());
        var host = new Window { Content = content, Width = 700, Height = 500, Left = -20000, Top = -20000, ShowActivated = false, ShowInTaskbar = false };
        host.Show();
        try
        {
            void Settle() => host.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle);
            var card = All<FindingCard>(content).Single();
            Press(card.Face);
            var note = All<System.Windows.Controls.TextBox>(card).Single(box => !box.IsReadOnly);
            if (!card.IsOpen) throw new InvalidOperationException("A card must open when pressed.");
            note.Text = "mine";
            Press(All<System.Windows.Controls.Button>(card).Single(button => button.Content as string == LocalizationManager.Text("WorthALookExpected")));
            Settle();
            if (card.IsOpen || given is not [(OutboundCandidateVerdict.Expected, "mine")] || notes.Count != 0)
                throw new InvalidOperationException("Answering in a card must send the note with it and close the card.");

            var window = new MainWindow();
            window.ShowFindings(Report(400), review);
            var shown = window.TodayChanges.Child;
            var open = All<FindingCard>(window.TodayChanges).Single();
            Press(open.Face);
            window.ShowFindings(Report(401), review);
            if (open.IsOpen && !ReferenceEquals(shown, window.TodayChanges.Child)) throw new InvalidOperationException("A new reading must not close an open card.");
            open.Close();
            window.ShowFindings(Report(402), review);
            if (ReferenceEquals(shown, window.TodayChanges.Child)) throw new InvalidOperationException("The cards must follow again once closed.");
        }
        finally { host.Close(); }
        if (CardGrid.Columns(420) != 2 || CardGrid.Columns(860) != 4 || CardGrid.Columns(100) != 1) throw new InvalidOperationException("Cards must fill the width.");
        Console.WriteLine("findings: a card opens, stays open through a reading, and closes with its answer");
    }

    /// The line of what changed moves only when it is too long, stands still
    /// while its list is open or where Windows does not animate, and goes on
    /// from where it was when the numbers change.
    private static void VerifyChangeTicker()
    {
        var animates = MainWindow.WindowsAnimates;
        var ticker = new ChangeTicker();
        var host = new Window { Content = ticker, Width = 500, Height = 120, Left = -20000, Top = -20000, ShowActivated = false, ShowInTaskbar = false };
        void Settle(int milliseconds = 0)
        {
            var until = DateTime.UtcNow.AddMilliseconds(milliseconds);
            do host.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle); while (DateTime.UtcNow < until);
        }
        void Expect(bool moving, string when) { if (ticker.IsMoving != moving) throw new InvalidOperationException($"The line of what changed must {(moving ? "move" : "stand still")} {when}."); }
        host.Show();
        try
        {
            MainWindow.WindowsAnimates = () => true;
            ticker.Show("short", [], [], false);
            Settle();
            Expect(false, "when it fits");
            Movement[] many = [.. Enumerable.Range(0, 10).Select(index => new Movement($"application-{index}", 100 - index, 50))];
            ticker.Show("long", many, many, true);
            Settle(400);
            Expect(true, "when it is too long");
            var before = ticker.Shift;
            if (before >= 0) throw new InvalidOperationException("The line does not get anywhere.");
            ticker.Show("longer than before", many, many, true);
            Settle();
            if (ticker.Shift > before || ticker.Shift < before - 60) throw new InvalidOperationException($"New numbers moved the line from {before:F0} to {ticker.Shift:F0}.");
            ticker.Card.Open();
            // A clock pauses at the next frame.
            Settle(100);
            Expect(false, "while its list is open");
            ticker.Card.Close();
            // An application without a name, in the line and in the list. In
            // Japanese: the English word is the same as the store's own.
            var japanese = new ResourceDictionary { Source = new Uri("pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.ja.xaml") };
            System.Windows.Application.Current.Resources.MergedDictionaries.Add(japanese);
            ticker.Show("short", [new("Unknown", 133, 18)], [new("example.com", 5, 5)], true);
            Settle();
            foreach (var part in new DependencyObject[] { ticker, ticker.List() })
            {
                var words = Words(part).ToList();
                if (!words.Contains("不明") || words.Contains("Unknown")) throw new InvalidOperationException($"An application without a name reads: {string.Join(" / ", words)}");
            }
            System.Windows.Application.Current.Resources.MergedDictionaries.Remove(japanese);
            Settle();
            host.Hide();
            // A clock pauses at the next frame.
            Settle(100);
            Expect(false, "while hidden");
            MainWindow.WindowsAnimates = () => false;
            host.Show();
            Settle(100);
            Expect(false, "where Windows does not animate");
        }
        finally { MainWindow.WindowsAnimates = animates; host.Close(); }
        if (new Movement("a", 5, 0).Percent is not null || new Movement("a", 69, 100).Mark != "▼31%" || new Movement("a", 100, 100).Mark != "±0%") throw new InvalidOperationException("The marks do not compare with the period before.");
        Console.WriteLine("what changed: moves when too long, stands still when it should, and goes on from where it was");
    }

    private static IEnumerable<string> Words(DependencyObject root) => root is TextBlock text ? [text.Text]
        : LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>().SelectMany(Words);

    /// An AI answer with the records beside it (P3-219), at both widths and in
    /// both languages, and the way from a record to what it opens and back.
    private static void VerifyAiAnswer(string output)
    {
        var day = new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        var candidate = new OutboundCandidate(OutboundCandidateKind.AboveUsual, day, "Example Photos", "storage.example.com", 1_503_657_984, 125_829_120);
        AiEvidencePeriod[] period = [new(day, day.AddDays(1))];
        AiEvidence total = new("s1", AiEvidenceKind.Total) { Periods = period, Connections = 11_415, PreviousConnections = 16_540, Bytes = 377_000_000, ConnectionsWithoutBytes = 123 };
        AiEvidence[] items =
        [
            new("c1", AiEvidenceKind.Candidate) { Application = candidate.Application, Destination = candidate.Destination, Periods = period, Bytes = candidate.BytesOut, Candidate = candidate },
            total,
            new("a1", AiEvidenceKind.Application) { Application = "Unknown", Periods = period, Connections = 5_120, PreviousConnections = 0, Bytes = 9_000 },
            new("t1", AiEvidenceKind.UnusualHour) { Application = "Example Mail", Periods = [new(day, day.AddHours(2)), new(day.AddHours(5), day.AddHours(6))], Bytes = 3_000 },
            new("h1", AiEvidenceKind.Honeypot) { Destination = "192.0.2.93", Periods = [new(day, day)], Ports = [3389] },
            new("m1", AiEvidenceKind.Threat) { Application = "browser.exe", Destination = "a-rather-long-name.of-some-region.bad.example.net", Address = "192.0.2.10", Confidence = "low", Periods = period, Connections = 4, Bytes = 2_048 },
        ];
        AiMessageRow Answer(AiVerdict verdict, AiAnswerEvidence? evidence, string body = "- **本文**です。", Action<AiQuote>? open = null) =>
            new(new(Guid.NewGuid(), Guid.Empty, "assistant", body, day, "Bedrock", "example.model", 1_200, 300) { Verdict = verdict, Evidence = evidence }, open);
        var evidence = new AiAnswerEvidence(
        [
            new("**Example Photos** の送信が1.4 GiBで、普段の約12倍です。心当たりがなければ、アプリの設定で同期の範囲を確かめてください。", true, ["c1"], false),
            new("全体の接続は11,415件で、前の期間より31%減りました。名前の分からないアプリが半分近くを占めます。", true, ["s1", "a1"], false),
            new("夜中に動いたアプリと、おとりポートへの試み、脅威リストの一致があります。", true, ["t1", "h1", "m1"], false),
            new("別のアプリも増えています。", true, [], true),
            new("全体としては落ち着いています。", false, [], false),
        ], items);
        // How sure the list is, and nothing about it where an older answer does not say.
        var notes = new[] { "high", "low", null }.Select(confidence => AiEvidenceText.Notes(items[^1] with { Confidence = confidence })[0]).ToArray();
        if (!notes.SequenceEqual(new[] { "AiOnThreatListHigh", "AiOnThreatListLow", "AiOnThreatList" }.Select(LocalizationManager.Text)) || notes.Distinct().Count() != 3)
            throw new InvalidOperationException($"A listed destination reads: {string.Join(" / ", notes)}");
        AiVerdict[] verdicts =
        [
            new(AiVerdictLevel.Check, "**Example Photos** の送信が、普段より大幅に多くなっています。"),
            new(AiVerdictLevel.Normal, "普段どおりの範囲です。") { ThreatsChecked = false },
            new(AiVerdictLevel.Normal, "問題ありません。") { ListedDestinations = 1, HoneypotAttempts = 2, Investigating = 1 },
            new(AiVerdictLevel.Normal, "目立つ点はありません。") { UsualIsKnown = false },
            new(AiVerdictLevel.Normal, "**Example Photos** は写真を同期するアプリで、普段どおりの範囲です。") { Elsewhere = new(5, 2, 1) },
            new(AiVerdictLevel.Missing, ""),
        ];
        foreach (var (language, light) in new[] { ("ja", false), ("en", false), ("ja", true) })
        {
            var suffix = light ? language + "-light" : language;
            if (light) ThemeManager.ApplyTheme(System.Windows.Application.Current.Resources, false, Color.FromRgb(0x4D, 0x94, 0xFF));
            var strings = new ResourceDictionary { Source = new Uri($"pack://application:,,,/EgressView.Agent.Ui;component/Resources/Strings.{language}.xaml") };
            System.Windows.Application.Current.Resources.MergedDictionaries.Add(strings);
            foreach (var width in new[] { 1400, 1000, 560 })
            {
                var window = new MainWindow();
                window.ShowConversation([Answer(verdicts[0], evidence), new(new(Guid.NewGuid(), Guid.Empty, "user", "この期間の目立つ変化を要約して", day, "Bedrock", "example.model"))]);
                window.AiConversation.Visibility = Visibility.Visible;
                // The longer of the two: a cloud provider is named here.
                window.AiAskHint.Text = string.Format(LocalizationManager.Text("AiConversationHintCloudFormat"), "Amazon Bedrock");
                var card = window.AskCard;
                ((System.Windows.Controls.Panel)card.Parent).Children.Remove(card);
                card.SetResourceReference(System.Windows.Documents.TextElement.ForegroundProperty, "TextPrimaryBrush");
                // Room for the shadow of the card.
                card.VerticalAlignment = VerticalAlignment.Top;
                var ground = new Border { Child = card, Padding = new Thickness(16) };
                ground.SetResourceReference(Border.BackgroundProperty, "AppBackgroundBrush");
                Save(ground, width, width == 560 ? 2_000 : 1_300, Path.Combine(output, $"ai-ask-{suffix}-{width}.png"));
            }
            var states = new StackPanel { Margin = new Thickness(16) };
            states.SetResourceReference(System.Windows.Controls.Panel.BackgroundProperty, "SurfaceSecondaryBrush");
            states.SetResourceReference(System.Windows.Documents.TextElement.ForegroundProperty, "TextPrimaryBrush");
            foreach (var verdict in verdicts)
            {
                var view = AiVerdictView.Build(verdict);
                view.Margin = new Thickness(0, 0, 0, 10);
                states.Children.Add(view);
            }
            var quote = new AiQuote(evidence.Statements[1].Text, day, total);
            foreach (var found in new AiEvidenceConnections?[] { null, new([], 11_420, null, day.AddDays(-9)), new([], 8_000, null, day.AddHours(9)), new([], 0, null, day.AddDays(3)) })
            {
                var head = AiAnswerView.LogHeader(quote, found, () => { }, () => { });
                head.Margin = new Thickness(0, 0, 0, 18);
                states.Children.Add(head);
            }
            Save(states, 960, 1_900, Path.Combine(output, $"ai-states-{suffix}.png"));
            if (light) ThemeManager.ApplyTheme(System.Windows.Application.Current.Resources, true, Color.FromRgb(0x4D, 0x94, 0xFF));
            System.Windows.Application.Current.Resources.MergedDictionaries.Remove(strings);
        }

        var opened = new MainWindow();
        var page = (FrameworkElement)opened.Content;
        opened.Content = null;
        void Settle()
        {
            page.Measure(new Size(1200, 800));
            page.Arrange(new Rect(0, 0, 1200, 800));
            page.UpdateLayout();
            page.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.Background);
        }
        AiQuote Of(string name) => new("文", day, items.First(item => item.Ref == name));
        opened.MainTabs.SelectedIndex = 1;
        Settle();
        opened.OpenAiEvidence(Of("s1"));
        Settle();
        if (opened.MainTabs.SelectedIndex != 2 || opened.EvidenceHead.Child is null || opened.LogHead.Visibility != Visibility.Collapsed)
            throw new InvalidOperationException("A record of an AI answer does not open its connections.");
        foreach (var button in Buttons(opened.EvidenceHead).Take(1)) button.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
        Settle();
        if (opened.MainTabs.SelectedIndex != 1 || opened.EvidenceHead.Child is not null || opened.LogHead.Visibility != Visibility.Visible)
            throw new InvalidOperationException("The way back from the connections of an AI answer does not lead to it.");
        opened.OpenAiEvidence(Of("c1"));
        Settle();
        if (opened.InvestigationPage.Visibility != Visibility.Visible || opened.InvestigationQuote.Child is null)
            throw new InvalidOperationException("A candidate an AI answer names does not open with the sentence above it.");
        opened.InvestigationBack.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
        Settle();
        if (opened.InsightsList.Visibility != Visibility.Visible || opened.InvestigationQuote.Child is not null)
            throw new InvalidOperationException("The sentence stays above a page it did not lead to.");
        Console.WriteLine("ai answer: a record opens its connections or its page, and back");
    }

    private static IEnumerable<System.Windows.Controls.Button> Buttons(DependencyObject root) => LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()
        .SelectMany(child => child is System.Windows.Controls.Button button ? [button] : Buttons(child));

    private static void VerifyInvestigationGoesBack()
    {
        var window = new MainWindow();
        var page = (FrameworkElement)window.Content;
        window.Content = null;
        var size = new Size(1000, 440);
        void Settle()
        {
            page.Measure(size);
            page.Arrange(new Rect(size));
            page.UpdateLayout();
            page.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.Background);
            page.UpdateLayout();
        }
        window.MainTabs.SelectedIndex = 1;
        Settle();
        window.InsightsList.ScrollToVerticalOffset(120);
        Settle();
        if (window.InsightsList.VerticalOffset != 120) throw new InvalidOperationException("Insights is too short here to check that its place is kept.");
        var anomaly = new InvestigationSubject(Anomaly: new(default, DateTimeOffset.Now.AddMinutes(-20), 50_000_000, 1, 1, null));
        foreach (var from in new[] { 1, 4 })
        {
            window.MainTabs.SelectedIndex = from;
            Settle();
            window.OpenInvestigation(anomaly);
            Settle();
            if (window.MainTabs.SelectedIndex != 1 || window.InsightsList.Visibility != Visibility.Collapsed
                || window.InvestigationPage.Visibility != Visibility.Visible || window.InvestigationCard.Child is null)
                throw new InvalidOperationException($"The detail did not open from tab {from}.");
            window.InvestigationBack.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            Settle();
            if (window.MainTabs.SelectedIndex != from || window.InsightsList.Visibility != Visibility.Visible || window.InvestigationPage.Visibility != Visibility.Collapsed)
                throw new InvalidOperationException($"Back did not return to tab {from}.");
            if (from == 1 && window.InsightsList.VerticalOffset != 120)
                throw new InvalidOperationException($"Back lost the place in Insights ({window.InsightsList.VerticalOffset:F0}, was 120).");
        }
        // Through those still to answer, in the order they had when opened, and
        // a note being typed is there again on coming back to its candidate.
        static IEnumerable<T> All<T>(DependencyObject root) where T : DependencyObject => LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()
            .SelectMany(child => (child is T match ? new[] { match } : []).Concat(All<T>(child)));
        var utc = new DateTimeOffset(DateTime.UtcNow.Date, TimeSpan.Zero);
        OutboundCandidate Item(string name) => new(OutboundCandidateKind.AboveUsual, utc, name, "one.example", 12 << 20, 1 << 20);
        OutboundCandidate[] items = [Item("render-check-a"), Item("render-check-b"), Item("render-check-c")];
        typeof(MainWindow).GetField("currentAnalysis", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
            .SetValue(window, new PeriodAnalysis(utc, utc.AddHours(1), 0, 0, 0, 0, 0, 1, null, 0, [], [])
            { OutboundCandidates = new(OutboundCandidateState.Ready, 200, 1, items, 3) { Judgments = [new(items[2].Id, utc, OutboundCandidateVerdict.Expected, "", utc)] } });
        void Press(System.Windows.Controls.Button button) { button.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent)); Settle(); }
        System.Windows.Controls.TextBox NoteBox() => All<System.Windows.Controls.TextBox>(window.InvestigationCard).Single(box => !box.IsReadOnly);
        bool Shows(string name) => All<System.Windows.Controls.TextBox>(window.InvestigationCard).Any(box => box.Text == name);
        window.MainTabs.SelectedIndex = 1;
        window.OpenInvestigation(new(items[0]));
        Settle();
        if (!Shows("render-check-a") || window.InvestigationQueue.Visibility != Visibility.Visible || window.InvestigationPrevious.IsEnabled || !window.InvestigationNext.IsEnabled)
            throw new InvalidOperationException("The first of two to answer must offer only Next.");
        NoteBox().Text = "half a sentence";
        Press(window.InvestigationNext);
        if (!Shows("render-check-b") || NoteBox().Text.Length != 0 || window.InvestigationNext.IsEnabled || !window.InvestigationPrevious.IsEnabled)
            throw new InvalidOperationException("Next must show the second with a note of its own, and stop before the answered one.");
        Press(window.InvestigationPrevious);
        if (NoteBox().Text != "half a sentence") throw new InvalidOperationException("A note being typed was lost on the way.");
        Press(window.InvestigationBack);
        window.OpenInvestigation(new(items[2]));
        Settle();
        if (window.InvestigationQueue.Visibility != Visibility.Collapsed) throw new InvalidOperationException("An answered one is looked at alone.");
        Press(window.InvestigationBack);
        // A read that takes time fills the page in when it is done.
        var answered = new TaskCompletionSource<OutboundCandidateDetail?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var waiting = InvestigationDetailView.Build(new(items[0]), null, true, utc, _ => { }, (_, _, _) => { }, _ => answered.Task, new Dictionary<string, string>());
        bool Says(string key) => All<TextBlock>(waiting).Any(text => text.Text == LocalizationManager.Text(key));
        if (!Says("WorthALookEvidenceLoading")) throw new InvalidOperationException("A page must say it is reading.");
        Task.Run(() => answered.SetResult(null)).Wait();
        for (var tries = 0; tries < 100 && !Says("WorthALookEvidenceFailed"); tries++) { Thread.Sleep(10); Settle(); }
        if (!Says("WorthALookEvidenceFailed") || Says("WorthALookEvidenceLoading")) throw new InvalidOperationException("A page must follow its read when it ends.");
        Console.WriteLine("investigation: opens from Insights and from a notice, goes back to each, steps through those to answer, and follows a slow read");
    }

    private static List<string> DeadPointsAcrossWidth(System.Windows.Controls.ComboBox choice)
    {
        choice.Width = 350;
        choice.Height = 36;
        choice.Items.Add(new ComboBoxItem { Content = "7日以内" });
        choice.Items.Add(new ComboBoxItem { Content = "30日以内" });
        choice.SelectedIndex = 0;
        // A real window: mouse capture and the popup need a presentation source,
        // and without one the input below would not route the way a click does.
        var window = new Window
        {
            Content = new Grid { Children = { choice } }, Width = 420, Height = 120,
            WindowStyle = WindowStyle.None, ShowInTaskbar = false, ShowActivated = false,
            Left = -20000, Top = -20000,
        };
        window.Show();
        try
        {
            window.UpdateLayout();
            // Whether it opened, not whether it is still open: a ComboBox closes
            // its list again when it loses mouse capture, which the release
            // below does.
            var opened = false;
            choice.DropDownOpened += (_, _) => opened = true;
            var dead = new List<string>();
            foreach (var fraction in new[] { 0.1, 0.3, 0.5, 0.7, 0.9 })
            {
                choice.IsDropDownOpen = false;
                opened = false;
                var point = new System.Windows.Point(choice.ActualWidth * fraction, choice.ActualHeight / 2);
                var hit = VisualTreeHelper.HitTest(choice, point)?.VisualHit as UIElement
                    ?? (VisualTreeHelper.HitTest(choice, point)?.VisualHit as DependencyObject is { } d ? FindUiAncestor(d) : null);
                if (hit is not null) Press(hit);
                if (!opened) dead.Add($"{fraction:P0}");
            }
            choice.IsDropDownOpen = false;
            return dead;
        }
        finally { window.Close(); }
    }

    private static UIElement? FindUiAncestor(DependencyObject node)
    {
        for (var current = node; current is not null; current = VisualTreeHelper.GetParent(current))
            if (current is UIElement element) return element;
        return null;
    }

    /// One left click, routed from the element under the pointer exactly as
    /// the input system routes it: preview and bubble, down and then up.
    private static void Press(UIElement target)
    {
        foreach (var routed in new[] { UIElement.PreviewMouseDownEvent, UIElement.MouseDownEvent, UIElement.PreviewMouseUpEvent, UIElement.MouseUpEvent })
        {
            target.RaiseEvent(new System.Windows.Input.MouseButtonEventArgs(
                System.Windows.Input.Mouse.PrimaryDevice, Environment.TickCount, System.Windows.Input.MouseButton.Left) { RoutedEvent = routed });
        }
        System.Windows.Input.Mouse.Capture(null);
    }

    /// The ComboBox template before PR #529, verbatim in its structure: the
    /// toggle laid over the surface as a sibling, sized to its arrow.
    private const string BrokenComboTemplate = """
        <ControlTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                         xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" TargetType="ComboBox">
          <Grid>
            <Border x:Name="ComboSurface" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" CornerRadius="6"/>
            <ContentPresenter Margin="10,0,27,0" VerticalAlignment="Center" IsHitTestVisible="False" Content="{TemplateBinding SelectionBoxItem}"/>
            <ToggleButton x:Name="DropDownToggle" Background="Transparent" BorderThickness="0" Focusable="False" HorizontalContentAlignment="Right" IsChecked="{Binding IsDropDownOpen, RelativeSource={RelativeSource TemplatedParent}, Mode=TwoWay}">
              <ToggleButton.Template><ControlTemplate TargetType="ToggleButton"><Border Background="Transparent"><ContentPresenter Content="{TemplateBinding Content}" HorizontalAlignment="Stretch" VerticalAlignment="Stretch"/></Border></ControlTemplate></ToggleButton.Template>
              <Path Data="M 0 0 L 4 4 L 8 0" Stroke="{TemplateBinding Foreground}" StrokeThickness="1.5" HorizontalAlignment="Right" VerticalAlignment="Center" Margin="0,0,11,0"/>
            </ToggleButton>
            <Popup x:Name="PART_Popup" IsOpen="{TemplateBinding IsDropDownOpen}"><ItemsPresenter/></Popup>
          </Grid>
        </ControlTemplate>
        """;

    /// The globe turned by the graphics card against the one drawn each frame
    /// (P3-221): the same picture, without drawing the map again.
    private static void VerifyGlobeOnSphere(string output)
    {
        GlobePoint[] places = [new(37.77, -122.42, "US", "San Francisco", 640, 0), new(-33.87, 151.21, "AU", "Sydney", 90, 0), new(51.50, -0.12, "GB", "London", 260, 0)];
        WorldGlobeControl Globe()
        {
            var globe = new WorldGlobeControl { IsRotating = false };
            globe.SetVisitedCountries(["JP", "US", "AU", "GB", "BR"]);
            globe.SetPoints(places);
            return globe;
        }
        // How far the globe is from its own ground colour, added up: the ink.
        static double Ink(string path)
        {
            using var stream = File.OpenRead(path);
            var frame = new FormatConvertedBitmap(BitmapDecoder.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames[0], PixelFormats.Bgr32, null, 0);
            int width = frame.PixelWidth, height = frame.PixelHeight;
            var pixels = new byte[width * height * 4];
            frame.CopyPixels(pixels, width * 4, 0);
            var ground = ((SolidColorBrush)Application.Current.FindResource("SurfaceSecondaryBrush")).Color;
            double total = 0;
            for (var y = 0; y < height; y++)
                for (var x = 0; x < width; x++)
                {
                    if (Math.Pow(x - width / 2d, 2) + Math.Pow(y - height / 2d, 2) > 150 * 150) continue;
                    var at = (y * width + x) * 4;
                    total += Math.Abs(pixels[at] - ground.B) + Math.Abs(pixels[at + 1] - ground.G) + Math.Abs(pixels[at + 2] - ground.R);
                }
            return total;
        }
        try
        {
            string drawnPath = Path.Combine(output, "globe-drawn.png"), spherePath = Path.Combine(output, "globe-sphere.png");
            WorldGlobeControl.SphereAllowed = false;
            Save(Globe(), 330, 330, drawnPath);
            WorldGlobeControl.SphereAllowed = true;
            var globe = Globe();
            globe.Width = globe.Height = 330;
            globe.Measure(new Size(330, 330));
            globe.Arrange(new Rect(0, 0, 330, 330));
            globe.FramesPerSecond = 15;
            if (Math.Round(globe.CurrentFramesPerSecond) != WorldGlobeControl.DrawnFramesPerSecond)
                throw new InvalidOperationException($"The drawn globe turns at {globe.CurrentFramesPerSecond:F0} frames a second.");
            globe.PaintMapNow();
            Save(globe, 330, 330, spherePath);
            if (Math.Round(globe.CurrentFramesPerSecond) != 15)
                throw new InvalidOperationException($"The globe on the sphere turns at {globe.CurrentFramesPerSecond:F0} frames a second.");
            if (VisualTreeHelper.GetDrawing(globe) is { Children.Count: > 1 })
                throw new InvalidOperationException("The globe on the sphere draws its map again.");
            double drawn = Ink(drawnPath), sphere = Ink(spherePath);
            Console.WriteLine($"globe on the sphere: {sphere / drawn:P0} of the drawn globe's ink");
            // The last hour set apart: the one line that is recent is stronger
            // than it was and the other two fainter, both ways of drawing.
            globe.SetPoints(places, places[..1]);
            if (!globe.MarksRecent) throw new InvalidOperationException("The globe does not set the last hour apart.");
            var strengths = globe.LineStrengths;
            if (strengths is not (> 0.9, > 0.2 and < 0.5)) throw new InvalidOperationException($"The last hour's lines are not set apart: {strengths}.");
            globe.SetPoints(places);
            if (globe.MarksRecent || globe.LineStrengths.Recent != globe.LineStrengths.Older) throw new InvalidOperationException("Lines are set apart with nothing to say.");
            if (sphere < drawn * 0.75 || sphere > drawn * 1.35)
                throw new InvalidOperationException($"The globe on the sphere does not look like the drawn one: {sphere / drawn:P0} of its ink.");
        }
        finally { WorldGlobeControl.SphereAllowed = null; }

        // The whole globe in the card at the smallest the dashboard gets and
        // at the size a 982-high window gives it. It asked for more height
        // than there was, so its foot was cut off, and a line added under it
        // in 0.1.218 cut off more.
        foreach (var height in new[] { 338, 368 })
        {
            var window = new MainWindow();
            var card = (Border)window.FindName("CountryGlobeCard")!;
            var inCard = (WorldGlobeControl)window.FindName("Globe")!;
            ((TextBlock)window.FindName("GlobeCaption")!).Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("GlobeShadedCountries"), 30);
            ((System.Windows.Documents.Run)window.FindName("GlobeRecentNote")!).Text = LocalizationManager.Text("GlobeRecentLines");
            ((Grid)card.Parent).Children.Remove(card);
            Save(card, height + 14, height, Path.Combine(output, $"globe-card-{height}.png"));
            if (LayoutInformation.GetLayoutClip(inCard) is not null)
                throw new InvalidOperationException($"The globe is cut off in a card {height} high: it takes {inCard.ActualHeight:F0}.");
        }
    }

    private static void Save(FrameworkElement element, int width, int height, string path)
    {
        element.Width = width;
        element.Height = height;
        // A margin of blank around the control: anything the control paints
        // outside its own bounds lands here instead of being cropped away,
        // which is exactly the failure being looked for.
        const int bleed = 40;
        var host = new Grid
        {
            Width = width + bleed * 2,
            Height = height + bleed * 2,
            Background = new SolidColorBrush(Color.FromRgb(0x10, 0x10, 0x14)),
        };
        var frame = new System.Windows.Shapes.Rectangle
        {
            Width = width, Height = height, Stroke = Brushes.Red, StrokeThickness = 1, Fill = Brushes.Transparent,
        };
        host.Children.Add(element);
        host.Children.Add(frame);
        host.Measure(new Size(host.Width, host.Height));
        host.Arrange(new Rect(0, 0, host.Width, host.Height));
        host.UpdateLayout();
        // A second pass after the queued work has run: a DataGrid sizes its
        // star columns only once it has been laid out at a finite width.
        host.Dispatcher.Invoke(() => { }, System.Windows.Threading.DispatcherPriority.ApplicationIdle);
        host.UpdateLayout();
        var bitmap = new RenderTargetBitmap((int)host.Width, (int)host.Height, 96, 96, PixelFormats.Pbgra32);
        bitmap.Render(host);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using (var stream = File.Create(path)) encoder.Save(stream);
        Report(bitmap, width, height, bleed, Path.GetFileName(path));
    }
}
