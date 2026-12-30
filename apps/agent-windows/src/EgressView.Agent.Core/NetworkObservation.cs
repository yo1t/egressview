namespace EgressView.Agent.Core;

public enum ObservationLayer
{
    Logical,
    VpnTransport,
}

/// How a destination's name was learned (P3-227). Null for a name kept from
/// before this was recorded, which nothing can tell afterwards, and without a
/// name unless it is known to be <see cref="Hidden"/>.
public static class HostnameSources
{
    /// The connection asked for it itself, in its first message.
    public const string Connection = "connection";
    /// The same application looked the name up shortly before, and this address
    /// was in the answer.
    public const string Dns = "dns";
    /// The same, and another name it looked up led to this address too.
    public const string DnsSeveral = "dns-several";
    /// Only in what is summed for a candidate: the connections had no name, and
    /// count under the one the same application reached at the address.
    public const string SameAddress = "same-address";
    /// Only there too: a name whose source was not recorded.
    public const string Unknown = "unknown";
    /// The one source of no name: the connection hid where it goes (Encrypted
    /// Client Hello), and nothing else named it.
    public const string Hidden = "hidden";

    private static readonly string[] SurestFirst = [Connection, Dns, DnsSeveral, SameAddress, Unknown, Hidden];

    /// The sources of what is summed into one row, each once, surest first.
    public static string? Together(string? sources, string? more) =>
        sources == more || more is null ? sources : sources is null ? more
            : string.Join(',', SurestFirst.Where(source => Split(sources).Contains(source) || Split(more).Contains(source)));

    public static string[] Split(string? sources) => sources?.Split(',') ?? [];
}

public sealed record NetworkObservation(
    DateTimeOffset ObservedAt,
    int ProcessId,
    string Protocol,
    string LocalAddress,
    int LocalPort,
    string RemoteAddress,
    int RemotePort,
    long? BytesSent,
    long? BytesReceived,
    ObservationLayer Layer,
    string? InterfaceId,
    string Source,
    string? ProcessName = null,
    string? RemoteHostname = null,
    string? ProcessInstanceId = null,
    string? HostnameSource = null);

public sealed record StartupFlow(
    string Protocol,
    string LocalAddress,
    int LocalPort,
    string RemoteAddress,
    int RemotePort,
    int ProcessId,
    string? ProcessName = null,
    string? ProcessInstanceId = null)
{
    /// The name the connection had before the agent restarted, and how that
    /// was learned.
    public string? Hostname { get; init; }
    public string? HostnameSource { get; init; }
}

public sealed record HourlySummary(
    DateTimeOffset BucketStart,
    string Protocol,
    ObservationLayer Layer,
    long ObservationCount,
    long BytesSent,
    long BytesReceived,
    long BytesUnknown);

public sealed record RecentFlow(
    DateTimeOffset FirstSeen,
    DateTimeOffset LastSeen,
    string Protocol,
    string LocalAddress,
    int LocalPort,
    string RemoteAddress,
    int RemotePort,
    int ProcessId,
    string? ProcessName,
    long? BytesSent,
    long? BytesReceived,
    ObservationLayer Layer,
    string? InterfaceId,
    string Origin,
    string? RemoteHostname = null,
    string? CountryCode = null,
    string? ProcessInstanceId = null,
    // When the TCP connection closed, if Windows said so (P3-108). Null for
    // UDP, for a single observation, and for a connection whose end did not
    // arrive.
    DateTimeOffset? EndedAt = null,
    // One of HostnameSources, or null when it is not known.
    string? HostnameSource = null);

public enum RunComponent { Service, Ui }

/// One run of one of the agent's two processes, and how it ended.
///
/// <param name="Ending">running, clean, system-shutdown, unexpected, or
/// faulted. "unexpected" is decided by the next start finding this one still
/// marked running, which is the only way a process that died can be described
/// at all -- and why "system-shutdown" exists: without it, every restart of
/// the machine reads as one more crash.</param>
/// <param name="Fault">The exception type name, when one was caught. Never a
/// message: those carry paths, host names and destinations.</param>
public sealed record AgentRun(RunComponent Component, string Version, DateTimeOffset StartedAt,
    DateTimeOffset? HeartbeatAt, DateTimeOffset? EndedAt, string Ending, string? Fault);
/// A page of the log with its place in the event stream.
///
/// <param name="Cursor">The newest event this page accounts for.</param>
/// <param name="More">Whether events after this page were left unread, so the
/// reader can say so rather than presenting a fraction as the whole.</param>
public sealed record ObservationPage(long Cursor, bool More, IReadOnlyList<RecentFlow> Rows);

