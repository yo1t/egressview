using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// The candidates of the last 14 days (P3-192, P3-193 phase 2), below today's
/// in the same card of Insights.
///
/// Lives in Insights, not in the overview card's detail: fourteen days do not
/// belong beside a period picker, and a list the pointer has to rest on to see
/// is a list nobody finds. The card keeps <see cref="Summary"/>.
internal static class OutboundCandidatesView
{
    /// Opens short because the AI conversation sits below it on the same screen.
    internal const int CollapsedCount = 10;

    /// One line for the overview card. A low share keeps its warning here,
    /// because a count alone would read as all there is.
    internal static string Summary(OutboundCandidateReport report) => report.State switch
    {
        OutboundCandidateState.Learning => LocalizationManager.Text("WorthALookLearningSummary"),
        OutboundCandidateState.LowByteCoverage => Format("WorthALookLowCoverageSummaryFormat", report.Total),
        _ => report.Total == 0 ? LocalizationManager.Text("WorthALookNothingSummary")
            : Format("WorthALookCountSummaryFormat", report.Total, Unanswered(report)),
    };

    /// The person's answer to one candidate: a verdict, or null to take it
    /// back, and the note, null to keep the one already there.
    internal delegate void Answer(OutboundCandidate candidate, OutboundCandidateVerdict? verdict, string? note);

    /// Of those listed, how many have no answer yet.
    internal static int Unanswered(OutboundCandidateReport report)
    {
        var answered = report.Judgments.Select(judgment => judgment.CandidateId).ToHashSet(StringComparer.Ordinal);
        return report.Candidates.Count(candidate => !answered.Contains(candidate.Id));
    }

    /// The candidates of the days before, under today's cards in the same
    /// card; <see cref="DailyChangesView"/> says what the list can judge.
    /// <param name="today">The ones already shown above.</param>
    /// <param name="open">Which folds are open, as in <see cref="DailyChangesView"/>.</param>
    internal static StackPanel Build(OutboundCandidateReport report, IReadOnlySet<string> today, bool showsAll, Action showAll, ISet<string> open,
        Answer? answer = null, Action? forgetAll = null,
        Func<OutboundCandidate, Task<OutboundCandidateEvidence?>>? loadEvidence = null, Action<OutboundCandidate>? openDetail = null, FindingFilter? filter = null)
    {
        var panel = new StackPanel();
        // Answered ones fold away below the list, as on the Mac, so what is
        // left to look at stays at the top.
        var judgments = report.Judgments.ToDictionary(judgment => judgment.CandidateId, StringComparer.Ordinal);
        var now = DateTimeOffset.Now;
        var filtered = filter?.IsActive == true;
        var shown = !filtered ? report.Candidates : [.. report.Candidates.Where(candidate => filter!.Covers(candidate, now, TimeZoneInfo.Local)
            && filter.Matches(candidate.Application ?? LocalizationManager.Text("WorthALookThisPc"), candidate.Destination))];
        var waiting = shown.Where(candidate => !judgments.ContainsKey(candidate.Id) && !today.Contains(candidate.Id)).ToList();
        var answered = shown.Where(candidate => judgments.ContainsKey(candidate.Id)).ToList();
        if (waiting.Count == 0) panel.Children.Add(Note(LocalizationManager.Text(filtered ? "FindingsNoMatchEarlier" : "WorthALookNoneEarlier"), 0));
        else panel.Children.Add(DailyChangesView.Fold(DailyChangesView.EarlierFold, Format("WorthALookEarlierFormat", waiting.Count), 0, open, rows =>
        {
            var visible = showsAll ? waiting : waiting.Take(CollapsedCount).ToList();
            foreach (var candidate in visible) rows.Children.Add(Row(candidate, null, answer, loadEvidence, openDetail));
            if (visible.Count < waiting.Count)
                rows.Children.Add(Link(Format("WorthALookShowAllFormat", waiting.Count), showAll, 9));
            else if (!filtered && report.Total > report.Candidates.Count)
                rows.Children.Add(Note(Format("ShowingNewestFormat", report.Candidates.Count, report.Total), 9));
        }));
        if (answered.Count > 0)
            panel.Children.Add(DailyChangesView.Fold(DailyChangesView.CheckedFold, Format("WorthALookCheckedFormat", answered.Count), 12, open, rows =>
            {
                foreach (var candidate in answered) rows.Children.Add(Row(candidate, judgments[candidate.Id], answer, loadEvidence, openDetail));
                // It forgets every answer, so not beside only some of them.
                if (forgetAll is not null && !filtered) rows.Children.Add(Link(LocalizationManager.Text("WorthALookForgetAll"), forgetAll, 12));
            }));
        if (answer is not null) panel.Children.Add(Note(LocalizationManager.Text("WorthALookAnswersStayHere"), 12));
        return panel;
    }

