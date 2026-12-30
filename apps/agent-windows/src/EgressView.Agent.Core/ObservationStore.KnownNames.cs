namespace EgressView.Agent.Core;

public sealed partial class ObservationStore
{
    /// What <see cref="ReadNamesAtAddressesLocked"/> found, a null for none.
    /// The window asks for the candidates every few seconds and they change
    /// once an hour, so it is kept until the next hour is captured or history
    /// is deleted.
    private readonly Dictionary<OutboundCandidateRules.PairKey, string?> knownNames = [];

    /// The one destination, as the baseline counts them, that each application
    /// used by name at each address. None where it used several, or where the
    /// name was only one of several a lookup could have meant.
    ///
    /// From the hourly chart history as well as the connections, which are
    /// kept for 14 days: as long as a candidate is listed, so the name from
    /// before it would go first and the candidate would come back.
    private Dictionary<OutboundCandidateRules.PairKey, string> ReadNamesAtAddressesLocked(IReadOnlyList<OutboundCandidateRules.PairKey> pairs)
    {
        foreach (var application in pairs.Where(pair => !knownNames.ContainsKey(pair)).GroupBy(pair => pair.Application, pair => pair.Destination))
        {
            var sure = application.ToDictionary(address => address, _ => new Dictionary<string, bool>(StringComparer.Ordinal), StringComparer.Ordinal);
            foreach (var addresses in application.Chunk(400))
            {
                var listed = string.Join(",", Enumerable.Repeat("?", addresses.Length));
                // A connection says how its name was learned; the chart does
                // not, so it never makes a name less sure or more.
                Read($"SELECT DISTINCT lower(remote_address),remote_hostname,COALESCE(hostname_source,'')<>'{HostnameSources.DnsSeveral}' FROM flows " +
                    $"WHERE process_name=? AND lower(remote_address) IN ({listed}) AND remote_hostname<>'' AND layer='logical'",
                    addresses, (names, name, named) => names[name] = named || names.GetValueOrDefault(name));
                Read("SELECT DISTINCT lower(remote_address),remote_hostname,1 FROM chart_hourly_destination " +
                    $"WHERE application=? AND lower(remote_address) IN ({listed}) AND remote_hostname<>'' AND layer='logical'",
                    addresses, (names, name, named) => names.TryAdd(name, named));
            }
            foreach (var (address, names) in sure)
                knownNames[new(application.Key, address)] = names.Count == 1 && names.Values.Single() ? names.Keys.Single() : null;

            void Read(string sql, string[] addresses, Action<Dictionary<string, bool>, string, bool> add)
            {
                CheckOperation(WinSqlite.Prepare(db, sql, -1, out var statement, 0));
                try
                {
                    Bind(statement, 1, application.Key);
                    for (var index = 0; index < addresses.Length; index++) Bind(statement, index + 2, addresses[index]);
                    while (WinSqlite.Step(statement) == WinSqlite.Row)
                    {
                        var address = Text(statement, 0);
                        add(sure[address], OutboundBaselineKeys.Destination(Text(statement, 1), address), WinSqlite.ColumnInt64(statement, 2) != 0);
                    }
                }
                finally { WinSqlite.Finalize(statement); }
            }
        }
        return pairs.Where(pair => knownNames[pair] is not null).ToDictionary(pair => pair, pair => knownNames[pair]!);
    }
}
