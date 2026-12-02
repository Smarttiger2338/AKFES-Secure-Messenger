import CryptoKit
import Foundation
import Security

private struct RegisterBody: Encodable {
    let username: String
    let password: String
    let deviceName: String
    let identityPublicKey: String
    let devicePublicKey: String
    let deviceKeySignature: String
    let inviteCode: String?

    enum CodingKeys: String, CodingKey {
        case username, password
        case deviceName = "device_name"
        case identityPublicKey = "identity_public_key"
        case devicePublicKey = "device_public_key"
        case deviceKeySignature = "device_key_signature"
        case inviteCode = "invite_code"
    }
}

private struct LoginBody: Encodable {
    let username: String
    let password: String
    let deviceID: String?
    let deviceName: String
    let identityPublicKey: String
    let devicePublicKey: String
    let deviceKeySignature: String
    let deviceChallengeID: String?
    let deviceProof: String?

    enum CodingKeys: String, CodingKey {
        case username, password
        case deviceID = "device_id"
        case deviceName = "device_name"
        case identityPublicKey = "identity_public_key"
        case devicePublicKey = "device_public_key"
        case deviceKeySignature = "device_key_signature"
        case deviceChallengeID = "device_challenge_id"
        case deviceProof = "device_proof_b64"
    }
}

private struct ChallengeBody: Encodable {
    let username: String
    let deviceID: String

    enum CodingKeys: String, CodingKey {
        case username
        case deviceID = "device_id"
    }
}

enum APIRequestError: LocalizedError {
    case transport(String)
    case http(Int, String)
    case deviceProofRequired(String)
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case let .transport(message): return message
        case let .http(_, message): return message
        case .deviceProofRequired: return "이 기기의 로그인 키를 다시 확인해 주세요."
        case .invalidResponse: return "서버 응답을 확인할 수 없습니다."
        }
    }
}

enum MessageDeliveryStatus: String, Decodable {
    case committed
    case notFound = "not_found"
}

private struct MessageDeliveryStatusResponse: Decodable {
    let status: MessageDeliveryStatus
}

