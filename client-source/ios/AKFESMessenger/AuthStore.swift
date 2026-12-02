import Combine
import Foundation

@MainActor
final class AuthStore: ObservableObject {
    @Published private(set) var session: AuthSession?
    @Published private(set) var isRestoring = true
    @Published private(set) var isBusy = false
    @Published var message: String?
    @Published private(set) var canForgetDevice = false
    @Published private(set) var canRetryRestore = false

    private let keychain = KeychainStore()
    private let identityStore = DeviceIdentityStore()
    private let currentSessionAccount = "auth.session.current"
    private var renewalTask: Task<Void, Never>?
    private var sessionGeneration = UUID()
    private var isRenewing = false

    init() {
        Task { await restoreSession() }
    }

    func submit(mode: AuthMode, username: String, password: String, inviteCode: String) async {
        guard !isBusy, !isRestoring else { return }
        isBusy = true
        message = nil
        canForgetDevice = false
        canRetryRestore = false
        defer { isBusy = false }

        do {
            let normalized = try validate(username: username, password: password)
            let client = try APIClient()
            let identity = try identityStore.publicIdentity(username: normalized)
            let response: AuthResponse
            switch mode {
            case .register:
                let invite = inviteCode.trimmingCharacters(in: .whitespacesAndNewlines)
                response = try await client.register(
                    username: normalized,
                    password: password,
                    inviteCode: invite.isEmpty ? nil : invite,
                    identity: identity
                )
            case .login:
                let deviceID = try storedDeviceID(username: normalized)
                var challengeID: String?
                var proof: String?
                if let deviceID {
                    let challenge = try await client.challenge(username: normalized, deviceID: deviceID)
                    challengeID = challenge.challengeID
                    proof = try identityStore.signDeviceProof(
                        challengeID: challenge.challengeID,
                        username: normalized,
                        deviceID: deviceID,
                        nonce: challenge.nonce
                    )
                }
                response = try await client.login(
                    username: normalized,
                    password: password,
                    deviceID: deviceID,
                    challengeID: challengeID,
                    deviceProof: proof,
                    identity: identity
                )
            }
            try persist(response.session())
            try keychain.write(Data(response.deviceID.utf8), account: bindingAccount(response.username))
            SessionCredentials.shared.begin(response.sessionToken)
            sessionGeneration = UUID()
            session = response.session()
            startRenewal()
            message = response.requiresApproval
                ? "이 기기는 기존 승인 장치의 확인을 기다리고 있습니다."
                : "안전하게 로그인했습니다."
        } catch {
            let text = friendlyMessage(error)
            message = text
            canForgetDevice = text.localizedCaseInsensitiveContains("폐기")
                || text.localizedCaseInsensitiveContains("revoked")
        }
    }

    func refreshApproval() async {
        guard let session, !isBusy else { return }
        isBusy = true
        let generation = sessionGeneration
        let token = session.token
        defer { if generation == sessionGeneration { isBusy = false } }
        do {
            let response = try await APIClient().deviceStatus(token: token)
            guard generation == sessionGeneration else { return }
            guard response.userID == session.userID, response.deviceID == session.deviceID else {
                throw APIRequestError.invalidResponse
            }
            let refreshed = response.session()
            try persist(refreshed)
            SessionCredentials.shared.renew(from: token, to: response.sessionToken)
            self.session = refreshed
            startRenewal()
            message = refreshed.requiresApproval ? "아직 장치 승인을 기다리고 있습니다." : "장치 승인이 완료되었습니다."
        } catch {
            guard generation == sessionGeneration else { return }
            if let apiError = error as? APIRequestError,
               case let .http(status, _) = apiError, status == 401 {
                isBusy = false
                clearLocalSession()
            }
            message = friendlyMessage(error)
        }
    }

    func logout() async {
        guard let session else { return }
        let token = session.token
        isBusy = true
        clearLocalSession()
        message = "로그아웃했습니다."
        defer { isBusy = false }
        try? await APIClient().logout(token: token)
    }

    func forgetCurrentDeviceBinding(username: String) {
        let normalized = username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        try? keychain.delete(bindingAccount(normalized))
        canForgetDevice = false
        message = "이 기기의 이전 장치 연결을 지웠습니다. 다시 로그인하면 새 장치 승인이 시작됩니다."
    }

