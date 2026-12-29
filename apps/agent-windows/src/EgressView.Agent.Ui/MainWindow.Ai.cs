using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Windows;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// Asking the AI, and going from a sentence of its answer to the records
/// behind it (P3-219).
public partial class MainWindow
{
    /// Everything a question carries. The threat lists are read for each
    /// question: they are not on this tab, and "nothing stands out" must not
    /// be said without them.
    private async Task<(AiInsightContext? Context, string? PeriodNote)> CompleteAiContextAsync(string? question, CancellationToken cancellationToken)
    {
        // Another period than the window's, when the question names one. If it
        // cannot be read, the window's is used and the note says so.
        string? note = null;
        if (question is not null && AiQuestionPeriod.Read(question, DateTimeOffset.UtcNow, TimeZoneInfo.Local) is { } period)
        {
            try
            {
                var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "asked-period", from = period.From, to = period.To }), cancellationToken, TimeSpan.FromMinutes(2));
                using var document = JsonDocument.Parse(response);
                EnsureAccepted(document.RootElement);
                var asked = document.RootElement.GetProperty("data").Deserialize<AskedPeriodData>() ?? throw new InvalidDataException();
                return (AiInsightContextBuilder.Build(asked.Current, asked.Previous, honeypots: HoneypotsOf(asked.Current), threats: asked.Threats),
                    PeriodNote(period, asked.Current));
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception) { note = LocalizationManager.Text("AiPeriodUnread"); }
        }
        return (await WindowAiContextAsync(), note);
    }

    private static string At(DateTimeOffset at) => at.LocalDateTime.ToString("g", CultureInfo.CurrentCulture);

    /// Since when there are records, where they do not cover the whole period.
    internal static string? RecordedFromNote(PeriodAnalysis analysis)
    {
        string Text(string key, params object[] values) => string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(key), values);
        return (analysis.ConnectionsRecordedFrom, analysis.BytesRecordedFrom) switch
        {
            (null, null) => null,
            ({ } connections, { } bytes) when connections >= analysis.To && bytes >= analysis.To => Text("RecordsNone"),
            ({ } connections, var bytes) when connections >= analysis.To => Text("RecordsBytesOnly", At(bytes ?? analysis.From)),
            ({ } connections, { } bytes) when connections == bytes => Text("RecordsFrom", At(connections)),
            ({ } connections, var bytes) => Text("RecordsFromApart", At(connections), At(bytes ?? analysis.From)),
            (null, { } bytes) => Text("RecordsFrom", At(bytes)),
        };
    }

    /// Which period was analyzed, and what of it this PC has no records of.
    internal static string PeriodNote(AiQuestionPeriod period, PeriodAnalysis analysis)
    {
        var note = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(period.Clamped ? "AiPeriodClamped" : "AiPeriodAsked"), At(period.From), At(period.To));
        return RecordedFromNote(analysis) is { } records ? note + Environment.NewLine + records : note;
    }

    /// The conversation the note is about: it goes away with that one.
    private Guid periodNoteFor;

    internal void ShowPeriodNote(string? note)
    {
        periodNoteFor = activeConversationId;
        AiPeriodNote.Text = note ?? "";
        AiPeriodNote.Visibility = note is null ? Visibility.Collapsed : Visibility.Visible;
    }

    private AiInsightHoneypots? HoneypotsOf(PeriodAnalysis period) => shownDecoyWatch is not { State: not null } watch ? null
        : AiInsightHoneypots.From(watch.State == DecoyWatch.Watching, watch.State == DecoyWatch.SwitchedOff ? [] : watch.Attempts, period.From, period.To);

    private async Task<AiInsightContext?> WindowAiContextAsync()
    {
        if (currentAnalysis is not { } current || previousAnalysis is not { } previous) return null;
        ThreatReport? threats = null;
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "threats", minutes = (int)Math.Round((current.To - current.From).TotalMinutes) }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            threats = document.RootElement.GetProperty("data").Deserialize<ThreatReport>();
        }
        catch (OperationCanceledException) { throw; }
        // Sent as not checked, and the answer says so.
        catch (Exception) { }
        return AiInsightContextBuilder.Build(current, previous, honeypots: HoneypotsOf(current), threats: threats);
    }

    private async void AnalyzeAi_Click(object sender, RoutedEventArgs e) => await AskAiAsync(LocalizationManager.Text("AiAnalyzeQuestion"), readsPeriod: false);
    /// The label is the question itself, so what is sent is what the button says.
    private async void SummarizeAi_Click(object sender, RoutedEventArgs e) => await AskAiAsync(LocalizationManager.Text("AiSummarize"), readsPeriod: false);
    private async void AskAi_Click(object sender, RoutedEventArgs e) => await AskAiAsync(AiQuestion.Text);

    private void AiQuestion_TextChanged(object sender, System.Windows.Controls.TextChangedEventArgs e) => EnableAsking();

    private void EnableAsking()
    {
        if (AiAskButtons is null) return;
        InsightPickers.IsEnabled = !StopAiButton.IsEnabled && !switchingAi;
        AiAskButtons.IsEnabled = InsightPickers.IsEnabled && !BedrockNeedsSignIn;
        AskAiButton.IsEnabled = !string.IsNullOrWhiteSpace(AiQuestion.Text);
    }

    /// <param name="readsPeriod">Off for the buttons, which are about the period selected in the window.</param>
    private async Task AskAiAsync(string asked, bool readsPeriod = true)
    {
        if (StopAiButton.IsEnabled || switchingAi) return;
        if (!AgentSettings.AiEnabled(SelectedAiProvider().ToString()) || currentAnalysis is null || previousAnalysis is null)
        { AiStatus.Text = LocalizationManager.Text("ConfigureAiFirst"); return; }
        if (BedrockNeedsSignIn) { AiStatus.Text = LocalizationManager.Text("AwsSignInRequired"); RefreshAiBedrockSignIn(); return; }
        var provider = SelectedAiProvider(); var model = SelectedAiModel(); var question = asked.Trim();
        aiRequest?.Cancel(); aiRequest?.Dispose(); aiRequest = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        StopAiButton.IsEnabled = true;
        EnableAsking();
        AiStatus.Text = LocalizationManager.Text("Analyzing");
        ShowPeriodNote(null);
        try
        {
            var (complete, note) = await CompleteAiContextAsync(readsPeriod ? question : null, aiRequest.Token);
            if (complete is not { } context) { AiStatus.Text = LocalizationManager.Text("ConfigureAiFirst"); return; }
            ShowPeriodNote(note);
            var prior = CurrentConversation();
            // Refused before the question is, not after.
            aiClient.BuildPreview(provider, model, context, prior, question);
            aiRequest.Token.ThrowIfCancellationRequested();
            var key = provider is AiProviderKind.Ollama or AiProviderKind.Bedrock ? null : WindowsCredentialVault.Load(provider.ToString());
            // Said here rather than left to the provider to refuse: a missing
            // key and a rejected one need different actions from the reader.
            if (provider is not (AiProviderKind.Ollama or AiProviderKind.Bedrock) && string.IsNullOrWhiteSpace(key))
                throw new AiRequestException(AiFailureKind.MissingKey, "No API key is stored for this provider.");
            var reply = provider == AiProviderKind.Bedrock
                ? await AskBedrockAsync(model, context, prior, question, aiRequest.Token)
                : await aiClient.ChatAsync(provider, model, key, AgentSettings.OllamaEndpoint, context, prior, question, aiRequest.Token);
            var read = AiEvidenceReader.Read(reply.Text, question, context);
            aiHistory.Append(new AiConversationMessage(Guid.NewGuid(), activeConversationId, "user", question, DateTimeOffset.UtcNow, provider.ToString(), model));
            aiHistory.Append(new AiConversationMessage(Guid.NewGuid(), activeConversationId, "assistant", read.Text, DateTimeOffset.UtcNow,
                provider.ToString(), model, reply.InputTokens, reply.OutputTokens, reply.EstimatedCostUsd) { Evidence = read.Evidence, Verdict = read.Verdict });
            if (AiQuestion.Text.Trim() == question) AiQuestion.Clear();
            AiStatus.Text = LocalizationManager.Text("AnalysisComplete");
            RefreshAiSurface();
        }
        catch (OperationCanceledException) { AiStatus.Text = LocalizationManager.Text("AnalysisStopped"); }
        catch (Exception exception)
        {
            AiStatus.Text = DescribeAiFailure(exception, provider);
            // The question stays in the box; the Insights tab offers the sign-in.
            if (exception is AwsException { Kind: AwsFailureKind.SignInRequired }) MarkBedrockSignInEnded();
            // The test had passed, so asking again stays possible, but "ready"
            // must not stand there without the note.
            if (exception is AwsException { Kind: AwsFailureKind.ModelNotEnabled } refused)
            {
                NoteBedrockRefusal(AgentSettings.BedrockAccountId, model, refused);
                NoteBedrockAnswer(AgentSettings.BedrockAccountId, model);
                RefreshAiSurface();
            }
        }
        finally { StopAiButton.IsEnabled = false; EnableAsking(); }
    }

    /// The very text a question would carry now, before it is asked.
    private async void AiSent_Click(object sender, RoutedEventArgs e)
    {
        AiPreview.Text = "…";
        AiSentPopup.IsOpen = true;
        AiPreview.Focus();
        var typed = !string.IsNullOrWhiteSpace(AiQuestion.Text);
        var question = typed ? AiQuestion.Text : LocalizationManager.Text("AiAnalyzeQuestion");
        // This box shows exactly what would be sent. A .NET message in it reads
        // as part of that payload, which is the one thing it must never do.
        try
        {
            AiPreview.Text = (await CompleteAiContextAsync(typed ? question : null, lifetime.Token)).Context is { } context
                ? aiClient.BuildPreview(SelectedAiProvider(), SelectedAiModel(), context, CurrentConversation(), question) : "";
        }
        catch (OperationCanceledException) { }
        catch (Exception exception) { AiPreview.Text = DescribeAiFailure(exception, SelectedAiProvider()); }
    }

    private void AiSentPopup_KeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key != System.Windows.Input.Key.Escape) return;
        e.Handled = true;
        AiSentPopup.IsOpen = false;
        AiSentLink.Focus();
    }

    private string? shownConversation;

    /// Drawn again only when it changed: this tab refreshes every few seconds,
    /// and a redraw would take the keyboard off the card it is on.
    internal void ShowConversation(IReadOnlyList<AiMessageRow> messages)
    {
        var shown = $"{LocalizationManager.Text("Copy")}|{activeConversationId}|{string.Join(",", messages.Select(message => message.Id))}";
        if (shown == shownConversation) return;
        shownConversation = shown;
        AiConversation.ItemsSource = messages;
    }

    /// The record behind a sentence: the page about a candidate, the honeypot
    /// card, or the connections it was counted from.
    internal void OpenAiEvidence(AiQuote quote)
    {
        if (quote.Evidence.Candidate is { } candidate) OpenInvestigation(new(candidate), quote);
        else if (quote.Evidence.Kind == AiEvidenceKind.Honeypot) OpenHoneypots();
        else if (quote.Evidence.OpensLog) _ = ShowEvidenceLogAsync(quote);
    }

    private AiQuote? investigationQuote;

    private async Task ShowInvestigationQuoteAsync(AiQuote? quote)
    {
        investigationQuote = quote;
        InvestigationQuote.Visibility = quote is null ? Visibility.Collapsed : Visibility.Visible;
        InvestigationQuote.Child = quote is null ? null : AiAnswerView.QuoteBar(quote, null, false);
        InvestigationBack.SetResourceReference(ContentProperty, quote is null ? "InvestigationBack" : "AiBackToAnswer");
        if (quote is not { Evidence.Candidate: { } candidate }) return;
        OutboundCandidateDetail? detail = null;
        // The page itself says when it could not be read.
        try { detail = await InvestigationDetailAsync(candidate); } catch (Exception) { }
        if (investigationQuote != quote) return;
        var now = detail?.Evidence;
        InvestigationQuote.Child = AiAnswerView.QuoteBar(quote, now is null ? "—" : ByteText.Of(now.BytesOut),
            now is { RawHistoryIsPartial: true } && now.BytesOut < candidate.BytesOut);
    }

    /// Set while the connection log shows one record of an answer. Its rows
    /// are of a time that can be over, so the log does not follow meanwhile.
    private AiQuote? logQuote;
    private System.Windows.IInputElement? evidenceOpener;

    private async Task ShowEvidenceLogAsync(AiQuote quote)
    {
        evidenceOpener = System.Windows.Input.Keyboard.FocusedElement;
        ConnectionGrid.SelectedItem = null;
        logQuote = quote;
        RecentFlows.Clear();
        LogStatus.Text = "";
        LogHead.Visibility = Visibility.Collapsed;
        EvidenceHead.Visibility = Visibility.Visible;
        Head(null);
        SelectTab(ConnectionLogTab);
        try
        {
            var response = await AgentIpcClient.RequestAsync(JsonSerializer.Serialize(new { v = 1, op = "ai-evidence", evidence = quote.Evidence with { Candidate = null } }), lifetime.Token);
            using var document = JsonDocument.Parse(response);
            var found = document.RootElement.GetProperty("data").Deserialize<AiEvidenceConnections>() ?? throw new InvalidDataException();
            if (logQuote != quote) return;
            var now = DateTimeOffset.UtcNow;
            foreach (var flow in found.Rows) RecentFlows.Add(new(flow, true, now));
            Head(found);
            LogStatus.Text = string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text("AiEvidenceRowsFormat"), found.Rows.Count, found.Connections);
        }
        catch (Exception exception)
        {
            if (logQuote != quote) return;
            Head(null, failed: true);
            LogStatus.Text = AgentFailure.Connection(exception);
        }

        void Head(AiEvidenceConnections? found, bool failed = false) => EvidenceHead.Child = AiAnswerView.LogHeader(quote, found, () =>
        {
            var opener = evidenceOpener;
            LeaveEvidenceLog();
            SelectTab(InsightsTab);
            Dispatcher.BeginInvoke(() => { if (opener is FrameworkElement { IsLoaded: true }) opener.Focus(); }, System.Windows.Threading.DispatcherPriority.Loaded);
        }, () =>
        {
            LeaveEvidenceLog();
            _ = RefreshFlowsAsync();
        }, failed);
    }

    private void LeaveEvidenceLog()
    {
        if (logQuote is null) return;
        logQuote = null;
        evidenceOpener = null;
        EvidenceHead.Child = null;
        EvidenceHead.Visibility = Visibility.Collapsed;
        LogHead.Visibility = Visibility.Visible;
        RecentFlows.Clear();
        ApplyLogFilter();
        ReconcileLogStream();
        ShowPeriodWhereItApplies();
    }
}