/// Which part of the log to read: the rows of this application seen since
/// then. Typed text is looked for anywhere in the name, whatever its case;
/// with <paramref name="Exact"/> it is the whole name, as picked in the chart.
/// An empty application is any, when <paramref name="Filters"/> ask for something.
public sealed record LogSelection(string Application, DateTimeOffset From, bool Exact = false, LogFilters? Filters = null)
{
    /// Whether a name is this selection's: the whole name when picked, any
    /// part of it, ignoring case, when typed.
    internal bool Matches(string name) => Exact
        ? string.Equals(name, Application, StringComparison.Ordinal)
        : name.Contains(Application, StringComparison.OrdinalIgnoreCase);
}

public sealed record GeoLocation(string Ip, double Latitude, double Longitude, string? CountryCode, string? City);
public sealed record GeoCacheState(string? ETag, DateTimeOffset? FetchedAt, long LocationCount);

public sealed record GlobePoint(double Latitude, double Longitude, string? CountryCode, string? City,
    long Connections, long Bytes);

public sealed record CountryHistoryRow(string CountryCode, long Connections,
    DateTimeOffset FirstObservedAt, DateTimeOffset LastObservedAt, string? RecentApplication = null);

public sealed record AppDestinationAggregate(
    string Application, string Destination, string DestinationName, long Connections, long Bytes, long ConnectionsWithoutBytes);

public sealed record AppTimelineAggregate(
    int Bucket, string Application, long Connections, long Bytes, long ConnectionsWithoutBytes);

public sealed record SleepPeriod(DateTimeOffset Start, DateTimeOffset End);

/// A stretch of the period the Agent cannot account for.
///
/// Not "no traffic" -- no record. The two look identical on a chart that
/// draws only what it has, and they mean opposite things: one says nothing
/// left this PC, the other says nobody was watching.
public sealed record MonitoringGap(DateTimeOffset Start, DateTimeOffset End);

public sealed record PeriodAnalysis(
    DateTimeOffset From, DateTimeOffset To, long Connections, int Applications, int Destinations,
    long Bytes, long ConnectionsWithoutBytes, double CoverageRatio, DateTimeOffset? MonitoringStartedAt,
    long StoredFlows, IReadOnlyList<AppDestinationAggregate> Links, IReadOnlyList<AppTimelineAggregate> Timeline)
{
    public long StorageBytes { get; init; }

    /// Since when this PC still has records, where that is later than the
    /// start of the period; null when they cover the whole of it. Connections,
    /// applications and destinations are counted from single records, which
    /// are kept for 14 days, bytes from hourly sums, which are kept as long as
    /// chosen. At or after <see cref="To"/>, nothing of the period is left.
    public DateTimeOffset? ConnectionsRecordedFrom { get; init; }
    public DateTimeOffset? BytesRecordedFrom { get; init; }

    /// The period before, if a comparison means anything. Half a period
    /// against a whole one, or against none, reads as a rise or a fall that
    /// never happened.
    public PeriodAnalysis? Comparable(PeriodAnalysis? previous) =>
        ConnectionsRecordedFrom is null && BytesRecordedFrom is null
        && previous is { ConnectionsRecordedFrom: null, BytesRecordedFrom: null } ? previous : null;

    /// How many buckets this period was divided into.
    ///
    /// Said rather than inferred. The chart used to take the highest bucket it
    /// had been given and floor it at sixty, which was right only while every
    /// period asked for sixty. A day is now drawn in twenty-four hourly bars,
    /// so the floor laid twenty-four bars across sixty bars' worth of width
    /// and left the right-hand 60% of the card empty -- with the traffic in
    /// the database the whole time.
    public int BucketCount { get; init; }

    /// Sent and received kept apart, because they answer different questions.
    /// "How much left this machine" is the product's subject; a single total
    /// mixes it with everything that arrived and answers neither.
    public long BytesSent { get; init; }
    public long BytesReceived { get; init; }

    /// How many completed windows in this period were judged unusual. Zero and
    /// "not enough history to judge" are different states, and the detector
    /// needs a day of measured windows before it will say anything at all.
    public int OutboundAnomalies { get; init; }

    /// The newest of them, at most five, with what explains each: the usual
    /// level, and the applications and destinations that sent the most.
    public IReadOnlyList<OutboundAnomalyRecord> OutboundAnomalyDetails { get; init; } = [];

    /// Whether the detector has enough measured history to have an opinion at
    /// all. Without this the screen cannot tell "nothing unusual happened"
    /// from "not yet able to say", and a zero would state the first while
    /// meaning the second.
    public bool OutboundBaselineReady { get; init; }

    /// This machine's usual outbound traffic, counted in monitored hours
    /// (P3-192 phase 1), shown so the person can see what the Agent has
    /// learned and how well it can measure here.
    public OutboundBaselineSummary? OutboundBaseline { get; init; }

    /// What stood out against that usual level over the last 14 days, whatever
    /// period is selected (P3-192, P3-193 phase 2). Stays on this PC: it is
    /// not sent to the Hub and not given to the AI.
    public OutboundCandidateReport? OutboundCandidates { get; init; }

    /// "What was different today" (P3-217): today, whatever period is
    /// selected. Stays on this PC.
    public DailyChangeReview? DailyChanges { get; init; }

    public IReadOnlyList<SleepPeriod> SleepPeriods { get; init; } = [];
    public double SleepSeconds => SleepPeriods.Sum(period => Math.Max(0, (period.End - period.Start).TotalSeconds));

    /// The stretches of this period with no coverage, excluding sleep.
    ///
    /// Sleep is already drawn and already explained, so it is taken out here
    /// rather than reported twice under two names. What is left is the part
    /// nobody asked for: a crash, a stopped service, a collector that died.
    /// Connections and destinations that never left this PC.
    ///
    /// Counted, not hidden. The headline numbers are what the window promises
    /// -- traffic that went somewhere -- and these are the rest, said in the
    /// same card so that leaving them out of the total is a disclosure rather
    /// than a quiet subtraction.
    /// How many of the destinations arrived with a name.
    ///
    /// The denominator is Destinations, from the same query, so the card and
    /// the chart under it count the same addresses. Not a count of DNS events:
    /// those answer a different question about a different population, and a
    /// reader comparing the card to the chart would find them disagreeing.
    public int NamedDestinations { get; init; }

    /// How many of the connections went somewhere with a name.
    ///
    /// The same question as NamedDestinations, counted over connections
    /// instead of addresses, and the answers differ enormously: 93% against
    /// 11% on the machine this was written for. Destinations that resolve are
    /// the majority; the ones that do not -- LAN hosts, broadcast, multicast,
    /// CGNAT -- carry almost all of the traffic.
    ///
    /// Both are shown because the chart below the card is sorted by
    /// connections. A reader told only the first number sees 93% above a
    /// picture that is nearly all addresses, and has been handed a second
    /// contradiction in place of the first.
    public long NamedConnections { get; init; }

    /// Whether any hour in this period was folded before the Agent could
    /// tell the two apart.
    ///
    /// Those hours are counted, because dropping them would empty the chart
    /// rather than qualify it. They cannot be corrected: the split was
    /// averaged away and the per-destination table cannot rebuild it. They
    /// age out of the window on their own, and until they do the screen says
    /// so rather than presenting a mixed figure as a clean one.
    public bool IncludesUnseparatedHours { get; init; }

    public long LocalConnections { get; init; }
    public int LocalDestinations { get; init; }

    public IReadOnlyList<MonitoringGap> MonitoringGaps { get; init; } = [];
    public double MonitoringGapSeconds => MonitoringGaps.Sum(gap => Math.Max(0, (gap.End - gap.Start).TotalSeconds));
}

