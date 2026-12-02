import CryptoKit
import Foundation

enum PeerTrustStatus: String, Codable {
    case unverified
    case verified
    case changed
}

struct PeerDeviceTrust: Identifiable, Equatable {
    let peerUserID: String
    let peerName: String
    let deviceID: String
    let identityPublicKey: String
    let devicePublicKey: String
    let safetyNumber: String
    let fingerprint: String
    let status: PeerTrustStatus
    let verifiedAt: Date?

    var id: String { "\(peerUserID):\(deviceID)" }
}

private struct StoredTrust: Codable {
    var pinnedIdentityPublicKey: String
    var localIdentityPublicKey: String?
    var verified: Bool
    var verifiedAt: Date?
}

private struct StoredTrustState: Codable {
    var records: [String: StoredTrust]
}

struct TrustStore {
    private let keychain = KeychainStore()
    private let identityStore = DeviceIdentityStore()

    func evaluate(
        localUsername: String,
        peerUserID: String,
        peerName: String,
        device: DeviceKeyInfo
    ) throws -> PeerDeviceTrust {
        guard let devicePublicKey = device.devicePublicKey,
              let deviceSignature = device.deviceKeySignature else {
            throw TrustError.missingDeviceBinding
        }
        try verifyDeviceBinding(
            identityPublicKey: device.identityPublicKey,
            devicePublicKey: devicePublicKey,
            signature: deviceSignature
        )
        let localIdentity = try identityStore.publicIdentity(username: localUsername).identityPublicKey
        let safetyNumber = try Self.makeSafetyNumber(local: localIdentity, remote: device.identityPublicKey)
        let key = recordKey(peerUserID: peerUserID, deviceID: device.deviceID)
        var state = try load(localUsername: localUsername)
        let stored = state.records[key]
        if stored == nil {
            state.records[key] = StoredTrust(
                pinnedIdentityPublicKey: device.identityPublicKey,
                localIdentityPublicKey: localIdentity,
                verified: false,
                verifiedAt: nil
            )
            try save(state, localUsername: localUsername)
        }
        let changed = stored.map { $0.pinnedIdentityPublicKey != device.identityPublicKey } ?? false
        let localChanged = stored.map { $0.localIdentityPublicKey != localIdentity } ?? false
        let status: PeerTrustStatus = changed ? .changed : ((stored?.verified ?? false) && !localChanged ? .verified : .unverified)
        return PeerDeviceTrust(
            peerUserID: peerUserID,
            peerName: peerName,
            deviceID: device.deviceID,
            identityPublicKey: device.identityPublicKey,
            devicePublicKey: devicePublicKey,
            safetyNumber: safetyNumber,
            fingerprint: try fingerprint(device.identityPublicKey),
            status: status,
            verifiedAt: changed ? nil : stored?.verifiedAt
        )
    }

    func confirm(localUsername: String, trust: PeerDeviceTrust, enteredNumber: String) throws -> PeerDeviceTrust {
        let expected = trust.safetyNumber.filter(\.isNumber)
        let entered = enteredNumber.filter(\.isNumber)
        guard entered == expected else { throw TrustError.safetyNumberMismatch }
        var state = try load(localUsername: localUsername)
        let now = Date()
        let localIdentity = try identityStore.publicIdentity(username: localUsername).identityPublicKey
        state.records[recordKey(peerUserID: trust.peerUserID, deviceID: trust.deviceID)] = StoredTrust(
            pinnedIdentityPublicKey: trust.identityPublicKey,
            localIdentityPublicKey: localIdentity,
            verified: true,
            verifiedAt: now
        )
        try save(state, localUsername: localUsername)
        return PeerDeviceTrust(
            peerUserID: trust.peerUserID,
            peerName: trust.peerName,
            deviceID: trust.deviceID,
            identityPublicKey: trust.identityPublicKey,
            devicePublicKey: trust.devicePublicKey,
            safetyNumber: trust.safetyNumber,
            fingerprint: trust.fingerprint,
            status: .verified,
            verifiedAt: now
        )
    }

    private func verifyDeviceBinding(identityPublicKey: String, devicePublicKey: String, signature: String) throws {
        guard let identityData = Data(base64Encoded: identityPublicKey), identityData.count == 32,
              let deviceData = Data(base64Encoded: devicePublicKey), deviceData.count == 32,
              let signatureData = Data(base64Encoded: signature), signatureData.count == 64 else {
            throw TrustError.invalidDeviceBinding
        }
        let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: identityData)
        let message = Data("AKFES-DEVICE-KEY-v1|\(devicePublicKey)".utf8)
        guard publicKey.isValidSignature(signatureData, for: message) else {
            throw TrustError.invalidDeviceBinding
        }
    }

    static func makeSafetyNumber(local: String, remote: String) throws -> String {
        guard let localData = Data(base64Encoded: local), localData.count == 32,
              let remoteData = Data(base64Encoded: remote), remoteData.count == 32 else {
            throw TrustError.invalidIdentityKey
        }
        let first = localData.lexicographicallyPrecedes(remoteData) ? localData : remoteData
        let second = first == localData ? remoteData : localData
        let digest = Data(SHA256.hash(data: first + second))
        return stride(from: 0, to: 30, by: 3).map { index in
            let value = (Int(digest[index]) << 16) | (Int(digest[index + 1]) << 8) | Int(digest[index + 2])
            return String(format: "%04d", value % 10_000)
        }.joined(separator: " ")
    }

    private func fingerprint(_ identity: String) throws -> String {
        guard let data = Data(base64Encoded: identity), data.count == 32 else {
            throw TrustError.invalidIdentityKey
        }
        return SHA256.hash(data: data).prefix(6).map { String(format: "%02X", $0) }
            .chunked(into: 2)
            .map { $0.joined() }
            .joined(separator: " · ")
    }

    private func load(localUsername: String) throws -> StoredTrustState {
        guard let data = try keychain.read(account(localUsername)) else {
            return StoredTrustState(records: [:])
        }
        return try JSONDecoder().decode(StoredTrustState.self, from: data)
    }

    private func save(_ state: StoredTrustState, localUsername: String) throws {
        try keychain.write(try JSONEncoder().encode(state), account: account(localUsername))
    }

    private func recordKey(peerUserID: String, deviceID: String) -> String {
        "\(peerUserID):\(deviceID)"
    }

    private func account(_ username: String) -> String {
        "peer.trust.\(username.lowercased())"
    }
}

enum TrustError: LocalizedError {
    case missingDeviceBinding
    case invalidDeviceBinding
    case invalidIdentityKey
    case safetyNumberMismatch

    var errorDescription: String? {
        switch self {
        case .missingDeviceBinding: return "상대 장치의 키 결속 정보가 없습니다."
        case .invalidDeviceBinding: return "상대 장치 공개키의 Identity 서명이 올바르지 않습니다."
        case .invalidIdentityKey: return "상대 장치의 Identity Key 형식이 올바르지 않습니다."
        case .safetyNumberMismatch: return "입력한 안전번호가 현재 장치키와 일치하지 않습니다."
        }
    }
}

private extension Array {
    func chunked(into size: Int) -> [[Element]] {
        guard size > 0 else { return [] }
        return stride(from: 0, to: count, by: size).map {
            Array(self[$0..<Swift.min($0 + size, count)])
        }
    }
}
