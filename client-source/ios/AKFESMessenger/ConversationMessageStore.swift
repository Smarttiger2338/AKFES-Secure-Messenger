import Combine
import Foundation

@MainActor
final class ConversationDeliveryRecovery: ObservableObject {
    private static let maximumTrackedConversations = 8

    struct Attempt {
        let logicalID: String
        let messageType: String
        let envelopes: [OutgoingMessageEnvelope]
        let recipients: [PeerDeviceTrust]
        var canRetry = false
    }

    @Published fileprivate(set) var pending: [String: Attempt] = [:]
    @Published fileprivate(set) var busy: Set<String> = []

    var canTrackNewDelivery: Bool {
        busy.union(pending.keys).count < Self.maximumTrackedConversations
    }
}

@MainActor
final class ConversationMessageStore: ObservableObject {
    enum FileSendResult: Equatable {
        case sent
        case rejected
        case unconfirmed
    }

    @Published private(set) var messages: [DecryptedMessage] = []
    private var replySources: [ReplyReference: DecryptedMessage] = [:]
    @Published private(set) var isLoading = false
    @Published private(set) var hasMore = false
    @Published private(set) var isLoadingOlder = false
    @Published private(set) var confirmedDeliveryID: String?
    private var oldestMessageID: String?
    private var needsLatestRefresh = false
    @Published var errorMessage: String?

    let session: AuthSession
    let conversation: ConversationSummary
    private let recovery: ConversationDeliveryRecovery
    private let ratchet = RatchetEngine()
    private let preKeyStore = PreKeyStore()

    init(session: AuthSession, conversation: ConversationSummary, recovery: ConversationDeliveryRecovery) {
        self.session = session
        self.conversation = conversation
        self.recovery = recovery
    }

    private var conversationID: String { conversation.conversationID }
    var pendingDelivery: ConversationDeliveryRecovery.Attempt? { recovery.pending[conversationID] }
    var isSending: Bool { recovery.busy.contains(conversationID) }

    func original(for reference: ReplyReference?, security: ConversationSecurityStore) -> DecryptedMessage? {
        guard let reference, let source = replySources[reference],
              source.senderDeviceID == session.deviceID || security.devices.contains(where: {
                  $0.deviceID == source.senderDeviceID && $0.status == .verified
              }) else { return nil }
        return source
    }

    func reference(for message: DecryptedMessage, security: ConversationSecurityStore) -> ReplyReference? {
        guard let reference = ReplyReference(senderDeviceID: message.senderDeviceID, logicalMessageID: message.logicalMessageID),
              original(for: reference, security: security)?.id == message.id else { return nil }
        return reference
    }

    func load(security: ConversationSecurityStore, older: Bool = false) async {
        guard !Task.isCancelled else { return }
        if isLoading {
            if !older { needsLatestRefresh = true }
            return
        }
        guard !older || (hasMore && oldestMessageID != nil) else { return }
        isLoading = true
        defer { isLoading = false; isLoadingOlder = false }

        var loadOlderPage = older
        repeat {
            needsLatestRefresh = false
            isLoadingOlder = loadOlderPage
            errorMessage = nil
            await loadPage(security: security, older: loadOlderPage)
            loadOlderPage = false
        } while needsLatestRefresh && !Task.isCancelled
    }

