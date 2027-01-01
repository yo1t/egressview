namespace EgressView.Agent.Core;

/// Keeps the Hub's locations on this PC up to date, by what moved when the Hub
/// can say so and by the whole list when it cannot (P3-115).
///
/// The list is every location the Hub holds, a few megabytes, and the Hub
/// hands out one that can be five minutes old. What moved since the last ask
/// is a few rows and current. Neither request names an address: the cursor
/// says how far this PC has read, not what it is waiting for.
///
/// The cursor lives in memory, as the Hub's side of it does. A restart costs
/// one whole list. Callers take turns; nothing here is safe to run twice at
/// once.
public sealed class HubLocations(ObservationStore store, GeoCacheClient client, Func<DateTimeOffset>? clock = null)
{
    private readonly Func<DateTimeOffset> clock = clock ?? (() => DateTimeOffset.UtcNow);
    private volatile string? cursor;

    /// Whether the next ask costs a few rows. False with a Hub from before
    /// this, and until the first whole list of this run.
    public bool CanAskForChanges => cursor is not null;

    public async Task FetchAllAsync(AgentCredential credential, CancellationToken cancellationToken = default)
    {
        var result = await client.FetchAsync(credential, store.ReadGeoCacheState().ETag, cancellationToken);
        if (result.NotModified) store.MarkGeoCacheFetched(result.ETag, clock());
        else store.ReplaceGeoLocations(result.Locations, result.ETag, clock());
        cursor = result.Cursor;
        if (cursor is null) return;
        // The list may be minutes old, and what the Hub placed since is the
        // part being waited for. Once: a Hub that refuses the cursor it just
        // gave must not have this PC download the list in a loop.
        try { await TakeChangesAsync(credential, cancellationToken); }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch { /* The list itself arrived. The next ask continues from here. */ }
    }

    public async Task FetchChangedAsync(AgentCredential credential, CancellationToken cancellationToken = default)
    {
        if (cursor is null || !await TakeChangesAsync(credential, cancellationToken))
            await FetchAllAsync(credential, cancellationToken);
    }

    /// False when the Hub cannot continue from the cursor.
    private async Task<bool> TakeChangesAsync(AgentCredential credential, CancellationToken cancellationToken)
    {
        if (await client.FetchChangesAsync(credential, cursor!, cancellationToken) is not { } changes)
        {
            cursor = null;
            return false;
        }
        if (changes.Moved.Count > 0 || changes.Removed.Count > 0) store.ApplyGeoChanges(changes.Moved, changes.Removed);
        cursor = changes.Cursor;
        return true;
    }
}