    /// The question on an opened card and on the page of a candidate: the two
    /// answers, the note that goes with them, and where they are kept.
    /// <param name="notes">Notes being typed, by candidate.</param>
    /// <param name="more">Another button beside the answers.</param>
    internal static StackPanel AnswerControls(OutboundCandidate candidate, OutboundCandidateJudgment? judgment, Answer answer,
        IDictionary<string, string> notes, UIElement? more = null)
    {
        var form = new StackPanel();
        var note = new System.Windows.Controls.TextBox
        {
            Text = notes.TryGetValue(candidate.Id, out var typed) ? typed : judgment?.Note ?? "", MaxLength = OutboundCandidateJudgment.NoteLimit,
            TextWrapping = TextWrapping.Wrap, AcceptsReturn = true, MinHeight = 48, Margin = new Thickness(0, 4, 0, 0),
        };
        System.Windows.Automation.AutomationProperties.SetName(note, Says(LocalizationManager.Text("WorthALookNoteLabel"), candidate));
        note.TextChanged += (_, _) => notes[candidate.Id] = note.Text;
        void Give(OutboundCandidateVerdict? verdict)
        {
            var text = note.Text;
            notes.Remove(candidate.Id);
            answer(candidate, verdict, verdict is null ? null : text);
        }
        var buttons = new WrapPanel();
        buttons.Children.Add(VerdictButton(OutboundCandidateVerdict.Expected, judgment?.Verdict, () => Give(OutboundCandidateVerdict.Expected)));
        buttons.Children.Add(VerdictButton(OutboundCandidateVerdict.Investigate, judgment?.Verdict, () => Give(OutboundCandidateVerdict.Investigate)));
        if (more is not null) buttons.Children.Add(more);
        form.Children.Add(buttons);
        if (judgment is { AnsweredOnHub: true }) form.Children.Add(Note(LocalizationManager.Text("WorthALookAnsweredOnHub"), 6));
        form.Children.Add(Note(LocalizationManager.Text("WorthALookNoteLabel"), 8));
        form.Children.Add(note);
        if (judgment is null) form.Children.Add(Note(LocalizationManager.Text("WorthALookNoteHint"), 3));
        else
        {
            var change = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
            var save = SmallButton(LocalizationManager.Text("WorthALookSaveNote"));
            save.Click += (_, _) => Give(judgment.Verdict);
            change.Children.Add(save);
            var takeBack = SmallButton(LocalizationManager.Text("WorthALookTakeBack"));
            takeBack.Click += (_, _) => Give(null);
            change.Children.Add(takeBack);
            form.Children.Add(change);
            SayWhich(change, candidate);
        }
        SayWhich(buttons, candidate);
        return form;
    }

    /// Where the answer to this candidate goes.
    internal static string AnswersStay(OutboundCandidate candidate) =>
        LocalizationManager.Text(candidate.Kind == OutboundCandidateKind.UnusualHour ? "WorthALookAnswersOnlyHere" : "WorthALookAnswersStayHere");

