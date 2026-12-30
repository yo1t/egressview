import Foundation

public enum NotificationMuteSyncError: Error, Equatable {
    case insecureURL
    /// The Hub does not say it shares mutes.
    case hubTooOld
    case httpStatus(Int)
    case unreadable
    case transport(String)
}

/// Asks and tells the Hub about mutes (P3-216 C2-S). HTTPS only, as for the
/// "worth a look" list, except to this Mac itself.
public struct NotificationMuteClient: Sendable {
    private let hubURL: URL
    private let token: String
    private let userAgent: String
    private let transport: any GeoCacheTransport

    public init(
        hubURL: URL, token: String, userAgent: String,
        transport: any GeoCacheTransport = URLSessionGeoCacheTransport(timeout: 30)
    ) {
        self.hubURL = hubURL
        self.token = token
        self.userAgent = userAgent
        self.transport = transport
    }

    enum Reply { case answer(NotificationMuteSharing.Answer), stale(Int64) }

    private struct Capabilities: Decodable {
        let notificationMutes: Bool?
        let maxNotificationMuteChanges: Int?
    }

    private struct Stale: Decodable { let lastRequestNumber: Int64 }

    /// How many changes one request may carry.
    func maximumChanges() async throws -> Int {
        let (data, status) = try await fetch("api/agent/capabilities")
        if status == 404 { throw NotificationMuteSyncError.hubTooOld }
        guard status == 200 else { throw NotificationMuteSyncError.httpStatus(status) }
        guard let says = try? JSONDecoder().decode(Capabilities.self, from: data) else { throw NotificationMuteSyncError.unreadable }
        guard says.notificationMutes == true, let maximum = says.maxNotificationMuteChanges, maximum > 0
        else { throw NotificationMuteSyncError.hubTooOld }
        return maximum
    }

    func read() async throws -> NotificationMuteSharing.Answer {
        guard case let .answer(answer) = try await reply(to: fetch("api/agent/notification-mutes")) else {
            throw NotificationMuteSyncError.httpStatus(409)
        }
        return answer
    }

    func send(_ request: NotificationMuteSharing.Request) async throws -> Reply {
        try await reply(to: fetch("api/agent/notification-mutes", body: JSONEncoder().encode(request)))
    }

    private func reply(to response: (Data, Int)) throws -> Reply {
        let (data, status) = response
        switch status {
        case 200:
            guard let answer = try? JSONDecoder().decode(NotificationMuteSharing.Answer.self, from: data)
            else { throw NotificationMuteSyncError.unreadable }
            return .answer(answer)
        case 404: throw NotificationMuteSyncError.hubTooOld
        case 409:
            guard let stale = try? JSONDecoder().decode(Stale.self, from: data) else { throw NotificationMuteSyncError.httpStatus(status) }
            return .stale(stale.lastRequestNumber)
        default: throw NotificationMuteSyncError.httpStatus(status)
        }
    }

    private func fetch(_ path: String, body: Data? = nil) async throws -> (Data, Int) {
        let url = hubURL.appendingPathComponent(path)
        guard url.scheme == "https" || url.host == "localhost" || url.host == "127.0.0.1" else {
            throw NotificationMuteSyncError.insecureURL
        }
        var request = URLRequest(url: url)
        request.httpMethod = body == nil ? "GET" : "PUT"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: body == nil ? "Accept" : "Content-Type")
        request.httpShouldHandleCookies = false
        request.httpBody = body
        do {
            let (data, response) = try await transport.fetch(request)
            return (data, response.statusCode)
        } catch {
            throw NotificationMuteSyncError.transport(error.localizedDescription)
        }
    }
}

/// Whoever holds the mutes. Setting them saves them, before it returns.
@MainActor
public protocol NotificationMuteHolding: AnyObject {
    var mutes: NotificationMuteList { get set }
}

public enum NotificationMuteSync {
    /// Tells the Hub what is owed, one request at a time, and takes in what it
    /// answers. `asks` has the Hub read even when nothing is owed. While
    /// `mayShare` is false, only "off" is sent.
    @MainActor
    public static func run(
        _ client: NotificationMuteClient, holder: any NotificationMuteHolding, asks: Bool,
        mayShare: () -> Bool = { true }, now: () -> Date = { Date() }
    ) async throws {
        var asks = asks
        var maximum: Int?
        // A person changing things meanwhile adds rounds; what is still owed
        // after these goes with the next delivery.
        for _ in 0..<20 {
            let offOnly = holder.mutes.sharing.owesOff
            guard offOnly || (holder.mutes.sharing.isEnabled && mayShare()) else { return }
            if !offOnly, maximum == nil {
                maximum = try await client.maximumChanges()
                continue
            }
            var mutes = holder.mutes
            guard let request = mutes.nextRequest(now: now(), maximumChanges: maximum ?? 1) else {
                guard asks else { return }
                asks = false
                let answer = try await client.read()
                holder.mutes.settle(answer, to: nil, receivedAt: now())
                continue
            }
            holder.mutes = mutes
            let reply: NotificationMuteClient.Reply
            do {
                reply = try await client.send(request)
            } catch NotificationMuteSyncError.hubTooOld where !request.sharing {
                // A Hub without the feature holds nothing.
                holder.mutes.offWasTaken()
                continue
            }
            switch reply {
            case let .stale(last): holder.mutes.requestWasStale(lastTaken: last)
            case let .answer(answer):
                if request.sharing {
                    holder.mutes.settle(answer, to: request, receivedAt: now())
                    asks = false
                } else {
                    holder.mutes.offWasTaken()
                }
            }
        }
    }
}
