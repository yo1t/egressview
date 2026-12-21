namespace EgressView.Agent.Core;

/// One country's conversations, counted as they are read. Times are compared
/// as the ISO 8601 text they are stored as, as SQLite's MIN and MAX did.
internal sealed class CountryTally
{
    public long Count { get; private set; }
    public string? FirstSeen { get; private set; }
    public string? LastSeen { get; private set; }
    public string? RecentApplication { get; private set; }

    public void Add(string firstSeen, string lastSeen, string application)
    {
        Count++;
        if (FirstSeen is null || string.CompareOrdinal(firstSeen, FirstSeen) < 0) FirstSeen = firstSeen;
        // The latest conversation's application; of two that ended together,
        // the name that sorts last, as the SQL took the greatest of the two
        // joined together.
        var later = LastSeen is null ? 1 : string.CompareOrdinal(lastSeen, LastSeen);
        if (later > 0 || later == 0 && string.CompareOrdinal(application, RecentApplication) > 0)
        {
            LastSeen = lastSeen;
            RecentApplication = application;
        }
    }
}
