import EgressViewAgentUI
import AppKit
import EgressViewAgentCore
import SwiftUI

struct AgentInsightPanel: View {
    let snapshot: AgentLocalInsightSnapshot?
    let monitoringStatus: String
    let isRefreshing: Bool
    /// Not part of `snapshot`: that is the bounded context an AI request may
    /// send, and these stay on this Mac.
    let outboundCandidates: OutboundCandidateReport?
    var outboundCandidateJudgments: [String: OutboundCandidateJudgment] = [:]
    var outboundCandidateActions: AgentOutboundCandidateActions?
    /// Builds the context for a period a question names, instead of the
    /// window's period.
    var askedPeriodSnapshot: ((Date, Date) async -> AgentLocalInsightSnapshot?)?
    @ObservedObject var ollama: AgentOllamaController
    /// "What was different today" (P3-217), and where its rows lead.
    var dailyChanges: DailyChangeReview?
    var openLog: (String) -> Void = { _ in }
    /// The connections behind one record of an AI answer (P3-219).
    var openEvidence: (AgentAIQuote) -> Void = { _ in }
    /// A card to scroll to once the tab opens. Cleared when done, so coming
    /// back to the tab later does not jump.
    @Binding var scrollTarget: String?
    static let honeypotsID = "honeypots"
    @ObservedObject private var decoyWatch = AgentDecoyWatchModel.shared
    @ObservedObject private var notifications = AgentUserNotifier.shared

    @State private var showsHoneypots = false
    /// The candidate being looked into, over the list.
    @State private var candidateReview: AgentCandidateReview?
    /// The sentence that led to it, when an AI answer did.
    @State private var candidateQuote: AgentAIQuote?
    @State private var candidateNotes: [String: String] = [:]
    @State private var question = ""
    @State private var confirmsClearAll = false
    @State private var showsPreview = false
    @State private var copied = false
    @State private var askedPeriodNote: String?
    @State private var preparingAskedPeriod = false
    /// Reads the period a question named, before the question is sent. Kept so
    /// that Stop, pressed while it reads, also keeps the question from going.
    @State private var askedPeriodTask: Task<Void, Never>?
    @ObservedObject private var language = AgentLanguageSettings.shared

    var body: some View {
        ScrollViewReader { proxy in
            ZStack(alignment: .topLeading) {
                // Kept underneath rather than replaced, so going back finds
                // the same place in the list and a question half typed.
                content
                    .opacity(candidateReview == nil ? 1 : 0)
                    .disabled(candidateReview != nil)
                    .accessibilityHidden(candidateReview != nil)
                if candidateReview != nil, let outboundCandidateActions {
                    ScrollView {
                        AgentCandidateDetailPage(
                            review: $candidateReview, judgments: outboundCandidateJudgments,
                            actions: outboundCandidateActions, notes: $candidateNotes, quote: candidateQuote, openLog: openLog
                        )
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                        .background(cardBackground)
                        .padding(18)
                    }
                    // From the top for the next one.
                    .id(candidateReview?.current.id)
                    .agentSection()
                }
            }
                .onAppear { scroll(proxy) }
                .onChange(of: scrollTarget) { _ in scroll(proxy) }
        }
    }

