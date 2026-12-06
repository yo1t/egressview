import Foundation

// Sign-in to AWS through IAM Identity Center, for Amazon Bedrock.
//
// Why this and not an access key: AWS recommends short-term credentials over
// long-term IAM access keys or long-term Bedrock API keys. The person signs
// in once in their browser (device authorization), the Agent keeps only the
// Identity Center refresh token in Keychain, and every Bedrock call uses role
// credentials that expire within hours and live only in memory. Signing out
// deletes the Keychain item; revoking the session in Identity Center stops
// the Agent without touching this Mac.

public protocol AgentAWSTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionAgentAWSTransport: AgentAWSTransport {
    public static let maximumResponseBytes = 2 * 1_048_576
    private let session: URLSession

    public init(timeout: TimeInterval = 30) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = timeout
        configuration.timeoutIntervalForResource = timeout
        session = URLSession(configuration: configuration, delegate: AgentNoRedirectDelegate(), delegateQueue: nil)
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else { throw AgentAWSSSOError.invalidResponse }
        if http.expectedContentLength > Int64(Self.maximumResponseBytes) { throw AgentAWSSSOError.responseTooLarge }
        var data = Data()
        for try await byte in bytes {
            guard data.count < Self.maximumResponseBytes else { throw AgentAWSSSOError.responseTooLarge }
            data.append(byte)
        }
        return (data, http)
    }
}

public enum AgentAWSRegion {
    /// Regions offered in pickers, so nobody has to type one. Others can
    /// still be used: the pickers keep whatever value is already set.
    public static let common = [
        "us-east-1", "us-east-2", "us-west-2", "ca-central-1", "sa-east-1",
        "eu-west-1", "eu-west-2", "eu-west-3", "eu-central-1", "eu-north-1",
        "ap-northeast-1", "ap-northeast-2", "ap-northeast-3",
        "ap-southeast-1", "ap-southeast-2", "ap-south-1",
    ]

    /// us-east-1, ap-northeast-1, us-gov-west-1, eu-central-2, …
    public static func isValid(_ region: String) -> Bool {
        region.range(of: #"^[a-z]{2}(-gov|-iso[a-z]*)?-[a-z]+-[0-9]{1,2}$"#, options: .regularExpression) != nil
    }
}

public struct AgentAWSSSOConfiguration: Equatable, Sendable, Codable {
    public let startURL: URL
    public let region: String

    /// Accept what people actually paste or remember: the full URL, the
    /// URL without https:// or /start, or only the "d-xxxxxxxxxx" or alias
    /// part, which becomes https://<it>.awsapps.com/start.
    public static func normalizedStartURL(_ input: String) -> String {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return text }
        if !text.contains("://") {
            text = text.contains(".") ? "https://" + text : "https://\(text).awsapps.com/start"
        }
        // Copied from the browser it is often ".../start/#/": the fragment
        // and trailing slash are the portal's own page state.
        if var components = URLComponents(string: text) {
            components.fragment = nil
            components.query = nil
            if components.path.count > 1, components.path.hasSuffix("/") { components.path.removeLast() }
            if let host = components.host?.lowercased(), host.hasSuffix(".awsapps.com"),
               components.path.isEmpty || components.path == "/" {
                components.path = "/start"
            }
            text = components.string ?? text
        }
        return text
    }

    /// The AWS access portal URL shown in IAM Identity Center
    /// (https://d-xxxxxxxxxx.awsapps.com/start or a custom alias).
    public init(startURL: String, region: String) throws {
        let trimmed = Self.normalizedStartURL(startURL)
        guard let url = URL(string: trimmed),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              trimmed.count <= 512 else {
            throw AgentAWSSSOError.invalidStartURL
        }
        let cleanRegion = region.trimmingCharacters(in: .whitespacesAndNewlines)
        guard AgentAWSRegion.isValid(cleanRegion) else { throw AgentAWSSSOError.invalidRegion }
        self.startURL = url
        self.region = cleanRegion
    }
}

public struct AgentAWSSSORegistration: Equatable, Sendable, Codable {
    public let clientID: String
    public let clientSecret: String
    public let expiresAt: Date
}

