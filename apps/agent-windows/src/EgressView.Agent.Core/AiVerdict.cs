using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace EgressView.Agent.Core;

/// <see cref="Missing"/>: the model did not say.
public enum AiVerdictLevel { Missing, Normal, Check, Unclear }

/// Whether an AI answer reads the traffic as ordinary or as worth a look,
/// shown above the answer. The same as `AgentAIVerdict.swift` on the Mac.
///
/// The level and the reason are the model's. The counts are this PC's own,
/// from what the question carried: "nothing stands out" is not shown as such
/// beside a record that says otherwise.
public sealed partial record AiVerdict(AiVerdictLevel Level, string Reason)
{
    /// Destinations on a threat list with high confidence.
    public int ListedDestinations { get; init; }
    public int HoneypotAttempts { get; init; }
    /// Candidates the person answered "investigate".
    public int Investigating { get; init; }
    /// False when no list was there to check against, so none found says
    /// nothing.
    public bool ThreatsChecked { get; init; } = true;
    /// False while this PC's usual level is not known yet. Models call that
    /// ordinary, because the lists of what stood out are empty.
    public bool UsualIsKnown { get; init; } = true;

    [JsonIgnore] public bool RecordsNeedCheck => ListedDestinations + HoneypotAttempts + Investigating > 0;
    /// The model saw nothing, and this PC's records have something.
    [JsonIgnore] public bool IsOverruled => Level != AiVerdictLevel.Check && RecordsNeedCheck;
    /// The model called it ordinary with nothing to compare against.
    [JsonIgnore] public bool IsPremature => !IsOverruled && Level == AiVerdictLevel.Normal && !UsualIsKnown;
    [JsonIgnore] public AiVerdictLevel ShownLevel => IsOverruled ? AiVerdictLevel.Check : IsPremature ? AiVerdictLevel.Unclear : Level;

    internal static AiVerdict From(AiVerdictLevel level, string reason, AiInsightContext context) => new(level, reason)
    {
        ListedDestinations = context.Threats?.HighConfidenceDestinations ?? 0,
        HoneypotAttempts = context.Honeypots?.AttemptsInPeriod ?? 0,
        Investigating = context.OutboundCandidates?.Entries.Count(entry => entry.Answer == OutboundCandidateJudgment.Code(OutboundCandidateVerdict.Investigate)) ?? 0,
        ThreatsChecked = context.Threats?.Checked ?? false,
        UsualIsKnown = context.OutboundCandidates is { State: not "learning" },
    };

    internal const string Instruction = "Begin with a line of its own, before the bullets: `[verdict:normal]`, `[verdict:check]` or `[verdict:unclear]`, then one short sentence in the user's language that says why, without refs. Always write this line, for every question; it is not a bullet and does not count toward the length. Judge the traffic the question is about from the whole context. `check`: something deserves the user's look, such as a high-confidence entry in `threats`, an attempt in `honeypots`, a candidate answered `investigate`, or an unanswered candidate far above what is usual. `normal`: nothing in the context stands out, or what does was answered `expected`. `unclear`: the context cannot tell, for example because little was monitored, or `outboundCandidates` is absent or its `state` is `learning`: empty lists then mean nobody could judge. `normal` never means that the PC is safe, so do not write that it is.";

    [GeneratedRegex(@"(?:^\s*[-*•・]\s+)?[ \t]*[*_`]*[\[［【(（]\s*verdict\s*[:：=]?\s*`?([A-Za-z]+)`?\s*[\]］】)）][*_`]*[ \t]*[:：\-–—]*[ \t]*", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Mark();
    [GeneratedRegex(@"^([-*•・#]|[0-9]+[.)])\s")] private static partial Regex ListItem();

    /// The answer without the verdict line, and what that line said.
    internal static (string Text, AiVerdictLevel Level, string Reason) Take(string answer)
    {
        var (level, reason, reasonIsNext) = (AiVerdictLevel.Missing, "", false);
        var kept = new List<string>();
        foreach (var line in answer.ReplaceLineEndings("\n").Split('\n'))
        {
            if (Mark().Match(line) is not { Success: true } found)
            {
                var text = line.Trim();
                // Many models write the reason on the line below the mark.
                if (reasonIsNext && text.Length > 0)
                {
                    reasonIsNext = false;
                    if (!ListItem().IsMatch(text)) { reason = text; continue; }
                }
                kept.Add(line);
                continue;
            }
            var rest = Mark().Replace(line, "").Trim();
            var said = found.Groups[1].Value.ToLowerInvariant() switch
            {
                "normal" => AiVerdictLevel.Normal, "check" => AiVerdictLevel.Check, "unclear" => AiVerdictLevel.Unclear, _ => AiVerdictLevel.Missing,
            };
            if (level != AiVerdictLevel.Missing || said == AiVerdictLevel.Missing)
            {
                if (rest.Length > 0) kept.Add(rest);
                continue;
            }
            (level, reason, reasonIsNext) = (said, rest, rest.Length == 0);
        }
        return (string.Join("\n", kept).Trim(), level, reason);
    }
}