    private func loadPage(security: ConversationSecurityStore, older: Bool) async {
        do {
            let client = try APIClient()
            let page = try await client.messages(conversationID: conversation.conversationID,
                before: older ? oldestMessageID : nil, session: session)
            try Task.checkCancellation()
            guard page.messages.allSatisfy({ $0.conversationID == conversation.conversationID }),
                  page.sessionStarts.allSatisfy({ $0.conversationID == conversation.conversationID }) else {
                throw APIRequestError.invalidResponse
            }
            if let pendingDelivery, containsDelivery(pendingDelivery, in: page.messages) {
                confirmDelivery(pendingDelivery)
            }
            let verified = Dictionary(uniqueKeysWithValues: security.devices.filter { $0.status == .verified }.map {
                ($0.deviceID, $0)
            })
            for start in page.sessionStarts {
                guard let key = verified[start.senderDeviceID] else { continue }
                _ = try? ratchet.decrypt(message: start, session: session,
                    senderDevicePublicKey: key.devicePublicKey)
            }
            let decoded = page.messages.map { wire in
                let isOutgoing = wire.senderDeviceID == session.deviceID
                    || verified[wire.senderDeviceID]?.peerUserID == session.userID
                if wire.senderDeviceID != session.deviceID {
                    guard verified[wire.senderDeviceID] != nil else {
                        return DecryptedMessage(
                            id: wire.messageID,
                            logicalMessageID: wire.logicalMessageID,
                            text: "안전번호 확인 후 열 수 있는 메시지",
                            outgoing: isOutgoing,
                            createdAt: wire.createdAt,
                            securityError: "보낸 장치가 아직 확인되지 않았습니다.",
                            senderDeviceID: wire.senderDeviceID
                        )
                    }
                }
                do {
                    let text = try ratchet.decrypt(
                        message: wire,
                        session: session,
                        senderDevicePublicKey: verified[wire.senderDeviceID]?.devicePublicKey
                    )
                    if ["secret_text", "secret_file"].contains(wire.messageType) {
                        throw MessageFlowError.requiresArduino
                    }
                    guard ["text", "file"].contains(wire.messageType) else {
                        throw MessageFlowError.unsupportedMessageType
                    }
                    let fileEnvelope = wire.messageType == "file" ? try FileMessageEnvelope.decode(text) : nil
                    let body = ReplyReference.decodeText(text, enclosingID: wire.logicalMessageID)
                    let reply = fileEnvelope == nil ? body.reference : FileReplyPayload.reference(in: text, enclosingID: wire.logicalMessageID)
                    return DecryptedMessage(
                        id: wire.messageID,
                        logicalMessageID: wire.logicalMessageID,
                        text: fileEnvelope.map { "파일 · \($0.fileName)" } ?? body.body,
                        outgoing: isOutgoing,
                        createdAt: wire.createdAt,
                        securityError: nil,
                        fileEnvelope: fileEnvelope,
                        senderDeviceID: wire.senderDeviceID,
                        senderName: verified[wire.senderDeviceID]?.peerName ?? "나",
                        replyTo: reply
                    )
                } catch {
                    return DecryptedMessage(
                        id: wire.messageID,
                        logicalMessageID: wire.logicalMessageID,
                        text: "메시지를 열 수 없음",
                        outgoing: isOutgoing,
                        createdAt: wire.createdAt,
                        securityError: error.localizedDescription,
                        senderDeviceID: wire.senderDeviceID
                    )
                }
            }
            let existingIDs = Set(messages.map(\.historyKey))
            let replaceVisibleWindow = !older && page.hasMore && !decoded.isEmpty && !messages.isEmpty
                && decoded.allSatisfy { !existingIDs.contains($0.historyKey) }
            // If an offline interval exceeded the page size, start from the
            // newest window so older pages can fill the gap in sequence.
            var merged = Dictionary(
                (replaceVisibleWindow ? [] : messages).map { ($0.historyKey, $0) },
                uniquingKeysWith: { first, _ in first }
            )
            for message in decoded { merged[message.historyKey] = message }
            replySources = Dictionary(merged.values.compactMap { message in
                guard message.securityError == nil, let ref = ReplyReference(
                    senderDeviceID: message.senderDeviceID, logicalMessageID: message.logicalMessageID
                ) else { return nil }
                return (ref, message)
            }, uniquingKeysWith: { first, _ in first })
            messages = merged.values.sorted {
                ConversationReadPosition($0.createdAt ?? "", logicalID: $0.logicalMessageID)
                    < ConversationReadPosition($1.createdAt ?? "", logicalID: $1.logicalMessageID)
            }
            // A fresh first page can be newer than the history already on screen.
            if older || replaceVisibleWindow || oldestMessageID == nil {
                oldestMessageID = page.messages.first?.messageID ?? oldestMessageID
                hasMore = page.hasMore
            }
            try Task.checkCancellation()
            do {
                let replenished = try preKeyStore.ensureBundle(username: session.username)
                _ = try await client.uploadPreKeys(replenished.prekeys, session: session)
            } catch {
                if !Task.isCancelled { errorMessage = "수신 암호화 키를 갱신하지 못했습니다. 다시 연결하면 새로 시도합니다." }
            }
        } catch {
            if !Task.isCancelled { errorMessage = error.localizedDescription }
        }
    }