public sealed record ThreatIndicator(string Kind, string Value, string? Source, string? Tag, string Confidence);
/// <param name="Source">
/// Where the indicators in use came from: "hub", "public-feeds",
/// "public-feeds-fallback", or "none" when nothing has been fetched.
/// </param>
public sealed record ThreatCacheState(string Availability, string? ETag, DateTimeOffset? FetchedAt,
    long IndicatorCount, string Source = "none");
public sealed record ThreatFinding(string Destination, string Address, string? RequestedName, string Application,
    long Connections, long Bytes, long ConnectionsWithoutBytes, DateTimeOffset FirstSeen, DateTimeOffset LastSeen,
    string IndicatorKind, string MatchedValue, string? Source, string? Tag, string Confidence);
public sealed record ThreatReport(string Availability, long IndicatorCount, DateTimeOffset? FetchedAt,
    int CheckedDestinations, IReadOnlyList<ThreatFinding> Findings)
{
    public int DomainCheckedDestinations { get; init; }
    public int DomainUncheckedDestinations { get; init; }
}

public sealed record RetentionMaintenanceResult(long ObservationsDeleted, long FlowsDeleted,
    long HourlySummariesDeleted, long CoverageSessionsDeleted, long ChartSummariesDeleted = 0,
    long SleepPeriodsDeleted = 0)
{
    public long TotalDeleted => ObservationsDeleted + FlowsDeleted + HourlySummariesDeleted + CoverageSessionsDeleted + ChartSummariesDeleted + SleepPeriodsDeleted;
    public bool MayHaveMore(int batchSize) => ObservationsDeleted == batchSize || FlowsDeleted == batchSize ||
        HourlySummariesDeleted == batchSize || CoverageSessionsDeleted == batchSize || ChartSummariesDeleted == batchSize || SleepPeriodsDeleted == batchSize;
}

