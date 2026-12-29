using System.Globalization;

namespace EgressView.Agent.Core;

public sealed partial class ObservationStore
{
    public const int AiEvidenceRowLimit = 500;

    /// The connections of one record an AI answer named (P3-219): the newest
    /// of them, and how many there are in all.
    ///
    /// Counted as <see cref="ReadPeriodAnalysis"/> counts them, so that the
    /// figure then and the figure now can be held against each other. Unlike
    /// the log's own reads, the period can end in the past and may be several
    /// separate hours. Amounts are read only for a record that is about one:
    /// they come from each event, not from the connections, which carry their
    /// whole life's total.
    public AiEvidenceConnections ReadAiEvidence(AiEvidence evidence, int limit = AiEvidenceRowLimit)
    {
        if (!evidence.OpensLog) return new([], 0, null, null);
        lock (gate)
        {
            ThrowIfDisposed();
            // The same grouping as the analysis, kept in memory for the same reason.
            Execute("PRAGMA temp_store=MEMORY");
            try { return ReadAiEvidenceLocked(evidence, limit); }
            finally { Execute("PRAGMA temp_store=DEFAULT"); }
        }
    }

    private AiEvidenceConnections ReadAiEvidenceLocked(AiEvidence evidence, int limit)
    {
        var bound = new List<string>();
        long? counted = null;
        string Bound(string value) { bound.Add(value); return $"?{bound.Count}"; }
        void Values(nint statement) { for (var index = 0; index < bound.Count; index++) Bind(statement, index + 1, bound[index]); }
        string At(DateTimeOffset at) => Bound(at.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture));

        // The analysis puts names that differ only in case together.
        var nameless = evidence.Application is "Unknown" or OutboundBaselineKeys.UnknownApplication;
        string OfApplication(string table) => evidence.Application is null ? ""
            : nameless ? " AND COALESCE(NULLIF(process_name,''),'Unknown')='Unknown'"
            : SelectedApplications(new(evidence.Application, default), table)
                .Where(name => string.Equals(name.Trim(), evidence.Application, StringComparison.OrdinalIgnoreCase)).ToList() is { Count: > 0 } names
                ? $" AND process_name IN ({string.Join(",", names.Select(Bound))})" : " AND 0";

        var (from, to) = (evidence.Periods.Min(period => period.Start), evidence.Periods.Max(period => period.End));
        var where = $"last_seen>={At(from)} AND first_seen<{At(to)} AND layer='logical' AND NOT {DestinationScope.LoopbackSql()}{OfApplication("flows")}";
        if (evidence.Periods.Count > 1)
            where += $" AND ({string.Join(" OR ", evidence.Periods.Select(period => $"last_seen>={At(period.Start)} AND first_seen<{At(period.End)}"))})";
        if (evidence.Address is { } address)
            where += $" AND remote_address={Bound(address)} AND COALESCE(NULLIF(remote_hostname,''),remote_address)={Bound(evidence.Destination ?? address)} COLLATE NOCASE";
        else if (evidence.Destination is { } destination)
        {
            // One address of one application goes by one name in the analysis,
            // whichever of its connections had it. Counted here in the same
            // pass: 30 days of a busy destination took 3.3 s when the rows and
            // the count each looked for the addresses again.
            var before = bound.Count;
            var grouped = $"SELECT COALESCE(NULLIF(process_name,''),'Unknown'),remote_address,COUNT(*) FROM flows WHERE {where} " +
                $"GROUP BY 1,2 HAVING MAX(COALESCE(NULLIF(remote_hostname,''),remote_address))={Bound(destination)} COLLATE NOCASE";
            var pairs = new List<(string Application, string Address)>();
            counted = 0;
            CheckOperation(WinSqlite.Prepare(db, grouped, -1, out var statement, 0));
            try
            {
                Values(statement);
                while (WinSqlite.Step(statement) == WinSqlite.Row)
                {
                    pairs.Add((ObservationStore.Text(statement, 0), ObservationStore.Text(statement, 1)));
                    counted += WinSqlite.ColumnInt64(statement, 2);
                }
            }
            finally { WinSqlite.Finalize(statement); }
            bound.RemoveRange(before, bound.Count - before);
            where += pairs.Count == 0 ? " AND 0"
                : $" AND (COALESCE(NULLIF(process_name,''),'Unknown'),remote_address) IN (VALUES {string.Join(",", pairs.Select(pair => $"({Bound(pair.Application)},{Bound(pair.Address)})"))})";
        }

        const string columns = "f.first_seen,f.last_seen,f.protocol,f.local_address,f.local_port,f.remote_address,f.remote_port,f.process_id,f.process_name,f.bytes_sent,f.bytes_received,f.layer,f.interface_id,f.origin,f.remote_hostname,COALESCE(g.country_code,lc.country_code),f.process_instance_id,f.ended_at,f.hostname_source";
        var rows = ReadRecentFlowQuery($"SELECT {columns} FROM (SELECT * FROM flows WHERE {where} ORDER BY last_seen DESC,flow_key LIMIT {limit}) f " +
            "LEFT JOIN geo_locations g ON g.ip=f.remote_address LEFT JOIN local_country_cache lc ON lc.ip=f.remote_address ORDER BY f.last_seen DESC,f.flow_key", out _, Values);
        var connections = counted ?? (rows.Count < limit ? rows.Count : Read($"SELECT COUNT(*) FROM flows WHERE {where}"));

        if (evidence.Connections is not null)
        {
            var oldest = NullableScalarText("SELECT MIN(last_seen) FROM flows");
            return new(rows, connections, null, oldest is null ? null : DateTimeOffset.Parse(oldest, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal));
        }
        bound.Clear();
        var application = OfApplication("observations");
        var bytes = 0UL;
        foreach (var period in evidence.Periods)
            bytes += (ulong)Math.Max(0, Read("SELECT COALESCE(SUM(COALESCE(bytes_sent,0)+COALESCE(bytes_received,0)),0) FROM observations " +
                $"WHERE observed_at>={period.Start.UtcTicks} AND observed_at<{period.End.UtcTicks} AND layer='logical' AND NOT {DestinationScope.LoopbackSql()}{application}"));
        var oldestEvent = NullableScalarText("SELECT CAST(MIN(observed_at) AS TEXT) FROM observations");
        return new(rows, connections, bytes, oldestEvent is null ? null : new(long.Parse(oldestEvent, CultureInfo.InvariantCulture), TimeSpan.Zero));

        long Read(string sql)
        {
            CheckOperation(WinSqlite.Prepare(db, sql, -1, out var statement, 0));
            try
            {
                Values(statement);
                CheckQueryRow(WinSqlite.Step(statement));
                return WinSqlite.ColumnInt64(statement, 0);
            }
            finally { WinSqlite.Finalize(statement); }
        }
    }
}