public struct AgentAWSSSODeviceAuthorization: Equatable, Sendable {
    public let deviceCode: String
    public let userCode: String
    public let verificationURI: URL
    public let verificationURIComplete: URL?
    public let expiresAt: Date
    public let interval: TimeInterval
}

public struct AgentAWSSSOToken: Equatable, Sendable, Codable {
    public let accessToken: String
    public let expiresAt: Date
    public let refreshToken: String?
}

public struct AgentAWSAccount: Equatable, Sendable, Identifiable {
    public let accountID: String
    public let accountName: String
    public var id: String { accountID }
}

public enum AgentAWSSSOError: LocalizedError, Equatable {
    case invalidStartURL, invalidRegion, invalidResponse, responseTooLarge
    case signInRequired, signInExpired, signInDenied, signInTimedOut
    case accessDenied, http(Int, String)

    public var errorDescription: String? {
        switch self {
        case .invalidStartURL: "Enter the AWS access portal URL (https://…awsapps.com/start)"
        case .invalidRegion: "Enter a valid AWS Region such as us-east-1"
        case .invalidResponse: "AWS returned an invalid response"
        case .responseTooLarge: "AWS returned more than 2 MB"
        case .signInRequired: "Sign in to AWS again"
        case .signInExpired: "The sign-in code expired before it was approved"
        case .signInDenied: "The sign-in was denied in the browser"
        case .signInTimedOut: "The sign-in was not approved in time"
        case .accessDenied: "AWS refused access for this account and role"
        case .http(let status, let reason): reason.isEmpty
            ? "AWS sign-in failed (HTTP \(status))"
            : "AWS sign-in failed (HTTP \(status)): \(reason)"
        }
    }
}

/// The IAM Identity Center OIDC and portal calls, nothing else.
public struct AgentAWSSSOClient: Sendable {
    public static let clientName = "EgressView Agent"
    public static let scopes = ["sso:account:access"]
    private let transport: any AgentAWSTransport
    private let now: @Sendable () -> Date
    private let sleep: @Sendable (TimeInterval) async throws -> Void

    public init(
        transport: any AgentAWSTransport = URLSessionAgentAWSTransport(),
        now: @escaping @Sendable () -> Date = { Date() },
        sleep: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
    ) {
        self.transport = transport
        self.now = now
        self.sleep = sleep
    }

    public func registerClient(region: String) async throws -> AgentAWSSSORegistration {
        struct Body: Encodable { let clientName: String; let clientType: String; let scopes: [String]; let grantTypes: [String] }
        struct Reply: Decodable { let clientId: String; let clientSecret: String; let clientSecretExpiresAt: Double }
        let reply: Reply = try await post(region: region, path: "/client/register", body: Body(
            clientName: Self.clientName, clientType: "public", scopes: Self.scopes,
            grantTypes: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"]
        ))
        return AgentAWSSSORegistration(
            clientID: reply.clientId, clientSecret: reply.clientSecret,
            expiresAt: Date(timeIntervalSince1970: reply.clientSecretExpiresAt)
        )
    }

