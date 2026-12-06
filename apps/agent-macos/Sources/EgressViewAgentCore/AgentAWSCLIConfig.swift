import Foundation

/// Reads the IAM Identity Center profiles from an AWS CLI config file
/// (`~/.aws/config`), so setting up Bedrock can start from what
/// `aws configure sso` already wrote.
///
/// Only four non-secret values are taken: the portal URL, the Identity Center
/// Region, the account and the role. Everything else in the file is ignored,
/// and the CLI's token cache (`~/.aws/sso/cache`) and `~/.aws/credentials` are
/// never read: their format is the CLI's own, and they hold secrets.
public enum AgentAWSCLIConfig {
    public struct Profile: Equatable, Sendable, Identifiable {
        public let name: String
        public let startURL: String
        public let ssoRegion: String
        public let accountID: String
        public let roleName: String
        public var id: String { name }
    }

    /// The largest config file read; real ones are a few kilobytes.
    public static let maximumBytes = 262_144

    public static func profiles(in data: Data) -> [Profile] {
        guard data.count <= maximumBytes, let text = String(data: data, encoding: .utf8) else { return [] }
        return profiles(in: text)
    }

    public static func profiles(in text: String) -> [Profile] {
        var sections: [(kind: String, name: String, values: [String: String])] = []
        for rawLine in text.split(whereSeparator: \.isNewline) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") || line.hasPrefix(";") { continue }
            if line.hasPrefix("["), line.hasSuffix("]") {
                let header = line.dropFirst().dropLast().trimmingCharacters(in: .whitespaces)
                if header == "default" {
                    sections.append(("profile", "default", [:]))
                } else if let space = header.firstIndex(of: " ") {
                    let kind = String(header[..<space])
                    let name = header[header.index(after: space)...].trimmingCharacters(in: .whitespaces)
                    sections.append((kind, name, [:]))
                } else {
                    sections.append(("other", header, [:]))
                }
                continue
            }
            // Indented lines continue a nested value (s3 = ...); none matter here.
            if rawLine.first?.isWhitespace == true { continue }
            guard let equals = line.firstIndex(of: "="), !sections.isEmpty else { continue }
            let key = line[..<equals].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: equals)...].trimmingCharacters(in: .whitespaces)
            sections[sections.count - 1].values[key] = value
        }

        var sessions: [String: [String: String]] = [:]
        for section in sections where section.kind == "sso-session" {
            sessions[section.name] = section.values
        }
        var result: [Profile] = []
        for section in sections where section.kind == "profile" {
            let values = section.values
            let session = values["sso_session"].flatMap { sessions[$0] } ?? [:]
            guard
                let startURL = session["sso_start_url"] ?? values["sso_start_url"],
                let region = session["sso_region"] ?? values["sso_region"],
                let account = values["sso_account_id"],
                let role = values["sso_role_name"],
                (try? AgentAWSSSOConfiguration(startURL: startURL, region: region)) != nil,
                account.range(of: #"^[0-9]{12}$"#, options: .regularExpression) != nil,
                !role.isEmpty, role.count <= 128
            else { continue }
            result.append(Profile(name: section.name, startURL: startURL, ssoRegion: region, accountID: account, roleName: role))
        }
        return result
    }
}
