using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using Microsoft.Diagnostics.Tracing;
using Microsoft.Diagnostics.Tracing.Session;

namespace EgressView.Agent.Core;

public enum EtwConnectionEventKind { Other, Attempted, Accepted, Disconnect, Close }

public static class EtwConnectionEvents
{
    public static EtwConnectionEventKind Classify(string eventName) => eventName switch
    {
        var name when name.Contains("Connectionattempted", StringComparison.OrdinalIgnoreCase) => EtwConnectionEventKind.Attempted,
        var name when name.Contains("Connectionaccepted", StringComparison.OrdinalIgnoreCase) => EtwConnectionEventKind.Accepted,
        var name when name.Contains("Disconnect", StringComparison.OrdinalIgnoreCase) => EtwConnectionEventKind.Disconnect,
        var name when name.Contains("Close", StringComparison.OrdinalIgnoreCase) => EtwConnectionEventKind.Close,
        _ => EtwConnectionEventKind.Other,
    };
}

public sealed class EtwNetworkCollector : IAsyncDisposable
{
    private static readonly Guid KernelNetwork = new("7DD42A49-5329-4832-8DFD-43D979153A88");
    // Microsoft-Windows-Kernel-Process. Only the process keyword is enabled:
    // thread and image-load events would multiply the volume for nothing.
    private static readonly Guid KernelProcess = new("22FB2CD6-0E7B-422B-A0C7-2FAD1FD0E716");
    private static readonly Guid DnsClient = new("1C95126E-7EEA-49A9-A3FE-A378B03DDB4D");
    /// Microsoft-Windows-TCPIP, for the two things Kernel-Network never says
    /// (P3-191): a connection attempt that failed, and a segment or datagram
    /// dropped because nothing listens on its port. Kernel-Network reports connections
    /// that were made and data that moved; a sweep of the LAN in which nothing
    /// answers left no trace at all -- 0 of 40 on 2026-10-20, against 40 of 40
    /// on the Mac. This provider is very busy (several hundred thousand events
    /// in under two minutes on this PC), so only these two events are asked
    /// for, by id.
    private static readonly Guid Tcpip = new("2F07E2EE-15DB-40F1-90EF-9D7BA282188A");
    private const ulong TcpipKeywords = 0x400000000 | 0x10000000000;   // ConnectPath | Dropped
    private const int TcpConnectTcbFailure = 1034;
    private const int TcpipTransportPacketDrops = 1214;
    /// TcpipTransportPacketDrops: no endpoint for the segment's or datagram's port.
    private const int DropReasonNoListener = 4;
    /// A program listens on the port, and a filter such as Windows Firewall
    /// refused the connection (InetDiscardAcceptInspection). Reason 7, receive
    /// inspection, is left out: in the two minutes measured for P3-225 all 368
    /// were multicast UDP.
    private const int DropReasonAcceptInspection = 32;

    /// The two keywords this Agent reads: IPv4 and IPv6 traffic.
    ///
    /// The values are the provider's own, from `logman query providers
    /// Microsoft-Windows-Kernel-Network`. Guessed as 0x1 and 0x2 first, which
    /// are bits this provider does not define: the session stayed up, the
    /// other two providers kept delivering, and not one network event arrived
    /// for three minutes. Keywords are not positional.
    private const ulong NetworkKeywords = 0x10 | 0x20;   // IPV4 | IPV6

    /// Total buffer space for the session, and the size of one buffer.
    ///
    /// These were raised to 64 MB to cure event loss, and that was the wrong
    /// answer to a correct measurement. Widening the receptacle does not make
    /// the consumer faster; it converts loss into delay, and the delay was
    /// unbounded. Measured after that change: 7,119,190 events lost anyway,
    /// and what survived was written so far behind the clock that the Agent
    /// showed traffic from thirty-eight minutes earlier while reporting itself
    /// as running -- event time advancing at about one part in a thousand of
    /// real time, which never catches up. Loss is the better failure of the
    /// two, because the Agent stays current and says so.
    ///
    /// The consumer is now fast enough not to need either, because it no
    /// longer writes a row per packet -- see ObservationCoalescer. Back to a
    /// modest, bounded reserve: enough to ride out a burst, too small to hide
    /// a consumer that has stopped keeping up.
    private const int SessionBufferMB = 16;
    private const int SessionBufferQuantumKB = 64;

    /// Whether destination names are read from Windows DNS metadata.
    ///
    /// Turning this off costs more than the names: destinations show as
    /// addresses, and threat matching by domain has nothing to match on.
    /// Matching by address, locations and countries are unaffected, because
    /// those are worked out from the address.
    public bool ReadsHostnames
    {
        get => readsHostnames;
        set
        {
            readsHostnames = value;
            // Turning it off forgets what was already learned, so no new
            // connection is named from names collected before the request.
            if (value) return;
            dnsNames.Forget();
            HandshakeNames.Clear();
        }
    }

