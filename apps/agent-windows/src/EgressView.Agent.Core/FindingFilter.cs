namespace EgressView.Agent.Core;

public enum FindingPeriod { All, Week, Today }

/// What of the findings in Insights is shown (P3-217): the ones about an
/// application or a destination, of a time. Only what is on the screen: what
/// is found, answered, sent to the Hub or told does not change.
public sealed record FindingFilter(string Text, FindingPeriod Period)
{
    public static readonly FindingFilter None = new("", FindingPeriod.All);

    public string Text { get; } = Text.Trim();
    public bool IsActive => Text.Length > 0 || Period != FindingPeriod.All;

    /// <param name="application">As it is shown, so this PC as a whole can be found by its words.</param>
    public bool Matches(string application, string? destination) => Text.Length == 0
        || application.Contains(Text, StringComparison.OrdinalIgnoreCase) || destination?.Contains(Text, StringComparison.OrdinalIgnoreCase) == true;

    /// A candidate's day is a UTC one, and counts for every day here that it
    /// reaches into, as in <see cref="DailyChangeRules.Review"/>. The day of an
    /// unusual hour is the one here.
    public bool Covers(OutboundCandidate candidate, DateTimeOffset now, TimeZoneInfo zone) => Period == FindingPeriod.All
        || candidate.At.AddDays(candidate.Kind == OutboundCandidateKind.UnusualHour ? 0 : 1) is var reaches
            && DailyChangeRules.DayStart(now, zone, Period == FindingPeriod.Today ? 0 : 6) is var from
            && (candidate.Kind == OutboundCandidateKind.UnusualHour ? reaches >= from : reaches > from);

    /// Today's cards. They are of today whatever the period. An application is
    /// kept with the changes that match, so a search for one destination does
    /// not show another one's amount on the card.
    /// <param name="thisPc">What this PC as a whole is called.</param>
    public IReadOnlyList<DailyChangeSection> Of(IReadOnlyList<DailyChangeSection> sections, string thisPc)
    {
        if (Text.Length == 0) return sections;
        IReadOnlyList<DailyChangeApplication> Kept(IReadOnlyList<DailyChangeApplication> applications) =>
            [.. applications.Select(application => application with { Changes = [.. application.Changes.Where(change => Matches(application.Name ?? thisPc, change.Destination))] })
                .Where(application => application.Changes.Count > 0)];
        return [.. sections.Select(section => section with { Applications = Kept(section.Applications), Smaller = Kept(section.Smaller) })
            .Where(section => section.Applications.Count + section.Smaller.Count > 0)];
    }
}