    private func scroll(_ proxy: ScrollViewProxy) {
        guard let target = scrollTarget else { return }
        // Sent here for a card of the list, not for what was open last.
        candidateReview = nil
        // After this layout pass: on the first appearance the card is not
        // placed yet and scrollTo would do nothing.
        DispatchQueue.main.async {
            withAnimation(.easeInOut(duration: 0.3)) { proxy.scrollTo(target, anchor: .top) }
            // Whoever came for the honeypots wants the attempts, not the card.
            if target == Self.honeypotsID { showsHoneypots = true }
            scrollTarget = nil
        }
    }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header
                if let snapshot {
                    metrics(snapshot.context)
                    changes(snapshot)
                    today
                    conversation(snapshot)
                } else {
                    metrics(nil)
                    VStack(spacing: 10) {
                        Image(systemName: "chart.line.uptrend.xyaxis")
                            .font(.largeTitle)
                            .foregroundStyle(.secondary)
                        Text(L("Preparing local summary"))
                            .font(.headline)
                        Text(isRefreshing
                             ? L("Reading the selected period and the period immediately before it.")
                             : L("No local history is available for this period."))
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity, minHeight: 280)
                    // Fourteen days, so an empty selected period says nothing
                    // about them.
                    today
                }
            }
            .padding(18)
        }
        .agentSection()
        .task(id: ollama.isEnabled) { ollama.refreshAvailableModels() }
        // The AWS sign-in lasts hours. Find out it ended now, not after a
        // question was typed and sent.
        .task(id: ollama.provider) { ollama.checkBedrockSignIn() }
        .onChange(of: ollama.bedrockQuestionAwaitingSignIn) { _ in
            if let unsent = ollama.takeBedrockQuestionAwaitingSignIn(), question.isEmpty {
                question = unsent
            }
        }
    }

    private var header: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: "chart.line.uptrend.xyaxis")
                .font(.title2)
                .foregroundStyle(.cyan)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(L("Local insights"))
                    .font(.title2.bold())
                Text(L("A factual summary calculated from history on this Mac."))
                    .foregroundStyle(.secondary)
                Label(monitoringStatus, systemImage: "dot.radiowaves.left.and.right")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let recordedFrom = snapshot?.context.recordedFrom {
                    Label(
                        L("Recorded since %@. The numbers cover only the time from there.", previewDate(recordedFrom)),
                        systemImage: "clock.badge.exclamationmark"
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 8) {
                // One badge. It says the ordinary thing, and says the problem
                // instead when there is one -- rather than a second line
                // announcing every success beneath it.
                if ollama.bedrockNeedsSignIn {
                    AgentAWSSignInBadge(
                        userCode: ollama.bedrockUserCode, isRunning: ollama.isRunning,
                        failure: ollama.bedrockSignInFailure, canSignIn: ollama.bedrockSignInBlocker == nil,
                        signIn: { ollama.signInToBedrock(resume: true) { NSWorkspace.shared.open($0) } },
                        openAgain: { if let url = ollama.bedrockVerificationURL { NSWorkspace.shared.open(url) } },
                        cancel: { ollama.stop() }
                    )
                } else if let progress = ollama.bedrockProgress {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text(progress).font(.callout).foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 7)
                } else if let problem = ollama.problem {
                    Label(problem, systemImage: "exclamationmark.triangle.fill")
                        .font(.callout.weight(.semibold))
                        .foregroundStyle(.orange)
                        .multilineTextAlignment(.trailing)
                        // Room for what to do next; the rest on hover.
                        .lineLimit(8)
                        .help(problem)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(RoundedRectangle(cornerRadius: 14).fill(Color.orange.opacity(0.12)))
                        .frame(maxWidth: 380, alignment: .trailing)
                } else {
                    Label(
                        ollama.isCurrentProviderEnabled
                            ? providerReadyLabel
                            : L("AI off · Insight data not sent"),
                        systemImage: "lock.shield"
                    )
                        .font(.callout.weight(.semibold))
                        .foregroundStyle(.green)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(Color.green.opacity(0.12)))
                    if let note = ollama.bedrockFirstUseNote {
                        Text(note)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.trailing)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: 380, alignment: .trailing)
                    }
                }
                modelPickers
            }
        }
    }

    /// Which model answers, beside the badge that says whether it can.
    ///
    /// No card of its own: the badge above already says which provider is
    /// ready, so a separate provider card would repeat the same state.
    ///
    private var modelPickers: some View {
        HStack(spacing: 8) {
            Picker(L("Provider"), selection: providerBinding) {
                ForEach(AgentAIProvider.allCases) { provider in
                    Text(provider.title).tag(provider)
                }
            }
            .labelsHidden()
            .frame(width: 110)
            .disabled(ollama.isRunning || preparingAskedPeriod)

            // Which Region answers decides which models there are. Without an
            // account and role there is nothing to list yet.
            if ollama.provider == .bedrock, !ollama.bedrockAccountID.isEmpty, !ollama.bedrockRoleName.isEmpty {
                // A menu, so the closed control shows the short code and the
                // open one the full names.
                Menu {
                    Picker(L("Bedrock Region"), selection: regionBinding) {
                        ForEach(AgentAWSRegion.choices(including: ollama.bedrockRegion), id: \.self) { region in
                            Text(AgentAWSRegion.title(region)).tag(region)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.inline)
                } label: {
                    Text(ollama.bedrockRegion)
                }
                .frame(width: 130)
                .disabled(ollama.isRunning || preparingAskedPeriod)
                .help(L("Bedrock Region"))
                .accessibilityLabel(L("Bedrock Region"))
                .accessibilityValue(AgentAWSRegion.title(ollama.bedrockRegion))
            }

            Picker(L("Model"), selection: modelBinding) {
                if ollama.currentModelChoices.isEmpty {
                    Text(L("No model selected")).tag("")
                }
                ForEach(ollama.currentModelChoices, id: \.self) { name in
                    Text(name).tag(name)
                }
            }
            .labelsHidden()
            .frame(width: 190)
            .disabled(ollama.isRunning || preparingAskedPeriod)

            // The list is fetched when this screen appears, so a model pulled
            // while it stayed open was invisible until the screen was closed
            // and opened again.
            if ollama.provider == .ollama {
                Button {
                    ollama.refreshAvailableModels(userInitiated: true)
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .disabled(ollama.isRunning)
                .help(L("Ask Ollama which models are installed now"))
                .accessibilityLabel(L("Refresh model list"))
            }
        }
        .controlSize(.small)
    }

    private var providerBinding: Binding<AgentAIProvider> {
        Binding(get: { ollama.provider }, set: { ollama.selectProvider($0) })
    }

    private var regionBinding: Binding<String> {
        Binding(get: { ollama.bedrockRegion }, set: { ollama.switchBedrockRegion($0) })
    }

    private var modelBinding: Binding<String> {
        Binding(get: { ollama.currentModel }, set: { ollama.selectCurrentModel($0) })
    }

    private func conversation(_ snapshot: AgentLocalInsightSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label(L("Ask about this period"), systemImage: "text.bubble")
                    .font(.headline)
                Spacer()
                Button(L("New conversation")) { ollama.newConversation() }
                    .disabled(ollama.isRunning)
                Button(L("Delete all"), role: .destructive) { confirmsClearAll = true }
                    .disabled(ollama.messages.isEmpty)
            }

            if ollama.bedrockNeedsSignIn {
                bedrockSignIn
            } else if !ollama.isCurrentProviderEnabled {
                Text(L("Choose and configure an AI provider in Settings > AI."))
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }

            // The box you type in sits above the answers: the thing you came
            // to do should not be below a conversation that grows every time
            // you do it.
            TextField(L("Ask about anything on this tab"), text: $question, axis: .vertical)
                .textFieldStyle(.roundedBorder)
                .lineLimit(2...5)
                .disabled(ollama.isRunning || !ollama.isCurrentProviderEnabled)
            // Nothing asks again before a question goes, so where it goes is
            // said next to the buttons that send it.
            if ollama.sendsToCloud, ollama.isCurrentProviderEnabled {
                Label(
                    L("Asking sends what this tab shows to %@ right away. API charges may apply.", ollama.currentProviderTitle),
                    systemImage: "paperplane"
                )
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Button(L("Analyze current period")) {
                    askedPeriodNote = nil
                    submit(
                        L("Summarize the notable changes and suggest proportionate checks. Do not infer facts not present in the aggregates."),
                        snapshot: snapshot, readsPeriod: false
                    )
                }
                .disabled(!canAsk)
                // The label is the question itself, so what is sent is what
                // the button says.
                Button(L("Summarize the notable changes in this period")) {
                    askedPeriodNote = nil
                    submit(
                        L("Summarize the notable changes in this period"),
                        snapshot: snapshot, readsPeriod: false
                    )
                }
                .disabled(!canAsk)
                Button(L("Ask")) {
                    let submitted = question
                    submit(submitted, snapshot: snapshot)
                }
                .disabled(!canAsk || question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                if ollama.isRunning || preparingAskedPeriod {
                    ProgressView().controlSize(.small)
                    Button(L("Stop"), role: .destructive) { stop() }
                }
                Button(L("See what is sent")) {
                    copied = false
                    showsPreview = true
                }
                .buttonStyle(.link)
                .popover(isPresented: $showsPreview, arrowEdge: .top) { sentContext(complete(snapshot)) }
                Spacer()
                Label(
                    ollama.provider == .bedrock
                        ? L("90 second limit · one request at a time")
                        : L("30 second limit · one request at a time"),
                    systemImage: "timer"
                )
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if let askedPeriodNote {
                Label(askedPeriodNote, systemImage: "calendar")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Divider()

            usageSummary

            if ollama.activeMessages.isEmpty {
                Text(L("No local AI messages yet. Start with a factual analysis or enter a question."))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 70, alignment: .center)
            } else {
                // Newest exchange first, so the answer to what you just
                // asked is next to the box you asked it in -- but a question
                // and its answer stay in the order they happened. Reversing
                // every message put each answer above its own question.
                VStack(alignment: .leading, spacing: 16) {
                    ForEach(exchanges, id: \.id) { exchange in
                        VStack(alignment: .leading, spacing: 10) {
                            ForEach(exchange.messages) { message in
                                messageRow(message)
                            }
                        }
                        .id(Self.exchangeID(exchange.id))
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(cardBackground)
        .confirmationDialog(
            L("Delete every AI conversation on this Mac?"),
            isPresented: $confirmsClearAll,
            titleVisibility: .visible
        ) {
            Button(L("Delete all"), role: .destructive) { ollama.deleteAllHistory() }
            Button(L("Cancel"), role: .cancel) { }
        } message: {
            Text(L("%lld messages will be deleted. This cannot be undone.", ollama.messages.count))
        }
    }

    private var canAsk: Bool {
        !ollama.isRunning && !preparingAskedPeriod && ollama.isCurrentProviderEnabled && !ollama.bedrockNeedsSignIn
    }

    /// Sign in to AWS again without leaving this screen. The account, role
    /// and model stay as chosen in Settings > AI.
    private var bedrockSignIn: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let code = ollama.bedrockUserCode {
                Text(L("A browser window opened. Check that it shows this code, then allow access."))
                    .font(.callout)
                Text(code)
                    .font(.system(.title2, design: .monospaced).weight(.semibold))
                    .textSelection(.enabled)
                HStack {
                    if let url = ollama.bedrockVerificationURL {
                        Button(L("Open the sign-in page again")) { NSWorkspace.shared.open(url) }
                    }
                    Button(L("Cancel sign-in")) { ollama.stop() }
                }
            } else {
                Label(
                    L("The AWS sign-in has ended. Sign in again here to keep asking."),
                    systemImage: "person.badge.key"
                )
                .font(.callout.weight(.semibold))
                HStack(spacing: 10) {
                    Button(ollama.isRunning ? L("Signing in...") : L("Sign in with AWS")) {
                        ollama.signInToBedrock(resume: true) { NSWorkspace.shared.open($0) }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(ollama.isRunning || ollama.bedrockSignInBlocker != nil)
                    Text(L("AWS's own page opens in the browser. EgressView never sees your password."))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.orange.opacity(0.1)))
    }

    private func submit(_ value: String, snapshot: AgentLocalInsightSnapshot, readsPeriod: Bool = true) {
        let clean = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        let snapshot = complete(snapshot)
        // A question that names a period ("この1週間", "昨日") is answered
        // from that period, not only from what the window shows.
        guard readsPeriod, let asked = AgentQuestionRange.range(in: clean), let askedPeriodSnapshot else {
            send(clean, with: snapshot)
            return
        }
        preparingAskedPeriod = true
        askedPeriodTask = Task { @MainActor in
            let built = await askedPeriodSnapshot(asked.from, asked.to)
            guard !Task.isCancelled else { return }
            preparingAskedPeriod = false
            guard let built else {
                askedPeriodNote = L("The period in the question could not be read, so the window's period was used.")
                send(clean, with: snapshot)
                return
            }
            askedPeriodNote = asked.clamped
                ? L("Analyzing %@ – %@, the latest 30 days this Mac keeps.", previewDate(asked.from), previewDate(asked.to))
                : L("Analyzing %@ – %@, the period in the question.", previewDate(asked.from), previewDate(asked.to))
            send(clean, with: complete(built))
        }
    }

    private func stop() {
        askedPeriodTask?.cancel()
        askedPeriodTask = nil
        preparingAskedPeriod = false
        ollama.stop()
    }

    private func send(_ clean: String, with snapshot: AgentLocalInsightSnapshot) {
        question = ""
        ollama.analyze(snapshot: snapshot, question: clean)
    }

    private var usageSummary: some View {
        let usage = ollama.monthlyUsage
        return HStack(spacing: 8) {
            Label(
                L("This month: %lld input · %lld output tokens", usage.input, usage.output),
                systemImage: "gauge.with.dots.needle.50percent"
            )
            if let cost = usage.cost {
                Text(String(format: L("Estimated USD %.4f"), cost))
            } else if usage.input > 0 || usage.output > 0 {
                Text(L("Estimated cost unknown"))
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
    }

    private struct Exchange: Identifiable {
        let id: UUID
        let messages: [AgentAIConversationMessage]
    }

    /// One question and its answer, grouped by the request that produced them.
    private var exchanges: [Exchange] {
        var order: [UUID] = []
        var grouped: [UUID: [AgentAIConversationMessage]] = [:]
        for message in ollama.activeMessages {
            if grouped[message.requestID] == nil { order.append(message.requestID) }
            grouped[message.requestID, default: []].append(message)
        }
        return order.reversed().map { Exchange(id: $0, messages: grouped[$0] ?? []) }
    }

    static func exchangeID(_ requestID: UUID) -> String { "ai-" + requestID.uuidString }

    private func open(_ item: AgentAIEvidence, _ sentence: String, of message: AgentAIConversationMessage) {
        let quote = AgentAIQuote(text: sentence, askedAt: message.createdAt, evidence: item, requestID: message.requestID)
        switch item.kind {
        case .candidate:
            guard let candidate = item.candidate, outboundCandidateActions != nil else { return }
            candidateQuote = quote
            // As it is listed now, if it still is: today's can have grown.
            candidateReview = AgentCandidateReview(
                outboundCandidates?.candidates.first { $0.id == candidate.id } ?? candidate, unanswered: []
            )
        case .honeypot:
            scrollTarget = Self.honeypotsID
        case .total, .application, .destination, .unusualHour, .threat:
            openEvidence(quote)
        }
    }

    private func messageRow(_ message: AgentAIConversationMessage) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(message.role == .user ? L("You") : providerName(message.provider))
                    .font(.caption.bold())
                Spacer()
                Text(message.createdAt, style: .time)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                // Its sentences are selected one at a time.
                if message.evidence != nil {
                    Button(L("Copy")) {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(AgentAIVerdictView.copyText(message), forType: .string)
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .accessibilityLabel(L("Copy this answer"))
                }
                // Offered on questions too, not only answers: a question can
                // be the part someone wants gone.
                Button(L("Delete")) { ollama.deleteMessage(message.id) }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .accessibilityLabel(
                        message.role == .user
                            ? L("Delete this question")
                            : L("Delete this answer")
                    )
            }
            if let verdict = message.verdict { AgentAIVerdictView(verdict: verdict) }
            if let evidence = message.evidence {
                AgentAIAnswerView(evidence: evidence) { open($0, $1, of: message) }
            } else {
                // Answers show their **bold** runs; questions stay as typed.
                Text(message.role == .assistant && message.status != .failed
                     ? AgentInlineFormat.attributed(message.body)
                     : AttributedString(message.body))
                    .textSelection(.enabled)
                    .foregroundStyle(message.status == .failed ? Color.orange : Color.primary)
            }
            if let input = message.inputTokens, let output = message.outputTokens {
                Text(L("Tokens: %lld input · %lld output", input, output))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            if message.role == .assistant {
                HStack(spacing: 5) {
                    Text("\(providerName(message.provider)) · \(message.model)")
                    if let cost = message.estimatedCostUSD {
                        Text(String(format: L("Estimated USD %.6f"), cost))
                    } else if message.inputTokens != nil || message.outputTokens != nil {
                        Text(L("Estimated cost unknown"))
                    }
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
        }
        .padding(10)
        .background(
            (message.role == .user ? Color.blue : Color.primary).opacity(0.07),
            in: RoundedRectangle(cornerRadius: 9)
        )
    }

    private func metrics(_ context: AgentLocalInsightContext?) -> some View {
        AgentInsightMetrics(
            context: context,
            decoys: decoyWatch.glance(from: context?.periodStart, to: context?.periodEnd),
            showsDecoys: $showsHoneypots, muting: notifications.muting, decoysSeen: { decoyWatch.markSeen($0) }
        )
        .id(Self.honeypotsID)
    }

    private func changes(_ snapshot: AgentLocalInsightSnapshot) -> some View {
        AgentChangeTicker(
            summary: changeSummary(snapshot.context), movements: snapshot.movements,
            comparesPrevious: (snapshot.context.previous?.connections ?? 0) > 0
        )
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(cardBackground)
    }

    static let candidatesID = "candidates"

    @ViewBuilder
    private var today: some View {
        if let outboundCandidates {
            AgentDailyChangesView(
                review: dailyChanges, report: outboundCandidates, judgments: outboundCandidateJudgments,
                actions: outboundCandidateActions,
                notes: $candidateNotes, look: { candidateQuote = nil; candidateReview = $0 }, openLog: openLog
            )
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
            .background(cardBackground)
            .id(Self.candidatesID)
        }
    }

    /// What the tab shows about the honeypots is kept by its own model, so it
    /// joins the rest here, for the period the question is about.
    private func complete(_ snapshot: AgentLocalInsightSnapshot) -> AgentLocalInsightSnapshot {
        let context = snapshot.context
        let honeypots = decoyWatch.insight(from: context.periodStart, to: context.periodEnd)
        return (try? snapshot.replacing { $0.honeypots = honeypots }) ?? snapshot
    }

    /// The very text that is sent, on request. It took a card of its own on
    /// this tab, although everything in it is on the tab already.
    private func sentContext(_ snapshot: AgentLocalInsightSnapshot) -> some View {
        let text = (try? snapshot.context.encodedPreview()).map { String(decoding: $0, as: UTF8.self) } ?? ""
        return VStack(alignment: .leading, spacing: 10) {
            Text(L("What an AI question carries")).font(.headline)
            Text(ollama.provider == .ollama
                 ? L("Everything below goes to your local Ollama model with a question you ask, and nowhere else.")
                 : L("Everything below goes to %@ with your question, as soon as you ask.", ollama.currentProviderTitle))
                .font(.callout).foregroundStyle(.secondary)
            Text(L("Period: %@ – %@", previewDate(snapshot.context.periodStart), previewDate(snapshot.context.periodEnd))
                 + " · " + L("%lld bytes", snapshot.previewSizeBytes))
                .font(.caption).foregroundStyle(.secondary)
            ScrollView {
                Text(verbatim: text).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(8)
            }
            .frame(height: 300)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
            Label(
                L("Fields never included: raw connection rows, credentials, device notes, packet contents, account names, file paths, or browser URLs."),
                systemImage: "hand.raised"
            )
            .font(.caption).foregroundStyle(.secondary)
            Button(copied ? L("Copied") : L("Copy")) { copyPreview(snapshot.context) }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(16)
        .frame(width: 520, alignment: .leading)
    }

    private func providerName(_ value: String) -> String {
        AgentAIProvider(rawValue: value)?.title ?? value
    }

    private var providerReadyLabel: String {
        switch ollama.provider {
        case .ollama: L("Ollama ready · Local only")
        case .anthropic: L("Anthropic ready · Manual cloud send")
        case .openAI: L("OpenAI ready · Manual cloud send")
        case .bedrock: L("Amazon Bedrock ready · Manual cloud send")
        }
    }

    private var cardBackground: some View {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(Color.primary.opacity(0.055))
    }

    private func changeSummary(_ context: AgentLocalInsightContext) -> String {
        let current = context.current.connections
        guard let previous = context.previous?.connections else {
            return L("The previous period was not recorded in full, so there is nothing to compare with.")
        }
        guard previous > 0 else {
            return current > 0
                ? L("There is no recorded activity in the previous period to compare with.")
                : L("No connections were recorded in either period.")
        }
        let percent = Int((Double(current - previous) / Double(previous) * 100).rounded())
        if abs(percent) < 10 {
            return L("Connection count was broadly stable compared with the previous period (%+lld%%).", percent)
        }
        return percent > 0
            ? L("Connection count increased by %lld%% compared with the previous period.", percent)
            : L("Connection count decreased by %lld%% compared with the previous period.", abs(percent))
    }

    private func copyPreview(_ context: AgentLocalInsightContext) {
        guard let data = try? context.encodedPreview() else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(String(decoding: data, as: UTF8.self), forType: .string)
        copied = true
    }

    private func previewDate(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = language.language.locale
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        return formatter.string(from: date)
    }
}
