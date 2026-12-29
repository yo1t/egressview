using System.Globalization;

namespace EgressView.Agent.Core;

/// What the log's filters beside the application ask for. "all" and empty
/// text ask for nothing. A port is matched from its beginning, as on the Mac:
/// 44 is 443 and not 8443.
public sealed record LogFilters(string Destination = "", string Port = "", string Country = "all",
    string Protocol = "all", string Volume = "all", string Collector = "all")
{
    public static readonly LogFilters None = new();

    public bool Any => this != None;

    public int Count => new[] { Destination.Length > 0, Port.Length > 0, Country != "all", Protocol != "all", Volume != "all", Collector != "all" }.Count(set => set);

    /// What the country column and its filter call a destination: a network
    /// of this PC's, a country, or null where neither is known.
    public static string? CountryKey(string? address, string? country) =>
        PrivateAddress.NetworkName(address) ?? (country is { Length: 2 } ? country : null);

    internal bool IsCountry(string? key) => Country == "all" || string.Equals(key ?? "unknown", Country, StringComparison.OrdinalIgnoreCase);

    public bool Matches(RecentFlow flow) =>
        (Destination.Length == 0 || flow.RemoteAddress.Contains(Destination, StringComparison.OrdinalIgnoreCase)
            || (flow.RemoteHostname?.Contains(Destination, StringComparison.OrdinalIgnoreCase) ?? false))
        && (Port.Length == 0 || flow.RemotePort.ToString(CultureInfo.InvariantCulture).StartsWith(Port, StringComparison.Ordinal))
        && IsCountry(CountryKey(flow.RemoteAddress, flow.CountryCode))
        && (Protocol == "all" || flow.Protocol == Protocol)
        && (Volume == "all" || Volume == "measured" == (flow.BytesSent is not null && flow.BytesReceived is not null))
        && (Collector == "all" || flow.Origin == Collector);
}

/// The log narrowed by anything beside the application, over the whole period.
///
/// The window used to filter the rows it had loaded, the newest few hundred
/// of the period: a connection of an hour ago was "0", which reads as "it
/// never happened". Nothing is indexed for these. The period is read newest
/// first until a page is full, a day at a time, so that a filter which
/// matches nothing in thirty days does not hold up what is being recorded.
public sealed partial class ObservationStore
{
    private static readonly TimeSpan LogWindow = TimeSpan.FromDays(1);

    private List<RecentFlow> ReadMatching(int limit, bool asEvents, LogSelection selection, LogFilters filters)
    {
        var rows = new List<RecentFlow>();
        string table = asEvents ? "observations" : "flows", time = asEvents ? "o.observed_at" : "f.last_seen";
        List<string>? names = null;
        if (selection.Application.Length > 0)
        {
            lock (gate) names = SelectedApplications(selection, table);
            if (names.Count == 0) return rows;
        }
        var texts = new List<string>();
        string Text(string value) { texts.Add(value); return $"?{texts.Count + 2}"; }
        string Like(string column, string text) => $"{column} LIKE {text} ESCAPE '\\'";
        // A conversation's own columns come from flows in both readings.
        string flow = asEvents ? "fl" : "f", row = asEvents ? "o" : "f";
        var where = new List<string>();
        if (names is not null) where.Add($"{row}.process_name IN ({string.Join(',', names.Select(Text))})");
        if (filters.Destination.Length > 0)
        {
            var text = Text(Containing(filters.Destination));
            where.Add($"({Like($"{row}.remote_address", text)} OR {Like($"{flow}.remote_hostname", text)})");
        }
        if (filters.Port.Length > 0) where.Add(Like($"{flow}.remote_port", Text(Containing(filters.Port)[1..])));
        if (filters.Protocol != "all") where.Add($"{flow}.protocol={Text(filters.Protocol)}");
        if (filters.Collector != "all") where.Add($"{row}.{(asEvents ? "source" : "origin")}={Text(filters.Collector)}");
        if (filters.Volume != "all")
            where.Add($"{(filters.Volume == "measured" ? "" : "NOT ")}({row}.bytes_sent IS NOT NULL AND {row}.bytes_received IS NOT NULL)");
        var sql = (asEvents ? EventRows : ConversationRows) + $" WHERE {time}>=?1 AND {time}<?2"
            + string.Concat(where.Select(condition => " AND " + condition))
            + $" ORDER BY {time} DESC,{(asEvents ? "o.id DESC" : "f.flow_key")}";
        // Which network an address is in cannot be asked in SQL.
        var countries = new Dictionary<string, bool>(StringComparer.Ordinal);
        bool Keep(string address, string? country)
        {
            var key = $"{address} {country}";
            if (!countries.TryGetValue(key, out var kept)) countries[key] = kept = filters.IsCountry(LogFilters.CountryKey(address, country));
            return kept;
        }
        // Past now, for what a clock that was set back has left there.
        for (var end = DateTimeOffset.UtcNow + LogWindow; end > selection.From && rows.Count < limit; end -= LogWindow)
        {
            var start = end - LogWindow > selection.From ? end - LogWindow : selection.From;
            var until = end;
            lock (gate)
                rows.AddRange(ReadRecentFlowQuery(sql, out _, statement =>
                {
                    foreach (var (index, at) in new[] { (1, start), (2, until) })
                        if (asEvents) Check(WinSqlite.BindInt64(statement, index, at.UtcTicks));
                        else Bind(statement, index, at.ToUniversalTime().ToString("O"));
                    for (var index = 0; index < texts.Count; index++) Bind(statement, index + 3, texts[index]);
                }, filters.Country == "all" ? null : Keep, limit - rows.Count));
        }
        return rows;
    }

    private static string Containing(string text) =>
        "%" + text.Replace("\\", "\\\\", StringComparison.Ordinal).Replace("%", "\\%", StringComparison.Ordinal).Replace("_", "\\_", StringComparison.Ordinal) + "%";

    /// Every country and network with a connection since then, for the filter
    /// to offer. From the rows shown, choosing one would leave only that one.
    public IReadOnlyList<string> ReadLogCountries(DateTimeOffset from)
    {
        var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (var end = DateTimeOffset.UtcNow + LogWindow; end > from; end -= LogWindow)
        {
            var start = end - LogWindow > from ? end - LogWindow : from;
            lock (gate)
            {
                CheckOperation(WinSqlite.Prepare(db,
                    "SELECT a.ip,COALESCE(g.country_code,lc.country_code) FROM (SELECT DISTINCT remote_address AS ip FROM flows WHERE last_seen>=?1 AND last_seen<?2) a " +
                    "LEFT JOIN geo_locations g ON g.ip=a.ip LEFT JOIN local_country_cache lc ON lc.ip=a.ip", -1, out var statement, 0));
                try
                {
                    Bind(statement, 1, start.ToUniversalTime().ToString("O"));
                    Bind(statement, 2, end.ToUniversalTime().ToString("O"));
                    while (true)
                    {
                        var code = WinSqlite.Step(statement);
                        if (code == WinSqlite.Done) break;
                        CheckQueryRow(code);
                        var address = Text(statement, 0);
                        if (seen.Add(address) && LogFilters.CountryKey(address, NullableTextValue(statement, 1)) is { } key) keys.Add(key);
                    }
                }
                finally { WinSqlite.Finalize(statement); }
            }
        }
        return keys.Order(StringComparer.Ordinal).ToArray();
    }
}
