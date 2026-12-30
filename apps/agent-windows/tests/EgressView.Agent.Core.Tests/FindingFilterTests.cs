using EgressView.Agent.Core;

/// What the filter above the findings in Insights keeps (P3-217).
internal static class FindingFilterTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 30, 10, 0, 0, TimeSpan.FromHours(9));
    private static readonly TimeZoneInfo Japan = TimeZoneInfo.CreateCustomTimeZone("test", TimeSpan.FromHours(9), null, null);

    public static void Run(Action<bool, string> assert)
    {
        assert(!FindingFilter.None.IsActive && !new FindingFilter("  ", FindingPeriod.All).IsActive && new FindingFilter("", FindingPeriod.Today).IsActive, "blank text is no filter");
        var filter = new FindingFilter(" Example.COM ", FindingPeriod.All);
        assert(filter.Matches("app", "a.example.com") && filter.Matches("example.com-tool", null) && !filter.Matches("app", "example.org") && !filter.Matches("app", null), "part of the application's or the destination's name, in any case");

        bool Covers(FindingPeriod period, string at, OutboundCandidateKind kind = OutboundCandidateKind.NewPair) =>
            new FindingFilter("", period).Covers(new(kind, DateTimeOffset.Parse(at), "app", "example.com", 1, null), Now, Japan);
        // Midnight in Japan is 15:00 UTC: the UTC day of the 29th is still going on then.
        assert(Covers(FindingPeriod.Today, "2026-12-30T00:00Z") && Covers(FindingPeriod.Today, "2026-12-29T00:00Z") && !Covers(FindingPeriod.Today, "2026-12-28T00:00Z"), "today is every day counted that reaches into it");
        assert(Covers(FindingPeriod.Today, "2026-12-29T15:00Z", OutboundCandidateKind.UnusualHour) && !Covers(FindingPeriod.Today, "2026-12-28T15:00Z", OutboundCandidateKind.UnusualHour), "the day of an unusual hour is the one here");
        assert(Covers(FindingPeriod.Week, "2026-12-23T00:00Z") && !Covers(FindingPeriod.Week, "2026-12-22T00:00Z") && Covers(FindingPeriod.All, "2026-12-16T00:00Z"), "seven days with today");

        DailyChange Change(DailyChangeKind kind, string? application, string? destination, ulong bytes) => new(kind, application, destination, bytes, null, Now.AddHours(-1), Now, null, $"{kind}{application}{destination}");
        var review = new DailyChangeReview(OutboundCandidateState.Ready, 400, true, 1, Now, Now,
            [Change(DailyChangeKind.NewPair, "app", "a.example.com", 5), Change(DailyChangeKind.NewPair, "app", "other.example", 900), Change(DailyChangeKind.Machine, null, null, 9),
             Change(DailyChangeKind.UnusualHour, "app", null, DailyChangeRules.UnusualHourMainBytes)], [Change(DailyChangeKind.UnusualHour, "small", null, 1)]);
        var sections = DailyChangeSection.From(review);
        assert(FindingFilter.None.Of(sections, "This PC").SequenceEqual(sections), "nothing asked for, everything is there");
        assert(filter.Of(sections, "This PC").Single() is { Topic: DailyChangeTopic.NewPair, Applications: [{ Name: "app", Changes: [{ Destination: "a.example.com" }] }] }, "only the destination asked for speaks for the card");
        assert(new FindingFilter("app", FindingPeriod.Today).Of(sections, "This PC").Sum(section => section.Applications.Sum(application => application.Changes.Count)) == 3, "all of an application's own, unusual hours too");
        assert(new FindingFilter("small", FindingPeriod.All).Of(sections, "This PC").Single() is { Applications.Count: 0, Smaller.Count: 1 }, "also below 1 MiB");
        assert(new FindingFilter("this pc", FindingPeriod.All).Of(sections, "This PC").Single().Topic == DailyChangeTopic.AboveUsual, "this PC as a whole, by its words");
        assert(new FindingFilter("nowhere", FindingPeriod.All).Of(sections, "This PC").Count == 0, "or nothing");
    }
}
