using System.Threading.Channels;

namespace EgressView.Agent.Core;

public sealed class ObservationPipeline : IAsyncDisposable
{
    private readonly ObservationStore store;
    private readonly Channel<NetworkObservation> channel;
    private readonly CancellationTokenSource stop = new();
    private readonly Task writer;
    private readonly int batchSize;
    private readonly Func<bool>? deliveryEnabled;
    private long accepted, persisted, queueFullDrops, persistenceFailures;
    private long flushedQueueFullDrops, flushedPersistenceFailures;
    private long lastObservedTicks, lastPersistedTicks;
    private string? persistenceError;
    private int persistenceStopped;

    public ObservationPipeline(ObservationStore store, int capacity = 65_536, int batchSize = 256, Func<bool>? deliveryEnabled = null)
    {
        this.store = store;
        QueueCapacity = capacity;
        this.batchSize = batchSize;
        this.deliveryEnabled = deliveryEnabled;
        channel = Channel.CreateBounded<NetworkObservation>(new BoundedChannelOptions(capacity)
        {
            // Wait makes TryWrite return false when full, so every drop is observable.
            FullMode = BoundedChannelFullMode.Wait,
            SingleReader = true,
            SingleWriter = false,
        });
        writer = Task.Run(WriteLoopAsync);
    }

    public int QueueCapacity { get; }

    /// Told what has been written. On the writer's own thread, so it must only
    /// take note; the list is used again afterwards.
    public Action<IReadOnlyList<NetworkObservation>>? Written { get; set; }

    public Task Completion => writer;

    public bool TrySubmit(NetworkObservation observation)
    {
        if (Volatile.Read(ref persistenceStopped) != 0) return false;
        if (!channel.Writer.TryWrite(observation))
        {
            Interlocked.Increment(ref queueFullDrops);
            return false;
        }
        Interlocked.Increment(ref accepted);
        Interlocked.Exchange(ref lastObservedTicks, observation.ObservedAt.UtcTicks);
        return true;
    }

    public CollectorSnapshot Snapshot() => new(
        persistenceFailures == 0 ? "healthy" : "degraded",
        Interlocked.Read(ref accepted), Interlocked.Read(ref persisted),
        Interlocked.Read(ref queueFullDrops), Interlocked.Read(ref persistenceFailures),
        FromTicks(Interlocked.Read(ref lastObservedTicks)), FromTicks(Interlocked.Read(ref lastPersistedTicks)), QueueCapacity,
        PersistenceError: Volatile.Read(ref persistenceError));

    private async Task WriteLoopAsync()
    {
        var batch = new List<NetworkObservation>(batchSize);
        try
        {
            await foreach (var item in channel.Reader.ReadAllAsync(stop.Token))
            {
                batch.Add(item);
                while (batch.Count < batchSize && channel.Reader.TryRead(out var next)) batch.Add(next);
                try
                {
                    store.WriteBatch(batch, deliveryEnabled?.Invoke() == true);
                    Interlocked.Add(ref persisted, batch.Count);
                    Interlocked.Exchange(ref lastPersistedTicks, DateTimeOffset.UtcNow.UtcTicks);
                    FlushCounters();
                    // Never allowed to look like a failure to write.
                    try { Written?.Invoke(batch); } catch (Exception) { }
                }
                catch (Exception exception)
                {
                    Interlocked.Increment(ref persistenceFailures);
                    Volatile.Write(ref persistenceError, exception is ObservationStoreException storeError
                        ? PersistenceCode(storeError.Kind)
                        : "unknown");
                    Volatile.Write(ref persistenceStopped, 1);
                    channel.Writer.TryComplete();
                    break;
                }
                batch.Clear();
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
    }

    /// How long a stop waits for the writer to finish what it is holding.
    ///
    /// Not a guess at how long draining takes -- it is the point past which a
    /// stop is made to finish rather than be waited on further. What matters
    /// is that going past it is recorded rather than thrown away, because the
    /// observations still in hand are lost either way and only the count says
    /// how many.
    public static readonly TimeSpan DrainLimit = TimeSpan.FromSeconds(10);

    public async ValueTask DisposeAsync()
    {
        channel.Writer.TryComplete();
        var drained = true;
        try { await writer.WaitAsync(DrainLimit); }
        catch (TimeoutException)
        {
            // Said, not thrown. A stop that could not drain is worth knowing
            // about, and the number of observations abandoned is the part that
            // can be acted on; raising it here turned a slow stop into what
            // Windows records as an unexpected termination.
            drained = false;
            try
            {
                store.AddCounter("shutdown-drain-timeout", 1);
                store.AddCounter("shutdown-abandoned-observations", channel.Reader.Count);
            }
            catch (Exception) { }
        }
        if (drained && Volatile.Read(ref persistenceStopped) == 0) FlushCounters();
        stop.Dispose();
    }

    private void FlushCounters()
    {
        FlushCounter("queue-full", ref queueFullDrops, ref flushedQueueFullDrops);
        FlushCounter("persistence-failure", ref persistenceFailures, ref flushedPersistenceFailures);
    }

    private void FlushCounter(string name, ref long current, ref long flushed)
    {
        var total = Interlocked.Read(ref current);
        var previous = Interlocked.Read(ref flushed);
        var delta = total - previous;
        if (delta <= 0) return;
        store.AddCounter(name, delta);
        Interlocked.Exchange(ref flushed, total);
    }

    private static DateTimeOffset? FromTicks(long ticks) => ticks == 0 ? null : new DateTimeOffset(ticks, TimeSpan.Zero);
    private static string PersistenceCode(StoreFailureKind kind) => kind switch
    {
        StoreFailureKind.DiskFull => "disk-full",
        StoreFailureKind.SchemaInvalid => "schema-invalid",
        StoreFailureKind.SchemaTooNew => "schema-too-new",
        _ => kind.ToString().ToLowerInvariant(),
    };
}
