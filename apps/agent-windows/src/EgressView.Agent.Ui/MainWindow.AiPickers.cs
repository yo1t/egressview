using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// Provider, Region and model at the top of the Insights tab.
///
/// They show and change the boxes in Settings > AI, which stay the only place
/// a choice is kept. A change is tested at once, but only where sending was
/// already agreed to in Settings; otherwise the person is sent there.
public partial class MainWindow
{
    private bool fillingAiPickers;
    private bool switchingAi;
    // What the last change here is doing or came to, and for which provider.
    private (AiProviderKind Provider, string Text)? aiPickerNote;

    private string? AiPickerNote => aiPickerNote is { } note && note.Provider == SelectedAiProvider() ? note.Text : null;

    private void SetAiPickerNote(string? text)
    {
        aiPickerNote = text is null ? null : (SelectedAiProvider(), text);
        RefreshAiSurface();
    }

    private void RefreshAiPickers()
    {
        if (InsightModelChoice is null || AiProviderChoice is null || BedrockModelChoice is null) return;
        var provider = SelectedAiProvider();
        var bedrock = provider == AiProviderKind.Bedrock;
        var roleChosen = SelectedBedrockAccount() is not null && SelectedBedrockRole() is not null;
        fillingAiPickers = true;
        try
        {
            InsightProviderChoice.SelectedIndex = AiProviderChoice.SelectedIndex;

            // Which Region answers decides which models there are. Without an
            // account and a role there is nothing to list yet.
            InsightRegionChoice.Visibility = bedrock && (roleChosen || AgentSettings.BedrockAccountId.Length > 0 && AgentSettings.BedrockRoleName.Length > 0)
                ? Visibility.Visible : Visibility.Collapsed;
            if (!InsightRegionChoice.IsDropDownOpen && SelectedRegion(InsightRegionChoice) != SelectedRegion(BedrockRegionChoice) || InsightRegionChoice.ItemsSource is null)
                SelectRegion(InsightRegionChoice, SelectedRegion(BedrockRegionChoice));

            var current = SelectedAiModel();
            var models = ((bedrock ? BedrockModelChoice : AiModelChoice).ItemsSource as IEnumerable<string>)?.ToList() ?? [];
            // A model typed in Settings is listed too. One that the Region just
            // chosen does not offer is not: the empty box asks for another.
            if (current.Length > 0 && !models.Contains(current)
                && (models.Count == 0 || AgentSettings.AiEnabled(provider.ToString()) && AgentSettings.AiModel(provider.ToString()) == current))
                models.Insert(0, current);
            if (!InsightModelChoice.IsDropDownOpen)
            {
                // Replaced only when it differs, so that the item under the
                // pointer stays the same object.
                if (InsightModelChoice.ItemsSource is not IEnumerable<string> shown || !shown.SequenceEqual(models)) InsightModelChoice.ItemsSource = models;
                InsightModelChoice.SelectedItem = models.Contains(current) ? current : null;
            }
            InsightModelChoice.Visibility = models.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        finally { fillingAiPickers = false; }
        InsightRegionChoice.IsEnabled = roleChosen && !BedrockNeedsSignIn;
        InsightModelChoice.IsEnabled = !bedrock || roleChosen && !BedrockNeedsSignIn;
    }

    private void InsightProviderChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (fillingAiPickers || switchingAi || InsightProviderChoice.SelectedIndex < 0) return;
        // Filling the model box for the other provider is not a change to it,
        // so one that already works stays on.
        var wasLoading = loadingSettings; loadingSettings = true;
        try { AiProviderChoice.SelectedIndex = InsightProviderChoice.SelectedIndex; }
        finally { loadingSettings = wasLoading; }
        var provider = SelectedAiProvider();
        var ready = AgentSettings.AiEnabled(provider.ToString());
        if (ready) AgentSettings.AiProvider = provider.ToString();
        SetAiPickerNote(ready || BedrockNeedsSignIn ? null : LocalizationManager.Text("AiSwitchFinishInSettings"));
        if (provider == AiProviderKind.Bedrock) _ = CheckBedrockSignInAsync();
    }

    private void InsightRegionChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    { if (!fillingAiPickers && SelectedRegion(InsightRegionChoice) is { } region) _ = SwitchBedrockRegionAsync(region); }

    private void InsightModelChoice_SelectionChanged(object sender, SelectionChangedEventArgs e)
    { if (!fillingAiPickers && InsightModelChoice.SelectedItem is string model) _ = SwitchAiModelAsync(model); }

    private Task SwitchBedrockRegionAsync(string region) => SwitchAiAsync(async () =>
    {
        // Empty after a Region that did not offer it: start from the saved one.
        var model = SelectedBedrockModel() is { Length: > 0 } shown ? shown : AgentSettings.AiModel(nameof(AiProviderKind.Bedrock));
        loadingBedrock = true;
        SelectRegion(BedrockRegionChoice, region);
        loadingBedrock = false;
        InvalidateBedrockIfChanged();
        SetAiPickerNote(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("BedrockListingModels"), region));
        // No list means that it could not be read; the test then says why.
        if (await LoadBedrockModelsAsync() is { Models.Count: > 0 } catalog && model.Length > 0)
        {
            var same = catalog.Counterpart(model);
            ChooseBedrockModel(same ?? "");
            if (same is null)
            {
                SetAiPickerNote(string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AiModelNotInRegion"), region));
                return;
            }
        }
        await TestSwitchedAiAsync();
    });

    private Task SwitchAiModelAsync(string model) => SwitchAiAsync(async () =>
    {
        if (SelectedAiProvider() == AiProviderKind.Bedrock) ChooseBedrockModel(model);
        else
        {
            AiModelChoice.SelectedItem = model;
            AiModelChoice.Text = model;
        }
        await TestSwitchedAiAsync();
    });

    private void ChooseBedrockModel(string model)
    {
        loadingBedrock = true;
        BedrockModelChoice.Text = model;
        loadingBedrock = false;
        InvalidateBedrockIfChanged();
        RefreshBedrockSteps();
    }

    /// One change at a time, with asking and the boxes off until it is done.
    private async Task SwitchAiAsync(Func<Task> change)
    {
        if (switchingAi) return;
        switchingAi = true;
        try { SetAiPickerNote(null); await change(); }
        finally { switchingAi = false; RefreshAiSurface(); }
    }

    /// The same as Save and test in Settings, only where sending was agreed to.
    private async Task TestSwitchedAiAsync()
    {
        var provider = SelectedAiProvider();
        if (BedrockNeedsSignIn) { SetAiPickerNote(null); return; }
        if (provider != AiProviderKind.Ollama && !(AgentSettings.AiCloudConsent(provider.ToString()) && AiCloudConsent.IsChecked == true))
        { SetAiPickerNote(LocalizationManager.Text("AiSwitchFinishInSettings")); return; }
        SetAiPickerNote(LocalizationManager.Text("TestingConnection"));
        await SaveTestAiAsync();
        SetAiPickerNote(AgentSettings.AiEnabled(provider.ToString()) || BedrockNeedsSignIn ? null : AiSettingsStatus.Text);
    }
}