    func retrySessionRestore() async {
        guard canRetryRestore, !isBusy, !isRestoring, session == nil else { return }
        isRestoring = true
        message = nil
        await restoreSession()
    }

    private func restoreSession() async {
        defer { isRestoring = false }
        canRetryRestore = false
        do {
            guard let data = try keychain.read(currentSessionAccount) else { return }
            let cached = try JSONDecoder().decode(AuthSession.self, from: data)
            let response = try await APIClient().deviceStatus(token: cached.token)
            guard response.userID == cached.userID, response.deviceID == cached.deviceID else {
                throw APIRequestError.invalidResponse
            }
            let restored = response.session()
            try persist(restored)
            session = restored
            SessionCredentials.shared.begin(restored.token)
            sessionGeneration = UUID()
            startRenewal()
            await refreshSessionIfNeeded()
        } catch APIRequestError.http(401, _) {
            clearLocalSession()
        } catch {
            if case APIRequestError.transport = error { canRetryRestore = true }
            message = friendlyMessage(error)
        }
    }

    private func validate(username: String, password: String) throws -> String {
        let normalized = username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let pattern = "^[a-z0-9_.-]{3,64}$"
        guard normalized.range(of: pattern, options: .regularExpression) != nil else {
            throw AuthError.invalidUsername
        }
        guard password.count >= 10, password.utf8.count <= 256 else {
            throw AuthError.invalidPassword
        }
        return normalized
    }

    private func persist(_ session: AuthSession) throws {
        try keychain.write(try JSONEncoder().encode(session), account: currentSessionAccount)
    }

    private func storedDeviceID(username: String) throws -> String? {
        guard let data = try keychain.read(bindingAccount(username)) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func bindingAccount(_ username: String) -> String {
        "device.binding.\(username.lowercased())"
    }

    private func clearLocalSession() {
        canRetryRestore = false
        sessionGeneration = UUID()
        renewalTask?.cancel()
        renewalTask = nil
        SessionCredentials.shared.clear()
        try? keychain.delete(currentSessionAccount)
        session = nil
    }

    private func startRenewal() {
        renewalTask?.cancel()
        renewalTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(30)) } catch { break }
                guard !Task.isCancelled else { break }
                await self?.refreshSessionIfNeeded()
            }
        }
    }

    func refreshSessionIfNeeded(now: Date = Date()) async {
        guard let active = session, !active.requiresApproval, !isRenewing else { return }
        let token = active.token
        guard AuthSession.expiration(of: token).map({ $0.timeIntervalSince(now) <= 300 }) ?? true else { return }
        let generation = sessionGeneration
        isRenewing = true
        defer { isRenewing = false }
        do {
            let response = try await APIClient().refreshSession(token: token)
            guard generation == sessionGeneration else { return }
            guard response.userID == active.userID, response.deviceID == active.deviceID,
                  !response.requiresApproval else { throw APIRequestError.invalidResponse }
            let renewed = response.session()
            try persist(renewed)
            SessionCredentials.shared.renew(from: token, to: response.sessionToken)
            session = renewed
        } catch {
            guard generation == sessionGeneration else { return }
            if case APIRequestError.http(401, _) = error {
                clearLocalSession()
                message = "세션이 만료되었거나 폐기되었습니다. 다시 로그인하세요."
            } else {
                message = "로그인 연결을 갱신하지 못했습니다. 잠시 후 다시 시도합니다."
            }
        }
    }

    private func friendlyMessage(_ error: Error) -> String {
        let raw = error.localizedDescription
        switch raw {
        case "Invalid credentials": return "아이디 또는 비밀번호가 올바르지 않습니다."
        case "Registration is not available": return "현재 이 계정으로 가입할 수 없습니다. 초대 코드와 아이디를 확인하세요."
        case "Device revoked": return "이전 장치는 폐기되었습니다. 장치 연결을 지운 뒤 다시 등록하세요."
        case "Device proof required", "Invalid device proof": return "이 기기의 장치 소유 증명을 확인하지 못했습니다."
        case "Account suspended": return "이 계정은 현재 사용할 수 없습니다."
        default: return raw
        }
    }
}
