import Foundation

struct AuthSession: Codable, Equatable {
    let userID: String
    let username: String
    let deviceID: String
    private let storedToken: String
    var token: String { SessionCredentials.shared.resolve(storedToken) }
    let requiresApproval: Bool
    let bootstrapRequired: Bool
    let arduinoSetupRequired: Bool
    let arduinoDeviceApproval: Bool?
    let approvalCode: String?

    init(userID: String, username: String, deviceID: String, token: String, requiresApproval: Bool,
         bootstrapRequired: Bool, arduinoSetupRequired: Bool, approvalCode: String?, arduinoDeviceApproval: Bool? = nil) {
        self.userID = userID; self.username = username; self.deviceID = deviceID
        self.storedToken = token; self.requiresApproval = requiresApproval
        self.bootstrapRequired = bootstrapRequired; self.arduinoSetupRequired = arduinoSetupRequired
        self.arduinoDeviceApproval = arduinoDeviceApproval
        self.approvalCode = approvalCode
    }

    enum CodingKeys: String, CodingKey {
        case userID, username, deviceID, requiresApproval, bootstrapRequired, arduinoSetupRequired, approvalCode, arduinoDeviceApproval
        case storedToken = "token"
    }

    static func expiration(of token: String) -> Date? {
        let parts = token.split(separator: ".")
        guard parts.count == 3 else { return nil }
        var payload = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
        guard let data = Data(base64Encoded: payload),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let expiry = json["exp"] as? Double else { return nil }
        return Date(timeIntervalSince1970: expiry)
    }
}

// Existing message/security stores keep their session snapshot. Resolve its
// credential to the renewed token without rebuilding navigation or losing drafts.
final class SessionCredentials: @unchecked Sendable {
    static let shared = SessionCredentials()
    private let lock = NSLock()
    private var aliases: Set<String> = []
    private var current: String?

    func begin(_ token: String) {
        lock.lock(); defer { lock.unlock() }
        aliases = [token]; current = token
    }

    func renew(from old: String, to new: String) {
        lock.lock(); defer { lock.unlock() }
        guard aliases.contains(old) else { return }
        aliases.insert(new); current = new
    }

    func resolve(_ token: String) -> String {
        lock.lock(); defer { lock.unlock() }
        return aliases.contains(token) ? (current ?? token) : token
    }

    func clear() {
        lock.lock(); defer { lock.unlock() }
        aliases.removeAll(); current = nil
    }
}

struct AuthResponse: Decodable {
    let userID: String
    let username: String
    let deviceID: String
    let sessionToken: String
    let isNewDevice: Bool
    let requiresApproval: Bool
    let keyChanged: Bool
    let bootstrapRequired: Bool
    let registrationResumed: Bool
    let arduinoSetupRequired: Bool
    let arduinoDeviceApproval: Bool?
    let approvalCode: String?

    enum CodingKeys: String, CodingKey {
        case username
        case userID = "user_id"
        case deviceID = "device_id"
        case sessionToken = "session_token"
        case isNewDevice = "is_new_device"
        case requiresApproval = "requires_approval"
        case keyChanged = "key_changed"
        case bootstrapRequired = "bootstrap_required"
        case registrationResumed = "registration_resumed"
        case arduinoSetupRequired = "arduino_setup_required"
        case arduinoDeviceApproval = "arduino_device_approval"
        case approvalCode = "approval_code"
    }

    func session() -> AuthSession {
        AuthSession(
            userID: userID,
            username: username,
            deviceID: deviceID,
            token: sessionToken,
            requiresApproval: requiresApproval,
            bootstrapRequired: bootstrapRequired,
            arduinoSetupRequired: arduinoSetupRequired,
            approvalCode: approvalCode,
            arduinoDeviceApproval: arduinoDeviceApproval
        )
    }
}

struct DeviceChallenge: Decodable {
    let challengeID: String
    let nonce: String

    enum CodingKeys: String, CodingKey {
        case challengeID = "challenge_id"
        case nonce
    }
}

struct APIErrorEnvelope: Decodable {
    let detail: String?
}

struct AccountDevice: Decodable, Identifiable {
    let id: String
    let name: String?
    let status: String
    let isCurrent: Bool

    enum CodingKeys: String, CodingKey {
        case id = "device_id", name = "device_name", status, isCurrent = "is_current"
    }
}

enum AuthMode: String, CaseIterable, Identifiable {
    case login = "로그인"
    case register = "가입"

    var id: Self { self }
}

enum AuthError: LocalizedError {
    case invalidConfiguration
    case invalidUsername
    case invalidPassword
    case server(String)
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case .invalidConfiguration:
            return "서버 주소가 설정되지 않았습니다."
        case .invalidUsername:
            return "아이디는 영문, 숫자, 점, 밑줄, 하이픈만 사용해 3~64자로 입력하세요."
        case .invalidPassword:
            return "비밀번호는 10자 이상이어야 합니다."
        case let .server(message):
            return message
        case .invalidResponse:
            return "서버 응답을 확인할 수 없습니다."
        }
    }
}