    /// One candidate: what it is, the two answers, and the note.
    internal static FrameworkElement Row(OutboundCandidate candidate, OutboundCandidateJudgment? judgment, Answer? answer,
        Func<OutboundCandidate, Task<OutboundCandidateEvidence?>>? loadEvidence = null, Action<OutboundCandidate>? openDetail = null)
    {
        var row = new StackPanel();
        var subject = Selectable(Title(candidate));
        System.Windows.Automation.AutomationProperties.SetName(subject, LocalizationManager.Text("WorthALookCandidate"));
        row.Children.Add(subject);
        row.Children.Add(Note(Detail(candidate), 1));
        if (judgment is { Note.Length: > 0 }) row.Children.Add(Note(Format("WorthALookNoteFormat", judgment.Note), 3));
        if (judgment is { AnsweredOnHub: true }) row.Children.Add(Note(LocalizationManager.Text("WorthALookAnsweredOnHub"), 3));
        if (answer is null) return row;

        var buttons = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
        var note = new System.Windows.Controls.TextBox
        {
            Text = judgment?.Note ?? "", MaxLength = OutboundCandidateJudgment.NoteLimit, TextWrapping = TextWrapping.Wrap,
            AcceptsReturn = true, MinHeight = 48, Margin = new Thickness(0, 6, 0, 0),
        };
        System.Windows.Automation.AutomationProperties.SetName(note, Says(LocalizationManager.Text("WorthALookNoteLabel"), candidate));
        var editor = new StackPanel { Visibility = Visibility.Collapsed };
        editor.Children.Add(Note(LocalizationManager.Text("WorthALookNoteLabel"), 6));
        editor.Children.Add(note);

        buttons.Children.Add(VerdictButton(OutboundCandidateVerdict.Expected, judgment?.Verdict,
            () => answer(candidate, OutboundCandidateVerdict.Expected, editor.IsVisible ? note.Text : null)));
        buttons.Children.Add(VerdictButton(OutboundCandidateVerdict.Investigate, judgment?.Verdict,
            () => answer(candidate, OutboundCandidateVerdict.Investigate, editor.IsVisible ? note.Text : null)));
        if (loadEvidence is not null)
        {
            var evidence = new StackPanel { Visibility = Visibility.Collapsed };
            var evidenceButton = SmallButton(LocalizationManager.Text("WorthALookEvidence"));
            var loaded = false;
            async Task ToggleEvidence()
            {
                evidence.Visibility = evidence.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
                if (loaded || evidence.Visibility != Visibility.Visible) return;
                loaded = true;
                evidence.Children.Clear();
                evidence.Children.Add(Note(LocalizationManager.Text("WorthALookEvidenceLoading"), 6));
                OutboundCandidateEvidence? value = null;
                try { value = await loadEvidence(candidate); } catch { }
                evidence.Children.Clear();
                if (value is null)
                {
                    loaded = false;
                    evidence.Children.Add(Note(LocalizationManager.Text("WorthALookEvidenceFailed"), 6));
                    return;
                }
                foreach (var line in EvidenceLines(candidate, value)) evidence.Children.Add(line);
            }
            evidenceButton.Click += (_, _) => _ = ToggleEvidence();
            buttons.Children.Add(evidenceButton);
            row.Children.Add(buttons);
            row.Children.Add(evidence);
        }
        var noteButton = SmallButton(LocalizationManager.Text(judgment is null ? "WorthALookAddNote" : "WorthALookEditNote"));
        noteButton.Click += (_, _) => editor.Visibility = editor.IsVisible ? Visibility.Collapsed : Visibility.Visible;
        buttons.Children.Add(noteButton);
        if (openDetail is not null)
        {
            var detailButton = SmallButton(LocalizationManager.Text("InvestigationOpen"));
            detailButton.Click += (_, _) => openDetail(candidate);
            buttons.Children.Add(detailButton);
        }
        if (judgment is not null)
        {
            var takeBack = SmallButton(LocalizationManager.Text("WorthALookTakeBack"));
            takeBack.Click += (_, _) => answer(candidate, null, null);
            buttons.Children.Add(takeBack);
            var save = SmallButton(LocalizationManager.Text("WorthALookSaveNote"));
            save.Margin = new Thickness(0, 6, 0, 0);
            save.HorizontalAlignment = System.Windows.HorizontalAlignment.Left;
            save.Click += (_, _) => answer(candidate, judgment.Verdict, note.Text);
            editor.Children.Add(save);
        }
        else editor.Children.Add(Note(LocalizationManager.Text("WorthALookNoteHint"), 3));
        if (!row.Children.Contains(buttons)) row.Children.Add(buttons);
        row.Children.Add(editor);
        SayWhich(buttons, candidate);
        SayWhich(editor, candidate);
        return row;
    }

