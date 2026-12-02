import CryptoKit
import Foundation

private struct StoredRatchet: Codable {
    let sessionID: String
    let rootKey: Data
    var sendChain: Data
    var receiveChain: Data
    var sendCount: Int
    var receiveCount: Int
    var skipped: [String: Data]
    var received: [Int]
}

private struct RatchetState: Codable {
    var ratchets: [String: StoredRatchet] = [:]
    var outboundSessions: [String: String] = [:]
    var outboundMessageKeys: [String: Data] = [:]
    var outboundKeyOrder: [String] = []
    var inboundMessageKeys: [String: Data] = [:]
    var inboundKeyOrder: [String] = []
}

struct RatchetEngine {
    private enum OutboundSelection: Equatable {
        case preserve
        case chooseIfMissing
        case replace
    }

    private let keychain = KeychainStore()
    private let identityStore = DeviceIdentityStore()
    private let preKeyStore = PreKeyStore()
    private let sessionRekeyMessages = 32
    private let keyCacheLimit = 512
    private let maxSkip = 64
    private let replayWindow = 128

    static func protocolSelfTest(interoperabilityVector: Data? = nil) throws -> Bool {
        let engine = RatchetEngine()
        let localDevice = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 1, count: 32))
        let remoteDevice = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 2, count: 32))
        let remoteSigned = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 3, count: 32))
        let remoteOneTime = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 4, count: 32))
        let ephemeral = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 5, count: 32))
        let conversation = "11111111-1111-4111-8111-111111111111"

        let initiatorParts = [
            try engine.shared(localDevice, remoteSigned.publicKey),
            try engine.shared(ephemeral, remoteDevice.publicKey),
            try engine.shared(ephemeral, remoteSigned.publicKey),
            try engine.shared(ephemeral, remoteOneTime.publicKey)
        ]
        let responderParts = [
            try engine.shared(remoteSigned, localDevice.publicKey),
            try engine.shared(remoteDevice, ephemeral.publicKey),
            try engine.shared(remoteSigned, ephemeral.publicKey),
            try engine.shared(remoteOneTime, ephemeral.publicKey)
        ]
        let initiatorRoot = engine.deriveSessionKey(parts: initiatorParts, conversationID: conversation)
        let responderRoot = engine.deriveSessionKey(parts: responderParts, conversationID: conversation)
        guard initiatorRoot == responderRoot else { throw RatchetError.selfTestFailed }

        let sender = try engine.newRatchet(
            rootKey: initiatorRoot,
            conversationID: conversation,
            localDeviceID: "22222222-2222-4222-8222-222222222222",
            remoteDeviceID: "33333333-3333-4333-8333-333333333333",
            sessionID: "00112233445566778899aabbccddeeff"
        )
        let receiver = try engine.newRatchet(
            rootKey: responderRoot,
            conversationID: conversation,
            localDeviceID: "33333333-3333-4333-8333-333333333333",
            remoteDeviceID: "22222222-2222-4222-8222-222222222222",
            sessionID: "00112233445566778899aabbccddeeff"
        )
        guard sender.sendChain == receiver.receiveChain else { throw RatchetError.selfTestFailed }
        let sendKey = engine.deriveChain(sender.sendChain).message
        let receiveKey = engine.deriveChain(receiver.receiveChain).message
        guard sendKey == receiveKey else { throw RatchetError.selfTestFailed }
        if let interoperabilityVector {
            let v = try JSONDecoder().decode([String: String].self, from: interoperabilityVector)
            let hex: (Data) -> String = { $0.map { String(format: "%02x", $0) }.joined() }
            guard hex(initiatorRoot) == v["root"], hex(sender.sendChain) == v["sendChain"],
                  hex(sendKey) == v["messageKey"], let encoded = v["ciphertext"],
                  let ciphertext = Data(base64Encoded: encoded), let nonceValue = v["nonce"],
                  let nonce = Data(base64Encoded: nonceValue), let aad = v["aad"] else {
                throw RatchetError.selfTestFailed
            }
            guard try engine.openString(ciphertext: ciphertext, nonce: nonce, key: sendKey,
                aad: Data(aad.utf8)) == v["plaintext"] else { throw RatchetError.selfTestFailed }
        }

        var senderChain = sender.sendChain
        var senderKeys: [Data] = []
        for _ in 0..<3 {
            let next = engine.deriveChain(senderChain)
            senderKeys.append(next.message)
            senderChain = next.next
        }
        var outOfOrderReceiver = receiver
        let receivedThird = try engine.receiveKey(&outOfOrderReceiver, number: 2)
        let receivedFirst = try engine.receiveKey(&outOfOrderReceiver, number: 0)
        guard receivedThird == senderKeys[2], receivedFirst == senderKeys[0] else {
            throw RatchetError.selfTestFailed
        }
        do {
            _ = try engine.receiveKey(&outOfOrderReceiver, number: 0)
            throw RatchetError.selfTestFailed
        } catch RatchetError.replayedMessage {
            // Expected: a consumed skipped key cannot be replayed.
        }

        let aad = try buildMessageAAD(
            conversationID: conversation,
            senderDeviceID: "22222222-2222-4222-8222-222222222222",
            recipientDeviceID: "33333333-3333-4333-8333-333333333333",
            logicalMessageID: "44444444-4444-4444-8444-444444444444",
            sessionID: "00112233445566778899aabbccddeeff",
            messageNumber: 0,
            messageType: "text"
        )
        let encrypted = try engine.seal(Data("AKFES ratchet self-test".utf8), key: sendKey, aad: aad)
        let opened = try engine.openString(
            ciphertext: encrypted.ciphertext,
            nonce: encrypted.nonce,
            key: receiveKey,
            aad: aad
        )
        guard opened == "AKFES ratchet self-test" else { throw RatchetError.selfTestFailed }
        return true
    }

    func hasActiveSession(username: String, conversationID: String, localDeviceID: String, remoteDeviceID: String) throws -> Bool {
        let state = try load(username: username)
        let pair = pairID(conversationID, localDeviceID, remoteDeviceID)
        guard let sessionID = state.outboundSessions[pair],
              let ratchet = state.ratchets[sessionKey(pair, sessionID)] else { return false }
        return ratchet.sendCount < sessionRekeyMessages
    }

    func invalidateUndeliveredSession(
        username: String,
        conversationID: String,
        localDeviceID: String,
        remoteDeviceID: String,
        sessionID: String
    ) throws {
        var state = try load(username: username)
        let pair = pairID(conversationID, localDeviceID, remoteDeviceID)
        state.ratchets.removeValue(forKey: sessionKey(pair, sessionID))
        if state.outboundSessions[pair] == sessionID { state.outboundSessions.removeValue(forKey: pair) }
        let cachePrefix = "\(conversationID):\(localDeviceID):\(remoteDeviceID):\(sessionID):"
        state.outboundMessageKeys = state.outboundMessageKeys.filter { !$0.key.hasPrefix(cachePrefix) }
        state.outboundKeyOrder.removeAll { $0.hasPrefix(cachePrefix) }
        try save(state, username: username)
    }

    func confirmOutboundSession(
        username: String,
        conversationID: String,
        localDeviceID: String,
        remoteDeviceID: String,
        sessionID: String
    ) throws {
        var state = try load(username: username)
        let pair = pairID(conversationID, localDeviceID, remoteDeviceID)
        if let currentID = state.outboundSessions[pair],
           let current = state.ratchets[sessionKey(pair, currentID)],
           current.sendCount < sessionRekeyMessages { return }
        guard state.ratchets[sessionKey(pair, sessionID)] != nil else { return }
        state.outboundSessions[pair] = sessionID
        try save(state, username: username)
    }

    func verifiedPreKey(peerUserID: String, trust: PeerDeviceTrust, peer: DeviceKeyInfo) throws -> SignedPreKeyInfo {
        guard trust.status == .verified,
              trust.peerUserID == peerUserID,
              trust.deviceID == peer.deviceID,
              trust.identityPublicKey == peer.identityPublicKey,
              trust.devicePublicKey == peer.devicePublicKey else {
            throw RatchetError.unverifiedPeer
        }
        guard let signed = peer.signedPreKey else {
            throw RatchetError.missingPeerPreKey
        }
        try verifySignedPreKey(identityPublicKey: peer.identityPublicKey, signed: signed)
        return signed
    }

    func encrypt(
        plaintext: String,
        session auth: AuthSession,
        conversationID: String,
        logicalMessageID: String,
        peerUserID: String,
        trust: PeerDeviceTrust,
        peer: DeviceKeyInfo,
        messageType: String = "text",
        encryptedFileID: String? = nil
    ) throws -> OutgoingMessageEnvelope {
        guard ["text", "file"].contains(messageType),
              (messageType == "file") == (encryptedFileID != nil) else {
            throw RatchetError.invalidEnvelope
        }
        let signed = try verifiedPreKey(peerUserID: peerUserID, trust: trust, peer: peer)
        guard let peerDevicePublic = peer.devicePublicKey else { throw RatchetError.unverifiedPeer }

        var state = try load(username: auth.username)
        let pair = pairID(conversationID, auth.deviceID, peer.deviceID)
        var ephemeralPublicKey: String?
        var usedOneTimePreKeyID: Int?
        var ratchet: StoredRatchet

        if let sessionID = state.outboundSessions[pair],
           let existing = state.ratchets[sessionKey(pair, sessionID)],
           existing.sendCount < sessionRekeyMessages {
            ratchet = existing
        } else {
            let established = try initiateSession(
                username: auth.username,
                conversationID: conversationID,
                peerDevicePublicKey: peerDevicePublic,
                signedPreKey: signed,
                oneTimePreKey: peer.oneTimePreKey
            )
            ephemeralPublicKey = established.ephemeralPublicKey
            usedOneTimePreKeyID = peer.oneTimePreKey?.keyID
            ratchet = try newRatchet(
                rootKey: established.rootKey,
                conversationID: conversationID,
                localDeviceID: auth.deviceID,
                remoteDeviceID: peer.deviceID,
                sessionID: randomSessionID()
            )
        }

        let messageNumber = ratchet.sendCount
        let next = deriveChain(ratchet.sendChain)
        ratchet.sendChain = next.next
        ratchet.sendCount += 1
        // A new session cannot carry follow-up messages until the peer can
        // retrieve its initialization envelope.
        store(&state, ratchet: ratchet, pair: pair, outbound: ephemeralPublicKey == nil ? .replace : .preserve)

        let aad = try Self.buildMessageAAD(
            conversationID: conversationID,
            senderDeviceID: auth.deviceID,
            recipientDeviceID: peer.deviceID,
            logicalMessageID: logicalMessageID,
            sessionID: ratchet.sessionID,
            messageNumber: messageNumber,
            messageType: messageType
        )
        let encrypted = try seal(Data(plaintext.utf8), key: next.message, aad: aad)
        remember(
            map: &state.outboundMessageKeys,
            order: &state.outboundKeyOrder,
            id: outboundCacheID(conversationID, auth.deviceID, peer.deviceID, ratchet.sessionID, messageNumber),
            key: next.message
        )
        try save(state, username: auth.username)

        return OutgoingMessageEnvelope(
            logicalMessageID: logicalMessageID,
            recipientDeviceID: peer.deviceID,
            ciphertext: encrypted.ciphertext.base64EncodedString(),
            nonce: encrypted.nonce.base64EncodedString(),
            messageType: messageType,
            e2eeVersion: 4,
            signedPreKeyID: signed.keyID,
            oneTimePreKeyID: usedOneTimePreKeyID,
            messageNumber: messageNumber,
            ratchetSessionID: ratchet.sessionID,
            ephemeralPublicKey: ephemeralPublicKey,
            encryptedFileID: encryptedFileID
        )
    }

    func decrypt(
        message: WireMessage,
        session auth: AuthSession,
        senderDevicePublicKey: String?
    ) throws -> String {
        guard message.e2eeVersion == 4,
              let recipientDeviceID = message.recipientDeviceID,
              let messageNumber = message.messageNumber,
              let ratchetSessionID = message.ratchetSessionID,
              let signedPreKeyID = message.signedPreKeyID,
              let ciphertext = Data(base64Encoded: message.ciphertext),
              let nonce = Data(base64Encoded: message.nonce) else {
            throw RatchetError.invalidEnvelope
        }
        let outgoing = message.senderDeviceID == auth.deviceID
        let remoteDeviceID = outgoing ? recipientDeviceID : message.senderDeviceID
        let aad = try Self.buildMessageAAD(
            conversationID: message.conversationID,
            senderDeviceID: message.senderDeviceID,
            recipientDeviceID: recipientDeviceID,
            logicalMessageID: message.logicalMessageID,
            sessionID: ratchetSessionID,
            messageNumber: messageNumber,
            messageType: message.messageType
        )
        var state = try load(username: auth.username)

        if outgoing {
            let cache = outboundCacheID(
                message.conversationID,
                auth.deviceID,
                remoteDeviceID,
                ratchetSessionID,
                messageNumber
            )
            guard let key = state.outboundMessageKeys[cache] else {
                throw RatchetError.missingSentMessageKey
            }
            return try openString(ciphertext: ciphertext, nonce: nonce, key: key, aad: aad)
        }

        let cache = inboundCacheID(
            message.conversationID,
            message.senderDeviceID,
            auth.deviceID,
            ratchetSessionID,
            messageNumber
        )
        if let cached = state.inboundMessageKeys[cache] {
            if let oneTimePreKeyID = message.oneTimePreKeyID, message.ephemeralPublicKey != nil {
                try? preKeyStore.consumeOneTimePreKey(username: auth.username, keyID: oneTimePreKeyID)
            }
            return try openString(ciphertext: ciphertext, nonce: nonce, key: cached, aad: aad)
        }

        let pair = pairID(message.conversationID, auth.deviceID, message.senderDeviceID)
        let storageKey = sessionKey(pair, ratchetSessionID)
        var ratchet = state.ratchets[storageKey]
        if let ephemeral = message.ephemeralPublicKey {
            guard let senderDevicePublicKey else { throw RatchetError.missingSenderDeviceKey }
            let root = try respondSession(
                username: auth.username,
                conversationID: message.conversationID,
                senderDevicePublicKey: senderDevicePublicKey,
                ephemeralPublicKey: ephemeral,
                signedPreKeyID: signedPreKeyID,
                oneTimePreKeyID: message.oneTimePreKeyID
            )
            ratchet = try newRatchet(
                rootKey: root,
                conversationID: message.conversationID,
                localDeviceID: auth.deviceID,
                remoteDeviceID: message.senderDeviceID,
                sessionID: ratchetSessionID
            )
        }
        guard var active = ratchet else { throw RatchetError.missingSession }
        let messageKey = try receiveKey(&active, number: messageNumber)
        let plaintext = try openString(ciphertext: ciphertext, nonce: nonce, key: messageKey, aad: aad)
        store(&state, ratchet: active, pair: pair, outbound: .chooseIfMissing)
        remember(map: &state.inboundMessageKeys, order: &state.inboundKeyOrder, id: cache, key: messageKey)
        try save(state, username: auth.username)
        if let oneTimePreKeyID = message.oneTimePreKeyID, message.ephemeralPublicKey != nil {
            try preKeyStore.consumeOneTimePreKey(username: auth.username, keyID: oneTimePreKeyID)
        }
        return plaintext
    }

    private func initiateSession(
        username: String,
        conversationID: String,
        peerDevicePublicKey: String,
        signedPreKey: SignedPreKeyInfo,
        oneTimePreKey: OneTimePreKeyInfo?
    ) throws -> (rootKey: Data, ephemeralPublicKey: String) {
        let devicePrivate = try identityStore.agreementPrivateKey(username: username)
        let peerDevice = try agreementPublicKey(peerDevicePublicKey)
        let peerSigned = try agreementPublicKey(signedPreKey.publicKey)
        let ephemeral = Curve25519.KeyAgreement.PrivateKey()
        var parts = [
            try shared(devicePrivate, peerSigned),
            try shared(ephemeral, peerDevice),
            try shared(ephemeral, peerSigned)
        ]
        if let oneTimePreKey {
            parts.append(try shared(ephemeral, agreementPublicKey(oneTimePreKey.publicKey)))
        }
        return (
            deriveSessionKey(parts: parts, conversationID: conversationID),
            ephemeral.publicKey.rawRepresentation.base64EncodedString()
        )
    }

    private func respondSession(
        username: String,
        conversationID: String,
        senderDevicePublicKey: String,
        ephemeralPublicKey: String,
        signedPreKeyID: Int,
        oneTimePreKeyID: Int?
    ) throws -> Data {
        let signed = try preKeyStore.signedPrivateKey(username: username, keyID: signedPreKeyID)
        let device = try identityStore.agreementPrivateKey(username: username)
        let sender = try agreementPublicKey(senderDevicePublicKey)
        let ephemeral = try agreementPublicKey(ephemeralPublicKey)
        var parts = [
            try shared(signed, sender),
            try shared(device, ephemeral),
            try shared(signed, ephemeral)
        ]
        if let oneTimePreKeyID {
            let oneTime = try preKeyStore.oneTimePrivateKey(username: username, keyID: oneTimePreKeyID)
            parts.append(try shared(oneTime, ephemeral))
        }
        return deriveSessionKey(parts: parts, conversationID: conversationID)
    }

    private func newRatchet(
        rootKey: Data,
        conversationID: String,
        localDeviceID: String,
        remoteDeviceID: String,
        sessionID: String
    ) throws -> StoredRatchet {
        let first = min(localDeviceID, remoteDeviceID)
        let second = max(localDeviceID, remoteDeviceID)
        let salt = Data("AKFES-DR-v1:\(conversationID):\(first):\(second)".utf8)
        let firstChain = hkdf(rootKey, salt: salt, info: "AKFES-DR-First-SendChain")
        let secondChain = hkdf(rootKey, salt: salt, info: "AKFES-DR-Second-SendChain")
        return StoredRatchet(
            sessionID: sessionID,
            rootKey: rootKey,
            sendChain: localDeviceID <= remoteDeviceID ? firstChain : secondChain,
            receiveChain: localDeviceID <= remoteDeviceID ? secondChain : firstChain,
            sendCount: 0,
            receiveCount: 0,
            skipped: [:],
            received: []
        )
    }

    private func receiveKey(_ ratchet: inout StoredRatchet, number: Int) throws -> Data {
        if ratchet.received.contains(number) { throw RatchetError.replayedMessage }
        if number < ratchet.receiveCount {
            guard let key = ratchet.skipped.removeValue(forKey: String(number)) else {
                throw RatchetError.replayedMessage
            }
            ratchet.received.append(number)
            prune(&ratchet)
            return key
        }
        guard number - ratchet.receiveCount <= maxSkip else { throw RatchetError.messageGapTooLarge }
        while ratchet.receiveCount < number {
            let next = deriveChain(ratchet.receiveChain)
            ratchet.skipped[String(ratchet.receiveCount)] = next.message
            ratchet.receiveChain = next.next
            ratchet.receiveCount += 1
        }
        let next = deriveChain(ratchet.receiveChain)
        ratchet.receiveChain = next.next
        ratchet.receiveCount += 1
        ratchet.received.append(number)
        prune(&ratchet)
        return next.message
    }

    private func prune(_ ratchet: inout StoredRatchet) {
        let floor = max(0, ratchet.receiveCount - replayWindow)
        ratchet.received.removeAll { $0 < floor }
    }

    private func deriveChain(_ chain: Data) -> (message: Data, next: Data) {
        (
            hkdf(chain, salt: Data(), info: "AKFES-DR-MessageKey"),
            hkdf(chain, salt: Data(), info: "AKFES-DR-ChainKey")
        )
    }

    private func deriveSessionKey(parts: [Data], conversationID: String) -> Data {
        hkdf(
            parts.reduce(into: Data()) { $0.append($1) },
            salt: Data("AKFES-Session-v2:\(conversationID)".utf8),
            info: "AKFES-E2EE-MessageKey"
        )
    }

    private func hkdf(_ input: Data, salt: Data, info: String) -> Data {
        let key = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: input),
            salt: salt,
            info: Data(info.utf8),
            outputByteCount: 32
        )
        return key.withUnsafeBytes { Data($0) }
    }

    private func shared(
        _ privateKey: Curve25519.KeyAgreement.PrivateKey,
        _ publicKey: Curve25519.KeyAgreement.PublicKey
    ) throws -> Data {
        let secret = try privateKey.sharedSecretFromKeyAgreement(with: publicKey)
        return secret.withUnsafeBytes { Data($0) }
    }

    private func agreementPublicKey(_ base64: String) throws -> Curve25519.KeyAgreement.PublicKey {
        guard let data = Data(base64Encoded: base64), data.count == 32 else {
            throw RatchetError.invalidPublicKey
        }
        return try Curve25519.KeyAgreement.PublicKey(rawRepresentation: data)
    }

    private func verifySignedPreKey(identityPublicKey: String, signed: SignedPreKeyInfo) throws {
        guard let identityData = Data(base64Encoded: identityPublicKey), identityData.count == 32,
              let signedData = Data(base64Encoded: signed.publicKey), signedData.count == 32,
              let signature = Data(base64Encoded: signed.signature), signature.count == 64,
              signed.keyID >= 0, signed.keyID <= 2_147_483_647 else {
            throw RatchetError.invalidSignedPreKey
        }
        var keyID = UInt32(signed.keyID).bigEndian
        var message = Data(bytes: &keyID, count: MemoryLayout<UInt32>.size)
        message.append(signedData)
        let identity = try Curve25519.Signing.PublicKey(rawRepresentation: identityData)
        guard identity.isValidSignature(signature, for: message) else {
            throw RatchetError.invalidSignedPreKey
        }
    }

    static func buildMessageAAD(
        conversationID: String,
        senderDeviceID: String,
        recipientDeviceID: String,
        logicalMessageID: String,
        sessionID: String,
        messageNumber: Int,
        messageType: String
    ) throws -> Data {
        let fields = [conversationID, senderDeviceID, recipientDeviceID, logicalMessageID, sessionID]
        guard fields.allSatisfy({ validField($0, max: 64) }),
              validField(messageType, max: 32),
              messageNumber >= 0, messageNumber <= Int(UInt32.max) else {
            throw RatchetError.invalidAAD
        }
        return Data("AKFES-E2EE-v4|\(conversationID)|\(senderDeviceID)|\(recipientDeviceID)|\(logicalMessageID)|\(sessionID)|\(messageNumber)|\(messageType)".utf8)
    }

    private static func validField(_ value: String, max: Int) -> Bool {
        guard !value.isEmpty, value.utf8.count <= max else { return false }
        return value.utf8.allSatisfy {
            ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || $0 == 95 || $0 == 45
        }
    }

    private func seal(_ plaintext: Data, key: Data, aad: Data) throws -> (ciphertext: Data, nonce: Data) {
        let box = try AES.GCM.seal(plaintext, using: SymmetricKey(data: key), authenticating: aad)
        let nonce = box.nonce.withUnsafeBytes { Data($0) }
        return (box.ciphertext + box.tag, nonce)
    }

    private func openString(ciphertext: Data, nonce: Data, key: Data, aad: Data) throws -> String {
        guard ciphertext.count >= 16, nonce.count == 12 else { throw RatchetError.invalidEnvelope }
        let body = ciphertext.dropLast(16)
        let tag = ciphertext.suffix(16)
        let box = try AES.GCM.SealedBox(
            nonce: AES.GCM.Nonce(data: nonce),
            ciphertext: body,
            tag: tag
        )
        let plain = try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
        guard let text = String(data: plain, encoding: .utf8) else { throw RatchetError.invalidPlaintext }
        return text
    }

    private func store(_ state: inout RatchetState, ratchet: StoredRatchet, pair: String, outbound: OutboundSelection) {
        let key = sessionKey(pair, ratchet.sessionID)
        state.ratchets[key] = ratchet
        if outbound == .replace || (outbound == .chooseIfMissing && state.outboundSessions[pair] == nil) {
            state.outboundSessions[pair] = ratchet.sessionID
        }
        let prefix = "\(pair)|"
        let active = sessionKey(pair, state.outboundSessions[pair] ?? "")
        let removable = state.ratchets.keys.filter { $0.hasPrefix(prefix) && $0 != active && $0 != key }.sorted()
        let total = state.ratchets.keys.filter { $0.hasPrefix(prefix) }.count
        for candidate in removable.prefix(max(0, total - 8)) {
            state.ratchets.removeValue(forKey: candidate)
        }
    }

    private func remember(map: inout [String: Data], order: inout [String], id: String, key: Data) {
        map[id] = key
        order.removeAll { $0 == id }
        order.append(id)
        while order.count > keyCacheLimit {
            if let removed = order.first {
                order.removeFirst()
                map.removeValue(forKey: removed)
            }
        }
    }

    private func load(username: String) throws -> RatchetState {
        guard let data = try keychain.read(account(username)) else { return RatchetState() }
        return try JSONDecoder().decode(RatchetState.self, from: data)
    }

    private func save(_ state: RatchetState, username: String) throws {
        try keychain.write(try JSONEncoder().encode(state), account: account(username))
    }

    private func account(_ username: String) -> String { "ratchet.v2.\(username.lowercased())" }
    private func pairID(_ conversation: String, _ local: String, _ remote: String) -> String { "\(conversation):\(local):\(remote)" }
    private func sessionKey(_ pair: String, _ session: String) -> String { "\(pair)|\(session)" }
    private func outboundCacheID(_ c: String, _ local: String, _ remote: String, _ session: String, _ number: Int) -> String { "\(c):\(local):\(remote):\(session):\(number)" }
    private func inboundCacheID(_ c: String, _ sender: String, _ local: String, _ session: String, _ number: Int) -> String { "\(c):\(sender):\(local):\(session):\(number)" }
    private func randomSessionID() -> String { (0..<16).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined() }
}

