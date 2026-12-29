using System.Globalization;
using System.Net;

namespace EgressView.Agent.Core;

internal sealed class DnsNameCache(TimeSpan? ttl = null, int capacity = 50_000)
{
    private readonly TimeSpan ttl = ttl ?? TimeSpan.FromMinutes(10);
    private readonly Dictionary<(string ProcessInstanceId, string Address), Entry> entries = [];
    private readonly object gate = new();
    private readonly IdnMapping idn = new();

    public long EventsSeen { get; private set; }
    public long CacheHits { get; private set; }
    public long CacheMisses { get; private set; }

    public void Observe(string? processInstanceId, string? queryName, string? queryResults, DateTimeOffset observedAt)
    {
        if (string.IsNullOrWhiteSpace(processInstanceId) || NormalizeHostname(queryName) is not { } hostname || string.IsNullOrWhiteSpace(queryResults)) return;
        var addresses = queryResults.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(CanonicalAddress).Where(value => value is not null).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        if (addresses.Length == 0) return;
        lock (gate)
        {
            EventsSeen++;
            Prune(observedAt);
            if (entries.Count + addresses.Length > capacity)
                foreach (var key in entries.OrderBy(item => item.Value.ObservedAt).Take(entries.Count + addresses.Length - capacity).Select(item => item.Key).ToArray())
                    entries.Remove(key);
            foreach (var address in addresses)
            {
                var other = !entries.TryGetValue((processInstanceId, address!), out var known) ? null
                    : known.Hostname == hostname ? known.OtherNameAt : known.ObservedAt;
                entries[(processInstanceId, address!)] = new(hostname, observedAt, other);
            }
        }
    }

    /// Drops what has been learned so far.
    ///
    /// Someone turning destination-name reading off is asking for names not to
    /// be collected. Keeping a cache of the ones already collected and going
    /// on labelling new connections with them honours the letter of that and
    /// not the request: turning it off left new flows still being named, two
    /// in the first forty-six, from what the cache remembered.
    public void Forget()
    {
        lock (gate) entries.Clear();
    }

    internal void Observe(int processId, string? queryName, string? queryResults, DateTimeOffset observedAt) =>
        Observe($"legacy:pid:{processId}", queryName, queryResults, observedAt);

    public void ForgetProcessInstance(string? processInstanceId)
    {
        if (string.IsNullOrWhiteSpace(processInstanceId)) return;
        lock (gate)
            foreach (var key in entries.Keys.Where(key => key.ProcessInstanceId == processInstanceId).ToArray())
                entries.Remove(key);
    }

    public string? Resolve(string? processInstanceId, string address, DateTimeOffset observedAt) =>
        Resolve(processInstanceId, address, observedAt, out _);

    /// <param name="source">Whether another name led to the same address
    /// within the time a name is kept: many sites share one, and which of
    /// them a connection went to is then a guess.</param>
    public string? Resolve(string? processInstanceId, string address, DateTimeOffset observedAt, out string? source)
    {
        source = null;
        var canonical = CanonicalAddress(address);
        if (string.IsNullOrWhiteSpace(processInstanceId) || canonical is null) { lock (gate) CacheMisses++; return null; }
        lock (gate)
        {
            if (entries.TryGetValue((processInstanceId, canonical), out var entry) && observedAt - entry.ObservedAt <= ttl && observedAt >= entry.ObservedAt - TimeSpan.FromSeconds(2))
            {
                CacheHits++;
                source = entry.OtherNameAt is { } other && observedAt - other <= ttl ? HostnameSources.DnsSeveral : HostnameSources.Dns;
                return entry.Hostname;
            }
            CacheMisses++;
            return null;
        }
    }

    internal string? Resolve(int processId, string address, DateTimeOffset observedAt) =>
        Resolve($"legacy:pid:{processId}", address, observedAt);

    internal string? NormalizeHostname(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var trimmed = value.Trim().TrimEnd('.');
        if (!trimmed.Contains('.') || IPAddress.TryParse(trimmed, out _)) return null;
        try { return idn.GetAscii(trimmed).ToLowerInvariant(); }
        catch (ArgumentException) { return null; }
    }

    private void Prune(DateTimeOffset now)
    {
        foreach (var key in entries.Where(item => now - item.Value.ObservedAt > ttl).Select(item => item.Key).ToArray()) entries.Remove(key);
    }

    private static string? CanonicalAddress(string value)
    {
        if (!IPAddress.TryParse(value, out var address)) return null;
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 && address.ScopeId != 0)
            address = new IPAddress(address.GetAddressBytes());
        return address.ToString();
    }

    /// <param name="OtherNameAt">When a different name last led to the address.</param>
    private sealed record Entry(string Hostname, DateTimeOffset ObservedAt, DateTimeOffset? OtherNameAt);
}
