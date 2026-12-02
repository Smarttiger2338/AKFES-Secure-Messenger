import CryptoKit
import Foundation

struct PublicPreKey: Encodable {
    let keyID: Int
    let publicKey: String
    let signature: String?
    let kind: String

    enum CodingKeys: String, CodingKey {
        case keyID = "key_id"
        case publicKey = "public_key"
        case signature, kind
    }
}

struct PublicPreKeyBundle {
    let prekeys: [PublicPreKey]
}

private struct StoredPreKey: Codable {
    let keyID: Int
    let privateKey: Data
    let createdAt: Date

    var publicKey: Data {
        get throws {
            try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
                .publicKey.rawRepresentation
        }
    }
}

private struct PreKeyState: Codable {
    var signed: StoredPreKey
    var signedSignature: String
    var previousSigned: [StoredPreKey]
    var oneTime: [StoredPreKey]
    var nextOneTimeID: Int
}

struct PreKeyStore {
    private let keychain = KeychainStore()
    private let identity = DeviceIdentityStore()
    private let targetCount = 20
    private let rotationInterval: TimeInterval = 14 * 24 * 60 * 60

    func ensureBundle(username: String, now: Date = Date()) throws -> PublicPreKeyBundle {
        var state = try loadOrCreate(username: username, now: now)
        if now.timeIntervalSince(state.signed.createdAt) >= rotationInterval {
            state.previousSigned.append(state.signed)
            state.previousSigned = Array(state.previousSigned.suffix(3))
            let nextID = state.signed.keyID + 1
            state.signed = makeKey(id: nextID, now: now)
            state.signedSignature = try identity.signPreKey(
                username: username,
                keyID: nextID,
                publicKey: state.signed.publicKey
            )
        }
        while state.oneTime.count < targetCount {
            state.oneTime.append(makeKey(id: state.nextOneTimeID, now: now))
            state.nextOneTimeID += 1
        }
        try save(state, username: username)

        let signed = PublicPreKey(
            keyID: state.signed.keyID,
            publicKey: try state.signed.publicKey.base64EncodedString(),
            signature: state.signedSignature,
            kind: "signed"
        )
        let oneTime = try state.oneTime.map {
            PublicPreKey(
                keyID: $0.keyID,
                publicKey: try $0.publicKey.base64EncodedString(),
                signature: nil,
                kind: "one_time"
            )
        }
        return PublicPreKeyBundle(prekeys: [signed] + oneTime)
    }

    func consumeOneTimePreKey(username: String, keyID: Int) throws {
        var state = try loadOrCreate(username: username, now: Date())
        state.oneTime.removeAll { $0.keyID == keyID }
        try save(state, username: username)
    }

    func signedPrivateKey(username: String, keyID: Int) throws -> Curve25519.KeyAgreement.PrivateKey {
        let state = try loadOrCreate(username: username, now: Date())
        let candidates = [state.signed] + state.previousSigned
        guard let key = candidates.first(where: { $0.keyID == keyID }) else {
            throw RatchetError.missingSignedPreKey
        }
        return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: key.privateKey)
    }

    func oneTimePrivateKey(username: String, keyID: Int) throws -> Curve25519.KeyAgreement.PrivateKey {
        let state = try loadOrCreate(username: username, now: Date())
        guard let key = state.oneTime.first(where: { $0.keyID == keyID }) else {
            throw RatchetError.missingOneTimePreKey
        }
        return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: key.privateKey)
    }

    private func loadOrCreate(username: String, now: Date) throws -> PreKeyState {
        if let data = try keychain.read(account(username)) {
            return try JSONDecoder().decode(PreKeyState.self, from: data)
        }
        let signed = makeKey(id: 1, now: now)
        let signature = try identity.signPreKey(
            username: username,
            keyID: signed.keyID,
            publicKey: signed.publicKey
        )
        let oneTime = (0..<targetCount).map { makeKey(id: 1000 + $0, now: now) }
        let state = PreKeyState(
            signed: signed,
            signedSignature: signature,
            previousSigned: [],
            oneTime: oneTime,
            nextOneTimeID: 1000 + targetCount
        )
        try save(state, username: username)
        return state
    }

    private func makeKey(id: Int, now: Date) -> StoredPreKey {
        let key = Curve25519.KeyAgreement.PrivateKey()
        return StoredPreKey(keyID: id, privateKey: key.rawRepresentation, createdAt: now)
    }

    private func save(_ state: PreKeyState, username: String) throws {
        try keychain.write(try JSONEncoder().encode(state), account: account(username))
    }

    private func account(_ username: String) -> String {
        "prekeys.x25519.\(username.lowercased())"
    }
}