struct APIClient {
    private let apiBaseURL: URL
    private let authBaseURL: URL
    private let redirectBlocker: AKFESTransportDelegate
    private let session: URLSession
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    init() throws {
        let configuredAPI = (Bundle.main.object(forInfoDictionaryKey: "AKFES_API_BASE") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let configuredAuth = (Bundle.main.object(forInfoDictionaryKey: "AKFES_AUTH_BASE") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        #if AKFES_LOCAL_PHONE
        guard let requiredAPI = configuredAPI, let localURL = URL(string: requiredAPI),
              localURL.scheme == "https", let host = localURL.host,
              LocalDevelopmentTLS.isLocalHost(host),
              LocalDevelopmentTLS.bundledAnchor() != nil else {
            throw AuthError.server("먼저 Mac에서 START_IPHONE_TEST.command를 실행한 뒤 앱을 다시 빌드하세요.")
        }
        #endif
        #if DEBUG
        let apiRaw = configuredAPI?.isEmpty == false ? configuredAPI! : "http://127.0.0.1:18001"
        let authRaw = configuredAuth?.isEmpty == false ? configuredAuth! : apiRaw
        #else
        guard let configuredAPI, !configuredAPI.isEmpty else { throw AuthError.invalidConfiguration }
        let apiRaw = configuredAPI
        let authRaw = configuredAuth?.isEmpty == false ? configuredAuth! : apiRaw
        #endif
        apiBaseURL = try Self.validatedBaseURL(apiRaw)
        authBaseURL = try Self.validatedBaseURL(authRaw)

        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 30
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        let blocker = AKFESTransportDelegate()
        redirectBlocker = blocker
        session = URLSession(configuration: configuration, delegate: blocker, delegateQueue: nil)
    }

    static func webSocketURL() throws -> URL {
        let configuredWebSocket = (Bundle.main.object(forInfoDictionaryKey: "AKFES_WS_BASE") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let configuredAPI = (Bundle.main.object(forInfoDictionaryKey: "AKFES_API_BASE") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        #if DEBUG
        return try webSocketURL(
            configuredWebSocket: configuredWebSocket,
            configuredAPI: configuredAPI,
            allowLocalFallback: true
        )
        #else
        return try webSocketURL(
            configuredWebSocket: configuredWebSocket,
            configuredAPI: configuredAPI,
            allowLocalFallback: false
        )
        #endif
    }

    static func webSocketURL(
        configuredWebSocket: String?,
        configuredAPI: String?,
        allowLocalFallback: Bool
    ) throws -> URL {
        let websocket = configuredWebSocket?.trimmingCharacters(in: .whitespacesAndNewlines)
        let api = configuredAPI?.trimmingCharacters(in: .whitespacesAndNewlines)
        let raw: String
        if let websocket, !websocket.isEmpty {
            raw = websocket
        } else if let api, !api.isEmpty {
            raw = api
        } else if allowLocalFallback {
            raw = "http://127.0.0.1:18001"
        } else {
            throw AuthError.invalidConfiguration
        }
        guard var components = URLComponents(string: raw),
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil else {
            throw AuthError.invalidConfiguration
        }
        if components.scheme == "https" { components.scheme = "wss" }
        else if components.scheme == "http" { components.scheme = "ws" }
        let local = components.host == "127.0.0.1" || components.host == "localhost"
        guard components.scheme == "wss"
                || (allowLocalFallback && local && components.scheme == "ws") else {
            throw AuthError.invalidConfiguration
        }
        components.path = "/ws"
        guard let url = components.url else { throw AuthError.invalidConfiguration }
        return url
    }

    func register(
        username: String,
        password: String,
        inviteCode: String?,
        identity: PublicDeviceIdentity
    ) async throws -> AuthResponse {
        try await request(
            path: "/api/auth/register",
            method: "POST",
            body: RegisterBody(
                username: username,
                password: password,
                deviceName: "AKFES iOS",
                identityPublicKey: identity.identityPublicKey,
                devicePublicKey: identity.devicePublicKey,
                deviceKeySignature: identity.deviceKeySignature,
                inviteCode: inviteCode
            ),
            service: .auth
        )
    }

    func challenge(username: String, deviceID: String) async throws -> DeviceChallenge {
        try await request(
            path: "/api/auth/device-challenge",
            method: "POST",
            body: ChallengeBody(username: username, deviceID: deviceID),
            service: .auth
        )
    }

    func login(
        username: String,
        password: String,
        deviceID: String?,
        challengeID: String?,
        deviceProof: String?,
        identity: PublicDeviceIdentity
    ) async throws -> AuthResponse {
        try await request(
            path: "/api/auth/login",
            method: "POST",
            body: LoginBody(
                username: username,
                password: password,
                deviceID: deviceID,
                deviceName: "AKFES iOS",
                identityPublicKey: identity.identityPublicKey,
                devicePublicKey: identity.devicePublicKey,
                deviceKeySignature: identity.deviceKeySignature,
                deviceChallengeID: challengeID,
                deviceProof: deviceProof
            ),
            service: .auth
        )
    }

    func deviceStatus(token: String) async throws -> AuthResponse {
        try await request(path: "/api/auth/device-status", token: token, service: .auth)
    }

    func accountDevices(session auth: AuthSession) async throws -> [AccountDevice] {
        struct Result: Decodable { let devices: [AccountDevice] }
        let result: Result = try await request(path: "/api/devices", token: auth.token)
        return result.devices
    }

    func revokeDevice(_ id: String, password: String, session auth: AuthSession) async throws {
        guard UUID(uuidString: id) != nil, id != auth.deviceID else { throw APIRequestError.invalidResponse }
        let _: EmptyResponse = try await request(path: "/api/auth/devices/\(id)/revoke", method: "POST",
                                                body: ["password": password], token: auth.token, service: .auth)
    }

    func logout(token: String) async throws {
        let _: EmptyResponse = try await request(path: "/api/auth/logout", method: "POST", token: token, service: .auth)
    }

    func refreshSession(token: String) async throws -> AuthResponse {
        try await request(path: "/api/auth/refresh", method: "POST", token: token, service: .auth)
    }

    func uploadPreKeys(_ prekeys: [PublicPreKey], session auth: AuthSession) async throws -> PreKeyUploadResponse {
        try await request(
            path: "/api/keys/prekeys",
            method: "POST",
            body: PreKeyUploadBody(deviceID: auth.deviceID, prekeys: prekeys),
            token: auth.token
        )
    }

    func listConversations(session auth: AuthSession) async throws -> [ConversationSummary] {
        let response: ConversationListResponse = try await request(
            path: "/api/conversations",
            token: auth.token
        )
        return response.conversations
    }

    func searchUsers(query: String, session auth: AuthSession) async throws -> [UserSummary] {
        var components = URLComponents()
        components.queryItems = [URLQueryItem(name: "q", value: query.trimmingCharacters(in: .whitespacesAndNewlines))]
        let response: UserSearchResponse = try await request(path: "/api/users/search?\(components.percentEncodedQuery ?? "")", token: auth.token)
        return response.users.filter { $0.userID != auth.userID }
    }

    func listFriends(session auth: AuthSession) async throws -> [Friendship] {
        let response: FriendshipListResponse = try await request(path: "/api/social/friends", token: auth.token)
        return response.friends
    }

    func requestFriend(userID: String, session auth: AuthSession) async throws -> Friendship {
        guard UUID(uuidString: userID) != nil else { throw APIRequestError.invalidResponse }
        return try await request(path: "/api/social/friends/requests", method: "POST",
                                 body: FriendRequestBody(userID: userID), token: auth.token)
    }

    func acceptFriend(id: String, session auth: AuthSession) async throws -> Friendship {
        guard UUID(uuidString: id) != nil else { throw APIRequestError.invalidResponse }
        return try await request(path: "/api/social/friends/\(id)/accept", method: "POST", token: auth.token)
    }

    func removeFriend(id: String, session auth: AuthSession) async throws {
        guard UUID(uuidString: id) != nil else { throw APIRequestError.invalidResponse }
        let _: EmptyResponse = try await request(path: "/api/social/friends/\(id)", method: "DELETE", token: auth.token)
    }

    func listCommunities(session auth: AuthSession) async throws -> [CommunityServer] {
        let result: CommunityList = try await request(path: "/api/social/servers", token: auth.token)
        return result.servers
    }

    func createCommunity(name: String, requestID: UUID, session auth: AuthSession) async throws -> CommunityServer {
        try await request(path: "/api/social/servers?request_id=\(requestID.uuidString.lowercased())",
                          method: "POST", body: CommunityName(name: name), token: auth.token)
    }

    func createCommunityChannel(serverID: String, name: String, requestID: UUID,
                                session auth: AuthSession) async throws -> ConversationSummary {
        guard UUID(uuidString: serverID) != nil else { throw APIRequestError.invalidResponse }
        return try await request(path: "/api/social/servers/\(serverID)/channels?request_id=\(requestID.uuidString.lowercased())",
                                 method: "POST", body: CommunityName(name: name), token: auth.token)
    }

    func inviteCommunityMember(serverID: String, userID: String, session auth: AuthSession) async throws {
        guard UUID(uuidString: serverID) != nil, UUID(uuidString: userID) != nil else { throw APIRequestError.invalidResponse }
        let _: EmptyResponse = try await request(path: "/api/social/servers/\(serverID)/members",
            method: "POST", body: FriendRequestBody(userID: userID), token: auth.token)
    }

    func setCommunityRole(serverID: String, userID: String, role: String, session auth: AuthSession) async throws {
        guard UUID(uuidString: serverID) != nil, UUID(uuidString: userID) != nil, ["admin", "member"].contains(role)
        else { throw APIRequestError.invalidResponse }
        let _: EmptyResponse = try await request(path: "/api/social/servers/\(serverID)/members/\(userID)/role",
            method: "PATCH", body: CommunityRoleChange(role: role), token: auth.token)
    }

    func removeCommunityMember(serverID: String, userID: String, session auth: AuthSession) async throws {
        guard UUID(uuidString: serverID) != nil, UUID(uuidString: userID) != nil else { throw APIRequestError.invalidResponse }
        let _: EmptyResponse = try await request(path: "/api/social/servers/\(serverID)/members/\(userID)",
            method: "DELETE", token: auth.token)
    }

    func createGroup(_ body: CreateGroupBody, requestID: UUID, session auth: AuthSession) async throws -> ConversationSummary {
        try await request(path: "/api/social/groups?request_id=\(requestID.uuidString.lowercased())",
                          method: "POST", body: body, token: auth.token)
    }

    func createDirect(userID: String, session auth: AuthSession) async throws -> ConversationSummary {
        guard UUID(uuidString: userID) != nil else { throw APIRequestError.invalidResponse }
        return try await request(path: "/api/conversations/direct", method: "POST",
            body: CreateDirectBody(peerUserID: userID), token: auth.token)
    }

    func acceptConversation(id: String, session auth: AuthSession) async throws -> ConversationSummary {
        guard UUID(uuidString: id) != nil else { throw APIRequestError.invalidResponse }
        return try await request(path: "/api/conversations/\(id)/accept", method: "POST", token: auth.token)
    }

    func rejectConversation(id: String, session auth: AuthSession) async throws {
        guard UUID(uuidString: id) != nil else { throw APIRequestError.invalidResponse }
        let _: EmptyResponse = try await request(path: "/api/conversations/\(id)/reject", method: "POST", token: auth.token)
    }

    func updateConversationSettings(id: String, settings: ConversationSettings, session auth: AuthSession) async throws -> ConversationSettings {
        guard UUID(uuidString: id) != nil else { throw APIRequestError.invalidResponse }
        return try await request(path: "/api/conversations/\(id)/settings", method: "PATCH", body: settings, token: auth.token)
    }

    func profile(session auth: AuthSession) async throws -> ProfileSettings {
        try await request(path: "/api/profile/me", token: auth.token)
    }

    func updateProfile(_ profile: ProfileSettings, session auth: AuthSession) async throws -> ProfileSettings {
        try await request(path: "/api/profile/me", method: "PATCH", body: profile, token: auth.token)
    }

    func userKeys(userID: String, session auth: AuthSession) async throws -> [DeviceKeyInfo] {
        let escaped = userID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? userID
        let response: UserKeysResponse = try await request(
            path: "/api/keys/\(escaped)",
            token: auth.token
        )
        guard response.userID == userID else { throw APIRequestError.invalidResponse }
        return response.devices
    }

    func claimPreKey(userID: String, deviceID: String, session auth: AuthSession) async throws -> DeviceKeyInfo {
        let user = userID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? userID
        let device = deviceID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceID
        return try await request(
            path: "/api/keys/\(user)/\(device)/claim",
            method: "POST",
            token: auth.token
        )
    }

    func messages(conversationID: String, before: String? = nil, session auth: AuthSession) async throws -> MessageListResponse {
        let conversation = conversationID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? conversationID
        var path = "/api/conversations/\(conversation)/messages?limit=100&include_session_starts=true"
        if let before {
            guard UUID(uuidString: before) != nil else { throw APIRequestError.invalidResponse }
            path += "&before=\(before)"
        }
        let response: MessageListResponse = try await request(
            path: path,
            token: auth.token
        )
        return response
    }

    func sendBatch(
        conversationID: String,
        envelopes: [OutgoingMessageEnvelope],
        session auth: AuthSession
    ) async throws -> [WireMessage] {
        let conversation = conversationID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? conversationID
        let response: MessageBatchResponse = try await request(
            path: "/api/conversations/\(conversation)/messages/batch",
            method: "POST",
            body: MessageBatchBody(messages: envelopes),
            token: auth.token
        )
        return response.messages
    }

    func messageDeliveryStatus(
        conversationID: String,
        logicalMessageID: String,
        session auth: AuthSession
    ) async throws -> MessageDeliveryStatus {
        guard UUID(uuidString: conversationID) != nil, UUID(uuidString: logicalMessageID) != nil else {
            throw APIRequestError.invalidResponse
        }
        let response: MessageDeliveryStatusResponse = try await request(
            path: "/api/conversations/\(conversationID)/messages/status/\(logicalMessageID)",
            token: auth.token
        )
        return response.status
    }

    func markConversationRead(conversationID: String, messageID: String, session auth: AuthSession) async throws -> ConversationReadResponse {
        guard UUID(uuidString: conversationID) != nil, UUID(uuidString: messageID) != nil else {
            throw APIRequestError.invalidResponse
        }
        let result: ConversationReadResponse = try await request(
            path: "/api/conversations/\(conversationID)/read",
            method: "POST",
            body: ["message_id": messageID],
            token: auth.token
        )
        guard result.conversationID == conversationID else { throw APIRequestError.invalidResponse }
        return result
    }

    func profilePrivacy(session auth: AuthSession) async throws -> ProfilePrivacyResponse {
        try await request(path: "/api/profile/me", token: auth.token)
    }

    func registerPushToken(_ token: String, environment: String, session auth: AuthSession) async throws {
        let response: APNSRegistrationResponse = try await request(
            path: "/api/notifications/apns",
            method: "PUT",
            body: APNSRegistrationBody(token: token, environment: environment),
            token: auth.token
        )
        guard response.status == "registered", response.deviceID == auth.deviceID else {
            throw APIRequestError.invalidResponse
        }
    }

    func unregisterPushToken(session auth: AuthSession) async throws {
        let _: EmptyResponse = try await request(
            path: "/api/notifications/apns",
            method: "DELETE",
            token: auth.token
        )
    }

    func uploadEncryptedFile(
        _ ciphertext: Data,
        conversationID: String,
        session auth: AuthSession
    ) async throws -> EncryptedFileUploadResponse {
        guard ciphertext.count <= FileCrypto.maximumPlaintextBytes + 16 else {
            throw FileCryptoError.fileTooLarge
        }
        let conversation = conversationID.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? conversationID
        let boundary = "AKFES-\(UUID().uuidString)"
        var body = Data()
        body.append(Data("--\(boundary)\r\n".utf8))
        body.append(Data("Content-Disposition: form-data; name=\"upload\"; filename=\"encrypted.akfenc\"\r\n".utf8))
        body.append(Data("Content-Type: application/octet-stream\r\n\r\n".utf8))
        body.append(ciphertext)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))

        var request = try fileRequest(path: "/api/files?conversation_id=\(conversation)", token: auth.token)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let (data, _) = try await performFileRequest(request)
        do {
            let value = try decoder.decode(EncryptedFileUploadResponse.self, from: data)
            guard UUID(uuidString: value.fileID) != nil,
                  value.sizeBytes == ciphertext.count,
                  value.sha256.lowercased() == Self.sha256Hex(ciphertext) else {
                throw APIRequestError.invalidResponse
            }
            return value
        } catch let error as APIRequestError {
            throw error
        } catch {
            throw APIRequestError.invalidResponse
        }
    }

    func downloadEncryptedFile(fileID: String, session auth: AuthSession) async throws -> Data {
        guard UUID(uuidString: fileID) != nil else { throw APIRequestError.invalidResponse }
        let escaped = fileID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? fileID
        let request = try fileRequest(path: "/api/files/\(escaped)", token: auth.token)
        let (data, response) = try await performFileRequest(request)
        guard data.count <= FileCrypto.maximumPlaintextBytes + 16 else { throw FileCryptoError.fileTooLarge }
        if let expected = response.value(forHTTPHeaderField: "X-AKFES-SHA256")?.lowercased(), !expected.isEmpty {
            guard expected == Self.sha256Hex(data) else { throw FileCryptoError.integrityFailure }
        }
        return data
    }

    func discardPendingFile(fileID: String, session auth: AuthSession) async throws {
        guard UUID(uuidString: fileID) != nil else { return }
        let escaped = fileID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? fileID
        var request = try fileRequest(path: "/api/files/\(escaped)/discard", token: auth.token)
        request.httpMethod = "POST"
        _ = try await performFileRequest(request)
    }

    private func fileRequest(path: String, token: String) throws -> URLRequest {
        guard let url = URL(string: path, relativeTo: apiBaseURL)?.absoluteURL,
              url.scheme == apiBaseURL.scheme, url.host == apiBaseURL.host, url.port == apiBaseURL.port else {
            throw APIRequestError.invalidResponse
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 60)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/octet-stream, application/json", forHTTPHeaderField: "Accept")
        return request
    }

    private func performFileRequest(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw APIRequestError.transport("파일 서버에 연결할 수 없습니다.")
        }
        guard let http = response as? HTTPURLResponse else { throw APIRequestError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            let message = (try? decoder.decode(APIErrorEnvelope.self, from: data).detail)
                ?? "파일 요청을 처리하지 못했습니다. (\(http.statusCode))"
            throw APIRequestError.http(http.statusCode, message)
        }
        return (data, http)
    }

    private static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func request<Response: Decodable>(
        path: String,
        method: String = "GET",
        token: String? = nil,
        service: APIService = .api
    ) async throws -> Response {
        try await request(path: path, method: method, body: Optional<EmptyBody>.none, token: token, service: service)
    }

    private func request<Response: Decodable, Body: Encodable>(
        path: String,
        method: String = "GET",
        body: Body?,
        token: String? = nil,
        service: APIService = .api
    ) async throws -> Response {
        let baseURL = service == .auth ? authBaseURL : apiBaseURL
        guard let url = URL(string: path, relativeTo: baseURL)?.absoluteURL,
              url.scheme == baseURL.scheme, url.host == baseURL.host, url.port == baseURL.port else {
            throw APIRequestError.invalidResponse
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpBody = try encoder.encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw APIRequestError.transport("서버에 연결할 수 없습니다. 네트워크와 서버 주소를 확인하세요.")
        }
        guard let http = response as? HTTPURLResponse else { throw APIRequestError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            if path == "/api/auth/login", http.statusCode == 409,
               let response = try? JSONDecoder().decode(DeviceProofNotice.self, from: data),
               response.detail.code == "device_proof_required", UUID(uuidString: response.detail.device_id) != nil {
                throw APIRequestError.deviceProofRequired(response.detail.device_id)
            }
            let message = (try? decoder.decode(APIErrorEnvelope.self, from: data).detail)
                ?? "요청을 처리하지 못했습니다. (\(http.statusCode))"
            throw APIRequestError.http(http.statusCode, message)
        }
        if Response.self == EmptyResponse.self {
            return EmptyResponse() as! Response
        }
        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw APIRequestError.invalidResponse
        }
    }

