using System.Globalization;

namespace EgressView.Agent.Core;

/// The names of connections that stay open while the agent restarts (P3-227).
///
/// A connection says its name once, as it opens. After an update of the agent
/// the ones still open came back as rows without a name: on one PC 360 rows
/// after four starts (2026-12-29), each with its name in an earlier row.
public sealed partial class ObservationStore
{
    /// Longer than an update takes. After a longer stop the same ports could
    /// be another connection's.
    internal static readonly TimeSpan NamesOutliveStop = TimeSpan.FromMinutes(5);
    /// As long as a name read from a connection is kept while nothing is sent.
    private static readonly TimeSpan NamesOutliveSilence = TimeSpan.FromHours(2);

    /// The connections open now, with the name each had when monitoring
    /// stopped. Call before <see cref="BeginCoverage"/>.
    ///
    /// Only the newest row of the same process, with the same addresses and
    /// ports, speaks for a connection: not one that ended, and not one from
    /// before a time without names.
    /// <param name="fromConnections">Whether names read from connections may
    /// be used, which has a setting of its own.</param>
    public IReadOnlyList<StartupFlow> WithNamesFromBefore(IReadOnlyList<StartupFlow> open, DateTimeOffset startedAt, bool fromConnections)
    {
        lock (gate)
        {
            ThrowIfDisposed();
            if (NullableScalarText("SELECT COALESCE(ended_at,confirmed_at,started_at) FROM coverage_sessions ORDER BY id DESC LIMIT 1") is not { } ended) return open;
            var stoppedAt = DateTimeOffset.Parse(ended, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal);
            if ((startedAt - stoppedAt).Duration() > NamesOutliveStop) return open;
            Check(WinSqlite.Prepare(db, "SELECT remote_hostname,hostname_source,process_name,process_instance_id,ended_at,last_seen FROM flows " +
                "WHERE flow_key>=?1 AND flow_key<?2 ORDER BY last_seen DESC LIMIT 1", -1, out var statement, 0));
            try
            {
                return [.. open.Select(flow =>
                {
                    if (flow.Protocol != "TCP" || flow.ProcessName is null || flow.RemoteAddress.Length == 0) return flow;
                    var key = StartupSnapshot.FlowKey(flow.Protocol, flow.LocalAddress, flow.LocalPort, flow.RemoteAddress, flow.RemotePort, flow.ProcessId, "");
                    Check(WinSqlite.Reset(statement));
                    // Every row of it: '}' is what follows the '|' at the end.
                    Bind(statement, 1, key);
                    Bind(statement, 2, key[..^1] + "}");
                    if (WinSqlite.Step(statement) != WinSqlite.Row
                        || NullableTextValue(statement, 0) is not { } name || NullableTextValue(statement, 4) is not null
                        || NullableTextValue(statement, 2) != flow.ProcessName || IsAnotherProcess(NullableTextValue(statement, 3), flow.ProcessInstanceId)
                        || stoppedAt - DateTimeOffset.Parse(Text(statement, 5), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal) > NamesOutliveSilence) return flow;
                    var source = NullableTextValue(statement, 1);
                    return source == HostnameSources.Connection && !fromConnections ? flow : flow with { Hostname = name, HostnameSource = source };
                })];
            }
            finally { WinSqlite.Finalize(statement); }
        }
    }

    /// Told apart only where Windows gave the start time of both.
    private static bool IsAnotherProcess(string? before, string? now) =>
        before != now && before?.Contains(":start:", StringComparison.Ordinal) == true && now?.Contains(":start:", StringComparison.Ordinal) == true;
}