public sealed record LocalHistoryStatus(int RetentionDays, int RawDays, long StorageBytes,
    DateTimeOffset? OldestRawAt, DateTimeOffset? OldestAggregateAt,
    DateTimeOffset? LastCleanupAt, DateTimeOffset NextCleanupAt);

public sealed record LocalHistoryDeletionResult(long ObservationsDeleted, long FlowsDeleted,
    long HourlySummariesDeleted, long ChartSummariesDeleted, long CoverageSessionsDeleted, long SleepPeriodsDeleted = 0)
{
    public long TotalDeleted => ObservationsDeleted + FlowsDeleted + HourlySummariesDeleted + ChartSummariesDeleted + CoverageSessionsDeleted + SleepPeriodsDeleted;
}

public sealed record CollectorSnapshot(
    string State,
    long Accepted,
    long Persisted,
    long QueueFullDrops,
    long PersistenceFailures,
    DateTimeOffset? LastObservedAt,
    DateTimeOffset? LastPersistedAt,
    int QueueCapacity,
    bool EtwSessionActive = false,
    long EtwEventsSeen = 0,
    long EtwEventsIgnored = 0,
    long InterfaceUnresolved = 0,
    // How often neither end of an event was on a known interface and the
    // list was read again for it.
    long InterfaceRefreshesAfterMiss = 0,
    // Inbound group datagrams left out on purpose. Not a collection gap.
    long InboundMulticastIgnored = 0,
    // Inbound broadcasts left out on purpose (another device's, or this
    // machine's own coming back). Not a collection gap.
    long InboundBroadcastIgnored = 0,
    int EtwEventsLost = 0,
    int EtwEventsLostAtStart = 0,
    string? CollectorError = null,
    string? PersistenceError = null,
    // How process names were arrived at. The counts say whether a nameless
    // observation is recoverable (the process was there and we lost it) or
    // not (it was already running before collection began).
    long NamesFromStartEvents = 0,
    long NamesFromCache = 0,
    long NamesFromLiveQueries = 0,
    long NamesNeverSeen = 0,
    long NamesNeverSeenAtStartup = 0,
    long NamesNeverSeenAfterStartup = 0,
    long NamesNeverSeenAfterStartProbeMiss = 0,
    long NamesNeverSeenWithoutStartEvent = 0,
    long NamesInvalidProcessId = 0,
    long NamesExpired = 0,
    long NamesPidReuseRejected = 0,
    int NamesDeferredPending = 0,
    long NamesDeferred = 0,
    long NamesRecoveredFromStop = 0,
    long NamesDeferredExpired = 0,
    long NamesDeferredOverflow = 0,
    string? ProcessNameSourceError = null,
    long HostnamesResolved = 0,
    long HostnamesUnavailable = 0,
    long DnsEventsSeen = 0,
    string? HostnameSourceError = null,
    long EtwConnectionAttempted = 0,
    long EtwConnectionAccepted = 0,
    long EtwConnectionDisconnected = 0,
    long EtwConnectionClosed = 0,
    // Each TCP connection followed from its start to its end (P3-108):
    // whether Windows reports the end of every connection it reported the
    // start of. Loopback is left out.
    long ConnectionsFollowed = 0,
    long ConnectionEndsMatched = 0,
    long ConnectionEndsWithoutStart = 0,
    long ConnectionEndsMissed = 0,
    int ConnectionsStillOpen = 0,
    long ConnectionsNotFollowed = 0,
    long ConnectionTableChecks = 0,
    // Ends written onto their rows, and ends that found no row within a
    // minute and were given up on.
    // Failed connection attempts kept as observations, and LAN senders turned
    // away from closed ports, for LAN scan detection (P3-191).
    long TcpConnectFailures = 0,
    long InboundProbePackets = 0,
    long InboundProbeSendersReported = 0,
    int InboundProbesPending = 0,
    long InboundProbesSent = 0,
    long InboundProbesDropped = 0,
    string? TcpipSourceError = null,
    long ConnectionEndsRecorded = 0,
    long ConnectionEndsDropped = 0,
    int ConnectionEndsWaiting = 0,
    // How many packet events were summed into a row that already existed, and
    // how many rows that produced. The ratio between them is what says the
    // store is being asked for something it can keep up with; before the
    // summing existed it was one to one, and a single saturated connection
    // asked for ninety thousand rows a second.
    long EventsFolded = 0,
    long ObservationsEmitted = 0,
    long CoalescerOverflows = 0,
    int CoalescerOpenFlows = 0);

public enum StoreFailureKind
{
    Unknown,
    Corrupt,
    DiskFull,
    SchemaInvalid,
    SchemaTooNew,
}

public sealed class ObservationStoreException(StoreFailureKind kind, string message) : InvalidOperationException(message)
{
    public StoreFailureKind Kind { get; } = kind;
}
