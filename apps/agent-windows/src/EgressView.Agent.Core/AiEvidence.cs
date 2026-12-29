using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace EgressView.Agent.Core;

public enum AiEvidenceKind { Total, Application, Destination, Candidate, UnusualHour, Honeypot, Threat }

public sealed record AiEvidencePeriod(DateTimeOffset Start, DateTimeOffset End);

/// The record on this PC that one reference in an AI answer stands for
/// (P3-219). The same as `AgentAIEvidence.swift` on the Mac.
///
/// Every figure is the Agent's own, taken from what the question carried.
/// Nothing here comes from the model's text, so a wrong sentence stands
/// beside the right number instead of being repeated by it.
public sealed record AiEvidence(string Ref, AiEvidenceKind Kind)
{
    /// As the analysis names it, "Unknown" for traffic without a name. Null
    /// for the whole PC.
    public string? Application { get; init; }
    public string? Destination { get; init; }
    /// For a listed destination, where it was found.
    public string? Address { get; init; }
    /// For a listed destination, `high` or `low`: a low one is usually an
    /// ordinary service that once hosted something harmful. Null in answers
    /// kept from before this was recorded.
    public string? Confidence { get; init; }
    /// The times it was counted over; more than one for separate hours.
    public IReadOnlyList<AiEvidencePeriod> Periods { get; init; } = [];
    public long? Connections { get; init; }
    /// Null when there is nothing before to compare with.
    public long? PreviousConnections { get; init; }
    /// Sent for a candidate, otherwise sent and received.
    public ulong? Bytes { get; init; }
    /// <see cref="Bytes"/> leaves these out.
    public long ConnectionsWithoutBytes { get; init; }
    public OutboundCandidate? Candidate { get; init; }
    public IReadOnlyList<int>? Ports { get; init; }

    [JsonIgnore] public bool OpensLog => Kind is not (AiEvidenceKind.Candidate or AiEvidenceKind.Honeypot) && Periods.Count > 0;
}

/// <param name="NamesUnknown">The model named something the question did not carry.</param>
public sealed record AiStatement(string Text, bool IsBullet, IReadOnlyList<string> Refs, bool NamesUnknown);

/// An answer, one sentence at a time, with the records each one names. Kept
/// with the message: the numbering is only good for the question it was made
/// for, and the figures are the ones of that moment.
/// <param name="Items">Those the statements name, and no others.</param>
public sealed record AiAnswerEvidence(IReadOnlyList<AiStatement> Statements, IReadOnlyList<AiEvidence> Items)
{
    public IReadOnlyList<AiEvidence> For(AiStatement statement) =>
        [.. statement.Refs.Select(name => Items.FirstOrDefault(item => item.Ref == name)).OfType<AiEvidence>()];
}

public sealed record AiReading(string Text, AiAnswerEvidence? Evidence, AiVerdict Verdict);

/// What can still be read of a record an answer named.
/// <param name="Rows">The newest, at most the limit asked for.</param>
/// <param name="Connections">All of them, not just the ones in <paramref name="Rows"/>.</param>
/// <param name="Bytes">Sent and received, where measured. Null unless asked for.</param>
/// <param name="KeptFrom">The oldest still kept. Null when none is.</param>
public sealed record AiEvidenceConnections(IReadOnlyList<RecentFlow> Rows, long Connections, ulong? Bytes, DateTimeOffset? KeptFrom)
{
    /// Part of the time is older than what is kept.
    public bool IsPartialFor(AiEvidence evidence) =>
        evidence.Periods.Count > 0 && (KeptFrom is not { } from || from > evidence.Periods.Min(period => period.Start));
}

public static partial class AiEvidenceReader
{
    /// Added to what every provider is told.
    public const string Instruction = AiVerdict.Instruction + " Entries in the context have a `ref`, such as c1, a2 or s1 (the totals). End each bullet with the refs of the entries it is based on, in square brackets, for example [c1] or [a1][d1]; they do not count toward the length. Use only refs that appear in the context of this request, never invent one, and give none when no entry supports the bullet. Amounts read like `7.4 GiB (7935000000 bytes)`: write the first form exactly as given, since the user sees the same on screen, and use the bytes only to calculate. Times are this PC's local time: write them as given, without converting to UTC or naming a time zone.";

