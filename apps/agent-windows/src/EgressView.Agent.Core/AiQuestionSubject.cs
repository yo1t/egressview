using System.Text.RegularExpressions;

namespace EgressView.Agent.Core;

/// The applications and destinations a question names, out of those that went
/// with it. As `AgentAIQuestionSubject.swift` on the Mac.
///
/// "What is this program?" was answered with "there is something to check"
/// because destinations of other applications were on a threat list. The
/// records of what was asked about decide the view; the rest is stated apart.
///
/// Only names written out in full count, with or without ".exe": Windows
/// names a process without it, and people write both. A question that names
/// nothing known is about the whole PC.
internal sealed partial class AiQuestionSubject
{
    /// Programs whose name is also a word of a question. They count when
    /// written with ".exe", as those too short to tell do.
    private static readonly HashSet<string> EverydayWords = new(StringComparer.Ordinal)
    {
        "agent", "app", "code", "date", "find", "help", "host", "install", "installer", "last", "less", "make", "more", "network", "open",
        "search", "service", "services", "setup", "start", "system", "test", "time", "top", "update", "updater", "which", "who", "windows",
    };

    private readonly HashSet<string> applications;
    private readonly HashSet<string> destinations;

    internal bool IsWholePc => applications.Count == 0 && destinations.Count == 0;

    internal AiQuestionSubject(string question, AiInsightContext context)
    {
        var candidates = context.OutboundCandidates?.Entries ?? [];
        var listed = context.Threats?.HighConfidence ?? [];
        applications = [.. context.TopApplications.Select(item => item.Name).Concat(candidates.Select(candidate => candidate.Application))
            .Concat(context.Today?.UnusualHours.Select(entry => entry.Application) ?? []).Concat(listed.Select(finding => finding.Application))
            .OfType<string>().Select(name => Program(name.ToLowerInvariant())).Distinct()
            .Where(name => name.Trim('(', ')') is { Length: > 0 } and not "unknown" && (Names(name + ".exe", question)
                || name.Length >= 3 && !EverydayWords.Contains(name) && Names(name, question)))];
        var known = context.TopDestinations.Select(item => item.Name).Concat(candidates.Select(candidate => candidate.Destination))
            .Concat(listed.SelectMany(finding => new[] { finding.RequestedName, finding.Address }))
            .Concat(context.Honeypots?.SourceAddresses ?? []).OfType<string>().Select(name => name.ToLowerInvariant()).ToHashSet(StringComparer.Ordinal);
        // An IPv6 address is not a host name to the pattern.
        var written = Host().Matches(question).Select(match => match.Value.ToLowerInvariant())
            .Concat(known.Where(name => name.Contains(':') && Names(name, question)));
        destinations = [.. written.Where(host => known.Any(name => IsUnder(name, host)))];
    }

    internal bool IncludesApplication(string? application)
    {
        if (application is null) return false;
        var name = Program(application.ToLowerInvariant());
        // "Example Browser Helper" does the work of "Example Browser".
        return applications.Any(asked => name == asked || name.StartsWith(asked + " ", StringComparison.Ordinal));
    }

    internal bool IncludesDestination(string? destination) =>
        destination?.ToLowerInvariant() is { } name && destinations.Any(asked => IsUnder(name, asked));

    private static string Program(string name) => name.EndsWith(".exe", StringComparison.Ordinal) ? name[..^4] : name;

    private static bool IsUnder(string name, string parent) => name == parent || name.EndsWith("." + parent, StringComparison.Ordinal);

    /// As a word of its own: "node" is not named by "node.js" or "nodes".
    private static bool Names(string name, string question) => Regex.IsMatch(question,
        @"(?<![A-Za-z0-9_])(?<![A-Za-z0-9_][.\-])" + Regex.Escape(name) + @"(?![A-Za-z0-9_])(?![.\-][A-Za-z0-9_])",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    [GeneratedRegex(@"(?:[A-Za-z0-9_\-]+\.)+[A-Za-z0-9\-]+")] private static partial Regex Host();
}
