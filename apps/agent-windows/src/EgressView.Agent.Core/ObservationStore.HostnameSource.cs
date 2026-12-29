namespace EgressView.Agent.Core;

/// How the name of a conversation's destination was learned (P3-227).
public sealed partial class ObservationStore
{
    /// Version 39. Empty for the names kept so far: which of them a connection
    /// asked for itself was not written down, and is not guessed here.
    ///
    /// On the conversation only. The log shows no name on a single observation,
    /// and that table has a row for every second of every conversation.
    private const string Version39Schema = "ALTER TABLE flows ADD COLUMN hostname_source TEXT;";

    /// No backup, as for v30: a column that starts empty.
    private void MigrateVersion38To39()
    {
        try
        {
            Execute("BEGIN IMMEDIATE; " + Version39Schema + " UPDATE schema_version SET version=39 WHERE version=38; COMMIT;");
        }
        catch { TryRollback(); throw; }
    }
}
