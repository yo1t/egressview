using EgressView.Agent.Core;

namespace EgressView.Agent.Service;

/// Owns <see cref="NotificationMuteSharer"/> (P3-216 C2-S). The window asks
/// for each exchange; what runs here is only telling the Hub that sharing was
/// turned off, which must not wait for a window to be open.
internal sealed class MuteSharingController(string dataDirectory, WindowsCredentialStore credentials) : IDisposable
{
    private static readonly TimeSpan RetryInterval = TimeSpan.FromMinutes(5);
    private readonly SemaphoreSlim wake = new(0, 1);

    internal NotificationMuteSharer Sharer { get; } = new(dataDirectory, credentials.Load, NotificationMuteSharer.CreateClient());

    internal void SetEnabled(bool enabled)
    {
        Sharer.SetEnabled(enabled);
        try { wake.Release(); } catch (SemaphoreFullException) { }
    }

    internal async Task RunAsync(CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try { await Sharer.RunAsync(cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { return; }
            catch (Exception) { /* Tried again in a few minutes. */ }
            try { await wake.WaitAsync(Sharer.State.OffOwed ? RetryInterval : Timeout.InfiniteTimeSpan, cancellationToken); }
            catch (OperationCanceledException) { return; }
        }
    }

    public void Dispose() => wake.Dispose();
}
