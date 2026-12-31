using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using ComboBox = System.Windows.Controls.ComboBox;
using ContextMenu = System.Windows.Controls.ContextMenu;
using MenuItem = System.Windows.Controls.MenuItem;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// Amazon Bedrock through IAM Identity Center: the Mac's three numbered steps
/// (#997, #1002, #1004) in Settings > AI.
///
/// 1. Sign in to AWS -- the portal URL and the Identity Center Region, or both
///    read from an AWS CLI profile; the person approves the code on AWS's own
///    page.
/// 2. Choose the account and role, chosen for them when there is only one.
/// 3. Choose a model and test it. The list comes from the Bedrock Region as
///    soon as the role is known, with one preselected.
///
/// Each step shows a check mark when it is done, and the next one appears only
/// when it can be used.
public partial class MainWindow
{
    private sealed record RegionItem(string Code, string Label);
    private sealed record AccountItem(string Id, string Label);

    private static readonly Dictionary<string, string> RegionNames = new(StringComparer.Ordinal)
    {
        ["us-east-1"] = "US East (N. Virginia)", ["us-east-2"] = "US East (Ohio)", ["us-west-2"] = "US West (Oregon)",
        ["ca-central-1"] = "Canada (Central)", ["sa-east-1"] = "South America (São Paulo)",
        ["eu-west-1"] = "Europe (Ireland)", ["eu-west-2"] = "Europe (London)", ["eu-west-3"] = "Europe (Paris)",
        ["eu-central-1"] = "Europe (Frankfurt)", ["eu-north-1"] = "Europe (Stockholm)",
        ["ap-northeast-1"] = "Asia Pacific (Tokyo)", ["ap-northeast-2"] = "Asia Pacific (Seoul)", ["ap-northeast-3"] = "Asia Pacific (Osaka)",
        ["ap-southeast-1"] = "Asia Pacific (Singapore)", ["ap-southeast-2"] = "Asia Pacific (Sydney)", ["ap-south-1"] = "Asia Pacific (Mumbai)",
    };

    // Identity Center and the portal answer quickly; a model may take a while
    // to write its answer.
    private readonly AwsHttp awsSignInHttp = new(deadline: TimeSpan.FromSeconds(30));
    private readonly AwsHttp bedrockHttp = new(deadline: TimeSpan.FromSeconds(90));
    private AwsSsoSession? awsSessionValue;
    private BedrockClient? bedrockClientValue;
    private AwsSsoSession AwsSession => awsSessionValue ??= new AwsSsoSession(new AwsSsoClient(awsSignInHttp), AwsSignInFile.Default);
    private BedrockClient Bedrock => bedrockClientValue ??= new BedrockClient(bedrockHttp);

    private CancellationTokenSource? bedrockSignIn;
    // The stored sign-in has ended (it lasts hours). It is kept, not deleted,
    // so the same portal can be signed in to again from the Insights tab.
    private bool bedrockSignInEnded;
    private bool loadingBedrock;
    private int bedrockModelGeneration;
    // Read from an AWS CLI profile, and chosen as soon as the sign-in lists them.
    private string? preferredAccount, preferredRole;

    private static string ProviderName(AiProviderKind provider) => provider == AiProviderKind.Bedrock ? "Amazon Bedrock" : provider.ToString();

    private static IReadOnlyList<RegionItem> RegionItems(string? keep)
    {
        var codes = AwsRegion.Common.ToList();
        if (AwsRegion.IsValid(keep) && !codes.Contains(keep!)) codes.Add(keep!);
        return [.. codes.Select(code => new RegionItem(code, RegionNames.TryGetValue(code, out var name) ? $"{name} · {code}" : code))];
    }

    private static void SelectRegion(ComboBox box, string? code)
    {
        var items = RegionItems(code);
        box.ItemsSource = items;
        box.SelectedItem = items.FirstOrDefault(item => item.Code == code);
    }

    private static string? SelectedRegion(ComboBox box) => (box.SelectedItem as RegionItem)?.Code;
    private string? SelectedBedrockAccount() => (BedrockAccountChoice.SelectedItem as AccountItem)?.Id;
    private string? SelectedBedrockRole() => BedrockRoleChoice.SelectedItem as string;
    private string SelectedBedrockModel() => (BedrockModelChoice.Text ?? string.Empty).Trim();