enum RatchetError: LocalizedError {
    case unverifiedPeer
    case missingPeerPreKey
    case invalidSignedPreKey
    case invalidPublicKey
    case missingSignedPreKey
    case missingOneTimePreKey
    case missingSenderDeviceKey
    case missingSession
    case missingSentMessageKey
    case invalidEnvelope
    case invalidAAD
    case invalidPlaintext
    case replayedMessage
    case messageGapTooLarge
    case selfTestFailed

    var errorDescription: String? {
        switch self {
        case .unverifiedPeer: return "안전번호가 확인되지 않은 장치에는 메시지를 보낼 수 없습니다."
        case .missingPeerPreKey: return "상대 장치의 PreKey가 준비되지 않았습니다."
        case .invalidSignedPreKey: return "상대 Signed PreKey 서명이 올바르지 않습니다."
        case .invalidPublicKey: return "장치 공개키 형식이 올바르지 않습니다."
        case .missingSignedPreKey: return "이 메시지에 필요한 Signed PreKey가 없습니다."
        case .missingOneTimePreKey: return "이 메시지에 필요한 One-Time PreKey가 없습니다."
        case .missingSenderDeviceKey: return "보낸 장치의 공개키를 찾을 수 없습니다."
        case .missingSession: return "Ratchet 세션을 찾을 수 없습니다."
        case .missingSentMessageKey: return "이 iPhone에 보낸 메시지 키가 없습니다."
        case .invalidEnvelope: return "암호화 메시지 형식이 올바르지 않습니다."
        case .invalidAAD: return "메시지 인증 메타데이터가 올바르지 않습니다."
        case .invalidPlaintext: return "복호화 결과가 텍스트가 아닙니다."
        case .replayedMessage: return "재전송되거나 오래된 Ratchet 메시지입니다."
        case .messageGapTooLarge: return "Ratchet 메시지 간격이 허용 범위를 넘었습니다."
        case .selfTestFailed: return "E2EE 프로토콜 자체 검사에 실패했습니다."
        }
    }
}
