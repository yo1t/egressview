namespace EgressView.Agent.Core;

/// The log narrowed to one application (P3-212).
///
/// Asked by name over 30 days, the store walked every observation of the
/// period in time order and read each one's name: on a real PC 8.2 million
/// rows, about a second with the store's lock held, and the window asks
/// again every five seconds while an application is chosen. An application
/// that had been quiet, or a name that was not there, cost the most.
///
/// Now each name is looked up in an index on (name, time). A typed name is
/// first matched against the names there are -- a couple of hundred, read
/// one index step each -- and the newest rows of each are merged. On a copy
/// of that database: 0.1 ms for a name, 64 ms for "e", which matched 139.
public sealed partial class ObservationStore
{
    /// Version 37. Every insert finds its place at the end of its own
    /// application's range, so a busy hour touches about as many pages of
    /// the index as there are applications sending.
    private const string Version37Schema = """
        CREATE INDEX IF NOT EXISTS observations_process ON observations(process_name,observed_at);
        CREATE INDEX IF NOT EXISTS flows_process ON flows(process_name,last_seen);
        """;

    /// No backup: nothing is changed or removed. Building both took 5.5 s on
    /// 8.2 million observations and 0.9 million conversations.
    private void MigrateVersion36To37()
    {
        try
        {
            Execute("BEGIN IMMEDIATE");
            ReportMigration(37, MigrationProgress.Finishing, ScalarInt64("SELECT COUNT(*) FROM observations"), 1, 1);
            Execute(Version37Schema + " UPDATE schema_version SET version=37 WHERE version=36; COMMIT;");
        }
        catch { TryRollback(); throw; }
    }

    /// The names in the table that the selection means, each once.
    ///
    /// Read by stepping from one name to the next in the index rather than by
    /// reading every row: a step per distinct name. Matched here rather than
    /// in SQL, whose lower() only knows ASCII.
    private List<string> SelectedApplications(LogSelection selection, string table)
    {
        if (selection.Exact) return [selection.Application];
        var names = new List<string>();
        CheckOperation(WinSqlite.Prepare(db,
            $"WITH RECURSIVE n(v) AS (SELECT MIN(process_name) FROM {table} UNION ALL " +
            $"SELECT (SELECT MIN(process_name) FROM {table} WHERE process_name>n.v) FROM n WHERE n.v IS NOT NULL) SELECT v FROM n WHERE v IS NOT NULL",
            -1, out var statement, 0));
        try
        {
            while (WinSqlite.Step(statement) == WinSqlite.Row)
                if (Text(statement, 0) is { } name && selection.Matches(name)) names.Add(name);
        }
        finally { WinSqlite.Finalize(statement); }
        return names;
    }

    /// The keys of the newest rows of each name, as many as a page needs of
    /// each, for the page to be cut from. Each part reads its name's end of
    /// the index and stops; one query for all would have to sort every row
    /// of a busy application. Names are bound from ?2.
    private static string NewestOfEach(int names, string key, string table, string since, string order, int take) =>
        string.Join(" UNION ALL ", Enumerable.Range(0, names).Select(index =>
            $"SELECT {key} FROM (SELECT {key} FROM {table} WHERE process_name=?{index + 2} AND {since} ORDER BY {order} LIMIT {take})"));

    /// For tests: how the narrowed log is read.
    internal string LogSelectionPlan(bool asEvents, LogSelection selection)
    {
        lock (gate)
        {
            var names = SelectedApplications(selection, asEvents ? "observations" : "flows");
            if (names.Count == 0) return string.Empty;
            return asEvents
                ? QueryPlan($"SELECT o.id FROM observations o WHERE o.id IN ({NewestOfEach(names.Count, "id", "observations", "observed_at>=0", "observed_at DESC,id DESC", 500)}) ORDER BY o.observed_at DESC,o.id DESC LIMIT 500")
                : QueryPlan($"SELECT f.rowid FROM flows f WHERE f.rowid IN ({NewestOfEach(names.Count, "rowid", "flows", "last_seen>=?1", "last_seen DESC,flow_key", 500)}) ORDER BY f.last_seen DESC,f.flow_key LIMIT 500");
        }
    }
}
