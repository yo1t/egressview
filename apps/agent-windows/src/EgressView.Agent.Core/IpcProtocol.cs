using System.Globalization;
using System.Text.Json;

namespace EgressView.Agent.Core;

public static class IpcProtocol
{
    public const int Version = 1;

    /// Whether a request is a window announcing that it has just started.
    ///
    /// Any request from the window is taken as a sign that the window the
    /// service found still open is alive. A window's first request is this
    /// one, from a new window, so it must not count: taken as a sign of the
    /// old one, it moved a run that ended at a shutdown on 2026-10-24 to the
    /// new window's start a week later, and it read as 166.7 hours ending in
    /// a crash.
    public static bool BeginsWindowRun(string request)
    {
        try
        {
            using var document = JsonDocument.Parse(request);
            var root = document.RootElement;
            return root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty("op", out var op) && op.ValueKind == JsonValueKind.String && op.GetString() == "ui-run"
                && root.TryGetProperty("stage", out var stage) && stage.ValueKind == JsonValueKind.String && stage.GetString() == "begin";
        }
        catch (JsonException) { return false; }
    }

    public static string Handle(string request, Func<string> status, Func<int, IReadOnlyList<HourlySummary>> summary,
        Action<AgentCredential>? saveCredential = null, Action<bool>? setDeliveryEnabled = null,
        Func<int, int, IReadOnlyList<RecentFlow>>? recentFlows = null,
        Func<int, IReadOnlyList<GlobePoint>>? globePoints = null,
        Func<int, int, PeriodAnalysis>? analysis = null,
        Func<int, ThreatReport>? threats = null,
        Func<bool, bool>? setMonitoringEnabled = null,
        Func<string>? deliveryStatus = null,
        Action? requestDeliveryNow = null,
        Func<string>? enrichmentStatus = null,
        Action<string>? requestEnrichmentNow = null,
        Func<LocalHistoryStatus>? historyStatus = null,
        Func<int, LocalHistoryStatus>? setHistoryRetention = null,
        Func<DateTimeOffset?, int, int, IReadOnlyList<RecentFlow>>? historyExport = null,
        Func<DateTimeOffset?, LocalHistoryDeletionResult>? deleteHistory = null,
        Func<string>? diagnostics = null,
        Func<bool, bool, AgentUninstallResult>? prepareUninstall = null,
        Func<int?, IReadOnlyList<CountryHistoryRow>>? countryHistory = null,
        Func<int, int, IReadOnlyList<RecentFlow>>? recentObservations = null,
        Func<int, bool, LogSelection?, ObservationPage>? logSnapshot = null,
        Func<long, int, ObservationPage>? observationsSince = null,
        Action<string, string?>? recordUiRun = null,
        Func<bool, bool>? setReadsHostnames = null,
        Func<bool, bool>? setPublicThreatFeeds = null,
        Func<string?, bool>? setCountryTableAccount = null,
        Func<bool, bool>? setCountryTableEnabled = null,
        Action? fetchPublicFeedsOnce = null,
        Func<GeoLookupSource, string>? setGeoLookupSource = null,
        Func<string?, bool>? setAbuseChKey = null,
        Func<string, OutboundCandidateVerdict?, string?, bool>? setOutboundAnswer = null,
        Action? clearOutboundAnswers = null,
        Func<string, OutboundCandidateEvidence?>? outboundEvidence = null,
        Func<string, OutboundCandidateDetail?>? outboundDetail = null,
        Func<OutboundCandidateSharingState>? outboundSharing = null,
        Func<bool, bool, OutboundCandidateSharingState>? setOutboundSharing = null,
        Func<bool, bool>? setWatchesDecoyPorts = null,
        Func<AppTrafficMeasure, string?, (bool Monitoring, AppTrafficReport Report)>? appTraffic = null,
        Func<AiEvidence, AiEvidenceConnections>? aiEvidence = null,
        Func<DateTimeOffset, DateTimeOffset, AskedPeriodData>? askedPeriod = null,
        Func<bool, bool>? setReadsConnectionNames = null,
        Func<DateTimeOffset, IReadOnlyList<string>>? logCountries = null,
        Func<bool, NotificationMuteSharingState>? setMuteSharing = null,
        Func<IReadOnlyList<SharedMuteChange>, NotificationMuteExchange>? exchangeMutes = null)
    {
        try
        {
            using var document = JsonDocument.Parse(request);
            var root = document.RootElement;
            if (!root.TryGetProperty("v", out var version) || version.GetInt32() != Version)
                return Reject("version-mismatch");
            var operation = root.TryGetProperty("op", out var op) ? op.GetString() : null;
            return operation switch
            {
                "status" => Status(status),
                "summary" => Summary(root, summary),
                "recent-flows" => RecentFlows(root, recentFlows),
                // Same shape, different reading of what one row is: a
                // conversation that spans time, or one event that happened.
                "recent-observations" => RecentFlows(root, recentObservations),
                "log-snapshot" => LogSnapshot(root, logSnapshot),
                "log-countries" => ReadRangeMinutes(root) is var minutes and > 0 && logCountries is not null
                    ? JsonSerializer.Serialize(new { status = "ok", data = logCountries(DateTimeOffset.UtcNow.AddMinutes(-minutes)) }) : Reject("invalid-range"),
                "log-delta" => LogDelta(root, observationsSince),
                "globe" => Globe(root, globePoints),
                "app-traffic" => AppTraffic(root, appTraffic),
                "country-history" => CountryHistory(root, countryHistory),
                "analysis" => Analysis(root, analysis),
                "asked-period" => AskedPeriod(root, askedPeriod),
                "threats" => Threats(root, threats),
                "save-enrollment" => SaveEnrollment(root, saveCredential),
                "set-delivery-enabled" => SetDeliveryEnabled(root, setDeliveryEnabled),
                "set-monitoring-enabled" => SetMonitoringEnabled(root, setMonitoringEnabled),
                "delivery-status" => DynamicStatus(deliveryStatus),
                "send-delivery-now" => Invoke(requestDeliveryNow, "delivery-unavailable"),
                "enrichment-status" => DynamicStatus(enrichmentStatus),
                "refresh-enrichment" => RefreshEnrichment(root, requestEnrichmentNow),
                "history-status" => HistoryStatus(historyStatus),
                "set-history-retention" => SetHistoryRetention(root, setHistoryRetention),
                "history-export" => HistoryExport(root, historyExport),
                "delete-history" => DeleteHistory(root, deleteHistory),
                "diagnostics" => DynamicStatus(diagnostics),
                "ui-run" => UiRun(root, recordUiRun),
                "set-hostname-observation" => SetHostnameObservation(root, setReadsHostnames),
                "set-connection-names" => SetSwitch(root, setReadsConnectionNames, "connection-names-setting-failed"),
                "set-decoy-watch-enabled" => SetSwitch(root, setWatchesDecoyPorts, "decoy-watch-setting-failed"),
                "set-public-threat-feeds" => SetPublicThreatFeeds(root, setPublicThreatFeeds),
                "set-country-table-account" => SetCountryTableAccount(root, setCountryTableAccount),
                "set-country-table-enabled" => SetSwitch(root, setCountryTableEnabled, "country-table-setting-failed"),
                "fetch-public-feeds-once" => Invoke(fetchPublicFeedsOnce, "public-feeds-unavailable"),
                "set-geo-lookup-source" => SetGeoLookupSource(root, setGeoLookupSource),
                "set-abuse-ch-key" => SetAbuseChKey(root, setAbuseChKey),
                "set-outbound-answer" => SetOutboundAnswer(root, setOutboundAnswer),
                "clear-outbound-answers" => Invoke(clearOutboundAnswers, "outbound-answers-failed"),
                "outbound-candidate-evidence" => OutboundCandidateRead(root, outboundEvidence),
                "outbound-candidate-detail" => OutboundCandidateRead(root, outboundDetail),
                "ai-evidence" => AiEvidenceRead(root, aiEvidence),
                "outbound-sharing-status" => outboundSharing is null ? Reject("operation-unavailable")
                    : JsonSerializer.Serialize(new { status = "ok", data = SharingView(outboundSharing()) }),
                "set-outbound-sharing" => SetOutboundSharing(root, setOutboundSharing),
                "set-notification-mute-sharing" => SetMuteSharing(root, setMuteSharing),
                "exchange-notification-mutes" => ExchangeMutes(root, exchangeMutes),
                "prepare-uninstall" => PrepareUninstall(root, prepareUninstall),
                _ => Reject("unknown-operation"),
            };
        }
        catch (Exception) { return Reject("malformed-request"); }
    }

