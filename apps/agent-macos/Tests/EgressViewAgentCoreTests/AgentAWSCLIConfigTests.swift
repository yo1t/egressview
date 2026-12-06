import XCTest
@testable import EgressViewAgentCore

final class AgentAWSCLIConfigTests: XCTestCase {
    func testReadsSessionAndLegacyProfilesAndSkipsTheRest() {
        let text = """
        [default]
        region = us-east-1

        # comment
        [profile ops]
        sso_session = corp
        sso_account_id = 111122223333
        sso_role_name = OpsRead
        region = ap-northeast-1
        s3 =
          max_concurrent_requests = 5

        [sso-session corp]
        sso_start_url = https://d-1234567890.awsapps.com/start
        sso_region = ap-northeast-1
        sso_registration_scopes = sso:account:access

        [profile legacy]
        sso_start_url = https://my-company.awsapps.com/start
        sso_region = us-east-1
        sso_account_id = 444455556666
        sso_role_name = BedrockUser

        [profile keys]
        aws_access_key_id = AKIDEXAMPLE

        [profile broken]
        sso_session = missing
        sso_account_id = 111122223333
        sso_role_name = X

        [profile insecure]
        sso_start_url = http://d-1234567890.awsapps.com/start
        sso_region = us-east-1
        sso_account_id = 111122223333
        sso_role_name = X
        """
        let profiles = AgentAWSCLIConfig.profiles(in: text)
        XCTAssertEqual(profiles.map(\.name), ["ops", "legacy"])
        XCTAssertEqual(profiles[0], .init(name: "ops", startURL: "https://d-1234567890.awsapps.com/start",
                                          ssoRegion: "ap-northeast-1", accountID: "111122223333", roleName: "OpsRead"))
        XCTAssertEqual(profiles[1].roleName, "BedrockUser")
    }

    func testRefusesOversizedOrBinaryFiles() {
        XCTAssertEqual(AgentAWSCLIConfig.profiles(in: Data(count: AgentAWSCLIConfig.maximumBytes + 1)), [])
        XCTAssertEqual(AgentAWSCLIConfig.profiles(in: Data([0xff, 0xfe, 0x00])), [])
    }
}