    /// Called with the rest of the settings.
    private void LoadBedrockSettings()
    {
        loadingBedrock = true;
        var signedIn = AwsSession.SignedInConfiguration;
        BedrockStartUrl.Text = signedIn?.StartUrl ?? AgentSettings.BedrockStartUrl;
        SelectRegion(BedrockSsoRegionChoice, signedIn?.Region ?? NullIfEmpty(AgentSettings.BedrockSsoRegion));
        SelectRegion(BedrockRegionChoice, NullIfEmpty(AgentSettings.BedrockRegion) ?? signedIn?.Region);
        BedrockModelChoice.Text = AgentSettings.AiModel(nameof(AiProviderKind.Bedrock));
        loadingBedrock = false;
        RefreshBedrockSteps();
        if (signedIn is not null) _ = LoadBedrockAccountsAsync();
    }

    private static string? NullIfEmpty(string value) => value.Length == 0 ? null : value;

    private void RefreshBedrockSteps()
    {
        if (BedrockPanel is null) return;
        var signedIn = AwsSession.SignedInConfiguration is not null && !bedrockSignInEnded;
        var signingIn = bedrockSignIn is not null;
        var roleChosen = signedIn && SelectedBedrockAccount() is not null && SelectedBedrockRole() is not null;
        string Title(int number, string key, bool done) =>
            (done ? "✓ " : "") + number.ToString(CultureInfo.CurrentCulture) + ". " + LocalizationManager.Text(key);
        BedrockStep1Title.Text = Title(1, "BedrockStepSignIn", signedIn);
        BedrockStep2Title.Text = Title(2, "BedrockStepRole", roleChosen);
        BedrockStep3Title.Text = Title(3, "BedrockStepModel", roleChosen && AgentSettings.AiEnabled(nameof(AiProviderKind.Bedrock)));
        BedrockSignInFields.IsEnabled = !signedIn && !signingIn;
        BedrockSignInButton.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
        BedrockCancelSignInButton.Visibility = signingIn ? Visibility.Visible : Visibility.Collapsed;
        BedrockSignOutButton.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
        BedrockStep2.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
        BedrockStep3.Visibility = roleChosen ? Visibility.Visible : Visibility.Collapsed;
        SaveTestAiButton.IsEnabled = SelectedAiProvider() != AiProviderKind.Bedrock || roleChosen && SelectedBedrockModel().Length > 0;

        // A greyed-out button says why.
        var why = signedIn || signingIn ? null
            : AwsSsoConfiguration.NormalizedStartUrl(BedrockStartUrl.Text).Length == 0 ? "BedrockEnterPortal"
            : SelectedRegion(BedrockSsoRegionChoice) is null ? "BedrockChooseSsoRegion"
            : null;
        BedrockSignInButton.IsEnabled = !signingIn && why is null;
        if (why is not null) BedrockSignInStatus.Text = LocalizationManager.Text(why);
        else if (signedIn && BedrockSignInStatus.Text.Length == 0)
            BedrockSignInStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("BedrockSignedInTo"), AwsSession.SignedInConfiguration!.StartUrl);
        RefreshAiPickers();
    }

    private void BedrockSignInField_Changed(object sender, EventArgs e)
    {
        if (loadingBedrock) return;
        // An ssoins-....portal.<region>.app.aws URL names its Region: choose it,
        // so the sign-in cannot go to the wrong one.
        if (ReferenceEquals(sender, BedrockStartUrl) && AwsSsoConfiguration.RegionOfStartUrl(BedrockStartUrl.Text) is { } named
            && SelectedRegion(BedrockSsoRegionChoice) != named)
            SelectRegion(BedrockSsoRegionChoice, named);
        if (!signingInOrOut) BedrockSignInStatus.Text = string.Empty;
        RefreshBedrockSteps();
    }

    private bool signingInOrOut;

    private async void BedrockSignIn_Click(object sender, RoutedEventArgs e)
    {
        if (bedrockSignIn is not null) return;
        AwsSsoConfiguration configuration;
        try { configuration = new AwsSsoConfiguration(BedrockStartUrl.Text, SelectedRegion(BedrockSsoRegionChoice) ?? ""); }
        catch (AwsException error) { BedrockSignInStatus.Text = DescribeAwsFailure(error); return; }
        signingInOrOut = true;
        BedrockStartUrl.Text = configuration.StartUrl;
        BedrockSignInStatus.Text = LocalizationManager.Text("BedrockOpeningBrowser");
        var signedIn = await SignInToAwsAsync(configuration, text => BedrockSignInStatus.Text = text, code =>
        {
            BedrockUserCode.Text = code ?? string.Empty;
            BedrockUserCode.Visibility = code is null ? Visibility.Collapsed : Visibility.Visible;
        });
        if (!signedIn) return;
        if (SelectedRegion(BedrockRegionChoice) is null) SelectRegion(BedrockRegionChoice, configuration.Region);
        BedrockSignInStatus.Text = LocalizationManager.Text("BedrockSignedInChooseRole");
        _ = LoadBedrockAccountsAsync();
        RefreshBedrockSteps();
    }

    /// The sign-in itself, for both buttons: Settings > AI, and the Insights
    /// tab after the sign-in ended. `status` and `code` say where to show it.
    private async Task<bool> SignInToAwsAsync(AwsSsoConfiguration configuration, Action<string> status, Action<string?> code)
    {
        bedrockSignIn = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        signingInOrOut = true;
        RefreshBedrockSteps();
        RefreshAiBedrockSignIn();
        try
        {
            var authorization = await AwsSession.BeginSignInAsync(configuration, bedrockSignIn.Token);
            code(authorization.UserCode);
            status(LocalizationManager.Text("BedrockCheckCode"));
            RefreshAiBedrockSignIn();
            bedrockSignInPage = authorization.VerificationUriComplete ?? authorization.VerificationUri;
            if (!OpenSignInPage()) { status(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("BedrockOpenThisPage"), authorization.VerificationUri.AbsoluteUri)); }
            await AwsSession.CompleteSignInAsync(bedrockSignIn.Token);
            bedrockSignInEnded = false;
            AgentSettings.BedrockStartUrl = configuration.StartUrl;
            AgentSettings.BedrockSsoRegion = configuration.Region;
            return true;
        }
        catch (OperationCanceledException) { status(LocalizationManager.Text("BedrockSignInStopped")); }
        catch (AwsException error) { status(DescribeAwsFailure(error)); }
        catch (Exception) { status(LocalizationManager.Text("AwsInvalidResponse")); }
        finally
        {
            bedrockSignIn.Dispose();
            bedrockSignIn = null;
            bedrockSignInPage = null;
            signingInOrOut = false;
            code(null);
            RefreshBedrockSteps();
            RefreshAiSurface();
        }
        return false;
    }

    private Uri? bedrockSignInPage;

    /// Only an https page from AWS's own answer is opened (checked in
    /// StartDeviceAuthorizationAsync).
    private bool OpenSignInPage()
    {
        if (bedrockSignInPage is null) return false;
        try { Process.Start(new ProcessStartInfo(bedrockSignInPage.AbsoluteUri) { UseShellExecute = true }); return true; }
        catch (Exception) { return false; }
    }

    private void AwsOpenSignInAgain_Click(object sender, RoutedEventArgs e) => OpenSignInPage();

    /// Why the last sign-in from the Insights tab failed, on its badge.
    private string? awsBadgeFailure;

    /// Sign in again from the Insights tab, to the portal already chosen, and
    /// go straight back to asking: the account, role and model stay as saved.
    private async void AiBedrockSignIn_Click(object sender, RoutedEventArgs e)
    {
        if (bedrockSignIn is not null) return;
        AwsSsoConfiguration configuration;
        try
        {
            configuration = AwsSession.SignedInConfiguration
                ?? new AwsSsoConfiguration(AgentSettings.BedrockStartUrl, AgentSettings.BedrockSsoRegion);
        }
        catch (AwsException error) { AiStatus.Text = awsBadgeFailure = DescribeAwsFailure(error); RefreshAiBedrockSignIn(); return; }
        awsBadgeFailure = null;
        AiStatus.Text = LocalizationManager.Text("BedrockOpeningBrowser");
        var signedIn = await SignInToAwsAsync(configuration, text => AiStatus.Text = text, code =>
        {
            AiBedrockUserCode.Text = AwsBadgeCode.Text = code ?? string.Empty;
            AiBedrockUserCode.Visibility = code is null ? Visibility.Collapsed : Visibility.Visible;
        });
        if (signedIn) { await ResumeBedrockAfterSignInAsync(); return; }
        // Stopped by the person is not a failure to report.
        if (AiStatus.Text != LocalizationManager.Text("BedrockSignInStopped")) awsBadgeFailure = AiStatus.Text;
        RefreshAiBedrockSignIn();
    }

    /// Bedrock stays on when the sign-in ends, so asking works at once. If an
    /// older version turned it off, test the saved choices again the way Save
    /// and test does, but only when the person had already agreed to send.
    private async Task ResumeBedrockAfterSignInAsync()
    {
        const string provider = nameof(AiProviderKind.Bedrock);
        var model = AgentSettings.AiModel(provider);
        if (AgentSettings.AiEnabled(provider)) AiStatus.Text = LocalizationManager.Text("AiBedrockSignedInAgain");
        else if (!AgentSettings.AiCloudConsent(provider) || model.Length == 0) AiStatus.Text = LocalizationManager.Text("AiBedrockFinishInSettings");
        else
        {
            AiStatus.Text = LocalizationManager.Text("TestingConnection");
            try
            {
                var configuration = new BedrockConfiguration(AgentSettings.BedrockRegion, model);
                await WithRoleCredentialsAsync(AgentSettings.BedrockAccountId, AgentSettings.BedrockRoleName, async credentials =>
                {
                    await Bedrock.ValidateAsync(configuration, credentials, lifetime.Token);
                    return true;
                });
                AgentSettings.SetAiEnabled(provider, true);
                NoteBedrockAnswer(AgentSettings.BedrockAccountId, model);
                AiStatus.Text = LocalizationManager.Text("AiBedrockSignedInAgain");
            }
            catch (OperationCanceledException) { }
            catch (AwsException error) { NoteBedrockRefusal(AgentSettings.BedrockAccountId, model, error); AiStatus.Text = DescribeAwsFailure(error); }
            catch (Exception error) when (IsNoConnection(error)) { AiStatus.Text = LocalizationManager.Text("AwsNotReached"); }
        }
        RefreshAiSurface();
        await ShowSignedInInSettingsAsync();
    }

    /// Settings still says that the sign-in ended, and has no account or role
    /// if it ended before they were listed. An empty text is filled in with
    /// the portal by RefreshBedrockSteps.
    private async Task ShowSignedInInSettingsAsync()
    {
        BedrockSignInStatus.Text = string.Empty;
        RefreshBedrockSteps();
        await LoadBedrockAccountsAsync();
        // Lists that were already filled stay chosen and fetch nothing.
        if (SelectedBedrockRole() is not null) await LoadBedrockModelsAsync();
    }

    /// Shown with "ready" while AWS may still go back on its first answer.
    private static string? BedrockFirstUseNote =>
        AgentSettings.AiEnabled(nameof(AiProviderKind.Bedrock))
        && AgentSettings.BedrockFirstUse.MayStillBeRefused(AgentSettings.BedrockAccountId, AgentSettings.AiModel(nameof(AiProviderKind.Bedrock)), DateTimeOffset.UtcNow)
            ? LocalizationManager.Text("BedrockJustStarted") : null;

    private static void NoteBedrockAnswer(string account, string model)
    {
        var use = AgentSettings.BedrockFirstUse;
        use.Answered(account, model, DateTimeOffset.UtcNow);
        AgentSettings.BedrockFirstUse = use;
    }

    private static void NoteBedrockRefusal(string account, string model, AwsException error)
    {
        if (error.Kind != AwsFailureKind.ModelNotEnabled) return;
        var use = AgentSettings.BedrockFirstUse;
        use.Refused(account, model);
        AgentSettings.BedrockFirstUse = use;
    }

    /// Bedrock was set up and agreed to, but the sign-in has ended (or an
    /// older version deleted it when it ended). Not after Sign out or Remove:
    /// those take the agreement away too.
    private bool BedrockNeedsSignIn =>
        SelectedAiProvider() == AiProviderKind.Bedrock
        && AgentSettings.AiCloudConsent(nameof(AiProviderKind.Bedrock))
        && AgentSettings.BedrockStartUrl.Length > 0 && AgentSettings.BedrockAccountId.Length > 0 && AgentSettings.BedrockRoleName.Length > 0
        && (bedrockSignInEnded || AwsSession.SignedInConfiguration is null);

    /// The sign-in box on the Insights tab, and Ask while it is needed.
    private void RefreshAiBedrockSignIn()
    {
        if (AiBedrockSignInPanel is null) return;
        var needed = BedrockNeedsSignIn;
        var signingIn = bedrockSignIn is not null;
        var showingCode = AiBedrockUserCode.Visibility == Visibility.Visible;
        AiBedrockSignInPanel.Visibility = needed ? Visibility.Visible : Visibility.Collapsed;
        AiProviderBadge.Visibility = needed ? Visibility.Collapsed : Visibility.Visible;
        AwsSignInBadge.Visibility = needed && !showingCode ? Visibility.Visible : Visibility.Collapsed;
        AwsCodeBadge.Visibility = needed && showingCode ? Visibility.Visible : Visibility.Collapsed;
        AwsSignInBadge.IsEnabled = !signingIn;
        AwsBadgeText.Text = awsBadgeFailure ?? LocalizationManager.Text("AwsSignInEndedShort");
        AwsBadgeAction.Text = LocalizationManager.Text(signingIn ? "BedrockOpeningBrowser" : "AwsClickToSignIn");
        // Two texts in a panel give a button no name of its own.
        System.Windows.Automation.AutomationProperties.SetName(AwsSignInBadge, $"{AwsBadgeText.Text} {AwsBadgeAction.Text}");
        AiBedrockSignInButton.Visibility = showingCode ? Visibility.Collapsed : Visibility.Visible;
        AiBedrockSignInButton.IsEnabled = !signingIn;
        AiBedrockCancelSignInButton.Visibility = signingIn ? Visibility.Visible : Visibility.Collapsed;
        EnableAsking();
    }

    /// Ask quietly whether the stored sign-in still works, so the Insights tab
    /// offers to sign in before a question fails. A network failure says
    /// nothing about the sign-in and changes nothing.
    private async Task CheckBedrockSignInAsync()
    {
        if (SelectedAiProvider() == AiProviderKind.Bedrock && !bedrockSignInEnded && bedrockSignIn is null
            && AwsSession.SignedInConfiguration is not null)
        {
            try { await AwsSession.EnsureSignedInAsync(lifetime.Token); }
            catch (AwsException error) when (error.Kind == AwsFailureKind.SignInRequired) { MarkBedrockSignInEnded(); return; }
            catch (Exception) { }
        }
        RefreshAiBedrockSignIn();
    }

    private void MarkBedrockSignInEnded()
    {
        bedrockSignInEnded = true;
        BedrockSignInStatus.Text = LocalizationManager.Text("AwsSignInRequired");
        AwsSession.DropCachedCredentials();
        RefreshBedrockSteps();
        RefreshAiSurface();
    }

    private void BedrockCancelSignIn_Click(object sender, RoutedEventArgs e) => bedrockSignIn?.Cancel();

    private void BedrockSignOut_Click(object sender, RoutedEventArgs e)
    {
        if (!SignOutOfAws()) { BedrockSignInStatus.Text = LocalizationManager.Text("BedrockSignOutFailed"); return; }
        // Signing out also withdraws the agreement to send, so the Insights
        // tab does not offer to sign back in.
        AgentSettings.SetAiCloudConsent(nameof(AiProviderKind.Bedrock), false);
        AiCloudConsent.IsChecked = false;
        BedrockSignInStatus.Text = LocalizationManager.Text("BedrockSignedOut");
        RefreshBedrockSteps();
        RefreshAiSurface();
    }

    /// Deletes the stored sign-in and turns Bedrock off.
    private bool SignOutOfAws()
    {
        try { AwsSession.SignOut(); }
        catch (Exception) { return false; }
        bedrockSignInEnded = false;
        AgentSettings.SetAiEnabled(nameof(AiProviderKind.Bedrock), false);
        AgentSettings.BedrockFirstUse = BedrockFirstUse.Parse(null);
        loadingBedrock = true;
        BedrockAccountChoice.ItemsSource = null;
        BedrockRoleChoice.ItemsSource = null;
        BedrockModelChoice.ItemsSource = null;
        loadingBedrock = false;
        return true;
    }

    /// Reads the four non-secret values of an IAM Identity Center profile from
    /// the file the person picks, normally %USERPROFILE%\.aws\config.
    private void BedrockReadCli_Click(object sender, RoutedEventArgs e)
    {
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".aws");
        var dialog = new Microsoft.Win32.OpenFileDialog
        {
            Title = LocalizationManager.Text("BedrockReadCli"),
            InitialDirectory = Directory.Exists(folder) ? folder : null,
            FileName = "config",
            Filter = "AWS CLI config|config|All files|*.*",
            CheckFileExists = true,
        };
        if (dialog.ShowDialog(this) != true) return;
        IReadOnlyList<AwsCliConfig.Profile> profiles;
        try
        {
            using var stream = File.OpenRead(dialog.FileName);
            var buffer = new byte[AwsCliConfig.MaximumBytes + 1];
            var read = 0;
            while (read < buffer.Length && stream.Read(buffer, read, buffer.Length - read) is var n and > 0) read += n;
            profiles = AwsCliConfig.Profiles(buffer[..read]);
        }
        catch (Exception) { profiles = []; }
        if (profiles.Count == 0) { BedrockSignInStatus.Text = LocalizationManager.Text("BedrockNoCliProfiles"); return; }
        if (profiles.Count == 1) { ApplyCliProfile(profiles[0]); return; }
        var menu = new ContextMenu { PlacementTarget = BedrockReadCliButton, Placement = System.Windows.Controls.Primitives.PlacementMode.Bottom };
        foreach (var profile in profiles)
        {
            var item = new MenuItem { Header = profile.Name };
            item.Click += (_, _) => ApplyCliProfile(profile);
            menu.Items.Add(item);
        }
        menu.IsOpen = true;
    }

    private void ApplyCliProfile(AwsCliConfig.Profile profile)
    {
        loadingBedrock = true;
        BedrockStartUrl.Text = AwsSsoConfiguration.NormalizedStartUrl(profile.StartUrl);
        SelectRegion(BedrockSsoRegionChoice, profile.SsoRegion);
        loadingBedrock = false;
        preferredAccount = profile.AccountId;
        preferredRole = profile.RoleName;
        BedrockSignInStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("BedrockCliProfileRead"), profile.Name);
        RefreshBedrockSteps();
        if (AwsSession.SignedInConfiguration is not null) _ = LoadBedrockAccountsAsync();
    }

    private async Task LoadBedrockAccountsAsync()
    {
        try
        {
            var accounts = await AwsSession.AccountsAsync(lifetime.Token);
            var items = accounts.Select(account => new AccountItem(account.AccountId,
                account.AccountName == account.AccountId ? account.AccountId : $"{account.AccountName} ({account.AccountId})")).ToList();
            var want = preferredAccount ?? NullIfEmpty(AgentSettings.BedrockAccountId);
            loadingBedrock = true;
            BedrockAccountChoice.ItemsSource = items;
            loadingBedrock = false;
            // Chosen for them when there is only one.
            BedrockAccountChoice.SelectedItem = items.FirstOrDefault(item => item.Id == want) ?? (items.Count == 1 ? items[0] : null);
            if (items.Count == 0) BedrockSignInStatus.Text = LocalizationManager.Text("BedrockNoAccounts");
        }
        catch (OperationCanceledException) { }
        catch (AwsException error) { HandleBedrockSetupFailure(error); }
        catch (Exception error) when (IsNoConnection(error)) { BedrockSignInStatus.Text = LocalizationManager.Text("AwsNotReached"); }
        RefreshBedrockSteps();
    }

    private async void BedrockAccountChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (loadingBedrock) return;
        loadingBedrock = true;
        BedrockRoleChoice.ItemsSource = null;
        loadingBedrock = false;
        RefreshBedrockSteps();
        if (SelectedBedrockAccount() is not { } account) return;
        try
        {
            var roles = await AwsSession.RolesAsync(account, lifetime.Token);
            if (SelectedBedrockAccount() != account) return;
            var want = preferredRole ?? NullIfEmpty(AgentSettings.BedrockRoleName);
            loadingBedrock = true;
            BedrockRoleChoice.ItemsSource = roles;
            loadingBedrock = false;
            BedrockRoleChoice.SelectedItem = roles.FirstOrDefault(role => role == want) ?? (roles.Count == 1 ? roles[0] : null);
            if (roles.Count == 0) BedrockSignInStatus.Text = LocalizationManager.Text("BedrockNoRoles");
        }
        catch (OperationCanceledException) { }
        catch (AwsException error) { HandleBedrockSetupFailure(error); }
        catch (Exception error) when (IsNoConnection(error)) { BedrockSignInStatus.Text = LocalizationManager.Text("AwsNotReached"); }
        RefreshBedrockSteps();
    }

    private void BedrockRoleChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (loadingBedrock) return;
        InvalidateBedrockIfChanged();
        RefreshBedrockSteps();
        if (SelectedBedrockRole() is not null) _ = LoadBedrockModelsAsync();
    }

    private void BedrockRegionChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (loadingBedrock) return;
        InvalidateBedrockIfChanged();
        if (SelectedBedrockRole() is not null) _ = LoadBedrockModelsAsync();
    }

    private void BedrockModelChoice_Changed(object sender, SelectionChangedEventArgs e)
    {
        if (loadingBedrock) return;
        // SelectionChanged fires before the text follows the selection.
        Dispatcher.BeginInvoke(() => { InvalidateBedrockIfChanged(); RefreshBedrockSteps(); });
    }

    private void BedrockModelChoice_LostKeyboardFocus(object sender, System.Windows.Input.KeyboardFocusChangedEventArgs e)
    {
        InvalidateBedrockIfChanged();
        RefreshBedrockSteps();
    }

    /// Opening Settings fills the lists again, which must not undo a setup
    /// that works: only a real change asks for Save and test again.
    private void InvalidateBedrockIfChanged()
    {
        if (loadingSettings || loadingBedrock || SelectedAiProvider() != AiProviderKind.Bedrock) return;
        if (!AgentSettings.AiEnabled(nameof(AiProviderKind.Bedrock))) return;
        if (SelectedBedrockAccount() == AgentSettings.BedrockAccountId && SelectedBedrockRole() == AgentSettings.BedrockRoleName
            && SelectedRegion(BedrockRegionChoice) == AgentSettings.BedrockRegion
            && SelectedBedrockModel() == AgentSettings.AiModel(nameof(AiProviderKind.Bedrock))) return;
        InvalidateSelectedAiConfiguration();
    }

    /// What the Region offers, or null when it could not be read.
    private async Task<BedrockCatalog?> LoadBedrockModelsAsync()
    {
        if (SelectedBedrockAccount() is not { } account || SelectedBedrockRole() is not { } role || SelectedRegion(BedrockRegionChoice) is not { } region) return null;
        var generation = ++bedrockModelGeneration;
        BedrockCatalog? listed = null;
        BedrockModelStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("BedrockListingModels"), region);
        try
        {
            var catalog = await WithRoleCredentialsAsync(account, role, credentials => Bedrock.CatalogAsync(region, credentials, lifetime.Token));
            if (generation != bedrockModelGeneration) return null;
            listed = catalog;
            var chosen = SelectedBedrockModel();
            if (chosen.Length == 0) chosen = AgentSettings.AiModel(nameof(AiProviderKind.Bedrock));
            if (chosen.Length == 0 || !catalog.Models.Contains(chosen) && AgentSettings.AiModel(nameof(AiProviderKind.Bedrock)) != chosen)
                chosen = catalog.Preferred() ?? chosen;
            loadingBedrock = true;
            BedrockModelChoice.ItemsSource = catalog.Models;
            BedrockModelChoice.Text = chosen;
            loadingBedrock = false;
            BedrockModelStatus.Text = catalog.Models.Count == 0
                ? LocalizationManager.Text("BedrockNoModels")
                : string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("BedrockModelsFound"), catalog.Models.Count, region);
            InvalidateBedrockIfChanged();
        }
        catch (OperationCanceledException) { }
        catch (AwsException error)
        {
            if (generation != bedrockModelGeneration) return null;
            BedrockModelStatus.Text = DescribeAwsFailure(error) + " " + LocalizationManager.Text("BedrockModelHint");
            if (error.Kind == AwsFailureKind.SignInRequired) HandleBedrockSetupFailure(error);
        }
        catch (Exception error) when (IsNoConnection(error))
        {
            if (generation != bedrockModelGeneration) return null;
            BedrockModelStatus.Text = LocalizationManager.Text("AwsNotReached");
        }
        RefreshBedrockSteps();
        return listed;
    }

    /// AWS could not be reached at all. These lists are filled from event
    /// handlers, where an exception nobody catches closes the app.
    private static bool IsNoConnection(Exception error) => error is System.Net.Http.HttpRequestException or IOException;

    /// The sign-in has ended (revoked, or the refresh token expired): say so
    /// where the sign-in is, and show step 1 again. Bedrock stays on and the
    /// choices stay saved; this used to sign out, which turned Bedrock off and
    /// sent the person through every step again.
    private void HandleBedrockSetupFailure(AwsException error)
    {
        BedrockSignInStatus.Text = DescribeAwsFailure(error);
        if (error.Kind == AwsFailureKind.SignInRequired) MarkBedrockSignInEnded();
    }

    /// Role credentials live in memory for their hour or so; if AWS says they
    /// have expired anyway, they are fetched again once.
    private async Task<T> WithRoleCredentialsAsync<T>(string account, string role, Func<AwsCredentials, Task<T>> call)
    {
        try { return await call(await AwsSession.CredentialsAsync(account, role, lifetime.Token)); }
        catch (AwsException error) when (error.Kind == AwsFailureKind.CredentialsExpired)
        {
            AwsSession.DropCachedCredentials();
            return await call(await AwsSession.CredentialsAsync(account, role, lifetime.Token));
        }
    }

    private async Task SaveTestBedrockAsync()
    {
        if (AiCloudConsent.IsChecked != true) { AiSettingsStatus.Text = LocalizationManager.Text("CloudConsentRequired"); return; }
        if (SelectedBedrockAccount() is not { } account || SelectedBedrockRole() is not { } role)
        { AiSettingsStatus.Text = LocalizationManager.Text("BedrockNeedsRole"); return; }
        AiSettingsStatus.Text = LocalizationManager.Text("TestingConnection");
        const string provider = nameof(AiProviderKind.Bedrock);
        try
        {
            var configuration = new BedrockConfiguration(SelectedRegion(BedrockRegionChoice) ?? "", SelectedBedrockModel());
            await WithRoleCredentialsAsync(account, role, async credentials =>
            {
                await Bedrock.ValidateAsync(configuration, credentials, lifetime.Token);
                return true;
            });
            AgentSettings.AiProvider = provider;
            AgentSettings.SetAiModel(provider, configuration.Model);
            AgentSettings.BedrockRegion = configuration.Region;
            AgentSettings.BedrockAccountId = account;
            AgentSettings.BedrockRoleName = role;
            AgentSettings.SetAiCloudConsent(provider, true);
            AgentSettings.SetAiEnabled(provider, true);
            preferredAccount = preferredRole = null;
            NoteBedrockAnswer(account, configuration.Model);
            AiSettingsStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AiReady"), ProviderName(AiProviderKind.Bedrock), configuration.Model)
                + (BedrockFirstUseNote is { } note ? Environment.NewLine + note : "");
        }
        catch (OperationCanceledException) { AgentSettings.SetAiEnabled(provider, false); }
        catch (AwsException error)
        {
            AgentSettings.SetAiEnabled(provider, false);
            NoteBedrockRefusal(account, SelectedBedrockModel(), error);
            AiSettingsStatus.Text = DescribeAwsFailure(error);
            if (error.Kind == AwsFailureKind.SignInRequired) HandleBedrockSetupFailure(error);
        }
        catch (Exception error) when (IsNoConnection(error))
        {
            AgentSettings.SetAiEnabled(provider, false);
            AiSettingsStatus.Text = LocalizationManager.Text("AwsNotReached");
        }
        RefreshBedrockSteps();
        RefreshAiSurface();
    }

    /// One question, with the saved account, role, Region and model.
    private Task<AiReply> AskBedrockAsync(string model, AiInsightContext context, IReadOnlyList<AiConversationMessage> prior,
        string question, CancellationToken cancellationToken)
    {
        var account = AgentSettings.BedrockAccountId;
        var role = AgentSettings.BedrockRoleName;
        if (account.Length == 0 || role.Length == 0) throw new AwsException(AwsFailureKind.SignInRequired);
        var configuration = new BedrockConfiguration(AgentSettings.BedrockRegion, model);
        return WithRoleCredentialsAsync(account, role,
            credentials => Bedrock.ChatAsync(configuration, credentials, context, prior, question, cancellationToken));
    }

    /// What happened, in the reader's language. AWS's own reason is shown only
    /// where it helps (access refused, request rejected), and has already lost
    /// its ARNs and account ids.
    private static string DescribeAwsFailure(AwsException error)
    {
        string Text(string key) => LocalizationManager.Text(key);
        string Format(string key, object value) => string.Format(CultureInfo.CurrentCulture, Text(key), value);
        return error.Kind switch
        {
            AwsFailureKind.InvalidStartUrl => Text("AwsInvalidStartUrl"),
            AwsFailureKind.InvalidRegion => Text("AwsInvalidRegion"),
            AwsFailureKind.IdentityCenterNotFound => Text("AwsIdentityCenterNotFound"),
            AwsFailureKind.InvalidModel => Text("AwsInvalidModel"),
            AwsFailureKind.ResponseTooLarge => Text("AwsResponseTooLarge"),
            AwsFailureKind.SignInRequired => Text("AwsSignInRequired"),
            AwsFailureKind.SignInExpired => Text("AwsSignInExpired"),
            AwsFailureKind.SignInDenied => Text("AwsSignInDenied"),
            AwsFailureKind.SignInTimedOut => Text("AwsSignInTimedOut"),
            AwsFailureKind.CredentialsExpired => Text("AwsCredentialsExpired"),
            AwsFailureKind.RoleDenied => Text("AwsRoleDenied"),
            AwsFailureKind.AccessDenied => error.Reason.Length > 0 ? Format("AwsAccessDeniedReason", error.Reason) : Text("AwsAccessDenied"),
            AwsFailureKind.ModelNotEnabled => Format("AwsModelNotEnabled", error.Reason),
            AwsFailureKind.Rejected => error.Reason.Length > 0 ? Format("AwsRejectedReason", error.Reason) : Text("AwsRejected"),
            AwsFailureKind.Throttled => Text("AwsThrottled"),
            AwsFailureKind.OutputLimitReached => Format("AwsOutputLimit", error.Tokens ?? BedrockClient.MaximumOutputTokens),
            AwsFailureKind.Empty => Text("AwsEmpty"),
            AwsFailureKind.HttpStatus => Format("AwsHttpStatus", error.StatusCode ?? 0),
            AwsFailureKind.Timeout => Text("AwsTimeout"),
            _ => Text("AwsInvalidResponse"),
        };
    }
}
