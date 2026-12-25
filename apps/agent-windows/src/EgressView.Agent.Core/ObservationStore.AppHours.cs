using System.Globalization;

namespace EgressView.Agent.Core;

/// What each application sent in an hour, to tell a large send at an hour it
/// is not usually active (P3-217, <see cref="OutboundUnusualHours"/>).
public sealed partial class ObservationStore
{
    /// Version 38. Derived like the other baseline tables and bounded to
    /// <see cref="OutboundUnusualHours.KeptDays"/>: one row per application
    /// and hour. Filled from the raw history by the next
    /// <see cref="CaptureBaselineHours"/>, not here, so opening is not held up.
    private const string Version38Schema = """
        CREATE TABLE IF NOT EXISTS baseline_app_hours(
          hour_start TEXT NOT NULL,
          application TEXT NOT NULL,
          bytes_out INTEGER NOT NULL,
          destination TEXT NOT NULL,
          destination_bytes_out INTEGER NOT NULL,
          PRIMARY KEY(hour_start,application)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS baseline_app_hours_state(
          id INTEGER PRIMARY KEY CHECK(id=1),
          captured_through TEXT
        );
        INSERT OR IGNORE INTO baseline_app_hours_state(id) VALUES(1);
        """;

    /// No backup: two new tables, empty, in one transaction.
    private void MigrateVersion37To38()
    {
        try
        {
            Execute("BEGIN IMMEDIATE; " + Version38Schema + " UPDATE schema_version SET version=38 WHERE version=37; COMMIT;");
        }
        catch { TryRollback(); throw; }
    }

    /// Read again only after an hour was added or history was deleted: it is
    /// up to 30 days of hours, and the list is asked for every few seconds.
    private (string Zone, DateTimeOffset Day, IReadOnlyList<OutboundCandidate> Found)? unusualHourCache;

    /// The hours the baseline has read. It keeps its own place, so a PC whose
    /// baseline is older reads back over the history it still has, rather
    /// than waiting two weeks for something to compare with.
    private void CaptureAppHoursLocked(DateTimeOffset earliest, int maxHours)
    {
        if (NullableScalarText("SELECT captured_through FROM baseline_state WHERE id=1") is not { } baseline) return;
        var end = DateTimeOffset.Parse(baseline, CultureInfo.InvariantCulture);
        var hour = NullableScalarText("SELECT captured_through FROM baseline_app_hours_state WHERE id=1") is { } through
            ? DateTimeOffset.Parse(through, CultureInfo.InvariantCulture) : earliest;
        if (hour < earliest) hour = earliest;
        for (var read = 0; read < maxHours && hour.AddHours(1) <= end; read++, hour = hour.AddHours(1)) CaptureAppHourLocked(hour);
    }

    private void CaptureAppHourLocked(DateTimeOffset hour)
    {
        var applications = OutboundBaselineKeys.Pairs(ReadOutboundHourLocked(hour).Rows)
            .GroupBy(pair => pair.Key.Application, StringComparer.Ordinal).ToList();
        Execute("BEGIN IMMEDIATE");
        try
        {
            CheckOperation(WinSqlite.Prepare(db, "INSERT OR REPLACE INTO baseline_app_hours(hour_start,application,bytes_out,destination,destination_bytes_out) VALUES(?,?,?,?,?)", -1, out var statement, 0));
            try
            {
                foreach (var application in applications)
                {
                    var most = application.OrderByDescending(pair => pair.Value).ThenBy(pair => pair.Key.Destination, StringComparer.Ordinal).First();
                    Bind(statement, 1, hour.ToString("O", CultureInfo.InvariantCulture));
                    Bind(statement, 2, application.Key);
                    BindNullable(statement, 3, (long)Math.Min(application.Aggregate(0UL, (sum, pair) => sum + pair.Value), long.MaxValue));
                    Bind(statement, 4, most.Key.Destination);
                    BindNullable(statement, 5, (long)Math.Min(most.Value, long.MaxValue));
                    CheckDone(WinSqlite.Step(statement)); Check(WinSqlite.Reset(statement)); Check(WinSqlite.ClearBindings(statement));
                }
            }
            finally { WinSqlite.Finalize(statement); }
            Execute($"UPDATE baseline_app_hours_state SET captured_through='{hour.AddHours(1):O}' WHERE id=1");
            Execute("COMMIT");
        }
        catch { TryRollback(); throw; }
        unusualHourCache = null;
    }

    private IReadOnlyList<OutboundCandidate> ReadUnusualHoursLocked(IReadOnlyList<OutboundCandidateRules.Hour> hours, DateTimeOffset now, TimeZoneInfo zone)
    {
        var day = DailyChangeRules.DayStart(now, zone);
        if (unusualHourCache is { } cached && cached.Zone == zone.Id && cached.Day == day) return cached.Found;
        var rows = new List<OutboundAppHour>();
        CheckOperation(WinSqlite.Prepare(db, "SELECT hour_start,application,bytes_out,destination,destination_bytes_out FROM baseline_app_hours", -1, out var statement, 0));
        try
        {
            while (WinSqlite.Step(statement) == WinSqlite.Row)
                rows.Add(new(DateTimeOffset.Parse(Text(statement, 0), CultureInfo.InvariantCulture).ToUnixTimeSeconds(), Text(statement, 1),
                    (ulong)Math.Max(0, WinSqlite.ColumnInt64(statement, 2)), Text(statement, 3), (ulong)Math.Max(0, WinSqlite.ColumnInt64(statement, 4))));
        }
        finally { WinSqlite.Finalize(statement); }
        var found = OutboundUnusualHours.Find(rows, hours.ToDictionary(hour => hour.Start, hour => hour.MonitoredSeconds), now, zone);
        unusualHourCache = (zone.Id, day, found);
        return found;
    }

    private void PruneAppHoursLocked(DateTimeOffset cutoff)
    {
        var kept = DateTimeOffset.UtcNow.AddDays(-OutboundUnusualHours.KeptDays);
        Execute($"DELETE FROM baseline_app_hours WHERE hour_start<'{(cutoff > kept ? cutoff : kept).ToUniversalTime():O}'");
        unusualHourCache = null;
    }

    private void DeleteAppHoursLocked(DateTimeOffset? before)
    {
        // An hour the cutoff falls in is partly made of deleted time.
        if (before is { } cutoff) Execute($"DELETE FROM baseline_app_hours WHERE hour_start<'{cutoff.ToUniversalTime():O}'");
        else Execute($"DELETE FROM baseline_app_hours; UPDATE baseline_app_hours_state SET captured_through='{FloorHour(DateTimeOffset.UtcNow):O}' WHERE id=1;");
        unusualHourCache = null;
    }
}