    public func startDeviceAuthorization(
        configuration: AgentAWSSSOConfiguration, registration: AgentAWSSSORegistration
    ) async throws -> AgentAWSSSODeviceAuthorization {
        struct Body: Encodable { let clientId: String; let clientSecret: String; let startUrl: String }
        struct Reply: Decodable {
            let deviceCode: String; let userCode: String; let verificationUri: String
            let verificationUriComplete: String?; let expiresIn: Double; let interval: Double?
        }
        let reply: Reply = try await post(region: configuration.region, path: "/device_authorization", body: Body(
            clientId: registration.clientID, clientSecret: registration.clientSecret,
            startUrl: configuration.startURL.absoluteString
        ))
        // Only ever hand an https URL to the browser.
        guard let verification = URL(string: reply.verificationUri), verification.scheme == "https" else {
            throw AgentAWSSSOError.invalidResponse
        }
        let complete = reply.verificationUriComplete.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil }
        return AgentAWSSSODeviceAuthorization(
            deviceCode: reply.deviceCode, userCode: reply.userCode,
            verificationURI: verification, verificationURIComplete: complete,
            expiresAt: now().addingTimeInterval(reply.expiresIn),
            interval: max(1, reply.interval ?? 5)
        )
    }

    /// Wait for the person to approve the code in their browser.
    public func waitForToken(
        region: String, registration: AgentAWSSSORegistration, authorization: AgentAWSSSODeviceAuthorization
    ) async throws -> AgentAWSSSOToken {
        var interval = authorization.interval
        while now() < authorization.expiresAt {
            try await sleep(interval)
            do {
                return try await createToken(region: region, registration: registration, grant: [
                    "grantType": "urn:ietf:params:oauth:grant-type:device_code",
                    "deviceCode": authorization.deviceCode,
                ])
            } catch let error as OIDCError {
                switch error.code {
                case "authorization_pending": continue
                case "slow_down": interval += 5
                case "expired_token": throw AgentAWSSSOError.signInExpired
                case "access_denied": throw AgentAWSSSOError.signInDenied
                default: throw AgentAWSSSOError.http(400, error.code)
                }
            }
        }
        throw AgentAWSSSOError.signInTimedOut
    }

    public func refresh(
        region: String, registration: AgentAWSSSORegistration, refreshToken: String
    ) async throws -> AgentAWSSSOToken {
        do {
            return try await createToken(region: region, registration: registration, grant: [
                "grantType": "refresh_token", "refreshToken": refreshToken,
            ])
        } catch let error as OIDCError {
            // invalid_grant: revoked, expired or reused refresh token.
            _ = error
            throw AgentAWSSSOError.signInRequired
        }
    }

    public func listAccounts(region: String, accessToken: String) async throws -> [AgentAWSAccount] {
        struct Reply: Decodable {
            struct Account: Decodable { let accountId: String; let accountName: String? }
            let accountList: [Account]?; let nextToken: String?
        }
        var accounts: [AgentAWSAccount] = []
        var next: String?
        for _ in 0..<10 {
            var query = [URLQueryItem(name: "max_result", value: "100")]
            if let next { query.append(URLQueryItem(name: "next_token", value: next)) }
            let reply: Reply = try await portal(region: region, path: "/assignment/accounts", query: query, accessToken: accessToken)
            accounts += (reply.accountList ?? []).map {
                AgentAWSAccount(accountID: $0.accountId, accountName: $0.accountName ?? $0.accountId)
            }
            guard let token = reply.nextToken, !token.isEmpty, token != next else { break }
            next = token
        }
        return accounts.sorted { $0.accountName.localizedCaseInsensitiveCompare($1.accountName) == .orderedAscending }
    }

    public func listRoles(region: String, accessToken: String, accountID: String) async throws -> [String] {
        struct Reply: Decodable {
            struct Role: Decodable { let roleName: String }
            let roleList: [Role]?; let nextToken: String?
        }
        var roles: [String] = []
        var next: String?
        for _ in 0..<10 {
            var query = [URLQueryItem(name: "account_id", value: accountID), URLQueryItem(name: "max_result", value: "100")]
            if let next { query.append(URLQueryItem(name: "next_token", value: next)) }
            let reply: Reply = try await portal(region: region, path: "/assignment/roles", query: query, accessToken: accessToken)
            roles += (reply.roleList ?? []).map(\.roleName)
            guard let token = reply.nextToken, !token.isEmpty, token != next else { break }
            next = token
        }
        return roles.sorted()
    }

    public func roleCredentials(
        region: String, accessToken: String, accountID: String, roleName: String
    ) async throws -> AgentAWSCredentials {
        struct Reply: Decodable {
            struct Credentials: Decodable {
                let accessKeyId: String; let secretAccessKey: String
                let sessionToken: String?; let expiration: Double
            }
            let roleCredentials: Credentials
        }
        let reply: Reply = try await portal(region: region, path: "/federation/credentials", query: [
            URLQueryItem(name: "role_name", value: roleName), URLQueryItem(name: "account_id", value: accountID),
        ], accessToken: accessToken)
        let value = reply.roleCredentials
        return AgentAWSCredentials(
            accessKeyID: value.accessKeyId, secretAccessKey: value.secretAccessKey,
            sessionToken: value.sessionToken,
            // GetRoleCredentials reports milliseconds since the epoch.
            expiration: Date(timeIntervalSince1970: value.expiration / 1000)
        )
    }

    // MARK: - HTTP

    struct OIDCError: Error { let code: String }
    struct OIDCErrorReply: Decodable { let error: String? }

    private func createToken(
        region: String, registration: AgentAWSSSORegistration, grant: [String: String]
    ) async throws -> AgentAWSSSOToken {
        struct Reply: Decodable { let accessToken: String; let expiresIn: Double; let refreshToken: String? }
        var body = grant
        body["clientId"] = registration.clientID
        body["clientSecret"] = registration.clientSecret
        let reply: Reply = try await post(region: region, path: "/token", body: body)
        return AgentAWSSSOToken(
            accessToken: reply.accessToken, expiresAt: now().addingTimeInterval(reply.expiresIn),
            refreshToken: reply.refreshToken
        )
    }

    private func post<Body: Encodable, Reply: Decodable>(region: String, path: String, body: Body) async throws -> Reply {
        guard AgentAWSRegion.isValid(region), let url = URL(string: "https://oidc.\(region).amazonaws.com\(path)") else {
            throw AgentAWSSSOError.invalidRegion
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await transport.send(request)
        if (200..<300).contains(response.statusCode) {
            do { return try JSONDecoder().decode(Reply.self, from: data) } catch { throw AgentAWSSSOError.invalidResponse }
        }
        if let code = (try? JSONDecoder().decode(OIDCErrorReply.self, from: data))?.error, response.statusCode == 400 || response.statusCode == 401 {
            throw OIDCError(code: code)
        }
        throw AgentAWSSSOError.http(response.statusCode, "")
    }

    private func portal<Reply: Decodable>(
        region: String, path: String, query: [URLQueryItem], accessToken: String
    ) async throws -> Reply {
        guard AgentAWSRegion.isValid(region) else { throw AgentAWSSSOError.invalidRegion }
        var components = URLComponents()
        components.scheme = "https"
        components.host = "portal.sso.\(region).amazonaws.com"
        components.path = path
        components.queryItems = query
        guard let url = components.url else { throw AgentAWSSSOError.invalidResponse }
        var request = URLRequest(url: url)
        request.setValue(accessToken, forHTTPHeaderField: "x-amz-sso_bearer_token")
        let (data, response) = try await transport.send(request)
        switch response.statusCode {
        case 200..<300:
            do { return try JSONDecoder().decode(Reply.self, from: data) } catch { throw AgentAWSSSOError.invalidResponse }
        case 401: throw AgentAWSSSOError.signInRequired
        case 403: throw AgentAWSSSOError.accessDenied
        default: throw AgentAWSSSOError.http(response.statusCode, "")
        }
    }
}

