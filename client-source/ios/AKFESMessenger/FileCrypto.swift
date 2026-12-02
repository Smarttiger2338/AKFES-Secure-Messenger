import CryptoKit
import Foundation

struct FileMessageEnvelope: Codable, Equatable {
    let kind: String
    let fileId: String
    let fileName: String
    let mimeType: String
    let size: Int
    let sha256: String
    let fileKey: String
    let fileNonce: String

    static func decode(_ value: String) throws -> FileMessageEnvelope {
        guard let data = value.data(using: .utf8) else { throw FileCryptoError.invalidEnvelope }
        let envelope = try JSONDecoder().decode(FileMessageEnvelope.self, from: data)
        guard envelope.kind == "file",
              UUID(uuidString: envelope.fileId) != nil,
              envelope.size >= 0, envelope.size <= FileCrypto.maximumPlaintextBytes,
              envelope.fileName == safeFileName(envelope.fileName),
              !envelope.mimeType.isEmpty, envelope.mimeType.utf8.count <= 255,
              !envelope.mimeType.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              Data(base64Encoded: envelope.fileKey)?.count == 32,
              Data(base64Encoded: envelope.fileNonce)?.count == 12,
              Data(base64Encoded: envelope.sha256)?.count == 32 else {
            throw FileCryptoError.invalidEnvelope
        }
        return envelope
    }

    static func safeFileName(_ value: String) -> String {
        let forbidden = CharacterSet(charactersIn: "\\/:*?\"<>|").union(.controlCharacters)
        let cleaned = value.unicodeScalars.map { forbidden.contains($0) ? "_" : String($0) }
            .joined()
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String((cleaned.isEmpty ? "encrypted-file" : cleaned).prefix(180))
    }
}

struct EncryptedFilePayload {
    let ciphertext: Data
    let key: Data
    let nonce: Data
    let plaintextSHA256: Data
}

enum FileCrypto {
    static let maximumPlaintextBytes = 25 * 1024 * 1024

    static func encrypt(_ plaintext: Data) throws -> EncryptedFilePayload {
        guard plaintext.count <= maximumPlaintextBytes else { throw FileCryptoError.fileTooLarge }
        let key = SymmetricKey(size: .bits256)
        let sealed = try AES.GCM.seal(plaintext, using: key)
        let ciphertext = sealed.ciphertext + sealed.tag
        return EncryptedFilePayload(
            ciphertext: ciphertext,
            key: key.withUnsafeBytes { Data($0) },
            nonce: sealed.nonce.withUnsafeBytes { Data($0) },
            plaintextSHA256: Data(SHA256.hash(data: plaintext))
        )
    }

    static func decrypt(_ ciphertext: Data, envelope: FileMessageEnvelope) throws -> Data {
        guard ciphertext.count >= 16,
              let key = Data(base64Encoded: envelope.fileKey), key.count == 32,
              let nonce = Data(base64Encoded: envelope.fileNonce), nonce.count == 12,
              let expectedHash = Data(base64Encoded: envelope.sha256), expectedHash.count == 32 else {
            throw FileCryptoError.invalidEnvelope
        }
        let sealed = try AES.GCM.SealedBox(
            nonce: AES.GCM.Nonce(data: nonce),
            ciphertext: ciphertext.dropLast(16),
            tag: ciphertext.suffix(16)
        )
        let plaintext = try AES.GCM.open(sealed, using: SymmetricKey(data: key))
        guard plaintext.count == envelope.size,
              Data(SHA256.hash(data: plaintext)) == expectedHash else {
            throw FileCryptoError.integrityFailure
        }
        return plaintext
    }
}

enum FileCryptoError: LocalizedError {
    case fileTooLarge
    case invalidEnvelope
    case integrityFailure

    var errorDescription: String? {
        switch self {
        case .fileTooLarge: return "파일은 25 MiB 이하만 보낼 수 있습니다."
        case .invalidEnvelope: return "암호화 파일 정보가 올바르지 않습니다."
        case .integrityFailure: return "파일 무결성 검증에 실패했습니다."
        }
    }
}
