import CryptoKit
import XCTest
@testable import EgressViewAgentCore

final class AgentAWSSigV4Tests: XCTestCase {
    // AWS's published example secret; not a real credential.
    private let exampleSecret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"

    private func date(_ text: String) -> Date {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
        return formatter.date(from: text)!
    }

    func testSigningKeyMatchesTheAWSDocumentationExample() {
        let key = AgentAWSSigV4.signingKey(secret: exampleSecret, day: "20120215", region: "us-east-1", service: "iam")
        XCTAssertEqual(
            key.withUnsafeBytes { AgentAWSSigV4.hex($0) },
            "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d"
        )
    }

    func testGetVanillaFromTheAWSTestSuite() {
        var request = URLRequest(url: URL(string: "https://example.amazonaws.com/")!)
        request.httpMethod = "GET"
        AgentAWSSigV4.sign(
            &request,
            credentials: AgentAWSCredentials(accessKeyID: "AKIDEXAMPLE", secretAccessKey: exampleSecret, sessionToken: nil, expiration: nil),
            region: "us-east-1", service: "service", date: date("20150830T123600Z")
        )
        XCTAssertEqual(
            request.value(forHTTPHeaderField: "Authorization"),
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        )
        XCTAssertNil(request.value(forHTTPHeaderField: "X-Amz-Security-Token"))
    }

    /// The same request botocore (AWS CLI 2.43) signed for Converse: the
    /// model id's colon is sent as %3A and signed as %253A, the service is
    /// `bedrock`, and content-type and the session token are signed.
    func testBedrockConverseMatchesBotocore() {
        var request = URLRequest(url: URL(string: "https://bedrock-runtime.us-east-1.amazonaws.invalid/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse")!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(#"{"messages": [{"role": "user", "content": [{"text": "hi"}]}]}"#.utf8)
        AgentAWSSigV4.sign(
            &request,
            credentials: AgentAWSCredentials(accessKeyID: "AKIDEXAMPLE", secretAccessKey: exampleSecret, sessionToken: "SESSIONEXAMPLE", expiration: nil),
            region: "us-east-1", service: "bedrock", date: date("20261206T063147Z")
        )
        XCTAssertEqual(
            request.value(forHTTPHeaderField: "Authorization"),
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261206/us-east-1/bedrock/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=e47482caa8ea12444e5e80872a51d69d20a2e430ed1be691f6882253d756d838"
        )
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Amz-Security-Token"), "SESSIONEXAMPLE")
    }

    func testQueryIsSortedAndEncoded() {
        var request = URLRequest(url: URL(string: "https://bedrock.us-east-1.amazonaws.com/inference-profiles?nextToken=a%2Bb&maxResults=1000")!)
        request.httpMethod = "GET"
        let canonical = AgentAWSSigV4.canonicalRequest(request).request
        XCTAssertEqual(canonical.split(separator: "\n", omittingEmptySubsequences: false)[2], "maxResults=1000&nextToken=a%2Bb")
    }

    func testCredentialsNeverPrintTheirSecrets() {
        let credentials = AgentAWSCredentials(accessKeyID: "ASIAEXAMPLE", secretAccessKey: "secret-part", sessionToken: "token-part", expiration: nil)
        var dumped = ""
        dump(credentials, to: &dumped)
        let text = "\(credentials) \(String(reflecting: credentials)) \(dumped)"
        XCTAssertFalse(text.contains("secret-part"))
        XCTAssertFalse(text.contains("token-part"))
    }

    func testCredentialsExpireWithAMargin() {
        let now = Date()
        let soon = AgentAWSCredentials(accessKeyID: "a", secretAccessKey: "b", sessionToken: nil, expiration: now.addingTimeInterval(120))
        let later = AgentAWSCredentials(accessKeyID: "a", secretAccessKey: "b", sessionToken: nil, expiration: now.addingTimeInterval(3_600))
        XCTAssertFalse(soon.isValid(at: now))
        XCTAssertTrue(later.isValid(at: now))
    }
}