    private const int RefLimit = 8;
    private const string Name = "[a-z][0-9]{1,3}|current|previous|periodStart|periodEnd|threats|today|honeypots|outboundCandidates";
    private const string Ref = $@"(?:refs?\s*[:：]?\s*)?`?(?:{Name})`?";

    [GeneratedRegex($@"[ \t]*`?([\[(（［【])\s*({Ref}(?:(?:\s*[,、，;]\s*|\s+){Ref})*)\s*[\])）］】]`?")] private static partial Regex Mark();
    [GeneratedRegex(Name)] private static partial Regex OneRef();
    [GeneratedRegex(@"(?<=[KMGTP]i?B|[0-9] B)\s*[(（]\s*[0-9]+\s*(?:bytes|バイト)\s*[)）]")] private static partial Regex ByteCopy();
    [GeneratedRegex(@"\s*\[\s*(?:refs?\s*[:：]?\s*)?[a-z]?[0-9]{0,3}\s*\z")] private static partial Regex OpenMark();
    [GeneratedRegex(@"^[-*•・]\s+")] private static partial Regex Bullet();

    /// The answer without its reference marks, and what they stand for. No
    /// evidence when the model named nothing, so there is nothing to show.
    public static AiReading Read(string answer, string question, AiInsightContext context)
    {
        var known = Records(context);
        var said = AiVerdict.Take(answer);
        var verdict = AiVerdict.From(said.Level, Marks(Cut(said.Reason), known).Text.Trim(), question, context);
        var statements = new List<AiStatement>();
        var lines = new List<string>();
        foreach (var line in Cut(said.Text).ReplaceLineEndings("\n").Split('\n'))
        {
            var found = Marks(line, known);
            var text = found.Text.Trim();
            // A line of marks alone belongs to the sentence above it.
            if (!text.Any(char.IsLetterOrDigit))
            {
                var named = found.Refs.Count > 0 || found.NamesUnknown;
                if (named && statements.Count > 0)
                    statements[^1] = statements[^1] with { Refs = [.. statements[^1].Refs, .. found.Refs], NamesUnknown = statements[^1].NamesUnknown || found.NamesUnknown };
                if (!named) lines.Add(found.Text);
                continue;
            }
            lines.Add(found.Text);
            var bullet = Bullet().Match(text);
            statements.Add(new(bullet.Success ? text[bullet.Length..] : text, bullet.Success, found.Refs, found.NamesUnknown));
        }
        // Never an empty message: it is part of the next question.
        if (statements.Count == 0)
            return new(said.Text.Length > 0 ? said.Text : verdict.Reason.Length > 0 ? verdict.Reason : answer, null, verdict);
        var whole = string.Join("\n", lines).Trim();
        statements = [.. statements.Select(statement => statement with { Refs = [.. WithoutRepeats(statement.Refs, known).Take(RefLimit)] })];
        if (!statements.Any(statement => statement.Refs.Count > 0 || statement.NamesUnknown)) return new(whole, null, verdict);
        return new(whole, new(statements, [.. statements.SelectMany(statement => statement.Refs).Distinct().Select(name => known[name])]), verdict);
    }

    /// An answer that ran into its length limit can stop inside a mark. And
    /// the exact number that goes with an amount is for calculating; some
    /// models copy it into the answer all the same.
    private static string Cut(string answer) => OpenMark().Replace(ByteCopy().Replace(answer, ""), "");

    private static (string Text, IReadOnlyList<string> Refs, bool NamesUnknown) Marks(string line, IReadOnlyDictionary<string, AiEvidence> known)
    {
        var refs = new List<string>();
        var namesUnknown = false;
        var text = Mark().Replace(line, match =>
        {
            // Models name the totals, and the period they are of, by field.
            var names = OneRef().Matches(match.Groups[2].Value)
                .Select(one => one.Value is "current" or "previous" or "periodStart" or "periodEnd" ? AiInsightContext.TotalRef : one.Value).ToList();
            // In round brackets it may be the answer's own words, unless it
            // names something that was sent.
            if (match.Groups[1].Value is not ("[" or "［" or "【") && !names.All(known.ContainsKey)) return match.Value;
            // A whole list is no single record: nothing to open, and nothing
            // made up either.
            foreach (var name in names.Where(name => name is not ("threats" or "today" or "honeypots" or "outboundCandidates")))
            {
                if (!known.ContainsKey(name)) namesUnknown = true;
                else if (!refs.Contains(name)) refs.Add(name);
            }
            return "";
        });
        return (text, refs, namesUnknown);
    }