    /// Hands over the contents of MaxMind's own GeoIP.conf, or withdraws the
    /// account when nothing is sent.
    ///
    /// The file's text crosses the pipe rather than a parsed account, because
    /// parsing it in the window would mean the window holds the licence key in
    /// its own memory for longer than the one call it takes to pass it on. The
    /// pipe is already restricted to the signed-in user and the service.
    ///
    /// Nothing is echoed back but a yes or a no: a reply that repeated the key
    /// would put it somewhere it has no reason to be.
    /// A switch the person flipped, answered with what it is now rather than
    /// with what was asked for: the two differ when the setting could not be
    /// written, and a screen that shows the request rather than the result
    /// tells the person something they cannot act on.
    /// Where to look when the cache has no location for an address.
    ///
    /// The value is checked against the three the Agent knows rather than
    /// parsed leniently: one of them sends watched addresses to a third party,
    /// and a misspelling that quietly fell through to a default would be the
    /// worst possible way to choose it -- in either direction.
    private static string SetGeoLookupSource(JsonElement root, Func<GeoLookupSource, string>? set)
    {
        if (set is null) return Reject("operation-unavailable");
        var wire = root.TryGetProperty("source", out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() : null;
        if (wire is not ("cache-only" or "hub" or "hub-then-third-party")) return Reject("invalid-lookup-source");
        try { return JsonSerializer.Serialize(new { status = "ok", source = set(GeoLookupSources.Parse(wire)) }); }
        catch { return Reject("lookup-source-failed"); }
    }

    private static string SetSwitch(JsonElement root, Func<bool, bool>? set, string failureReason)
    {
        if (set is null) return Reject("operation-unavailable");
        if (!root.TryGetProperty("enabled", out var value) ||
            value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return Reject("invalid-request");
        try { return JsonSerializer.Serialize(new { status = "ok", enabled = set(value.GetBoolean()) }); }
        catch { return Reject(failureReason); }
    }

    private static string SetCountryTableAccount(JsonElement root, Func<string?, bool>? set)
    {
        if (set is null) return Reject("operation-unavailable");
        string? configuration = null;
        if (root.TryGetProperty("configuration", out var value))
        {
            if (value.ValueKind is not (JsonValueKind.String or JsonValueKind.Null)) return Reject("invalid-configuration");
            configuration = value.GetString();
        }
        // A file this large is not a GeoIP.conf, and reading one into the
        // service is a cost a wrong path should not be able to impose.
        if (configuration is { Length: > 64 * 1024 }) return Reject("invalid-configuration");
        try
        {
            return set(configuration)
                ? JsonSerializer.Serialize(new { status = "ok", configured = configuration is not null })
                : Reject("no-maxmind-account");
        }
        catch { return Reject("country-table-account-failed"); }
    }

    /// Records the person's answer to one listed candidate (P3-194), or takes
    /// it back when no verdict is sent. The candidate is named by its id and
    /// looked up among those listed now: one that has left the list cannot be
    /// answered, and the reply says so.
    private static string SetOutboundAnswer(JsonElement root, Func<string, OutboundCandidateVerdict?, string?, bool>? set)
    {
        if (set is null) return Reject("operation-unavailable");
        if (!root.TryGetProperty("id", out var id) || id.ValueKind != JsonValueKind.String || string.IsNullOrEmpty(id.GetString()))
            return Reject("invalid-outbound-answer");
        OutboundCandidateVerdict? verdict = null;
        if (root.TryGetProperty("verdict", out var given) && given.ValueKind != JsonValueKind.Null)
        {
            if (given.ValueKind != JsonValueKind.String || OutboundCandidateJudgment.Parse(given.GetString()) is not { } parsed)
                return Reject("invalid-outbound-answer");
            verdict = parsed;
        }
        string? note = null;
        if (root.TryGetProperty("note", out var text) && text.ValueKind != JsonValueKind.Null)
        {
            if (text.ValueKind != JsonValueKind.String) return Reject("invalid-outbound-answer");
            note = text.GetString();
        }
        try
        {
            return set(id.GetString()!, verdict, note)
                ? JsonSerializer.Serialize(new { status = "ok" })
                : Reject("outbound-candidate-not-listed");
        }
        catch { return Reject("outbound-answers-failed"); }
    }

    /// The two switches and how the last send went. Not the hashes or the
    /// Hub's answer version: the window has no use for them.
    private static object SharingView(OutboundCandidateSharingState state) => new
    {
        enabled = state.Enabled, includesNotes = state.IncludesNotes, state = state.Status, at = state.StatusAt,
        statusCode = state.StatusCode, lastSentAt = state.LastSentAt,
    };

    private static string SetOutboundSharing(JsonElement root, Func<bool, bool, OutboundCandidateSharingState>? set)
    {
        if (set is null) return Reject("operation-unavailable");
        if (!root.TryGetProperty("enabled", out var enabled) || enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            || !root.TryGetProperty("includesNotes", out var notes) || notes.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Reject("invalid-outbound-sharing");
        try { return JsonSerializer.Serialize(new { status = "ok", data = SharingView(set(enabled.GetBoolean(), notes.GetBoolean())) }); }
        catch { return Reject("outbound-sharing-failed"); }
    }

    private static string SetMuteSharing(JsonElement root, Func<bool, NotificationMuteSharingState>? set)
    {
        if (set is null) return Reject("operation-unavailable");
        if (!root.TryGetProperty("enabled", out var enabled) || enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Reject("invalid-mute-sharing");
        try { return JsonSerializer.Serialize(new { status = "ok", data = set(enabled.GetBoolean()).View }); }
        catch { return Reject("mute-sharing-failed"); }
    }

    /// Mutes on their way to the Hub, and what it holds on the way back
    /// (P3-216 C2-S). Checked here, because the service sends them on under
    /// the Agent's name.
    private static string ExchangeMutes(JsonElement root, Func<IReadOnlyList<SharedMuteChange>, NotificationMuteExchange>? exchange)
    {
        if (exchange is null) return Reject("operation-unavailable");
        var changes = root.TryGetProperty("changes", out var value) ? value.Deserialize<SharedMuteChange[]>() : null;
        if (changes is not { Length: <= NotificationMuteSharer.MaximumChanges } || changes.Any(change => change is not { BaseRevision: >= 0, Subject.Key: not null }
                || !Guid.TryParseExact(change.ChangeId, "D", out _) || change.State is not (SharedMuteRules.Muted or SharedMuteRules.Removed)
                || change.State == SharedMuteRules.Muted != change.ExpiresAt is not null))
            return Reject("invalid-mute-changes");
        try { return JsonSerializer.Serialize(new { status = "ok", data = exchange(changes) }); }
        catch { return Reject("mute-sharing-failed"); }
    }

    /// What is known about one listed candidate (P3-194, P3-218). Names and
    /// addresses, so for the window on this PC only, as the connection log is.
    private static string OutboundCandidateRead<T>(JsonElement root, Func<string, T?>? read) where T : class
    {
        if (read is null) return Reject("operation-unavailable");
        if (!root.TryGetProperty("id", out var id) || id.ValueKind != JsonValueKind.String || string.IsNullOrEmpty(id.GetString()))
            return Reject("invalid-outbound-candidate");
        try
        {
            return read(id.GetString()!) is { } value
                ? JsonSerializer.Serialize(new { status = "ok", data = value })
                : Reject("outbound-candidate-not-listed");
        }
        catch { return Reject("outbound-evidence-failed"); }
    }

    /// The connections of a record an AI answer named. Bounded like the other
    /// reads: a day has 24 hours, and a name is compared with every row.
    private static string AiEvidenceRead(JsonElement root, Func<AiEvidence, AiEvidenceConnections>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        var evidence = root.TryGetProperty("evidence", out var value) ? value.Deserialize<AiEvidence>() : null;
        if (evidence is not { Periods: { Count: > 0 and <= 24 } periods } || periods.Any(period => period.Start >= period.End)
            || new[] { evidence.Application, evidence.Destination, evidence.Address }.Any(name => name is { Length: 0 or > 260 }))
            return Reject("invalid-ai-evidence");
        try { return JsonSerializer.Serialize(new { status = "ok", data = read(evidence) }); }
        catch { return Reject("ai-evidence-failed"); }
    }

    /// Hands over the abuse.ch Auth-Key, or withdraws it when nothing is sent.
    ///
    /// As with the MaxMind account, the reply is only yes or no: echoing the
    /// key would put it somewhere it has no reason to be.
    private static string SetAbuseChKey(JsonElement root, Func<string?, bool>? set)
    {
        if (set is null) return Reject("operation-unavailable");
        string? key = null;
        if (root.TryGetProperty("key", out var value))
        {
            if (value.ValueKind is not (JsonValueKind.String or JsonValueKind.Null)) return Reject("invalid-abuse-ch-key");
            key = value.GetString()?.Trim();
        }
        if (key is not null && !AbuseChKeyStore.IsPlausible(key)) return Reject("invalid-abuse-ch-key");
        try
        {
            return set(key)
                ? JsonSerializer.Serialize(new { status = "ok", configured = key is not null })
                : Reject("abuse-ch-key-failed");
        }
        catch { return Reject("abuse-ch-key-failed"); }
    }

    private static string PrepareUninstall(JsonElement root, Func<bool, bool, AgentUninstallResult>? prepare)
    {
        if (prepare is null) return Reject("operation-unavailable");
        var removeHistory = root.TryGetProperty("removeHistory", out var remove) && remove.ValueKind == JsonValueKind.True;
        var continueWithoutRevocation = root.TryGetProperty("continueWithoutRevocation", out var manual) && manual.ValueKind == JsonValueKind.True;
        try { return JsonSerializer.Serialize(new { status = "ok", data = prepare(removeHistory, continueWithoutRevocation) }); }
        catch (AgentUninstallException exception)
        {
            return JsonSerializer.Serialize(new { status = "rejected", reason = exception.Reason, statusCode = exception.StatusCode });
        }
        catch { return Reject("uninstall-preparation-failed"); }
    }

    private static string HistoryStatus(Func<LocalHistoryStatus>? read) => read is null
        ? Reject("operation-unavailable")
        : JsonSerializer.Serialize(new { status = "ok", data = read() });

    private static string SetHistoryRetention(JsonElement root, Func<int, LocalHistoryStatus>? set)
    {
        var days = root.TryGetProperty("days", out var value) ? value.GetInt32() : 0;
        if (set is null || !ObservationStore.AllowedRetentionDays.Contains(days)) return Reject("invalid-retention");
        try { return JsonSerializer.Serialize(new { status = "ok", data = set(days) }); }
        catch { return Reject("retention-setting-failed"); }
    }

    private static string HistoryExport(JsonElement root, Func<DateTimeOffset?, int, int, IReadOnlyList<RecentFlow>>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        var limit = root.TryGetProperty("limit", out var limitValue) ? limitValue.GetInt32() : 0;
        var offset = root.TryGetProperty("offset", out var offsetValue) ? offsetValue.GetInt32() : -1;
        if (limit is < 1 or > 500 || offset is < 0 or > 10_000_000) return Reject("invalid-pagination");
        if (!TryOptionalDate(root, "before", out var before)) return Reject("invalid-cutoff");
        return JsonSerializer.Serialize(new { status = "ok", limit, offset, data = read(before, limit, offset) });
    }

    private static string DeleteHistory(JsonElement root, Func<DateTimeOffset?, LocalHistoryDeletionResult>? delete)
    {
        if (delete is null) return Reject("operation-unavailable");
        var scope = root.TryGetProperty("scope", out var value) ? value.GetString() : null;
        if (scope is not ("all" or "before")) return Reject("invalid-cutoff");
        DateTimeOffset? before = null;
        if (scope == "before" && (!TryOptionalDate(root, "before", out before) || before is null)) return Reject("invalid-cutoff");
        try { return JsonSerializer.Serialize(new { status = "ok", data = delete(before) }); }
        catch { return Reject("history-deletion-failed"); }
    }

    private static bool TryOptionalDate(JsonElement root, string property, out DateTimeOffset? value)
    {
        value = null;
        if (!root.TryGetProperty(property, out var element) || element.ValueKind == JsonValueKind.Null) return true;
        if (element.ValueKind != JsonValueKind.String || !DateTimeOffset.TryParse(element.GetString(), out var parsed)) return false;
        value = parsed.ToUniversalTime();
        return true;
    }

    private static string RefreshEnrichment(JsonElement root, Action<string>? refresh)
    {
        var kind = root.TryGetProperty("kind", out var value) ? value.GetString() : null;
        if (refresh is null || kind is not ("geo" or "threat" or "country" or "all")) return Reject("invalid-enrichment-kind");
        try { refresh(kind); return JsonSerializer.Serialize(new { status = "ok", kind }); }
        catch { return Reject("enrichment-refresh-failed"); }
    }

    private static string DynamicStatus(Func<string>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        try { return Status(read); }
        catch { return Reject("operation-failed"); }
    }

    private static string Invoke(Action? action, string failure)
    {
        if (action is null) return Reject("operation-unavailable");
        try { action(); return JsonSerializer.Serialize(new { status = "ok" }); }
        catch { return Reject(failure); }
    }

    private static string SetMonitoringEnabled(JsonElement root, Func<bool, bool>? set)
    {
        if (set is null || !root.TryGetProperty("enabled", out var value) || value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Reject("invalid-monitoring-setting");
        try
        {
            var enabled = set(value.GetBoolean());
            return JsonSerializer.Serialize(new { status = "ok", enabled });
        }
        catch { return Reject("monitoring-setting-failed"); }
    }

    /// The busiest applications now. Names, so for the window on this PC only,
    /// as the connection log is.
    private static string AppTraffic(JsonElement root, Func<AppTrafficMeasure, string?, (bool Monitoring, AppTrafficReport Report)>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        AppTrafficMeasure? measure = (root.TryGetProperty("measure", out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null) switch
        {
            "bytes" => AppTrafficMeasure.Bytes,
            "transfers" => AppTrafficMeasure.Transfers,
            _ => null,
        };
        if (measure is null) return Reject("invalid-measure");
        if (!TryReadApplication(root, "keep", out var keep)) return Reject("invalid-application");
        var (monitoring, report) = read(measure.Value, keep);
        return JsonSerializer.Serialize(new { status = "ok", monitoring, data = report });
    }

    private static string Globe(JsonElement root, Func<int, IReadOnlyList<GlobePoint>>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        var minutes = ReadRangeMinutes(root);
        if (minutes == 0) return Reject("invalid-range");
        return JsonSerializer.Serialize(new { status = "ok", minutes, data = read(minutes) });
    }

    private static string CountryHistory(JsonElement root, Func<int?, IReadOnlyList<CountryHistoryRow>>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        var scope = root.TryGetProperty("scope", out var value) ? value.GetString() : "period";
        if (scope == "all") return JsonSerializer.Serialize(new { status = "ok", scope, data = read(null) });
        if (scope != "period") return Reject("invalid-country-history-scope");
        var minutes = ReadRangeMinutes(root);
        if (minutes == 0) return Reject("invalid-range");
        return JsonSerializer.Serialize(new { status = "ok", scope, minutes, data = read(minutes) });
    }

    private static string Analysis(JsonElement root, Func<int, int, PeriodAnalysis>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        var minutes = ReadRangeMinutes(root);
        if (minutes == 0) return Reject("invalid-range");
        var offset = root.TryGetProperty("offsetMinutes", out var offsetValue) ? offsetValue.GetInt32() : 0;
        if (offset is < 0 or > 43_200 || (offset != 0 && offset != minutes)) return Reject("invalid-offset");
        return JsonSerializer.Serialize(new { status = "ok", minutes, offsetMinutes = offset, data = read(minutes, offset) });
    }

    /// Any period up to the longest a question can name, and not in the future.
    private static string AskedPeriod(JsonElement root, Func<DateTimeOffset, DateTimeOffset, AskedPeriodData>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        if (!root.TryGetProperty("from", out var fromValue) || !fromValue.TryGetDateTimeOffset(out var from)
            || !root.TryGetProperty("to", out var toValue) || !toValue.TryGetDateTimeOffset(out var to)
            || from >= to || to - from > AiQuestionPeriod.Maximum || to > DateTimeOffset.UtcNow.AddMinutes(1) || from < DateTimeOffset.UtcNow.AddDays(-62))
            return Reject("invalid-range");
        return JsonSerializer.Serialize(new { status = "ok", data = read(from, to) });
    }

    private static string Threats(JsonElement root, Func<int, ThreatReport>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        var minutes = ReadRangeMinutes(root);
        if (minutes == 0) return Reject("invalid-range");
        return JsonSerializer.Serialize(new { status = "ok", minutes, data = read(minutes) });
    }

    private static int ReadRangeMinutes(JsonElement root)
    {
        var minutes = root.TryGetProperty("minutes", out var value) ? value.GetInt32() :
            root.TryGetProperty("days", out var days) ? days.GetInt32() * 1440 : 0;
        return minutes is 60 or 360 or 1440 or 10080 or 43200 ? minutes : 0;
    }

    private static string RecentFlows(JsonElement root, Func<int, int, IReadOnlyList<RecentFlow>>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        var limit = root.TryGetProperty("limit", out var value) ? value.GetInt32() : 0;
        if (limit is not (50 or 100 or 200 or 500)) return Reject("invalid-limit");
        var offset = root.TryGetProperty("offset", out var offsetValue) ? offsetValue.GetInt32() : 0;
        if (offset is < 0 or > 1_000_000) return Reject("invalid-offset");
        return JsonSerializer.Serialize(new { status = "ok", limit, offset, data = read(limit, offset) });
    }

    /// An application's name, or null when none was sent. The length is
    /// bounded: it is compared with every row that is read.
    private static bool TryReadApplication(JsonElement root, string name, out string? application)
    {
        application = null;
        if (!root.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null) return true;
        if (value.ValueKind != JsonValueKind.String || value.GetString() is not { Length: > 0 and <= 260 } text) return false;
        application = text;
        return true;
    }

    private static string LogSnapshot(JsonElement root, Func<int, bool, LogSelection?, ObservationPage>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        var limit = root.TryGetProperty("limit", out var value) ? value.GetInt32() : 0;
        if (limit is not (50 or 100 or 200 or 500)) return Reject("invalid-limit");
        var asEvents = root.TryGetProperty("events", out var events) && events.ValueKind == JsonValueKind.True;
        if (!TryReadApplication(root, "application", out var application)) return Reject("invalid-application");
        LogSelection? selection = null;
        LogFilters? filters = null;
        if (root.TryGetProperty("filters", out var asked))
        {
            try { filters = asked.Deserialize<LogFilters>(); } catch (JsonException) { }
            if (filters is null || new[] { filters.Destination, filters.Port, filters.Country, filters.Protocol, filters.Volume, filters.Collector }.Any(text => text is null or { Length: > 260 }))
                return Reject("invalid-filters");
        }
        if (application is not null || filters is { Any: true })
        {
            var minutes = ReadRangeMinutes(root);
            if (minutes == 0) return Reject("invalid-range");
            selection = new(application ?? string.Empty, DateTimeOffset.UtcNow.AddMinutes(-minutes),
                root.TryGetProperty("exact", out var exact) && exact.ValueKind == JsonValueKind.True, filters);
        }
        var page = read(limit, asEvents, selection);
        return JsonSerializer.Serialize(new { status = "ok", limit, cursor = page.Cursor, more = page.More, data = page.Rows });
    }

    /// Bounded on purpose. This is the operation the log calls most often, and
    /// the lesson of the listener stall is that a frequently called operation
    /// must never be allowed to grow with the size of the history.
    private static string LogDelta(JsonElement root, Func<long, int, ObservationPage>? read)
    {
        if (read is null) return Reject("operation-unavailable");
        if (!root.TryGetProperty("cursor", out var cursorValue) || !cursorValue.TryGetInt64(out var cursor) || cursor < 0)
            return Reject("invalid-cursor");
        var limit = root.TryGetProperty("limit", out var value) ? value.GetInt32() : 0;
        if (limit is < 1 or > 2_000) return Reject("invalid-limit");
        var page = read(cursor, limit);
        return JsonSerializer.Serialize(new { status = "ok", limit, cursor = page.Cursor, more = page.More, data = page.Rows });
    }

    private static string SetDeliveryEnabled(JsonElement root, Action<bool>? set)
    {
        if (set is null || !root.TryGetProperty("enabled", out var value) || value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Reject("invalid-delivery-setting");
        try { set(value.GetBoolean()); }
        catch { return Reject("delivery-setting-failed"); }
        return JsonSerializer.Serialize(new { status = "ok", enabled = value.GetBoolean() });
    }

    private static string SaveEnrollment(JsonElement root, Action<AgentCredential>? save)
    {
        if (save is null || !root.TryGetProperty("credential", out var value)) return Reject("operation-unavailable");
        var credential = value.Deserialize<AgentCredential>();
        if (credential is null || !AgentEnrollmentClient.IsValidCredential(credential)) return Reject("invalid-credential");
        try { save(credential); }
        catch { return Reject("credential-storage-failed"); }
        return JsonSerializer.Serialize(new { status = "ok" });
    }

    private static string Status(Func<string> read)
    {
        using var document = JsonDocument.Parse(read());
        return JsonSerializer.Serialize(new { status = "ok", data = document.RootElement.Clone() });
    }

    private static string Summary(JsonElement root, Func<int, IReadOnlyList<HourlySummary>> read)
    {
        var days = root.TryGetProperty("days", out var value) ? value.GetInt32() : 0;
        if (days is not (7 or 30)) return Reject("invalid-range");
        return JsonSerializer.Serialize(new { status = "ok", days, data = read(days) });
    }

    /// The window cannot hold its own run id across a crash, so the service
    /// holds it and the window reports the three moments that change it.
    ///
    /// An unknown stage is rejected rather than ignored: "begin" arriving as
    /// "start" would leave every window run open forever, and each new one
    /// would settle the last as an unexpected end. Silence would make that
    /// look like the window really was crashing.
    private static string UiRun(JsonElement root, Action<string, string?>? record)
    {
        if (record is null) return Reject("operation-unavailable");
        var stage = root.TryGetProperty("stage", out var value) ? value.GetString() : null;
        if (stage is not ("begin" or "end" or "fault" or "session-end")) return Reject("invalid-run-stage");
        var fault = root.TryGetProperty("fault", out var name) && name.ValueKind == JsonValueKind.String
            ? name.GetString() : null;
        // A window that closed cleanly while the service was down -- an
        // update stops the service two seconds before it closes the window --
        // says so when it next begins, and its last run is settled with that
        // before the new one opens.
        var previousExit = stage == "begin" && root.TryGetProperty("previousExit", out var exit) && exit.ValueKind == JsonValueKind.String
            && DateTimeOffset.TryParse(exit.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var exitedAt)
            ? exitedAt.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture) : null;
        try
        {
            if (previousExit is not null) record("previous-exit", previousExit);
            // A begin carries the name the window gave its run, so that one sent
            // twice is recorded once. A window from before that sends none.
            record(stage, stage != "begin" ? fault
                : root.TryGetProperty("run", out var run) && run.ValueKind == JsonValueKind.String && Guid.TryParse(run.GetString(), out var token)
                    ? token.ToString("N") : null);
        }
        catch { return Reject("run-record-failed"); }
        return JsonSerializer.Serialize(new { status = "ok", stage });
    }

    private static string SetHostnameObservation(JsonElement root, Func<bool, bool>? set)
    {
        if (set is null || !root.TryGetProperty("enabled", out var value) || value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Reject("invalid-hostname-setting");
        try { return JsonSerializer.Serialize(new { status = "ok", enabled = set(value.GetBoolean()) }); }
        catch { return Reject("hostname-setting-failed"); }
    }

    private static string SetPublicThreatFeeds(JsonElement root, Func<bool, bool>? set)
    {
        if (set is null || !root.TryGetProperty("enabled", out var value) || value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Reject("invalid-threat-feed-setting");
        try { return JsonSerializer.Serialize(new { status = "ok", enabled = set(value.GetBoolean()) }); }
        catch { return Reject("threat-feed-setting-failed"); }
    }

    private static string Reject(string reason) => JsonSerializer.Serialize(new { status = "rejected", reason });
}