/// What is kept in Keychain for one sign-in: the client registration and the
/// Identity Center token. No AWS access key, no role credentials.
public struct AgentAWSSSOStoredSession: Equatable, Sendable, Codable {
    public let configuration: AgentAWSSSOConfiguration
    public let registration: AgentAWSSSORegistration
    public let token: AgentAWSSSOToken
}

/// One Identity Center sign-in and the role credentials derived from it.
public actor AgentAWSSSOSession {
    public static let keychainAccount = "aws-sso"
    private let client: AgentAWSSSOClient
    private let store: any AgentAPIKeyStoring
    private let now: @Sendable () -> Date
    private var stored: AgentAWSSSOStoredSession?
    private var loaded = false
    private var pending: (AgentAWSSSOConfiguration, AgentAWSSSORegistration, AgentAWSSSODeviceAuthorization)?
    private var cachedCredentials: [String: AgentAWSCredentials] = [:]

    public init(
        client: AgentAWSSSOClient = AgentAWSSSOClient(),
        store: any AgentAPIKeyStoring = KeychainAgentAPIKeyStore.awsSignIn,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.client = client
        self.store = store
        self.now = now
    }

    /// The configuration of the stored sign-in, if there is one.
    public func signedInConfiguration() throws -> AgentAWSSSOConfiguration? {
        try load()?.configuration
    }

    /// Step 1: show this code and open the URL in the browser.
    public func beginSignIn(configuration: AgentAWSSSOConfiguration) async throws -> AgentAWSSSODeviceAuthorization {
        let reusable = try load().flatMap { session -> AgentAWSSSORegistration? in
            session.configuration.region == configuration.region
                && session.registration.expiresAt.timeIntervalSince(now()) > 3_600 ? session.registration : nil
        }
        let registration: AgentAWSSSORegistration
        if let reusable {
            registration = reusable
        } else {
            registration = try await client.registerClient(region: configuration.region)
        }
        let authorization = try await client.startDeviceAuthorization(configuration: configuration, registration: registration)
        pending = (configuration, registration, authorization)
        return authorization
    }

    /// Step 2: wait for the approval, then keep the token in Keychain.
    public func completeSignIn() async throws {
        guard let (configuration, registration, authorization) = pending else { throw AgentAWSSSOError.signInRequired }
        defer { pending = nil }
        let token = try await client.waitForToken(region: configuration.region, registration: registration, authorization: authorization)
        let session = AgentAWSSSOStoredSession(configuration: configuration, registration: registration, token: token)
        try save(session)
        cachedCredentials = [:]
    }

    public func cancelSignIn() { pending = nil }

    public func accounts() async throws -> [AgentAWSAccount] {
        let (session, token) = try await validToken()
        return try await client.listAccounts(region: session.configuration.region, accessToken: token)
    }

    public func roles(accountID: String) async throws -> [String] {
        let (session, token) = try await validToken()
        return try await client.listRoles(region: session.configuration.region, accessToken: token, accountID: accountID)
    }

    /// Role credentials for Bedrock, from memory while they last.
    public func credentials(accountID: String, roleName: String) async throws -> AgentAWSCredentials {
        let key = "\(accountID)/\(roleName)"
        if let cached = cachedCredentials[key], cached.isValid(at: now()) { return cached }
        let (session, token) = try await validToken()
        let credentials = try await client.roleCredentials(
            region: session.configuration.region, accessToken: token, accountID: accountID, roleName: roleName
        )
        cachedCredentials[key] = credentials
        return credentials
    }

    /// Forget the role credentials, e.g. after AWS rejected them.
    public func dropCachedCredentials() { cachedCredentials = [:] }

    /// Delete the Keychain item and everything in memory.
    public func signOut() throws {
        pending = nil
        cachedCredentials = [:]
        stored = nil
        loaded = true
        try store.delete(provider: Self.keychainAccount)
    }

    private func validToken() async throws -> (AgentAWSSSOStoredSession, String) {
        guard let session = try load() else { throw AgentAWSSSOError.signInRequired }
        if session.token.expiresAt.timeIntervalSince(now()) > 60 { return (session, session.token.accessToken) }
        guard let refreshToken = session.token.refreshToken,
              session.registration.expiresAt > now() else { throw AgentAWSSSOError.signInRequired }
        let token = try await client.refresh(
            region: session.configuration.region, registration: session.registration, refreshToken: refreshToken
        )
        // A new refresh token may be issued; keep the old one if not.
        let kept = AgentAWSSSOToken(
            accessToken: token.accessToken, expiresAt: token.expiresAt,
            refreshToken: token.refreshToken ?? refreshToken
        )
        let updated = AgentAWSSSOStoredSession(configuration: session.configuration, registration: session.registration, token: kept)
        try save(updated)
        return (updated, kept.accessToken)
    }

    private func load() throws -> AgentAWSSSOStoredSession? {
        if loaded { return stored }
        loaded = true
        guard let text = try store.load(provider: Self.keychainAccount) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        stored = try? decoder.decode(AgentAWSSSOStoredSession.self, from: Data(text.utf8))
        return stored
    }

    private func save(_ session: AgentAWSSSOStoredSession) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let text = String(decoding: try encoder.encode(session), as: UTF8.self)
        try store.save(text, provider: Self.keychainAccount)
        stored = session
        loaded = true
    }
}
