import CryptoKit
import Foundation

struct PublicDeviceIdentity {
    let identityPublicKey: String
    let devicePublicKey: String
    let deviceKeySignature: String
}

struct DeviceIdentityStore {
    private let keychain = KeychainStore()

    func publicIdentity(username: String) throws -> PublicDeviceIdentity {
        let signingKey = try loadOrCreateSigningKey(username: username)
        let agreementKey = try loadOrCreateAgreementKey(username: username)
        let devicePublicKey = agreementKey.publicKey.rawRepresentation.base64EncodedString()
        let binding = Data("AKFES-DEVICE-KEY-v1|\(devicePublicKey)".utf8)
        let signature = try signingKey.signature(for: binding).base64EncodedString()
        return PublicDeviceIdentity(
            identityPublicKey: signingKey.publicKey.rawRepresentation.base64EncodedString(),
            devicePublicKey: devicePublicKey,
            deviceKeySignature: signature
        )
    }

    func signDeviceProof(challengeID: String, username: String, deviceID: String, nonce: String) throws -> String {
        let signingKey = try loadOrCreateSigningKey(username: username)
        let message = Data("AKFES-DEVICE-POP-v1|\(challengeID)|\(username)|\(deviceID)|\(nonce)".utf8)
        return try signingKey.signature(for: message).base64EncodedString()
    }

    func signCall(username: String, signal: CallSignal, deviceID: String) throws -> String {
        try loadOrCreateSigningKey(username: username)
            .signature(for: Data("AKFES-CALL-SIGNAL-v1|\(signal.payload(senderDeviceID: deviceID))".utf8))
            .base64EncodedString()
    }

    func signPreKey(username: String, keyID: Int, publicKey: Data) throws -> String {
        guard keyID >= 0, keyID <= 2_147_483_647, publicKey.count == 32 else {
            throw AuthError.invalidResponse
        }
        let signingKey = try loadOrCreateSigningKey(username: username)
        var bigEndianID = UInt32(keyID).bigEndian
        var message = Data(bytes: &bigEndianID, count: MemoryLayout<UInt32>.size)
        message.append(publicKey)
        return try signingKey.signature(for: message).base64EncodedString()
    }

    func agreementPrivateKey(username: String) throws -> Curve25519.KeyAgreement.PrivateKey {
        try loadOrCreateAgreementKey(username: username)
    }

    private func loadOrCreateSigningKey(username: String) throws -> Curve25519.Signing.PrivateKey {
        let identityKeyAccount = "device.identity.ed25519.\(username.lowercased())"
        if let stored = try keychain.read(identityKeyAccount) {
            return try Curve25519.Signing.PrivateKey(rawRepresentation: stored)
        }
        let key = Curve25519.Signing.PrivateKey()
        try keychain.write(key.rawRepresentation, account: identityKeyAccount)
        return key
    }

    private func loadOrCreateAgreementKey(username: String) throws -> Curve25519.KeyAgreement.PrivateKey {
        let agreementKeyAccount = "device.agreement.x25519.\(username.lowercased())"
        if let stored = try keychain.read(agreementKeyAccount) {
            return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: stored)
        }
        let key = Curve25519.KeyAgreement.PrivateKey()
        try keychain.write(key.rawRepresentation, account: agreementKeyAccount)
        return key
    }
}
