import CryptoKit
import Foundation

/// Temporary AWS credentials for one IAM Identity Center role session.
///
/// Held in memory only. They come from `GetRoleCredentials`, expire within
/// hours, and are fetched again from the sign-in when they do, so they are
/// never written to disk or Keychain.
public struct AgentAWSCredentials: Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public let accessKeyID: String
    public let secretAccessKey: String
    public let sessionToken: String?
    public let expiration: Date?

    public init(accessKeyID: String, secretAccessKey: String, sessionToken: String?, expiration: Date?) {
        self.accessKeyID = accessKeyID
        self.secretAccessKey = secretAccessKey
        self.sessionToken = sessionToken
        self.expiration = expiration
    }

    /// True while the credentials have at least `margin` left.
    public func isValid(at now: Date, margin: TimeInterval = 300) -> Bool {
        guard let expiration else { return true }
        return expiration.timeIntervalSince(now) > margin
    }

    // Never print the secret or the session token, even in a debugger or log.
    public var description: String { "AgentAWSCredentials(accessKeyID: \(accessKeyID.prefix(4))…, redacted)" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
}

/// AWS Signature Version 4 for the requests this app makes (Bedrock).
///
/// Checked against AWS's published test vectors and against botocore's
/// canonical requests for Bedrock (see AgentAWSSigV4Tests).
public enum AgentAWSSigV4 {
    static let algorithm = "AWS4-HMAC-SHA256"

    /// RFC 3986 encoding as SigV4 defines it: only A-Z a-z 0-9 - _ . ~ stay.
    public static func uriEncode(_ value: String, encodeSlash: Bool = true) -> String {
        var allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
        if !encodeSlash { allowed.insert("/") }
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    /// Sign `request` in place. Sets X-Amz-Date, X-Amz-Security-Token (when
    /// the credentials have one) and Authorization.
    public static func sign(
        _ request: inout URLRequest,
        credentials: AgentAWSCredentials,
        region: String,
        service: String,
        date: Date = Date()
    ) {
        let (amzDate, day) = timestamps(date)
        request.setValue(amzDate, forHTTPHeaderField: "X-Amz-Date")
        if let token = credentials.sessionToken {
            request.setValue(token, forHTTPHeaderField: "X-Amz-Security-Token")
        } else {
            request.setValue(nil, forHTTPHeaderField: "X-Amz-Security-Token")
        }
        let canonical = canonicalRequest(request)
        let scope = "\(day)/\(region)/\(service)/aws4_request"
        let stringToSign = [algorithm, amzDate, scope, hex(SHA256.hash(data: Data(canonical.request.utf8)))]
            .joined(separator: "\n")
        let key = signingKey(secret: credentials.secretAccessKey, day: day, region: region, service: service)
        let signature = hex(HMAC<SHA256>.authenticationCode(for: Data(stringToSign.utf8), using: key))
        request.setValue(
            "\(algorithm) Credential=\(credentials.accessKeyID)/\(scope), SignedHeaders=\(canonical.signedHeaders), Signature=\(signature)",
            forHTTPHeaderField: "Authorization"
        )
    }

    static func signingKey(secret: String, day: String, region: String, service: String) -> SymmetricKey {
        var key = SymmetricKey(data: Data("AWS4\(secret)".utf8))
        for part in [day, region, service, "aws4_request"] {
            key = SymmetricKey(data: Data(HMAC<SHA256>.authenticationCode(for: Data(part.utf8), using: key)))
        }
        return key
    }

    static func canonicalRequest(_ request: URLRequest) -> (request: String, signedHeaders: String) {
        let url = request.url!
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        // The path is already percent-encoded once in the URL. SigV4 for
        // every service except S3 encodes each segment again, so a model id
        // such as `…-v1:0` (sent as `%3A`) is signed as `%253A`.
        let path = components?.percentEncodedPath ?? ""
        let canonicalPath = path.isEmpty ? "/" : path
            .split(separator: "/", omittingEmptySubsequences: false)
            .map { uriEncode(String($0)) }
            .joined(separator: "/")
        let pairs: [(name: String, value: String)] = (components?.queryItems ?? []).map { item in
            (uriEncode(item.name), uriEncode(item.value ?? ""))
        }
        let sortedPairs = pairs.sorted { left, right in
            left.name == right.name ? left.value < right.value : left.name < right.name
        }
        let query = sortedPairs.map { pair in pair.name + "=" + pair.value }.joined(separator: "&")

        var headers: [String: String] = [:]
        var host = url.host ?? ""
        if let port = url.port, !(url.scheme == "https" && port == 443) && !(url.scheme == "http" && port == 80) {
            host += ":\(port)"
        }
        headers["host"] = host
        for (name, value) in request.allHTTPHeaderFields ?? [:] {
            let lower = name.lowercased()
            guard lower == "content-type" || lower.hasPrefix("x-amz-") else { continue }
            headers[lower] = value.trimmingCharacters(in: .whitespaces)
                .split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
        }
        let names = headers.keys.sorted()
        let canonicalHeaders = names.map { "\($0):\(headers[$0]!)\n" }.joined()
        let signedHeaders = names.joined(separator: ";")
        let payload = hex(SHA256.hash(data: request.httpBody ?? Data()))
        let text = [
            request.httpMethod ?? "GET",
            canonicalPath,
            query,
            canonicalHeaders,
            signedHeaders,
            payload,
        ].joined(separator: "\n")
        return (text, signedHeaders)
    }

    static func timestamps(_ date: Date) -> (amzDate: String, day: String) {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
        let amzDate = formatter.string(from: date)
        return (amzDate, String(amzDate.prefix(8)))
    }

    static func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
        digest.map { String(format: "%02x", $0) }.joined()
    }
}
