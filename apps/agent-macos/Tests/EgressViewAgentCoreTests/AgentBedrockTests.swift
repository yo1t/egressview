import XCTest
@testable import EgressViewAgentCore

/// Answers each request with the first matching scripted reply and records
/// what was sent.
actor ScriptedAWSTransport: AgentAWSTransport {
    struct Reply { let status: Int; let body: String; let headers: [String: String] }
    private var script: [(match: String, reply: Reply)]
    private(set) var requests: [URLRequest] = []

    init(_ script: [(String, Int, String)], headers: [String: String] = [:]) {
        self.script = script.map { ($0.0, Reply(status: $0.1, body: $0.2, headers: headers)) }
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let url = request.url!.absoluteString
        guard let index = script.firstIndex(where: { url.contains($0.match) }) else {
            throw URLError(.unsupportedURL)
        }
        let reply = script[index].reply
        // A scripted reply is used once when another follows for the same match.
        if script[(index + 1)...].contains(where: { $0.match == script[index].match }) { script.remove(at: index) }
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: nil, headerFields: reply.headers)!
        return (Data(reply.body.utf8), response)
    }

    func bodies(matching text: String) -> [String] {
        requests.filter { $0.url!.absoluteString.contains(text) }
            .map { String(decoding: $0.httpBody ?? Data(), as: UTF8.self) }
    }
}

final class MemoryKeyStore: AgentAPIKeyStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String] = [:]
    func save(_ key: String, provider: String) throws { lock.withLock { values[provider] = key } }
    func load(provider: String) throws -> String? { lock.withLock { values[provider] } }
    func delete(provider: String) throws { lock.withLock { _ = values.removeValue(forKey: provider) } }
}

private let credentials = AgentAWSCredentials(
    accessKeyID: "ASIAEXAMPLE", secretAccessKey: "example-secret", sessionToken: "example-session", expiration: nil
)

private func sampleContext() -> AgentLocalInsightContext {
    AgentLocalInsightContext(
        schemaVersion: 1, generatedAt: Date(timeIntervalSince1970: 2),
        periodStart: Date(timeIntervalSince1970: 1), periodEnd: Date(timeIntervalSince1970: 2),
        current: .init(connections: 2, applications: 1, destinations: 1, measuredBytes: 20, connectionsWithoutBytes: 0),
        previous: .init(connections: 1, applications: 1, destinations: 1, measuredBytes: 10, connectionsWithoutBytes: 0),
        topApplications: [], topDestinations: []
    )
}

final class AgentBedrockClientTests: XCTestCase {
    func testConfigurationAcceptsProfilesAndArnsButNotJunk() throws {
        XCTAssertEqual(try AgentBedrockConfiguration(region: "us-east-1", model: "us.amazon.ergo-1.0").model, "us.amazon.ergo-1.0")
        XCTAssertNoThrow(try AgentBedrockConfiguration(region: "ap-northeast-1", model: "arn:aws:bedrock:ap-northeast-1:123456789012:inference-profile/jp.anthropic.claude-sonnet-5"))
        XCTAssertThrowsError(try AgentBedrockConfiguration(region: "us-east-1", model: "model id with spaces"))
        XCTAssertThrowsError(try AgentBedrockConfiguration(region: "Tokyo", model: "us.amazon.ergo-1.0"))
    }

