import Combine
import Foundation

enum RealtimeConnectionState: String {
    case offline
    case connecting
    case online
    case unavailable
    case revoked
}

struct RealtimeEvent: Decodable, Equatable {
    let type: String
    var senderDeviceID: String? = nil
    var serverID: String? = nil
    var removed: Bool? = nil
    let conversationID: String?
    let deviceID: String?
    let userID: String?
    let readerUserID: String?
    let readAt: String?
    let readLogicalMessageID: String?
    let expiresInMilliseconds: Int?

    enum CodingKeys: String, CodingKey {
        case type
        case senderDeviceID = "sender_device_id"
        case serverID = "server_id", removed
        case conversationID = "conversation_id"
        case deviceID = "device_id"
        case userID = "user_id"
        case readerUserID = "reader_user_id"
        case readAt = "read_at"
        case readLogicalMessageID = "read_logical_message_id"
        case expiresInMilliseconds = "expires_in_ms"
    }
}

@MainActor
final class RealtimeStore: ObservableObject {
    @Published private(set) var state: RealtimeConnectionState = .offline
    @Published private(set) var lastEvent: RealtimeEvent?
    @Published private(set) var eventSequence = 0
    @Published private(set) var connectionSequence = 0
    @Published private(set) var errorMessage: String?
    @Published private(set) var lastCallSignal: CallSignal?
    @Published private(set) var callSequence = 0
    let events = PassthroughSubject<RealtimeEvent, Never>()
    var onCallSignal: ((CallSignal) -> Void)?

    private let auth: AuthSession
    private var runTask: Task<Void, Never>?
    private var runGeneration = UUID()
    private var socket: URLSessionWebSocketTask?
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    init(session: AuthSession) {
        auth = session
    }

    deinit {
        runTask?.cancel()
        socket?.cancel(with: .goingAway, reason: nil)
    }

    func start() {
        guard runTask == nil else { return }
        let generation = UUID()
        runGeneration = generation
        runTask = Task { [weak self] in await self?.runLoop(generation: generation) }
    }

    func stop() {
        runGeneration = UUID()
        runTask?.cancel()
        runTask = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        state = .offline
    }

    func setTyping(conversationID: String, isTyping: Bool) {
        guard state == .online,
              UUID(uuidString: conversationID) != nil,
              let task = socket else { return }
        let type = isTyping ? "typing_start" : "typing_stop"
        Task { [weak self] in
            try? await self?.sendJSON(
                ["type": type, "conversation_id": conversationID],
                task: task
            )
        }
    }

    func sendCall(_ signal: CallSignal) async throws {
        guard state == .online, let socket else { throw CallError.message("실시간 서버 연결이 필요합니다.") }
        var signed = signal
        signed.signature = try DeviceIdentityStore().signCall(username: auth.username, signal: signal, deviceID: auth.deviceID)
        let data = try encoder.encode(signed)
        try await socket.send(.string(String(decoding: data, as: UTF8.self)))
    }

    private func runLoop(generation: UUID) async {
        defer { if generation == runGeneration { runTask = nil } }
        var attempt = 0
        while !Task.isCancelled && generation == runGeneration {
            let connectedToken = auth.token
            let previousConnection = connectionSequence
            do {
                try await connectOnce(generation: generation, token: connectedToken)
                attempt = 0
            } catch RealtimeError.sessionRevoked {
                guard !Task.isCancelled, generation == runGeneration else { break }
                if auth.token != connectedToken {
                    // A stale socket may reject its old token after renewal.
                    attempt = 0
                    continue
                }
                state = .revoked
                publish(RealtimeEvent(type: "session_revoked", conversationID: nil, deviceID: auth.deviceID, userID: nil, readerUserID: nil, readAt: nil, readLogicalMessageID: nil, expiresInMilliseconds: nil))
                break
            } catch RealtimeError.permanent(let message) {
                guard !Task.isCancelled, generation == runGeneration else { break }
                state = .unavailable
                errorMessage = message
                break
            } catch {
                guard !Task.isCancelled, generation == runGeneration else { break }
                if connectionSequence != previousConnection { attempt = 0 }
                state = .offline
                errorMessage = "실시간 연결을 다시 시도하고 있습니다."
                attempt = min(attempt + 1, 6)
                let seconds = min(30, 1 << attempt)
                try? await Task.sleep(for: .seconds(seconds))
            }
        }
    }