    /// Every row, and every destination of an opened card, has the same
    /// buttons, so each says which one it is for.
    private static void SayWhich(System.Windows.Controls.Panel buttons, OutboundCandidate candidate)
    {
        foreach (var button in buttons.Children.OfType<System.Windows.Controls.Button>())
            System.Windows.Automation.AutomationProperties.SetName(button, Says((string)button.Content, candidate));
    }

    /// The day as well: a pair can be a candidate on several days.
    private static string Says(string text, OutboundCandidate candidate) => $"{text}: {Title(candidate)}, {Day(candidate)}";

    /// What the connections behind a candidate were: each name and address,
    /// how much went over how many connections and when, then how much of the
    /// time was watched. The whole PC lists every application.
    private static IEnumerable<FrameworkElement> EvidenceLines(OutboundCandidate candidate, OutboundCandidateEvidence evidence)
    {
        var heading = new TextBlock
        {
            Text = LocalizationManager.Text("WorthALookEvidence"), FontSize = 12, FontWeight = FontWeights.SemiBold,
            Margin = new Thickness(0, 8, 0, 0), TextWrapping = TextWrapping.Wrap,
        };
        heading.SetResourceReference(TextBlock.ForegroundProperty, "TextPrimaryBrush");
        yield return heading;
        if (evidence.Flows.Count == 0) yield return Note(LocalizationManager.Text("WorthALookEvidenceNone"), 3);
        foreach (var flow in evidence.Flows)
        {
            var name = flow.Hostname is { } hostname ? $"{hostname} ({flow.Address})" : flow.Address;
            var place = Selectable((candidate.Application is null ? $"{flow.Application} \u2192 " : "") + name, 4);
            System.Windows.Automation.AutomationProperties.SetName(place, LocalizationManager.Text("Destination"));
            yield return place;
            yield return Note(Format("WorthALookEvidenceFlowFormat", AnomalyDetailView.Bytes(flow.BytesOut), flow.Connections,
                Span(flow.FirstAt, flow.LastAt)), 0);
        }
        if (evidence.FlowTotal > evidence.Flows.Count)
            yield return Note(Format("WorthALookEvidenceLimitFormat", evidence.Flows.Count, evidence.FlowTotal), 4);
        var share = evidence.MonitoredShare;
        yield return Note(Format("WorthALookEvidenceMonitoredFormat", share, When(candidate, evidence)), 6);
        if (evidence.MayUndercount) yield return Note(LocalizationManager.Text("WorthALookEvidenceUndercount"), 3);
    }

    /// In local time: these are when things happened, unlike the candidate's
    /// day, which is the UTC day the baseline counts by.
    internal static string Span(DateTimeOffset from, DateTimeOffset to)
    {
        var start = from.ToLocalTime();
        var end = to.ToLocalTime();
        var pattern = CultureInfo.CurrentCulture.DateTimeFormat.ShortTimePattern;
        var head = start.ToString("M/d ", CultureInfo.InvariantCulture) + start.ToString(pattern, CultureInfo.CurrentCulture);
        var tail = (start.Date == end.Date ? "" : end.ToString("M/d ", CultureInfo.InvariantCulture)) + end.ToString(pattern, CultureInfo.CurrentCulture);
        return $"{head}\u2013{tail}";
    }

    /// The time a candidate was counted over: the hours themselves where they
    /// need not follow each other.
    internal static string When(OutboundCandidate candidate, OutboundCandidateEvidence? evidence = null)
    {
        if (candidate.UnusualHours is { } hours) return $"{candidate.At.ToLocalTime().ToString("M/d", CultureInfo.InvariantCulture)} {DailyChangesView.Clocks(hours)}";
        var (from, to) = evidence is null ? OutboundCandidateEvidence.Window(candidate) : (evidence.Start, evidence.End);
        return Span(from, to);
    }