    /// One traffic, one card: a candidate already says its application and its
    /// destination, and opens to more than either.
    private static IEnumerable<string> WithoutRepeats(IReadOnlyList<string> refs, IReadOnlyDictionary<string, AiEvidence> known)
    {
        var unique = refs.Distinct().ToList();
        var candidates = unique.Select(name => known[name].Candidate).OfType<OutboundCandidate>().ToList();
        return unique.Where(name => known[name] is var item && item.Kind switch
        {
            AiEvidenceKind.Application or AiEvidenceKind.UnusualHour => !candidates.Any(candidate => item.Application == candidate.Application),
            AiEvidenceKind.Destination => !candidates.Any(candidate => item.Destination == candidate.Destination),
            _ => true,
        });
    }

    /// Every entry a reference can stand for, by its reference.
    internal static IReadOnlyDictionary<string, AiEvidence> Records(AiInsightContext context)
    {
        var records = new Dictionary<string, AiEvidence>(StringComparer.Ordinal);
        if (context.PeriodStart > context.PeriodEnd) return records;
        IReadOnlyList<AiEvidencePeriod> period = [new(context.PeriodStart, context.PeriodEnd)];
        void Add(string? name, AiEvidenceKind kind, Func<AiEvidence, AiEvidence> fill)
        {
            if (name is not null) records[name] = fill(new(name, kind));
        }
        Add(context.Current.Ref, AiEvidenceKind.Total, item => item with
        {
            Periods = period, Connections = context.Current.Connections,
            PreviousConnections = context.Previous is { Connections: > 0 } before ? before.Connections : null,
            Bytes = Unsigned(context.Current.MeasuredBytes), ConnectionsWithoutBytes = context.Current.ConnectionsWithoutBytes,
        });
        foreach (var (entries, kind) in new[] { (context.TopApplications, AiEvidenceKind.Application), (context.TopDestinations, AiEvidenceKind.Destination) })
            foreach (var entry in entries)
                Add(entry.Ref, kind, item => item with
                {
                    Application = kind == AiEvidenceKind.Application ? entry.Name : null,
                    Destination = kind == AiEvidenceKind.Destination ? entry.Name : null,
                    Periods = period, Connections = entry.Connections, PreviousConnections = entry.PreviousConnections,
                    Bytes = Unsigned(entry.MeasuredBytes), ConnectionsWithoutBytes = entry.ConnectionsWithoutBytes,
                });
        foreach (var entry in context.OutboundCandidates?.Entries ?? [])
        {
            if (entry.Source is not { } candidate) continue;
            var (start, end) = OutboundCandidateEvidence.Window(candidate);
            Add(entry.Ref, AiEvidenceKind.Candidate, item => item with
            {
                Application = candidate.Application, Destination = candidate.Destination, Bytes = candidate.BytesOut, Candidate = candidate,
                Periods = candidate.UnusualHours is { } hours ? Spans(hours) : [new(start, end)],
            });
        }
        foreach (var entry in context.Today?.UnusualHours ?? [])
            Add(entry.Ref, AiEvidenceKind.UnusualHour, item => item with
            {
                Application = entry.Application, Periods = Spans(entry.Hours), Bytes = entry.Bytes, ConnectionsWithoutBytes = entry.ConnectionsWithoutBytes,
            });
        foreach (var entry in context.Honeypots?.Attempts ?? [])
            Add(entry.Ref, AiEvidenceKind.Honeypot, item => item with { Destination = entry.SourceAddress, Periods = [new(entry.At, entry.At)], Ports = entry.Ports });
        foreach (var entry in context.Threats?.Entries ?? [])
            Add(entry.Ref, AiEvidenceKind.Threat, item => item with
            {
                Confidence = entry.Confidence,
                Application = entry.Application, Destination = entry.Destination, Address = entry.Address, Periods = period,
                Connections = entry.Connections, Bytes = Unsigned(entry.MeasuredBytes), ConnectionsWithoutBytes = entry.ConnectionsWithoutBytes,
            });
        return records;
    }

    private static ulong Unsigned(long value) => (ulong)Math.Max(0, value);
    private static IReadOnlyList<AiEvidencePeriod> Spans(IEnumerable<DateTimeOffset> hours) =>
        [.. DailyChangeApplication.SpansOf(hours).Select(span => new AiEvidencePeriod(span.Start, span.End))];
}