    func testChatSignsTheConverseCallAndReadsTheAnswer() async throws {
        let transport = ScriptedAWSTransport([
            ("/converse", 200, #"{"output":{"message":{"content":[{"reasoningContent":{"reasoningText":{"text":"..."}}},{"text":"Two connections."}]}},"stopReason":"end_turn","usage":{"inputTokens":120,"outputTokens":30}}"#),
        ])
        let client = AgentBedrockClient(transport: transport)
        let reply = try await client.chat(
            configuration: try AgentBedrockConfiguration(region: "us-east-1", model: "anthropic.claude-x-v1:0"),
            credentials: credentials, context: sampleContext(), history: [], question: "What changed?"
        )
        XCTAssertEqual(reply.text, "Two connections.")
        XCTAssertEqual(reply.inputTokens, 120)
        XCTAssertNil(reply.estimatedCostUSD)
        let request = await transport.requests.first!
        XCTAssertEqual(request.url?.absoluteString, "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-x-v1%3A0/converse")
        XCTAssertTrue(request.value(forHTTPHeaderField: "Authorization")?.contains("/us-east-1/bedrock/aws4_request") ?? false)
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Amz-Security-Token"), "example-session")
        let body = String(decoding: request.httpBody!, as: UTF8.self)
        XCTAssertTrue(body.contains(#""maxTokens":16384"#))
        XCTAssertFalse(body.contains("example-secret"))
    }

    func testAnArnModelIsEncodedAsOnePathSegment() async throws {
        let transport = ScriptedAWSTransport([("/converse", 200, #"{"output":{"message":{"content":[{"text":"ok"}]}}}"#)])
        let client = AgentBedrockClient(transport: transport)
        try await client.validate(
            configuration: try AgentBedrockConfiguration(region: "us-east-1", model: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.ergo-1.0"),
            credentials: credentials
        )
        let url = await transport.requests.first!.url!.absoluteString
        XCTAssertEqual(url, "https://bedrock-runtime.us-east-1.amazonaws.com/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A123456789012%3Ainference-profile%2Fus.amazon.ergo-1.0/converse")
    }

    func testThinkingThroughTheWholeBudgetSaysSo() async throws {
        let transport = ScriptedAWSTransport([("/converse", 200, #"{"output":{"message":{"content":[{"reasoningContent":{}}]}},"stopReason":"max_tokens"}"#)])
        let client = AgentBedrockClient(transport: transport)
        do {
            _ = try await client.chat(
                configuration: try AgentBedrockConfiguration(region: "us-east-1", model: "us.amazon.ergo-1.0"),
                credentials: credentials, context: sampleContext(), history: [], question: "Hi"
            )
            XCTFail("expected outputLimitReached")
        } catch let error as AgentBedrockError {
            XCTAssertEqual(error, .outputLimitReached(16_384))
        }
    }

    func testARefusedBudgetIsRetriedOnceWithTheModelsLimit() async throws {
        let transport = ScriptedAWSTransport([
            ("/converse", 400, #"{"message":"The maximum tokens you requested exceeds the model limit of 4096"}"#),
            ("/converse", 200, #"{"output":{"message":{"content":[{"text":"ok"}]}}}"#),
        ], headers: ["x-amzn-ErrorType": "ValidationException:http://internal.amazon.com/coral/com.amazon.bedrock/"])
        let client = AgentBedrockClient(transport: transport)
        let reply = try await client.chat(
            configuration: try AgentBedrockConfiguration(region: "us-east-1", model: "anthropic.claude-3-haiku-v1:0"),
            credentials: credentials, context: sampleContext(), history: [], question: "Hi"
        )
        XCTAssertEqual(reply.text, "ok")
        let bodies = await transport.bodies(matching: "/converse")
        XCTAssertEqual(bodies.count, 2)
        XCTAssertTrue(bodies[1].contains(#""maxTokens":4096"#))
    }

    /// What AWS answers when nobody has enabled a third-party model yet. The
    /// user's screen showed it up to "Your AWS Marketplace"; the rest is a
    /// stand-in for the part that was cut off.
    private static let notEnabled = "Model access is denied due to IAM user or service role is not authorized to perform "
        + "the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe) to enable "
        + "access to this model. Refer to the Amazon Bedrock documentation for further details. Your AWS Marketplace "
        + "subscription for this model cannot be completed at this time. If you recently fixed this issue, try again after 2 minutes."

    func testAModelIsFoundAgainInAnotherRegion() {
        XCTAssertEqual(AgentBedrockCatalog.counterpart(of: "jp.a.x", in: ["global.a.x", "us.a.x", "us.a.y"]), "us.a.x")
        XCTAssertEqual(AgentBedrockCatalog.counterpart(of: "us.a.x", in: ["apac.a.x", "jp.a.x", "global.a.x"]), "jp.a.x")
        XCTAssertEqual(AgentBedrockCatalog.counterpart(of: "eu.a.x", in: ["a.x", "us.a.x"]), "a.x")
        XCTAssertEqual(AgentBedrockCatalog.counterpart(of: "global.a.x", in: ["a.x", "global.a.x"]), "global.a.x")
        XCTAssertNil(AgentBedrockCatalog.counterpart(of: "jp.a.x", in: ["global.a.x", "us.a.y"]), "must not widen to global by itself")
        XCTAssertNil(AgentBedrockCatalog.counterpart(of: "arn:aws:bedrock:us-east-1:1:inference-profile/us.a.x", in: ["us.a.x"]))
    }

    func testAFirstAnswerIsNotTakenAsProof() {
        let start = Date(timeIntervalSince1970: 1_000_000)
        func after(_ minutes: Double) -> Date { start.addingTimeInterval(minutes * 60) }
        var use = AgentBedrockFirstUse()
        XCTAssertFalse(use.mayStillBeRefused(accountID: "1", model: "jp.a.x", at: start), "never answered")

        use.answered(accountID: "1", model: "jp.a.x", at: start)
        use.answered(accountID: "1", model: "us.a.x", at: after(10))
        XCTAssertTrue(use.mayStillBeRefused(accountID: "1", model: "jp.a.x", at: start))
        XCTAssertTrue(use.mayStillBeRefused(accountID: "1", model: "us.a.x", at: after(14)), "the same model in another Region")
        XCTAssertFalse(use.mayStillBeRefused(accountID: "1", model: "us.a.x", at: after(15)), "counted from the first answer")
        XCTAssertFalse(use.mayStillBeRefused(accountID: "2", model: "jp.a.x", at: start), "another account")
        XCTAssertFalse(use.mayStillBeRefused(accountID: "1", model: "jp.a.x", at: after(-60)), "the clock was set back")

        use.refused(accountID: "1", model: "jp.a.x")
        XCTAssertFalse(use.mayStillBeRefused(accountID: "1", model: "jp.a.x", at: after(5)))
        use.answered(accountID: "1", model: "jp.a.x", at: after(60))
        XCTAssertTrue(use.mayStillBeRefused(accountID: "1", model: "jp.a.x", at: after(61)), "counted again after a refusal")
    }

    func testAmazonsOwnModelsNeedNoEnabling() {
        var use = AgentBedrockFirstUse()
        for model in ["global.amazon.ergo-1.0", "amazon.nova-lite-v1:0"] {
            use.answered(accountID: "1", model: model, at: Date())
            XCTAssertFalse(use.mayStillBeRefused(accountID: "1", model: model, at: Date()), model)
        }
        XCTAssertTrue(use.firstAnswers.isEmpty)
    }

    func testALongReasonIsStillCut() {
        XCTAssertEqual(AgentBedrockClient.scrub(String(repeating: "x", count: 5_000)).count, 800)
    }

    func testErrorsAreMappedAndScrubbed() async throws {
        let cases: [(Int, String, String, AgentBedrockError)] = [
            (403, "AccessDeniedException", #"{"message":"User: arn:aws:sts::123456789012:assumed-role/X/y is not authorized"}"#,
             .accessDenied("User: <arn> is not authorized")),
            (403, "AccessDeniedException", #"{"message":"\#(Self.notEnabled)"}"#, .modelNotEnabled(Self.notEnabled)),
            (403, "ExpiredTokenException", #"{"message":"expired"}"#, .credentialsExpired),
            (429, "ThrottlingException", "{}", .throttled),
            (400, "ValidationException", #"{"message":"This action doesn't support the model you provided."}"#,
             .rejected("This action doesn't support the model you provided.")),
        ]
        for (status, type, body, expected) in cases {
            let transport = ScriptedAWSTransport([("/converse", status, body)], headers: ["x-amzn-ErrorType": type])
            do {
                try await AgentBedrockClient(transport: transport).validate(
                    configuration: try AgentBedrockConfiguration(region: "us-east-1", model: "m"), credentials: credentials
                )
                XCTFail("expected \(expected)")
            } catch let error as AgentBedrockError {
                XCTAssertEqual(error, expected)
            }
        }
    }

    func testCatalogDropsSpeechOnlyAndProfileOnlyModelsAndGroupsProfiles() async throws {
        let transport = ScriptedAWSTransport([
            ("/foundation-models", 200, #"""
            {"modelSummaries":[
              {"modelId":"amazon.nova-sonic-v1:0","inputModalities":["SPEECH"],"inferenceTypesSupported":["ON_DEMAND"]},
              {"modelId":"amazon.nova-2-5-sonic","inputModalities":["SPEECH","TEXT"],"outputModalities":["SPEECH","TEXT"],"inferenceTypesSupported":["ON_DEMAND"]},
              {"modelId":"mistral.voxtral-mini-3b-2507","inputModalities":["SPEECH","TEXT"],"outputModalities":["TEXT"],"inferenceTypesSupported":["ON_DEMAND"]},
              {"modelId":"amazon.ergo-1.0","inputModalities":["TEXT"],"inferenceTypesSupported":["INFERENCE_PROFILE"]},
              {"modelId":"amazon.nova-pro-v1:0","inputModalities":["TEXT","IMAGE"],"inferenceTypesSupported":["ON_DEMAND"]},
              {"modelId":"anthropic.claude-x","inputModalities":["TEXT"]}
            ]}
            """#),
            ("/inference-profiles", 200, #"""
            {"inferenceProfileSummaries":[
              {"inferenceProfileId":"us.amazon.ergo-1.0","models":[{"modelArn":"arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0"}]},
              {"inferenceProfileId":"global.amazon.ergo-1.0"},
              {"inferenceProfileId":"us.amazon.nova-sonic-v1:0","models":[{"modelArn":"arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-sonic-v1:0"}]}
            ]}
            """#),
        ])
        let catalog = try await AgentBedrockClient(transport: transport).catalog(region: "us-east-1", credentials: credentials)
        XCTAssertEqual(catalog.models, ["global.amazon.ergo-1.0", "us.amazon.ergo-1.0", "amazon.nova-pro-v1:0", "anthropic.claude-x", "mistral.voxtral-mini-3b-2507"])
        XCTAssertEqual(catalog.inferenceProfiles, ["global.amazon.ergo-1.0", "us.amazon.ergo-1.0"])
        XCTAssertEqual(catalog.geography(of: "us.amazon.ergo-1.0"), "us.")
        XCTAssertNil(catalog.geography(of: "amazon.nova-pro-v1:0"))
        let first = await transport.requests.first!.url!.absoluteString
        XCTAssertEqual(first, "https://bedrock.us-east-1.amazonaws.com/foundation-models?byOutputModality=TEXT")
    }

    func testCatalogStillListsFoundationModelsWhenProfilesAreRefused() async throws {
        let transport = ScriptedAWSTransport([
            ("/foundation-models", 200, #"{"modelSummaries":[{"modelId":"amazon.nova-pro-v1:0"}]}"#),
            ("/inference-profiles", 403, #"{"message":"not authorized"}"#),
        ])
        let catalog = try await AgentBedrockClient(transport: transport).catalog(region: "us-east-1", credentials: credentials)
        XCTAssertEqual(catalog.models, ["amazon.nova-pro-v1:0"])
    }

    func testHistoryIsReplayedAsAlternatingTurns() async throws {
        let transport = ScriptedAWSTransport([("/converse", 200, #"{"output":{"message":{"content":[{"text":"ok"}]}}}"#)])
        let conversation = UUID()
        let request = UUID()
        let history = [
            AgentAIConversationMessage(conversationID: conversation, requestID: request, role: .user, body: "first?", provider: "bedrock", model: "m"),
            AgentAIConversationMessage(conversationID: conversation, requestID: request, role: .assistant, body: "first answer", provider: "bedrock", model: "m"),
        ]
        _ = try await AgentBedrockClient(transport: transport).chat(
            configuration: try AgentBedrockConfiguration(region: "us-east-1", model: "m"),
            credentials: credentials, context: sampleContext(), history: history, question: "second?"
        )
        let body = await transport.bodies(matching: "/converse")[0]
        let json = try JSONSerialization.jsonObject(with: Data(body.utf8)) as! [String: Any]
        let roles = (json["messages"] as! [[String: Any]]).map { $0["role"] as! String }
        XCTAssertEqual(roles, ["user", "assistant", "user"])
    }
}

final class AgentBedrockUsageTests: XCTestCase {
    func testCachedInputTokensAreCounted() {
        let cached = AgentBedrockClient.usage(input: 4, output: 3_485, total: 5_889, cacheRead: 2_100, cacheWrite: 300)
        XCTAssertEqual(cached.input, 2_404)
        XCTAssertEqual(cached.output, 3_485)
        let onlyTotal = AgentBedrockClient.usage(input: 4, output: 3_485, total: 5_600, cacheRead: nil, cacheWrite: nil)
        XCTAssertEqual(onlyTotal.input, 2_115)
        let plain = AgentBedrockClient.usage(input: 1_200, output: 300, total: 1_500, cacheRead: nil, cacheWrite: nil)
        XCTAssertEqual(plain.input, 1_200)
    }
}

final class AgentAWSSSOTests: XCTestCase {
    func testStartURLAcceptsWhatPeoplePaste() {
        let n = AgentAWSSSOConfiguration.normalizedStartURL
        XCTAssertEqual(n("d-1234567890"), "https://d-1234567890.awsapps.com/start")
        XCTAssertEqual(n(" my-company "), "https://my-company.awsapps.com/start")
        XCTAssertEqual(n("d-1234567890.awsapps.com"), "https://d-1234567890.awsapps.com/start")
        XCTAssertEqual(n("https://d-1234567890.awsapps.com/start/#/"), "https://d-1234567890.awsapps.com/start")
        XCTAssertEqual(n("https://d-1234567890.awsapps.com/start"), "https://d-1234567890.awsapps.com/start")
        XCTAssertEqual(n("https://sso.example.com/start"), "https://sso.example.com/start")
        XCTAssertNoThrow(try AgentAWSSSOConfiguration(startURL: "d-1234567890", region: "us-east-1"))
        XCTAssertThrowsError(try AgentAWSSSOConfiguration(startURL: "http://d-1234567890.awsapps.com/start", region: "us-east-1"))
        XCTAssertTrue(AgentAWSRegion.common.allSatisfy(AgentAWSRegion.isValid))
    }


    func testStartURLMustBeAPlainHTTPSURL() {
        XCTAssertNoThrow(try AgentAWSSSOConfiguration(startURL: "https://d-1234567890.awsapps.com/start", region: "ap-northeast-1"))
        XCTAssertThrowsError(try AgentAWSSSOConfiguration(startURL: "http://d-1234567890.awsapps.com/start", region: "us-east-1"))
        XCTAssertThrowsError(try AgentAWSSSOConfiguration(startURL: "https://user:pw@example.com/start", region: "us-east-1"))
        // A pasted query or fragment is the browser's page state; it is dropped, never sent.
        XCTAssertEqual(try AgentAWSSSOConfiguration(startURL: "https://example.com/start?x=1#/", region: "us-east-1").startURL.absoluteString,
                       "https://example.com/start")
        XCTAssertThrowsError(try AgentAWSSSOConfiguration(startURL: "https://example.com/start", region: "../evil"))
    }

    private func signInScript(tokenReplies: [(Int, String)]) -> ScriptedAWSTransport {
        var script: [(String, Int, String)] = [
            ("/client/register", 200, #"{"clientId":"client-1","clientSecret":"client-secret","clientSecretExpiresAt":4102444800}"#),
            ("/device_authorization", 200, #"{"deviceCode":"device-1","userCode":"ABCD-EFGH","verificationUri":"https://device.sso.us-east-1.amazonaws.com/","verificationUriComplete":"https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH","expiresIn":600,"interval":1}"#),
        ]
        script += tokenReplies.map { ("/token", $0.0, $0.1) }
        script += [
            ("/assignment/accounts", 200, #"{"accountList":[{"accountId":"111122223333","accountName":"Sandbox"}]}"#),
            ("/assignment/roles", 200, #"{"roleList":[{"roleName":"BedrockUser"}]}"#),
            ("/federation/credentials", 200, #"{"roleCredentials":{"accessKeyId":"ASIA1","secretAccessKey":"s1","sessionToken":"t1","expiration":4102444800000}}"#),
        ]
        return ScriptedAWSTransport(script)
    }

    func testDeviceSignInKeepsOnlyTheTokenInKeychainAndRoleCredentialsInMemory() async throws {
        let transport = signInScript(tokenReplies: [
            (400, #"{"error":"authorization_pending"}"#),
            (200, #"{"accessToken":"access-1","expiresIn":28800,"refreshToken":"refresh-1"}"#),
        ])
        let store = MemoryKeyStore()
        let session = AgentAWSSSOSession(
            client: AgentAWSSSOClient(transport: transport, sleep: { _ in }), store: store
        )
        let configuration = try AgentAWSSSOConfiguration(startURL: "https://d-1234567890.awsapps.com/start", region: "us-east-1")
        let authorization = try await session.beginSignIn(configuration: configuration)
        XCTAssertEqual(authorization.userCode, "ABCD-EFGH")
        try await session.completeSignIn()

        let saved = try XCTUnwrap(store.load(provider: AgentAWSSSOSession.keychainAccount))
        XCTAssertTrue(saved.contains("refresh-1"))
        XCTAssertFalse(saved.contains("ASIA1"))

        let accounts = try await session.accounts()
        XCTAssertEqual(accounts, [AgentAWSAccount(accountID: "111122223333", accountName: "Sandbox")])
        let roles = try await session.roles(accountID: "111122223333")
        XCTAssertEqual(roles, ["BedrockUser"])
        let role = try await session.credentials(accountID: "111122223333", roleName: "BedrockUser")
        XCTAssertEqual(role.accessKeyID, "ASIA1")
        _ = try await session.credentials(accountID: "111122223333", roleName: "BedrockUser")
        let fetched = await transport.requests.filter { $0.url!.path == "/federation/credentials" }.count
        XCTAssertEqual(fetched, 1, "role credentials are reused from memory while valid")
        XCTAssertFalse((try store.load(provider: AgentAWSSSOSession.keychainAccount) ?? "").contains("ASIA1"))

        let portal = await transport.requests.first { $0.url!.path == "/assignment/accounts" }!
        XCTAssertEqual(portal.value(forHTTPHeaderField: "x-amz-sso_bearer_token"), "access-1")

        try await session.signOut()
        XCTAssertNil(try store.load(provider: AgentAWSSSOSession.keychainAccount))
        do {
            _ = try await session.accounts()
            XCTFail("expected signInRequired")
        } catch let error as AgentAWSSSOError {
            XCTAssertEqual(error, .signInRequired)
        }
    }

    func testDeniedSignInStoresNothing() async throws {
        let transport = signInScript(tokenReplies: [(400, #"{"error":"access_denied"}"#)])
        let store = MemoryKeyStore()
        let session = AgentAWSSSOSession(client: AgentAWSSSOClient(transport: transport, sleep: { _ in }), store: store)
        _ = try await session.beginSignIn(configuration: try AgentAWSSSOConfiguration(startURL: "https://d-1.awsapps.com/start", region: "us-east-1"))
        do {
            try await session.completeSignIn()
            XCTFail("expected signInDenied")
        } catch let error as AgentAWSSSOError {
            XCTAssertEqual(error, .signInDenied)
        }
        XCTAssertNil(try store.load(provider: AgentAWSSSOSession.keychainAccount))
    }

    func testAnExpiredAccessTokenIsRefreshedAndTheNewOneKept() async throws {
        let transport = signInScript(tokenReplies: [
            (200, #"{"accessToken":"access-1","expiresIn":30,"refreshToken":"refresh-1"}"#),
            (200, #"{"accessToken":"access-2","expiresIn":28800}"#),
        ])
        let store = MemoryKeyStore()
        let session = AgentAWSSSOSession(client: AgentAWSSSOClient(transport: transport, sleep: { _ in }), store: store)
        _ = try await session.beginSignIn(configuration: try AgentAWSSSOConfiguration(startURL: "https://d-1.awsapps.com/start", region: "us-east-1"))
        try await session.completeSignIn()
        _ = try await session.accounts()
        let refreshBody = await transport.bodies(matching: "/token").last!
        XCTAssertTrue(refreshBody.contains(#""grantType":"refresh_token""#))
        let saved = try XCTUnwrap(store.load(provider: AgentAWSSSOSession.keychainAccount))
        XCTAssertTrue(saved.contains("access-2"))
        XCTAssertTrue(saved.contains("refresh-1"), "the refresh token is kept when AWS does not issue a new one")
    }

    func testAVerificationURLThatIsNotHTTPSIsRefused() async throws {
        let transport = ScriptedAWSTransport([
            ("/client/register", 200, #"{"clientId":"c","clientSecret":"s","clientSecretExpiresAt":4102444800}"#),
            ("/device_authorization", 200, #"{"deviceCode":"d","userCode":"u","verificationUri":"http://evil.example/","expiresIn":600}"#),
        ])
        let session = AgentAWSSSOSession(client: AgentAWSSSOClient(transport: transport, sleep: { _ in }), store: MemoryKeyStore())
        do {
            _ = try await session.beginSignIn(configuration: try AgentAWSSSOConfiguration(startURL: "https://d-1.awsapps.com/start", region: "us-east-1"))
            XCTFail("expected invalidResponse")
        } catch let error as AgentAWSSSOError {
            XCTAssertEqual(error, .invalidResponse)
        }
    }
}