    /// The chosen answer stays filled in: blue for expected, orange for look
    /// into it, as on the Mac.
    internal static System.Windows.Controls.Button VerdictButton(OutboundCandidateVerdict verdict, OutboundCandidateVerdict? chosen, Action click)
    {
        var expected = verdict == OutboundCandidateVerdict.Expected;
        var button = SmallButton(LocalizationManager.Text(expected ? "WorthALookExpected" : "WorthALookInvestigate"));
        if (chosen == verdict)
        {
            if (expected)
            {
                button.SetResourceReference(System.Windows.Controls.Control.BackgroundProperty, "AccentBrush");
                button.SetResourceReference(System.Windows.Controls.Control.BorderBrushProperty, "AccentBrush");
                button.SetResourceReference(System.Windows.Controls.Control.ForegroundProperty, "PrimaryButtonTextBrush");
            }
            else
            {
                button.SetResourceReference(System.Windows.Controls.Control.BackgroundProperty, "WarningSoftBrush");
                button.SetResourceReference(System.Windows.Controls.Control.BorderBrushProperty, "WarningBrush");
            }
            System.Windows.Automation.AutomationProperties.SetItemStatus(button, LocalizationManager.Text("WorthALookChosen"));
        }
        button.Click += (_, _) => click();
        return button;
    }

    internal static System.Windows.Controls.Button SmallButton(string text)
    {
        var button = new System.Windows.Controls.Button { Content = text, Margin = new Thickness(0, 0, 6, 0), FontSize = 12 };
        button.SetResourceReference(FrameworkElement.StyleProperty, "FluentButtonStyle");
        // Set after the style, which would otherwise give the larger size.
        button.Padding = new Thickness(10, 3, 10, 3);
        button.MinHeight = 28;
        return button;
    }

    private static TextBlock Link(string text, Action click, double top)
    {
        var link = new Hyperlink(new Run(text));
        link.SetResourceReference(TextElement.ForegroundProperty, "AccentBrush");
        link.Click += (_, _) => click();
        return new TextBlock(link) { FontSize = 12, Margin = new Thickness(0, top, 0, 0), TextWrapping = TextWrapping.Wrap };
    }

    private static string Title(OutboundCandidate candidate) =>
        candidate.Application is { } application && candidate.Destination is { } destination
            ? $"{application} → {destination}" : LocalizationManager.Text("WorthALookThisPc");

    /// The day is the UTC day the baseline counts by, shown as that date: in
    /// local time a day west of Greenwich would read as the day before. An
    /// unusual hour is judged over local days.
    private static string Day(OutboundCandidate candidate) =>
        (candidate.Kind == OutboundCandidateKind.UnusualHour ? candidate.At.LocalDateTime : candidate.At.UtcDateTime).ToString("d", CultureInfo.CurrentCulture);

    internal static string Detail(OutboundCandidate candidate)
    {
        var day = Day(candidate);
        var sent = AnomalyDetailView.Bytes(candidate.BytesOut);
        var usual = AnomalyDetailView.Bytes(candidate.UsualBytesOut ?? 0);
        return candidate.Kind switch
        {
            OutboundCandidateKind.NewPair => Format("WorthALookNewPairFormat", day, sent),
            OutboundCandidateKind.AboveUsual => Format("WorthALookAboveUsualFormat", day, sent, usual),
            OutboundCandidateKind.UnusualHour => Format("WorthALookUnusualHourFormat", day, sent, usual),
            _ => Format("WorthALookMachineFormat", day, sent, usual),
        };
    }

    private static string Format(string key, params object[] values) =>
        string.Format(CultureInfo.CurrentCulture, LocalizationManager.Text(key), values);

    /// A name here is what gets searched for or passed on next.
    private static System.Windows.Controls.TextBox Selectable(string text, double top = 9)
    {
        var box = new System.Windows.Controls.TextBox
        {
            Text = text, IsReadOnly = true, BorderThickness = new Thickness(0), Padding = new Thickness(0),
            Background = System.Windows.Media.Brushes.Transparent, TextWrapping = TextWrapping.Wrap,
            // A text box keeps two pixels inside its edge; the lines around it do not.
            Margin = new Thickness(-2, top, 0, 0),
        };
        box.SetResourceReference(System.Windows.Controls.Control.ForegroundProperty, "TextPrimaryBrush");
        return box;
    }

    private static TextBlock Note(string text, double top)
    {
        var block = new TextBlock { Text = text, FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, top, 0, 0) };
        block.SetResourceReference(TextBlock.ForegroundProperty, "TextSecondaryBrush");
        return block;
    }
}