    func send(_ text: String, logicalID: String, replyTo: ReplyReference? = nil, security: ConversationSecurityStore) async -> Bool {
        let plaintext = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !plaintext.isEmpty, !isSending, pendingDelivery == nil else { return false }
        guard plaintext.utf16.count <= 4_000 else {
            errorMessage = "메시지는 4,000자 이하로 보내 주세요."
            return false
        }
        guard hasDeliveryCapacity() else { return false }
        guard validateSending(security: security) else { return false }
        recovery.busy.insert(conversationID)
        errorMessage = nil
        defer { recovery.busy.remove(conversationID) }
        do {
            if replyTo != nil && original(for: replyTo, security: security) == nil { throw MessageReplyError.invalidReference }
            let client = try APIClient()
            try await deliver(
                plaintext: try replyTo?.encodeText(plaintext, enclosingID: logicalID) ?? plaintext,
                logicalID: logicalID,
                messageType: "text",
                encryptedFileID: nil,
                security: security,
                client: client
            )
            await load(security: security)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    func sendFile(
        _ data: Data,
        fileName: String,
        mimeType: String,
        logicalID: String = UUID().uuidString.lowercased(),
        replyTo: ReplyReference? = nil,
        security: ConversationSecurityStore
    ) async -> FileSendResult {
        guard !isSending, pendingDelivery == nil, hasDeliveryCapacity(),
              validateSending(security: security) else { return .rejected }
        recovery.busy.insert(conversationID)
        errorMessage = nil
        defer { recovery.busy.remove(conversationID) }

        var pendingFileID: String?
        do {
            if replyTo != nil && original(for: replyTo, security: security) == nil { throw MessageReplyError.invalidReference }
            let token = try replyTo?.token(for: logicalID)
            let encrypted = try FileCrypto.encrypt(data)
            let client = try APIClient()
            let upload = try await client.uploadEncryptedFile(
                encrypted.ciphertext,
                conversationID: conversation.conversationID,
                session: session
            )
            pendingFileID = upload.fileID
            let envelope = FileMessageEnvelope(
                kind: "file",
                fileId: upload.fileID,
                fileName: FileMessageEnvelope.safeFileName(fileName),
                mimeType: String((mimeType.isEmpty ? "application/octet-stream" : mimeType).prefix(255)),
                size: data.count,
                sha256: encrypted.plaintextSHA256.base64EncodedString(),
                fileKey: encrypted.key.base64EncodedString(),
                fileNonce: encrypted.nonce.base64EncodedString()
            )
            let encoded: Data
            if let token {
                encoded = try JSONEncoder().encode(FileReplyPayload(file: envelope, token: token))
            } else {
                encoded = try JSONEncoder().encode(envelope)
            }
            guard let plaintext = String(data: encoded, encoding: .utf8) else {
                throw FileCryptoError.invalidEnvelope
            }
            try await deliver(
                plaintext: plaintext,
                logicalID: logicalID,
                messageType: "file",
                encryptedFileID: upload.fileID,
                security: security,
                client: client
            )
            pendingFileID = nil
            await load(security: security)
            return .sent
        } catch MessageFlowError.deliveryUnconfirmed {
            errorMessage = MessageFlowError.deliveryUnconfirmed.localizedDescription
            return .unconfirmed
        } catch {
            if let pendingFileID, let client = try? APIClient() {
                try? await client.discardPendingFile(fileID: pendingFileID, session: session)
            }
            errorMessage = error.localizedDescription
            return .rejected
        }
    }

    func checkDelivery(security: ConversationSecurityStore, retryID: String? = nil) async {
        guard let attempt = pendingDelivery, !isSending,
              retryID == nil || (retryID == attempt.logicalID && attempt.canRetry) else { return }
        recovery.busy.insert(conversationID)
        errorMessage = nil
        defer { recovery.busy.remove(conversationID) }
        var updated = attempt
        updated.canRetry = false
        recovery.pending[conversationID] = updated
        do {
            let client = try APIClient()
            let status: MessageDeliveryStatus
            do {
                status = try await client.messageDeliveryStatus(
                    conversationID: conversationID, logicalMessageID: attempt.logicalID, session: session
                )
            } catch APIRequestError.http(let code, _) where code == 404 || code == 405 {
                let history = try await client.messages(conversationID: conversationID, session: session)
                guard history.messages.allSatisfy({ $0.conversationID == conversationID }) else {
                    throw APIRequestError.invalidResponse
                }
                status = containsDelivery(attempt, in: history.messages) ? .committed : .notFound
            }
            guard pendingDelivery?.logicalID == attempt.logicalID else { return }
            if status == .committed {
                confirmDelivery(attempt)
                await load(security: security)
                return
            }
            if retryID == nil {
                updated.canRetry = true
                recovery.pending[conversationID] = updated
                return
            }
            await security.load()
            guard pendingDelivery?.logicalID == attempt.logicalID else { return }
            guard security.allowsRetry(to: attempt.recipients) else {
                throw MessageFlowError.deliveryTrustChanged
            }
            try await post(attempt, client: client)
            confirmDelivery(attempt)
            await load(security: security)
        } catch APIRequestError.http(412, _) where ["group", "channel"].contains(conversation.type) {
            await security.load()
            if pendingDelivery?.logicalID == attempt.logicalID {
                errorMessage = MessageFlowError.groupDevicesChanged.localizedDescription
            }
        } catch {
            if pendingDelivery?.logicalID == attempt.logicalID {
                errorMessage = error.localizedDescription
            }
        }
    }

    func stopCheckingDelivery(logicalID: String) -> Bool {
        guard pendingDelivery?.logicalID == logicalID, !isSending else { return false }
        recovery.pending.removeValue(forKey: conversationID)
        errorMessage = nil
        return true
    }

    private func containsDelivery(
        _ attempt: ConversationDeliveryRecovery.Attempt, in history: [WireMessage]
    ) -> Bool {
        history.contains { row in
            row.conversationID == conversationID && row.senderDeviceID == session.deviceID
                && row.logicalMessageID == attempt.logicalID && row.messageType == attempt.messageType
        }
    }

    private func confirmDelivery(_ attempt: ConversationDeliveryRecovery.Attempt) {
        guard pendingDelivery?.logicalID == attempt.logicalID else { return }
        activateConfirmedSessions(attempt)
        confirmedDeliveryID = attempt.logicalID
        recovery.pending.removeValue(forKey: conversationID)
    }

    private func activateConfirmedSessions(_ attempt: ConversationDeliveryRecovery.Attempt) {
        for envelope in attempt.envelopes where envelope.ephemeralPublicKey != nil {
            try? ratchet.confirmOutboundSession(
                username: session.username,
                conversationID: conversationID,
                localDeviceID: session.deviceID,
                remoteDeviceID: envelope.recipientDeviceID,
                sessionID: envelope.ratchetSessionID
            )
        }
    }

    func downloadFile(_ envelope: FileMessageEnvelope) async -> Data? {
        do {
            let client = try APIClient()
            let ciphertext = try await client.downloadEncryptedFile(fileID: envelope.fileId, session: session)
            return try FileCrypto.decrypt(ciphertext, envelope: envelope)
        } catch {
            errorMessage = "파일 검증 또는 복호화 실패: \(error.localizedDescription)"
            return nil
        }
    }

    private func validateSending(security: ConversationSecurityStore) -> Bool {
        guard conversation.requestStatus == "accepted" else {
            errorMessage = "대화 요청이 수락된 뒤 메시지를 보낼 수 있습니다."
            return false
        }
        guard security.allVerified else {
            errorMessage = "모든 상대 장치의 안전번호를 먼저 확인하세요."
            return false
        }
        return true
    }

    private func hasDeliveryCapacity() -> Bool {
        guard recovery.canTrackNewDelivery else {
            errorMessage = "전송 중인 대화가 많습니다. 진행 중인 전송을 확인한 뒤 다시 시도하세요."
            return false
        }
        return true
    }

    private func deliver(
        plaintext: String,
        logicalID: String,
        messageType: String,
        encryptedFileID: String?,
        security: ConversationSecurityStore,
        client: APIClient
    ) async throws {
        var created: [OutgoingMessageEnvelope] = []
        var recipients: [PeerDeviceTrust] = []
        do {
            await security.load()
            let destinations = try security.verifiedDestinations()
            var prepared: [(PeerDeviceTrust, DeviceKeyInfo)] = []
            for (trust, key) in destinations {
                try Task.checkCancellation()
                do {
                    let active = try ratchet.hasActiveSession(username: session.username,
                        conversationID: conversationID, localDeviceID: session.deviceID, remoteDeviceID: key.deviceID)
                    let material = active ? key : try await client.claimPreKey(
                        userID: trust.peerUserID, deviceID: key.deviceID, session: session)
                    _ = try ratchet.verifiedPreKey(peerUserID: trust.peerUserID, trust: trust, peer: material)
                    prepared.append((trust, material))
                } catch {
                    try Task.checkCancellation()
                    if trust.peerUserID != session.userID { throw error }
                }
            }
            recipients = prepared.map { $0.0 }
            guard security.allowsRetry(to: recipients) else { throw MessageFlowError.deliveryTrustChanged }
            for (trust, material) in prepared {
                created.append(try ratchet.encrypt(plaintext: plaintext, session: session,
                    conversationID: conversationID, logicalMessageID: logicalID, peerUserID: trust.peerUserID,
                    trust: trust, peer: material, messageType: messageType, encryptedFileID: encryptedFileID))
            }
            try Task.checkCancellation()
            let attempt = ConversationDeliveryRecovery.Attempt(
                logicalID: logicalID,
                messageType: messageType,
                envelopes: created,
                recipients: recipients
            )
            do {
                try await post(attempt, client: client)
                activateConfirmedSessions(attempt)
            } catch APIRequestError.http(412, _) where ["group", "channel"].contains(conversation.type) {
                await security.load()
                throw MessageFlowError.groupDevicesChanged
            } catch APIRequestError.http(let code, let message)
                where (400..<500).contains(code) && code != 408 && code != 409 {
                throw APIRequestError.http(code, message)
            } catch {
                recovery.pending[conversationID] = attempt
                throw MessageFlowError.deliveryUnconfirmed
            }
        } catch {
            guard pendingDelivery?.logicalID != logicalID else { throw error }
            for envelope in created where envelope.ephemeralPublicKey != nil {
                try? ratchet.invalidateUndeliveredSession(
                    username: session.username,
                    conversationID: conversation.conversationID,
                    localDeviceID: session.deviceID,
                    remoteDeviceID: envelope.recipientDeviceID,
                    sessionID: envelope.ratchetSessionID
                )
            }
            throw error
        }
    }

    private func post(_ attempt: ConversationDeliveryRecovery.Attempt, client: APIClient) async throws {
        let response = try await client.sendBatch(
            conversationID: conversationID, envelopes: attempt.envelopes, session: session
        )
        let expected = Dictionary(attempt.envelopes.map { ($0.recipientDeviceID, $0) },
            uniquingKeysWith: { first, _ in first })
        let recipients = Set(response.compactMap(\.recipientDeviceID))
        guard response.count == expected.count, recipients == Set(expected.keys),
              response.allSatisfy({ row in
                  guard let deviceID = row.recipientDeviceID, let envelope = expected[deviceID],
                        row.conversationID == conversationID, row.senderDeviceID == session.deviceID,
                        row.logicalMessageID == attempt.logicalID, row.messageType == attempt.messageType else {
                      return false
                  }
                  guard row.ratchetSessionID == envelope.ratchetSessionID, row.messageNumber == envelope.messageNumber,
                        row.e2eeVersion == envelope.e2eeVersion, row.signedPreKeyID == envelope.signedPreKeyID,
                        row.oneTimePreKeyID == envelope.oneTimePreKeyID, row.ephemeralPublicKey == envelope.ephemeralPublicKey else {
                      return false
                  }
                  return row.ciphertext == envelope.ciphertext && row.nonce == envelope.nonce
              }) else {
            throw APIRequestError.invalidResponse
        }
    }
}

enum MessageFlowError: LocalizedError {
    case unsupportedMessageType
    case requiresArduino
    case incompleteRecipients
    case groupDevicesChanged
    case peerHasNoApprovedDevice
    case tooManyDevices
    case deliveryUnconfirmed
    case deliveryTrustChanged

    var errorDescription: String? {
        switch self {
        case .unsupportedMessageType: return "이 메시지 형식은 아직 iPhone에서 지원하지 않습니다."
        case .requiresArduino: return "비밀채팅입니다. 등록한 Arduino를 컴퓨터에 연결하고 AKFES 앱이나 지원 브라우저에서 여세요."
        case .incompleteRecipients: return "모든 참여자의 승인 장치와 안전번호를 확인한 후 보낼 수 있습니다."
        case .groupDevicesChanged: return "참여자의 장치가 바뀌어 전송이 중단됐습니다. 보안 정보에서 현재 장치를 확인해 주세요."
        case .peerHasNoApprovedDevice: return "상대방에게 메시지를 받을 수 있는 승인 장치가 없습니다."
        case .tooManyDevices: return "이 대화의 승인 장치가 100개를 초과했습니다."
        case .deliveryUnconfirmed: return "서버에서 전송 결과를 확인하지 못했습니다."
        case .deliveryTrustChanged: return "이전 전송의 수신 장치와 현재 확인된 장치가 일치하지 않습니다. 보안 정보에서 참여자와 장치를 확인해 주세요."
        }
    }
}