    private func connectOnce(generation: UUID, token connectedToken: String) async throws {
        state = .connecting
        errorMessage = nil
        let url: URL
        do { url = try APIClient.webSocketURL() }
        catch { throw RealtimeError.permanent(error.localizedDescription) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 20
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        let session = URLSession(configuration: configuration, delegate: AKFESTransportDelegate(), delegateQueue: nil)
        let task = session.webSocketTask(with: url)
        socket = task
        var heartbeat: Task<Void, Never>?
        var authenticated = false
        let handshakeTimeout = Task {
            do { try await Task.sleep(for: .seconds(15)) } catch { return }
            task.cancel(with: .goingAway, reason: nil)
        }
        defer {
            handshakeTimeout.cancel()
            heartbeat?.cancel()
            task.cancel(with: .goingAway, reason: nil)
            session.invalidateAndCancel()
            if socket === task { socket = nil }
        }
        task.resume()

        do {
            try await sendJSON(["type": "auth", "token": connectedToken], task: task)
            while !Task.isCancelled {
                let message = try await task.receive()
                guard !Task.isCancelled, generation == runGeneration, socket === task else { return }
                let data: Data
                switch message {
                case .string(let string):
                    guard string.utf8.count <= 65_536 else { throw RealtimeError.permanent("실시간 이벤트 크기가 허용 범위를 넘었습니다.") }
                    data = Data(string.utf8)
                case .data(let value):
                    guard value.count <= 65_536 else { throw RealtimeError.permanent("실시간 이벤트 크기가 허용 범위를 넘었습니다.") }
                    data = value
                @unknown default:
                    continue
                }
                guard let event = try? decoder.decode(RealtimeEvent.self, from: data) else { continue }
                if ["session_revoked", "device_revoked"].contains(event.type),
                   event.deviceID == nil || event.deviceID == auth.deviceID {
                    throw RealtimeError.sessionRevoked
                }
                if event.type == "ready" {
                    guard !authenticated else { continue }
                    authenticated = true
                    handshakeTimeout.cancel()
                    state = .online
                    errorMessage = nil
                    connectionSequence &+= 1
                    heartbeat = Task { [weak self] in
                        while !Task.isCancelled {
                            try? await Task.sleep(for: .seconds(25))
                            guard !Task.isCancelled, let self, self.socket === task else { break }
                            if self.auth.token != connectedToken {
                                task.cancel(with: .goingAway, reason: nil)
                                break
                            }
                            do { try await self.sendJSON(["type": "ping"], task: task) }
                            catch {
                                task.cancel(with: .goingAway, reason: nil)
                                break
                            }
                        }
                    }
                    continue
                }
                guard authenticated, event.type != "pong" else { continue }
                if event.type.hasPrefix("call_"), let signal = try? decoder.decode(CallSignal.self, from: data) {
                    lastCallSignal = signal
                    callSequence &+= 1
                    onCallSignal?(signal)
                    continue
                }
                publish(event)
            }
        } catch {
            let code = task.closeCode.rawValue
            if code == 4001 || code == 4003 { throw RealtimeError.sessionRevoked }
            if code == 1008 || code == 1009 || code == 4008 {
                throw RealtimeError.permanent("실시간 연결이 서버 정책에 의해 종료되었습니다. (\(code))")
            }
            throw error
        }
    }

    private func sendJSON(_ value: [String: String], task: URLSessionWebSocketTask) async throws {
        let data = try encoder.encode(value)
        guard let text = String(data: data, encoding: .utf8) else { throw RealtimeError.invalidFrame }
        try await task.send(.string(text))
    }

    private func publish(_ event: RealtimeEvent) {
        lastEvent = event
        eventSequence &+= 1
        events.send(event)
    }
}

enum RealtimeError: LocalizedError {
    case invalidFrame
    case sessionRevoked
    case permanent(String)

    var errorDescription: String? {
        switch self {
        case .invalidFrame: return "실시간 인증 프레임을 만들 수 없습니다."
        case .sessionRevoked: return "이 장치의 세션이 폐기되었습니다."
        case .permanent(let message): return message
        }
    }
}
