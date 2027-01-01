namespace EgressView.Agent.Core;

/// Places a destination when it is first reached, not at the next sweep.
///
/// The sweep comes every fifteen minutes, so a country reached for the first
/// time -- the moment most worth seeing -- could take that long to appear
/// (P3-115). Measured on 0.1.249: 175 seconds, and only because a sweep
/// happened to be near.
///
/// The country table on this PC answers first and asks nobody. Then the Hub,
/// which cannot know an address before this PC's delivery reaches it; so it is
/// asked after a short wait and again while that may still change the answer:
/// every few seconds at first if it answers with only what moved, otherwise
/// each minute, because its whole list can be five minutes old.
/// Only what it has not placed by then goes to the third party, and only if
/// that was chosen: asking sooner would send out addresses the Hub was about
/// to answer.
public sealed class NewDestinations(ObservationStore store, Func<DateTimeOffset>? clock = null)
{
    /// Delivery runs every fifteen seconds, and the Hub needs a moment.
    public static readonly TimeSpan HubHeadStart = TimeSpan.FromSeconds(20);

    /// The Hub answers the whole cache rather than one address: a few
    /// megabytes when it has changed and a 304 when it has not.
    public static readonly TimeSpan HubInterval = TimeSpan.FromMinutes(1);

    /// What moved is a few rows, and a Hub places nearly every address within
    /// half a minute of hearing of it. Past the first two minutes it is not
    /// about to, and the minute above is enough.
    public static readonly TimeSpan ChangesInterval = TimeSpan.FromSeconds(15), ChangesSoonFor = TimeSpan.FromMinutes(2);

    /// The Hub's five minutes, and one more ask after them.
    public static readonly TimeSpan HubPatience = TimeSpan.FromMinutes(6);

    /// Enough for a burst. What does not fit is the sweep's, as before.
    internal const int MostWaiting = 500, MostRemembered = 100_000;

    private readonly Func<DateTimeOffset> clock = clock ?? (() => DateTimeOffset.UtcNow);
    private readonly object gate = new();
    private readonly HashSet<string> seen = new(StringComparer.Ordinal);
    private readonly List<string> arrived = [];
    private readonly Dictionary<string, DateTimeOffset> waiting = new(StringComparer.Ordinal);
    private DateTimeOffset hubAskedAt;

    /// The country table on this PC; null when there is none to ask.
    public Func<DateTimeOffset, Func<string, string?>?> CountryTable { get; init; } = _ => null;
    public Func<GeoLookupSource> Source { get; init; } = () => GeoLookupSource.Hub;
    public Func<bool> HasHub { get; init; } = () => false;
    /// Whether the Hub would answer with only what moved.
    public Func<bool> HubSendsChanges { get; init; } = () => false;
    public Func<CancellationToken, Task> AskHub { get; init; } = _ => Task.CompletedTask;
    public Func<IReadOnlyList<string>, CancellationToken, Task> AskThirdParty { get; init; } = (_, _) => Task.CompletedTask;

    /// Called with everything written, so it only remembers. True when there
    /// is an address this run has not seen.
    public bool Note(IReadOnlyList<NetworkObservation> observations)
    {
        lock (gate)
        {
            var any = false;
            foreach (var item in observations)
            {
                if (item.Layer != ObservationLayer.Logical || seen.Contains(item.RemoteAddress)) continue;
                if (seen.Count >= MostRemembered) seen.Clear();
                seen.Add(item.RemoteAddress);
                if (arrived.Count >= MostWaiting) continue;
                arrived.Add(item.RemoteAddress);
                any = true;
            }
            return any;
        }
    }

    /// Whether the Hub still has time to answer about this address. The sweep
    /// must not send it to the third party meanwhile.
    public bool IsWaiting(string address)
    {
        lock (gate) return waiting.ContainsKey(address) || arrived.Contains(address);
    }

    public bool HubAskedRecently { get { lock (gate) return clock() - hubAskedAt < HubInterval; } }

    /// Every ask of the Hub, the sweep's too, so the two share one interval.
    public void HubAsked() { lock (gate) hubAskedAt = clock(); }

    /// How long until there is something to do; null when only a new
    /// destination can bring it.
    public TimeSpan? UntilNext()
    {
        lock (gate)
        {
            if (arrived.Count > 0) return TimeSpan.Zero;
            if (waiting.Count == 0) return null;
            var due = waiting.Values.Min() + HubHeadStart;
            var now = clock();
            var again = hubAskedAt + (now - waiting.Values.Max() < ChangesSoonFor && HubSendsChanges() ? ChangesInterval : HubInterval);
            if (again > due) due = again;
            var left = due - now;
            return left > TimeSpan.Zero ? left : TimeSpan.Zero;
        }
    }

    public async Task StepAsync(CancellationToken cancellationToken)
    {
        PlaceArrivals();
        if (UntilNext() != TimeSpan.Zero) return;

        var source = Source();
        if (!source.UsesHub()) { lock (gate) waiting.Clear(); return; }
        var hasHub = HasHub();
        if (hasHub)
        {
            HubAsked();
            await AskHub(cancellationToken);
        }

        IReadOnlyList<string> given;
        lock (gate)
        {
            var open = store.ReadUnplaced([.. waiting.Keys]).Where(item => !item.Located).Select(item => item.Ip).ToHashSet(StringComparer.Ordinal);
            foreach (var placed in waiting.Keys.Where(ip => !open.Contains(ip)).ToList()) waiting.Remove(placed);
            var patienceEnds = clock() - HubPatience;
            given = [.. waiting.Where(item => !hasHub || item.Value <= patienceEnds).Select(item => item.Key)];
            foreach (var ip in given) waiting.Remove(ip);
        }
        if (given.Count > 0 && source.UsesThirdParty()) await AskThirdParty(given, cancellationToken);
    }

    private void PlaceArrivals()
    {
        List<string> fresh;
        lock (gate)
        {
            fresh = [.. arrived];
            arrived.Clear();
        }
        if (fresh.Count == 0) return;
        var now = clock();
        var unplaced = store.ReadUnplaced(PrivateAddress.Routable(fresh));
        if (unplaced.Count == 0) return;
        if (unplaced.Any(item => !item.HasCountry) && CountryTable(now) is { } country)
            store.SaveLocalCountries([.. unplaced.Where(item => !item.HasCountry)
                .Select(item => (item.Ip, CountryCode: country(item.Ip)!)).Where(item => item.CountryCode is not null)]);
        // A country is enough for the map's colour and the log. The globe
        // needs coordinates, which the table does not have.
        if (unplaced.All(item => item.Located)) return;
        var since = HasHub() ? now : now - HubHeadStart;
        lock (gate)
            foreach (var item in unplaced)
                if (!item.Located && waiting.Count < MostWaiting) waiting.TryAdd(item.Ip, since);
    }
}