    private bool readsHostnames = true;
    private const ulong ProcessKeyword = 0x10;
    private static readonly HashSet<string> VpnProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "tailscaled", "wireguard", "openvpn", "openvpnserv", "nordvpn-service", "protonvpn.service",
    };
    private readonly ObservationPipeline pipeline;
    private readonly ProcessNameResolver processNames = new();
    private readonly DeferredProcessObservations deferredNames = new();
    private readonly DnsNameCache dnsNames = new();
    /// Names read from the first message of a connection, when that is on
    /// (P3-227). Empty otherwise.
    public HandshakeNameTable HandshakeNames { get; } = new();
    private readonly object interfaceGate = new();
    private Dictionary<string, InterfaceInfo> interfaces = new(StringComparer.OrdinalIgnoreCase);
    // The directed-broadcast address of each IPv4 subnet this machine is on,
    // read with the interfaces.
    private HashSet<string> broadcasts = new(StringComparer.OrdinalIgnoreCase);
    private TraceEventSession? session;
    private Task? processing;
    private long eventsSeen, eventsIgnored, interfaceUnresolved, inboundMulticastIgnored, inboundBroadcastIgnored;
    private long connectionAttempted, connectionAccepted, connectionDisconnected, connectionClosed;
    private readonly ConnectionEndAudit connectionEnds = new();
    /// LAN senders turned away from this PC's closed ports (P3-191).
    public InboundProbeCounter InboundProbes { get; } = new();
    /// The same, from the internet. Stays on this PC (P3-225).
    public InternetArrivalCounter InternetArrivals { get; } = new();

    /// What each application sent and received in the last half hour.
    public AppTrafficHistory AppTraffic { get; } = new();
    /// Their summaries, waiting for the next batch to the Hub.
    public InboundProbeOutbox InboundProbeOutbox { get; } = new();
    private long tcpConnectFailures;
    private string? tcpipSourceError;
    /// Ends waiting to be written onto their rows (P3-108). The service
    /// applies them from its heartbeat, against the store.
    public ConnectionEndQueue ConnectionEndsToRecord { get; } = new();
    private DateTimeOffset lastConnectionReconcile = DateTimeOffset.MinValue;
    private DateTimeOffset collectingSince = DateTimeOffset.UtcNow;
    private string? error;
    private string? processNameSourceError;
    private string? hostnameSourceError;
    private int eventsLost;

    public EtwNetworkCollector(ObservationPipeline pipeline)
    {
        this.pipeline = pipeline;
        RefreshInterfaces();
        NetworkChange.NetworkAddressChanged += OnNetworkChanged;
    }

    public bool IsActive => session is not null && error is null;
    public long EventsSeen => Interlocked.Read(ref eventsSeen);
    public long EventsIgnored => Interlocked.Read(ref eventsIgnored);
    public long ConnectionAttempted => Interlocked.Read(ref connectionAttempted);
    public long ConnectionAccepted => Interlocked.Read(ref connectionAccepted);
    public long ConnectionDisconnected => Interlocked.Read(ref connectionDisconnected);
    public long ConnectionClosed => Interlocked.Read(ref connectionClosed);
    public long InterfaceUnresolved => Interlocked.Read(ref interfaceUnresolved);
    /// Inbound group datagrams, dropped before storage. Counted rather
    /// than discarded quietly: the number says how much is being left out
    /// on purpose, so the choice stays visible instead of looking like a
    /// collection gap.
    public long InboundMulticastIgnored => Interlocked.Read(ref inboundMulticastIgnored);
    public long InboundBroadcastIgnored => Interlocked.Read(ref inboundBroadcastIgnored);
    public int EventsLost
    {
        get
        {
            try { return session?.EventsLost ?? eventsLost; }
            catch { return eventsLost; }
        }
    }

    /// What was lost before the session settled, and what has been lost since.
    ///
    /// One lost event used to mark the agent as needing attention for the rest
    /// of the run, with the advice "restart the service" -- which produced
    /// another start, and another loss. The two numbers answer different
    /// questions: the first is history, the second is whether collection is
    /// healthy right now.
    public int EventsLostAtStart => startingEventsLost;

    public int EventsLostSinceStart => Math.Max(0, EventsLost - startingEventsLost);

    /// Draws the line between what starting cost and what is being lost now.
    ///
    /// Called from every snapshot rather than by a caller who has to remember:
    /// the last time a method like this existed and nothing called it, half of
    /// P3-102 was missing for weeks and the compiler said nothing.
    private void SettleStartupIfDue()
    {
        if (startupSettled || sessionStartedAt == default) return;
        if (DateTimeOffset.UtcNow - sessionStartedAt < StartupSettlingPeriod) return;
        startingEventsLost = EventsLost;
        startupSettled = true;
    }

    /// Thirty seconds. Long enough for a trace session to reach steady state,
    /// short enough that a real shortfall is not hidden for long.
    private static readonly TimeSpan StartupSettlingPeriod = TimeSpan.FromSeconds(30);

    /// Sums a flow's packet events within a second into one row. See
    /// ObservationCoalescer for why a row per packet could not work.
    private readonly ObservationCoalescer coalescer = new();

    private int startingEventsLost;
    private bool startupSettled;
    private DateTimeOffset sessionStartedAt;

    /// Corrects event times that fell behind while a virtual machine was
    /// paused (P3-188).
    private readonly EventClockDrift clock = new();

    /// When the event happened, by the wall clock.
    private DateTimeOffset At(TraceEvent e) => clock.Correct(e.TimeStamp.ToUniversalTime());

    /// When it happened, for finding which process held its PID. Only for
    /// that: what is recorded keeps the time from At.
    private DateTimeOffset OwnedAt(TraceEvent e) => clock.CorrectExactly(e.TimeStamp.ToUniversalTime());

    /// How far event times have fallen behind the wall clock since the
    /// session started; corrected when a second or more.
    public TimeSpan EventClockDrift => clock.Drift;
    public string? Error => error;
    /// Why process start events are unavailable, when they are. Network
    /// collection continues without them; names just fall back to querying,
    /// which loses the processes that exit first. Reporting it keeps that a
    /// visible reduction rather than a silent one.
    public string? ProcessNameSourceError => processNameSourceError;
    public long ProcessStartsObserved => processNames.ObservedStarts;

    public void Start()
    {
        if (session is not null) throw new InvalidOperationException("ETW collector is already running.");
        error = null;
        processNameSourceError = null;
        hostnameSourceError = null;
        var sessionName = $"EgressViewAgentNetwork-{Environment.ProcessId}";
        try { TraceEventSession.GetActiveSession(sessionName)?.Stop(); } catch { }
        try
        {
            session = new TraceEventSession(sessionName)
            {
                StopOnDispose = true,
                BufferSizeMB = SessionBufferMB,
                BufferQuantumKB = SessionBufferQuantumKB,
            };
            // The consumer starts before anything is turned on.
            //
            // Enabling the providers first and reading afterwards leaves a gap
            // in which the kernel fills the buffers and nobody empties them.
            // Measured on this machine: 1,210,217 events lost in that gap, and
            // then not one more for the rest of the run -- the session sat at
            // exactly that number while it went on seeing 300 events a second.
            // The loss was never a capacity problem; it was an ordering one.
            // Read as TraceEvent reads its own clocks for this session: the
            // drift is measured from here (P3-188).
            clock.Anchor();
            collectingSince = DateTimeOffset.UtcNow;
            AppTraffic.Resume(collectingSince);
            session.Source.Dynamic.All += Dispatch;
            processing = Task.Run(() =>
            {
                try { session.Source.Process(); }
                catch (Exception ex) { error = $"{ex.GetType().Name}: {ex.Message}"; }
            });
            session.EnableProvider(KernelNetwork, TraceEventLevel.Verbose, NetworkKeywords);
            sessionStartedAt = DateTimeOffset.UtcNow;
            startupSettled = false;
            startingEventsLost = 0;
            // Process starts are an enrichment, not the collection itself. If
            // they cannot be enabled the Agent still observes traffic, so this
            // failure is recorded and carried on from rather than thrown.
            try
            {
                session.EnableProvider(KernelProcess, TraceEventLevel.Informational, ProcessKeyword);
            }
            catch (Exception ex)
            {
                processNameSourceError = $"{ex.GetType().Name}: {ex.Message}";
            }
            // Off means the provider is never enabled, not that names are
            // enabled and then discarded: a person who turns this off is
            // asking for the names not to be collected, and a subscription
            // that collects them anyway would not honour that.
            if (ReadsHostnames)
            {
                try
                {
                    // Event 3008 contains the requesting PID, query name and the
                    // resolved addresses. This is metadata Windows already has;
                    // no packet payload is captured and reverse DNS is never used.
                    session.EnableProvider(DnsClient, TraceEventLevel.Informational, ulong.MaxValue);
                }
                catch (Exception ex)
                {
                    hostnameSourceError = $"{ex.GetType().Name}: {ex.Message}";
                }
            }
            // Like process starts, an addition to the collection rather than
            // the collection: if it cannot be enabled, traffic is still seen.
            try
            {
                session.EnableProvider(Tcpip, TraceEventLevel.Informational, TcpipKeywords,
                    new TraceEventProviderOptions { EventIDsToEnable = [TcpConnectTcbFailure, TcpipTransportPacketDrops] });
            }
            catch (Exception ex)
            {
                tcpipSourceError = $"{ex.GetType().Name}: {ex.Message}";
            }
        }
        catch (Exception ex)
        {
            error = $"{ex.GetType().Name}: {ex.Message}";
            // Nothing is counted after all, and the chart must not show that
            // as no traffic.
            AppTraffic.Pause(DateTimeOffset.UtcNow);
            session?.Dispose();
            session = null;
            throw new InvalidOperationException("ETW network collection could not start. Polling fallback is disabled.", ex);
        }
    }

    public CollectorSnapshot Enrich(CollectorSnapshot snapshot)
    {
        SettleStartupIfDue();
        return Describe(snapshot);
    }

    private CollectorSnapshot Describe(CollectorSnapshot snapshot) => snapshot with
    {
        EtwSessionActive = IsActive,
        EtwEventsSeen = EventsSeen,
        EtwEventsIgnored = EventsIgnored,
        EtwConnectionAttempted = ConnectionAttempted,
        EtwConnectionAccepted = ConnectionAccepted,
        EtwConnectionDisconnected = ConnectionDisconnected,
        EtwConnectionClosed = ConnectionClosed,
        ConnectionsFollowed = connectionEnds.Opened,
        ConnectionEndsMatched = connectionEnds.EndedMatched,
        ConnectionEndsWithoutStart = connectionEnds.EndedWithoutStart,
        ConnectionEndsMissed = connectionEnds.MissedEnds,
        ConnectionsStillOpen = connectionEnds.StillOpen,
        ConnectionsNotFollowed = connectionEnds.Overflow,
        ConnectionTableChecks = connectionEnds.Reconciliations,
        TcpConnectFailures = Interlocked.Read(ref tcpConnectFailures),
        InboundProbePackets = InboundProbes.CountedPackets,
        InboundProbeSendersReported = InboundProbes.SendersReported,
        InboundProbesPending = InboundProbeOutbox.Pending,
        InboundProbesSent = InboundProbeOutbox.Sent,
        InboundProbesDropped = InboundProbeOutbox.Dropped,
        TcpipSourceError = tcpipSourceError,
        ConnectionEndsRecorded = ConnectionEndsToRecord.Recorded,
        ConnectionEndsDropped = ConnectionEndsToRecord.Dropped,
        ConnectionEndsWaiting = ConnectionEndsToRecord.Waiting,
        EventsFolded = coalescer.Folded,
        ObservationsEmitted = coalescer.Emitted,
        CoalescerOverflows = coalescer.Overflows,
        CoalescerOpenFlows = coalescer.OpenFlows,
        InterfaceUnresolved = InterfaceUnresolved,
        InterfaceRefreshesAfterMiss = InterfaceRefreshesAfterMiss,
        InboundMulticastIgnored = InboundMulticastIgnored,
        InboundBroadcastIgnored = InboundBroadcastIgnored,
        EtwEventsLost = EventsLost,
        EtwEventsLostAtStart = EventsLostAtStart,
        CollectorError = Error,
        NamesFromStartEvents = processNames.ObservedStarts,
        NamesFromCache = processNames.CacheHits,
        NamesFromLiveQueries = processNames.LiveLookups,
        NamesNeverSeen = processNames.NeverSeen,
        NamesNeverSeenAtStartup = processNames.NeverSeenAtStartup,
        NamesNeverSeenAfterStartup = processNames.NeverSeenAfterStartup,
        NamesNeverSeenAfterStartProbeMiss = processNames.NeverSeenAfterStartProbeMiss,
        NamesNeverSeenWithoutStartEvent = processNames.NeverSeenWithoutStartEvent,
        NamesInvalidProcessId = processNames.InvalidProcessId,
        NamesExpired = processNames.Expired,
        NamesPidReuseRejected = processNames.PidReuseRejected,
        NamesDeferredPending = deferredNames.Pending,
        NamesDeferred = deferredNames.Deferred,
        NamesRecoveredFromStop = deferredNames.Recovered,
        NamesDeferredExpired = deferredNames.Expired,
        NamesDeferredOverflow = deferredNames.Overflow,
        ProcessNameSourceError = processNameSourceError,
        HostnamesResolved = dnsNames.CacheHits,
        HostnamesUnavailable = dnsNames.CacheMisses,
        DnsEventsSeen = dnsNames.EventsSeen,
        HostnameSourceError = hostnameSourceError,
        State = Error is not null || EventsLostSinceStart > 0 || snapshot.PersistenceFailures > 0 || hostnameSourceError is not null ? "degraded" : snapshot.State,
    };

    private void Dispatch(TraceEvent e)
    {
        var eventAt = At(e);
        // Trace callbacks can arrive well after the event under load. Expiring
        // against wall clock used to discard an observation immediately before
        // its delayed ProcessStop callback supplied the real image name. Give
        // lifecycle completion first refusal, then advance expiry using the ETW
        // event timeline so callback latency does not become data loss.
        if (e.ProviderGuid == KernelProcess)
        {
            RecordProcessLifecycle(e);
            SubmitUnnamed(deferredNames.Expire(eventAt));
            return;
        }
        if (e.ProviderGuid == DnsClient)
        {
            RecordDnsResult(e);
            SubmitUnnamed(deferredNames.Expire(eventAt));
            return;
        }
        if (e.ProviderGuid == Tcpip)
        {
            switch ((int)e.ID)
            {
                case TcpConnectTcbFailure: RecordFailedConnect(e); break;
                case TcpipTransportPacketDrops: RecordDroppedSegment(e); break;
            }
            return;
        }
        Record(e);
        // On the event timeline, not the wall clock, for the same reason the
        // deferred names expire that way: under load the callback arrives well
        // after the event, and a bucket judged against now would be closed
        // before the events that belong in it had been handed over.
        Submit(coalescer.Expire(eventAt));
        SubmitUnnamed(deferredNames.Expire(eventAt));
    }

    private void RecordDnsResult(TraceEvent e)
    {
        if ((int)e.ID != 3008 || !string.Equals(Payload(e, "QueryStatus"), "0", StringComparison.Ordinal)) return;
        var identity = processNames.ResolveIdentity(e.ProcessID, OwnedAt(e));
        dnsNames.Observe(identity.InstanceId, Payload(e, "QueryName"), Payload(e, "QueryResults"), At(e));
    }

    /// Names a process from its lifecycle events, before its traffic is seen.
    ///
    /// ProcessStart carries the whole path, though not as a field TraceEvent
    /// lists (KernelProcessStart). Where it cannot be read the process is
    /// queried. ProcessStop carries the name cut at 14 characters, and is the
    /// last chance for traffic still waiting for one.
    private void RecordProcessLifecycle(TraceEvent e)
    {
        var started = e.EventName.Contains("ProcessStart", StringComparison.OrdinalIgnoreCase);
        var stopped = e.EventName.Contains("ProcessStop", StringComparison.OrdinalIgnoreCase);
        if (!started && !stopped) return;

        var pid = Payload(e, "ProcessID") is { } raw && int.TryParse(raw, out var parsed) ? parsed : 0;
        if (pid <= 0) return;
        var createdAt = CreateTime(e) ?? OwnedAt(e);

        if (started)
        {
            var previous = processNames.ResolveIdentity(pid, createdAt.AddTicks(-1));
            dnsNames.ForgetProcessInstance(previous.InstanceId);
            processNames.Learn(pid, createdAt, ProgramName(e, pid));
            return;
        }

        var endedAt = OwnedAt(e);
        dnsNames.ForgetProcessInstance(processNames.IdentityOfStopped(pid, createdAt, endedAt).InstanceId);
        var stoppedName = processNames.Observe(pid, Payload(e, "ImageName"), createdAt, endedAt);
        if (stoppedName is not null)
        {
            var stoppedIdentity = processNames.IdentityOfStopped(pid, createdAt, endedAt);
            foreach (var observation in deferredNames.Complete(pid, createdAt, stoppedName))
            {
                var localInterface = FindInterface(observation.LocalAddress);
                var named = observation with
                {
                    Layer = IsVpnTransport(stoppedName, localInterface) ? ObservationLayer.VpnTransport : ObservationLayer.Logical,
                    ProcessInstanceId = stoppedIdentity.InstanceId,
                };
                CountTraffic(named);
                Submit([named]);
            }
        }
    }

    private static string? ProgramName(TraceEvent e, int pid)
    {
        try { return KernelProcessStart.ProgramName(e.Version, e.EventData(), pid); }
        catch (Exception) { return null; }
    }

    /// The process create time distinguishes one use of a PID from the next,
    /// so it is preferred over the event timestamp where the provider gives it.
    ///
    /// Taken as a value where it is one: written out as text it lost
    /// everything below a second, so it did not match the start time Windows
    /// gives for the same process, and one process looked like two.
    private static DateTimeOffset? CreateTime(TraceEvent e) => Raw(e, "CreateTime") switch
    {
        DateTime value => new DateTimeOffset(value).ToUniversalTime(),
        { } raw when DateTimeOffset.TryParse(raw.ToString(), out var parsed) => parsed.ToUniversalTime(),
        _ => null,
    };

    private static string? Payload(TraceEvent e, string name)
    {
        try { return e.PayloadByName(name)?.ToString(); }
        catch (Exception) { return null; }
    }

    private void Record(TraceEvent e)
    {
        Interlocked.Increment(ref eventsSeen);
        var direction = DirectionOf(e.EventName);
        if (direction == Direction.Neutral)
        {
            switch (EtwConnectionEvents.Classify(e.EventName))
            {
                case EtwConnectionEventKind.Attempted: Interlocked.Increment(ref connectionAttempted); FollowConnection(e, started: true); break;
                case EtwConnectionEventKind.Accepted: Interlocked.Increment(ref connectionAccepted); FollowConnection(e, started: true); break;
                case EtwConnectionEventKind.Disconnect: Interlocked.Increment(ref connectionDisconnected); FollowConnection(e, started: false); break;
                case EtwConnectionEventKind.Close: Interlocked.Increment(ref connectionClosed); break;
            }
            Interlocked.Increment(ref eventsIgnored);
            return;
        }
        var sourceAddress = Address(Raw(e, "saddr"));
        var destinationAddress = Address(Raw(e, "daddr"));
        if (sourceAddress is null || destinationAddress is null) { Interlocked.Increment(ref eventsIgnored); return; }

        var sourcePort = Port(Raw(e, "sport"));
        var destinationPort = Port(Raw(e, "dport"));
        var pid = IntValue(Raw(e, "PID"), e.ProcessID);
        var bytes = LongValue(Raw(e, "size"));
        var sourceMulticast = IsMulticast(sourceAddress);
        var destinationMulticast = IsMulticast(destinationAddress);
        var destinationBroadcast = IsBroadcast(destinationAddress);
        var sourceInterface = FindInterface(sourceAddress);
        var destinationInterface = FindInterface(destinationAddress);
        // Neither end on a known interface usually means this machine's
        // address changed and the list has not caught up yet, so the list is
        // read again, at most every few seconds, before the ends are sorted.
        if (sourceInterface is null && destinationInterface is null && !sourceMulticast && !destinationMulticast && !destinationBroadcast
            && RefreshInterfacesAfterMiss())
        {
            sourceInterface = FindInterface(sourceAddress);
            destinationInterface = FindInterface(destinationAddress);
        }
        var tcp = !e.EventName.Contains("UDP", StringComparison.OrdinalIgnoreCase);

        var sorted = SortEndpoints(sourceAddress, sourcePort, destinationAddress, destinationPort,
            sourceInterface is not null, destinationInterface is not null,
            sourceMulticast, destinationMulticast, direction == Direction.Receive, tcp, destinationBroadcast);
        if (sorted is null)
        {
            if (sourceMulticast || destinationMulticast) Interlocked.Increment(ref inboundMulticastIgnored);
            else Interlocked.Increment(ref inboundBroadcastIgnored);
            return;
        }
        var (localAddress, localPort, remoteAddress, remotePort, localIsSource) = sorted.Value;
        var localInterface = localIsSource ? sourceInterface : destinationInterface;

        if (localInterface is null) Interlocked.Increment(ref interfaceUnresolved);
        // The event timestamp, not the current time: events reach here through
        // a channel, so a short-lived process may already be gone by now and
        // the name has to be judged against when the traffic happened.
        var ownedAt = OwnedAt(e);
        var process = processNames.ResolveIdentity(pid, ownedAt);
        var processName = process.Name;
        var remoteHostname = dnsNames.Resolve(process.InstanceId, remoteAddress, At(e), out var hostnameSource);
        var layer = IsVpnTransport(processName, localInterface) ? ObservationLayer.VpnTransport : ObservationLayer.Logical;
        var observation = new NetworkObservation(
            At(e), pid,
            e.EventName.Contains("UDP", StringComparison.OrdinalIgnoreCase) ? "UDP" : "TCP",
            localAddress, localPort, remoteAddress, remotePort,
            direction == Direction.Send ? bytes : 0, direction == Direction.Receive ? bytes : 0,
            layer, localInterface?.Id, "etw", processName, remoteHostname, process.InstanceId, hostnameSource);
        if (processName is null
            && processNames.TryGetUnresolvedStart(pid, out var processStartedAt)
            && ownedAt >= processStartedAt
            && deferredNames.TryDefer(observation, processStartedAt, observation.ObservedAt))
            return;
        CountTraffic(observation);
        // Deferred observations go straight to the pipeline when they are
        // released, and are left out of the summing on purpose: they are a few
        // hundred against millions, and folding a row whose bucket has already
        // been emitted would be work for no reduction.
        Submit(coalescer.Add(observation));
    }

    /// A connection this PC tried and that never opened, kept as one with no
    /// bytes either way -- as the Mac Agent does since #829 -- so a program
    /// sweeping the LAN shows on the Hub with the program's name.
    private void RecordFailedConnect(TraceEvent e)
    {
        var (local, localPort) = SockAddr(Raw(e, "LocalAddress"));
        var (remote, remotePort) = SockAddr(Raw(e, "RemoteAddress"));
        if (local is null || remote is null || remotePort <= 0) return;
        if (IPAddress.TryParse(remote, out var remoteIp) && (IPAddress.IsLoopback(remoteIp) || remoteIp.Equals(IPAddress.Any) || remoteIp.Equals(IPAddress.IPv6Any))) return;
        var at = At(e);
        var pid = IntValue(Raw(e, "ProcessId"), 0);
        var process = processNames.ResolveIdentity(pid, OwnedAt(e));
        var localInterface = FindInterface(local);
        var observation = new NetworkObservation(at, pid, "TCP", local, localPort, remote, remotePort, 0, 0,
            ObservationLayer.Logical, localInterface?.Id, "etw", process.Name,
            dnsNames.Resolve(process.InstanceId, remote, at), process.InstanceId);
        Interlocked.Increment(ref tcpConnectFailures);
        Submit(coalescer.Add(observation));
    }

    private void RecordDroppedSegment(TraceEvent e)
    {
        var protocol = IntValue(Raw(e, "IPTransportProtocol"), 0) switch { 6 => "tcp", 17 => "udp", _ => null };
        if (protocol is null || !IsTurnedAway(protocol, IntValue(Raw(e, "Reason"), 0))) return;
        var (local, localPort) = SockAddr(Raw(e, "LocalSockAddr"));
        var (remote, remotePort) = SockAddr(Raw(e, "RemoteSockAddr"));
        InboundProbes.Record(protocol, remote, local, localPort, At(e), local is not null && IsBroadcast(local), remotePort);
        if (protocol == "tcp") InternetArrivals.Record(remote, remotePort, local, localPort, At(e));
    }

    /// Whether a drop is an attempt this PC turned away, rather than a stray
    /// segment of a connection it has.
    internal static bool IsTurnedAway(string protocol, int reason) =>
        reason == DropReasonNoListener || (reason == DropReasonAcceptInspection && protocol == "tcp");

    /// A SOCKADDR as Microsoft-Windows-TCPIP writes it: family, port in network
    /// order, then the address. IPv4 can arrive mapped into IPv6.
    internal static (string? Address, int Port) SockAddr(object? value)
    {
        if (value is not byte[] bytes || bytes.Length < 8) return (null, 0);
        var family = BitConverter.ToUInt16(bytes, 0);
        var port = (bytes[2] << 8) | bytes[3];
        IPAddress? address = family switch
        {
            2 => new IPAddress(bytes[4..8]),
            23 when bytes.Length >= 24 => new IPAddress(bytes[8..24]),
            _ => null,
        };
        if (address is null) return (null, 0);
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        return (address.ToString(), port);
    }

    private void FollowConnection(TraceEvent e, bool started)
    {
        var source = Address(Raw(e, "saddr"));
        var destination = Address(Raw(e, "daddr"));
        var sourcePort = Port(Raw(e, "sport"));
        var destinationPort = Port(Raw(e, "dport"));
        if (started) connectionEnds.Started(source, sourcePort, destination, destinationPort, At(e));
        else
        {
            var startedAt = connectionEnds.Ended(source, sourcePort, destination, destinationPort);
            if (source is not null && destination is not null)
                ConnectionEndsToRecord.Add(new ConnectionEnd(source, sourcePort, destination, destinationPort, At(e),
                    startedAt ?? collectingSince));
        }
    }

    /// Compares the followed connections with the system's TCP table, at
    /// most once a minute however often it is asked.
    public void ReconcileConnectionEnds(DateTimeOffset now)
    {
        if (now - lastConnectionReconcile < TimeSpan.FromMinutes(1)) return;
        lastConnectionReconcile = now;
        try { connectionEnds.Reconcile(ConnectionEndAudit.SystemTable(), now); }
        catch (NetworkInformationException) { }
    }

    private static bool IsVpnTransport(string? processName, InterfaceInfo? localInterface)
    {
        if (localInterface is null || localInterface.IsVirtual) return false;
        return processName is not null && VpnProcesses.Contains(processName);
    }

    private InterfaceInfo? FindInterface(string address)
    {
        var canonical = Canonical(address);
        lock (interfaceGate) return interfaces.GetValueOrDefault(canonical);
    }

    private void OnNetworkChanged(object? sender, EventArgs e) => RefreshInterfaces();

    /// How often an event with neither end on a known interface may make the
    /// list be read again. Inbound broadcasts from other devices look the
    /// same and keep coming, so the read is rationed rather than repeated.
    private static readonly TimeSpan MissRefreshInterval = TimeSpan.FromSeconds(5);
    private long lastMissRefresh = long.MinValue;
    private long interfaceRefreshesAfterMiss;
    public long InterfaceRefreshesAfterMiss => Interlocked.Read(ref interfaceRefreshesAfterMiss);

    private bool RefreshInterfacesAfterMiss()
    {
        var now = Environment.TickCount64;
        var last = Interlocked.Read(ref lastMissRefresh);
        if (last != long.MinValue && now - last < (long)MissRefreshInterval.TotalMilliseconds) return false;
        if (Interlocked.CompareExchange(ref lastMissRefresh, now, last) != last) return false;
        RefreshInterfaces();
        Interlocked.Increment(ref interfaceRefreshesAfterMiss);
        return true;
    }
    private void RefreshInterfaces()
    {
        var updated = new Dictionary<string, InterfaceInfo>(StringComparer.OrdinalIgnoreCase);
        var updatedBroadcasts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                var isVirtual = nic.NetworkInterfaceType is NetworkInterfaceType.Tunnel or NetworkInterfaceType.Loopback
                    || nic.Description.Contains("virtual", StringComparison.OrdinalIgnoreCase)
                    || nic.Description.Contains("Tailscale", StringComparison.OrdinalIgnoreCase)
                    || nic.Description.Contains("WireGuard", StringComparison.OrdinalIgnoreCase);
                foreach (var address in nic.GetIPProperties().UnicastAddresses)
                {
                    try { updated[Canonical(address.Address)] = new InterfaceInfo(nic.Id, isVirtual); } catch { }
                    try { if (DirectedBroadcast(address.Address, address.PrefixLength) is { } broadcast) updatedBroadcasts.Add(broadcast); } catch { }
                }
            }
        }
        catch { }
        lock (interfaceGate) { interfaces = updated; broadcasts = updatedBroadcasts; }
    }

    /// How long a stop waits for the trace session's processing loop.
    ///
    /// The point past which the stop finishes anyway, not an estimate of how
    /// long the loop takes. Going past it is recorded rather than raised.
    public static readonly TimeSpan StopLimit = TimeSpan.FromSeconds(10);

    /// Whether the last stop gave up waiting for the processing loop.
    public bool StopTimedOut { get; private set; }

    public async Task StopAsync()
    {
        if (session is null) return;
        try { eventsLost = session.EventsLost; } catch { }
        try { session.Stop(); } catch { }
        // Said, not thrown. This runs during tear-down, and an exception here
        // leaves the service through the start handler, which reports a failed
        // start -- so Windows records a stop that worked as a crash that did
        // not happen. Whoever owns the store writes the count; this only has
        // to remember that it happened.
        if (processing is not null)
        {
            try { await processing.WaitAsync(StopLimit); }
            catch (TimeoutException) { StopTimedOut = true; }
        }
        SubmitUnnamed(deferredNames.Drain());
        Submit(coalescer.Drain());
        AppTraffic.Pause(DateTimeOffset.UtcNow);
        session.Dispose();
        session = null;
        processing = null;
    }

    public async ValueTask DisposeAsync()
    {
        NetworkChange.NetworkAddressChanged -= OnNetworkChanged;
        await StopAsync();
    }

    /// Which end of an event is this machine, or null to leave it out.
    ///
    /// Pulled out of Record because the bug it had was a bug of order: the
    /// inbound-multicast test sat inside the branch that sorts the ends, and
    /// was reached only when the group was the destination. On a receive event
    /// the group is the *source*, so the branch above it -- "the destination is
    /// ours and the source is not" -- matched first and stored the event.
    ///
    /// The cost was not small. Every process listening on the group is handed
    /// the same datagram, so one broadcast was counted once per listener:
    /// measured on one PC, 490 MiB an hour of the same mDNS traffic charged to
    /// svchost, chrome and ChatGPT alike, which is what made an application
    /// look like it was moving half a gigabyte.
    ///
    /// A received UDP broadcast is left out for the same reason. Every
    /// listener is handed it, and it is another device's traffic, or this
    /// machine's own broadcast coming back. With neither end on an interface
    /// the broadcast address was stored as this machine's end: measured on one
    /// PC on 2026-11-28, 183 flows whose local address was a broadcast
    /// address, and 324 flows of this machine's own broadcasts with the echo
    /// added as received bytes.
    ///
    /// <returns>
    /// The local end, the remote end, and whether the local end was the
    /// source; null when the event is an inbound group datagram or broadcast
    /// and belongs to nobody on this machine.
    /// </returns>
    internal static (string LocalAddress, int LocalPort, string RemoteAddress, int RemotePort, bool LocalIsSource)?
        SortEndpoints(string sourceAddress, int sourcePort, string destinationAddress, int destinationPort,
            bool sourceHasInterface, bool destinationHasInterface,
            bool sourceMulticast, bool destinationMulticast, bool received, bool tcp = false, bool destinationBroadcast = false)
    {
        // Asked before the sorting, so the answer cannot depend on which side
        // the group address landed on.
        if (received && (sourceMulticast || destinationMulticast)) return null;
        if (received && destinationBroadcast && !tcp) return null;

        if (sourceHasInterface && !destinationHasInterface && !sourceMulticast)
            return (sourceAddress, sourcePort, destinationAddress, destinationPort, true);
        if (destinationHasInterface && !sourceHasInterface && !destinationMulticast)
            return (destinationAddress, destinationPort, sourceAddress, sourcePort, false);
        // Outbound multicast and broadcast are kept: this machine announcing
        // itself is traffic it sent.
        if (sourceMulticast || destinationMulticast)
            return (sourceAddress, sourcePort, destinationAddress, destinationPort, true);
        // Neither end is on an interface we know of. Kernel-Network's TCP
        // events name this machine's end saddr whichever way the data went;
        // its UDP events name the sender saddr. Measured on 2026-11-27 over
        // 20 seconds: every TCP receive (180) and send (326) had this
        // machine's address in saddr, while 2,021 UDP receives had it in
        // daddr. Taking the destination for a TCP receive here put the server
        // on this machine's side: seven servers showed up in the Hub's device
        // list, from Windows PCs whose LAN address had changed several times.
        return received && !tcp
            ? (destinationAddress, destinationPort, sourceAddress, sourcePort, false)
            : (sourceAddress, sourcePort, destinationAddress, destinationPort, true);
    }

    /// One send or receive, for the chart of the busiest applications. As in
    /// the other charts, what stays inside this PC is left out, and so is the
    /// VPN's own copy of what the applications sent.
    private void CountTraffic(NetworkObservation observation)
    {
        if (observation.Layer != ObservationLayer.Logical || observation.RemoteAddress == "::1"
            || observation.RemoteAddress.StartsWith("127.", StringComparison.Ordinal)) return;
        AppTraffic.Record(observation.ObservedAt, observation.ProcessName, observation.BytesReceived ?? 0, observation.BytesSent ?? 0);
    }

    /// Events that waited for a name that never came.
    private void SubmitUnnamed(IReadOnlyList<NetworkObservation> observations)
    {
        foreach (var observation in observations) CountTraffic(observation);
        Submit(observations);
    }

    private void Submit(IEnumerable<NetworkObservation> observations)
    {
        foreach (var observation in observations) pipeline.TrySubmit(WithHandshakeName(observation));
    }

    /// Looked up here rather than when the event arrives: an observation waits
    /// a second or two to be summed, and by then the first message is whole.
    /// It is what the connection itself asked for, so it goes before a name
    /// that only led to the same address.
    private NetworkObservation WithHandshakeName(NetworkObservation observation) =>
        ReadsHostnames && HandshakeNames.Resolve(observation) is { } name ? observation with { RemoteHostname = name, HostnameSource = HostnameSources.Connection } : observation;

    private enum Direction { Send, Receive, Neutral }
    private sealed record InterfaceInfo(string Id, bool IsVirtual);
    private static Direction DirectionOf(string name) => name.Contains("Datasent", StringComparison.OrdinalIgnoreCase) ? Direction.Send : name.Contains("Datareceived", StringComparison.OrdinalIgnoreCase) ? Direction.Receive : Direction.Neutral;
    private static object? Raw(TraceEvent e, string name) { try { return e.PayloadNames?.FirstOrDefault(n => string.Equals(n, name, StringComparison.OrdinalIgnoreCase)) is { } n ? e.PayloadByName(n) : null; } catch { return null; } }
    private static string? Address(object? value) => value switch { byte[] b when b.Length is 4 or 16 => new IPAddress(b).ToString(), uint n => new IPAddress(BitConverter.GetBytes(n)).ToString(), int n => new IPAddress(BitConverter.GetBytes((uint)n)).ToString(), string s => s, _ => null };
    private static int Port(object? value) { var raw = IntValue(value, 0); var masked = (uint)raw & 0xffff; return (int)(((masked & 0xff) << 8) | ((masked >> 8) & 0xff)); }
    private static int IntValue(object? value, int fallback) => value is null || !int.TryParse(value.ToString(), out var parsed) ? fallback : parsed;
    private static long LongValue(object? value) => value is null || !long.TryParse(value.ToString(), out var parsed) ? 0 : parsed;
    private static string Canonical(string address) => IPAddress.TryParse(address, out var ip) ? Canonical(ip) : address;
    private static string Canonical(IPAddress ip) => ip.AddressFamily == AddressFamily.InterNetworkV6 && ip.ScopeId != 0 ? new IPAddress(ip.GetAddressBytes()).ToString() : ip.ToString();
    private bool IsBroadcast(string address)
    {
        if (!IPAddress.TryParse(address, out var ip)) return false;
        // Microsoft-Windows-TCPIP can write an IPv4 address mapped into IPv6.
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (ip.AddressFamily != AddressFamily.InterNetwork) return false;
        if (ip.Equals(IPAddress.Broadcast)) return true;
        lock (interfaceGate) return broadcasts.Contains(ip.ToString());
    }

    /// The directed-broadcast address of an IPv4 address's subnet, or null
    /// for IPv6, and for /31 and /32, which have none (RFC 3021).
    internal static string? DirectedBroadcast(IPAddress address, int prefixLength)
    {
        if (address.AddressFamily != AddressFamily.InterNetwork || prefixLength is < 1 or > 30) return null;
        var bytes = address.GetAddressBytes();
        var value = (uint)bytes[0] << 24 | (uint)bytes[1] << 16 | (uint)bytes[2] << 8 | bytes[3];
        value |= uint.MaxValue >> prefixLength;
        return new IPAddress(new[] { (byte)(value >> 24), (byte)(value >> 16), (byte)(value >> 8), (byte)value }).ToString();
    }

    private static bool IsMulticast(string address) { if (!IPAddress.TryParse(address, out var ip)) return false; return ip.AddressFamily == AddressFamily.InterNetworkV6 ? ip.IsIPv6Multicast : ip.GetAddressBytes()[0] is >= 224 and <= 239; }
}
