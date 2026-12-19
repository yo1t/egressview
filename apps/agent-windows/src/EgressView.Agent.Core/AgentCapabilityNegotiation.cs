namespace EgressView.Agent.Core;

public sealed record AgentHubCapabilities(
    IReadOnlyList<int> SchemaVersions,
    int? MaxObservationsPerBatch = null,
    int? MaxBodyBytes = null,
    int? RequestsPerMinute = null,
    IReadOnlyList<string>? Compression = null,
    IReadOnlyList<string>? ObservationFields = null,
    bool? InboundProbes = null,
    IReadOnlyList<string>? AgentFields = null,
    bool? DecoyProbes = null);

public enum AgentCapabilityOutcomeKind { Agreed, Unknown, Incompatible }

public sealed record AgentCapabilityOutcome(AgentCapabilityOutcomeKind Kind, int SchemaVersion,
    int BatchSize, bool IncludeRemoteHostname, bool IncludeInboundProbes = false, bool IncludeHardware = false,
    bool IncludeDecoyProbes = false);

public sealed record DeliveryCapabilityStatus(string State, DateTimeOffset? CheckedAt = null,
    int? StatusCode = null, int? SchemaVersion = null, int? BatchSize = null,
    bool RemoteHostnameAccepted = false, string? Failure = null, bool DecoyReportsAccepted = false);

public static class AgentCapabilityNegotiation
{
    public const int CurrentSchemaVersion = 1;
    public const int AgentBatchLimit = 200;

    public static AgentCapabilityOutcome Decide(AgentHubCapabilities? capabilities)
    {
        if (capabilities is null)
            return new(AgentCapabilityOutcomeKind.Unknown, CurrentSchemaVersion, AgentBatchLimit, false);

        if (capabilities.SchemaVersions?.Contains(CurrentSchemaVersion) != true)
            return new(AgentCapabilityOutcomeKind.Incompatible, CurrentSchemaVersion, AgentBatchLimit, false);

        var batchSize = capabilities.MaxObservationsPerBatch is > 0 and < AgentBatchLimit
            ? capabilities.MaxObservationsPerBatch.Value : AgentBatchLimit;
        var hostname = capabilities.ObservationFields?.Contains("remoteHostname", StringComparer.Ordinal) == true;
        // Only on the Hub's say-so: an older Hub rejects an envelope with a
        // field it does not know (P3-191).
        // The maker and model travel together, and only to a Hub that lists
        // both (P3-199).
        var hardware = capabilities.AgentFields is { } fields
            && fields.Contains("manufacturer", StringComparer.Ordinal) && fields.Contains("model", StringComparer.Ordinal);
        return new(AgentCapabilityOutcomeKind.Agreed, CurrentSchemaVersion, batchSize, hostname, capabilities.InboundProbes == true,
            hardware, capabilities.InboundProbes == true && capabilities.DecoyProbes == true);
    }
}