    private static func validatedBaseURL(_ raw: String) throws -> URL {
        guard let url = URL(string: raw), url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil else {
            throw AuthError.invalidConfiguration
        }
        let local = url.host == "127.0.0.1" || url.host == "localhost"
        guard url.scheme == "https" || (local && url.scheme == "http") else {
            throw AuthError.invalidConfiguration
        }
        return url
    }
}

private struct EmptyBody: Encodable {}
private struct EmptyResponse: Decodable {}
private struct DeviceProofNotice: Decodable {
    struct Detail: Decodable { let code: String; let device_id: String }
    let detail: Detail
}
private enum APIService { case api, auth }

final class AKFESTransportDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        #if DEBUG && AKFES_LOCAL_PHONE
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            guard let configured = Bundle.main.object(forInfoDictionaryKey: "AKFES_API_BASE") as? String,
                  let url = URL(string: configured), let expectedHost = url.host,
                  challenge.protectionSpace.port == (url.port ?? 443),
                  let trust = challenge.protectionSpace.serverTrust,
                  let anchor = LocalDevelopmentTLS.bundledAnchor(),
                  LocalDevelopmentTLS.evaluate(trust, host: challenge.protectionSpace.host,
                      expectedHost: expectedHost, anchor: anchor) else {
                completionHandler(.cancelAuthenticationChallenge, nil)
                return
            }
            completionHandler(.useCredential, URLCredential(trust: trust))
            return
        }
        #endif
        completionHandler(.performDefaultHandling, nil)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

#if DEBUG
enum LocalDevelopmentTLS {
    static func isLocalHost(_ host: String) -> Bool {
        if host == "localhost" || host.hasSuffix(".local") { return true }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        let numbers = parts.compactMap { part -> Int? in
            guard part.allSatisfy(\.isNumber), let value = Int(part), (0...255).contains(value) else { return nil }
            return value
        }
        guard numbers.count == 4 else { return false }
        return numbers[0] == 10 || numbers[0] == 127
            || (numbers[0] == 192 && numbers[1] == 168)
            || (numbers[0] == 172 && (16...31).contains(numbers[1]))
    }

    static func bundledAnchor() -> Data? {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "AKFES_LOCAL_CA_BASE64URL") as? String,
              !raw.isEmpty else { return nil }
        var base64 = raw.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let data = Data(base64Encoded: base64),
              SecCertificateCreateWithData(nil, data as CFData) != nil else { return nil }
        return data
    }

    static func evaluate(_ trust: SecTrust, host: String, expectedHost: String, anchor: Data) -> Bool {
        guard host == expectedHost, isLocalHost(host),
              let certificate = SecCertificateCreateWithData(nil, anchor as CFData),
              SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, host as CFString)) == errSecSuccess,
              SecTrustSetAnchorCertificates(trust, [certificate] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess else { return false }
        return SecTrustEvaluateWithError(trust, nil)
    }
}
#endif
