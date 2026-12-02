import Foundation

@main
enum FileCryptoCheck {
    static func main() throws {
        if let path = CommandLine.arguments.dropFirst().first {
            let v = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: URL(fileURLWithPath: path)))
            let shared = FileMessageEnvelope(kind: "file", fileId: "11111111-1111-4111-8111-111111111111",
                fileName: "shared.txt", mimeType: "text/plain", size: Int(v["fileSize"]!)!,
                sha256: v["fileHash"]!, fileKey: v["fileKey"]!, fileNonce: v["fileNonce"]!)
            let decoded = try FileCrypto.decrypt(Data(base64Encoded: v["fileCiphertext"]!)!, envelope: shared)
            precondition(String(decoding: decoded, as: UTF8.self) == v["filePlaintext"])
        }
        let plaintext = Data("AKFES encrypted file compatibility check".utf8)
        let encrypted = try FileCrypto.encrypt(plaintext)
        let envelope = FileMessageEnvelope(
            kind: "file",
            fileId: "11111111-1111-4111-8111-111111111111",
            fileName: "security-notes.txt",
            mimeType: "text/plain",
            size: plaintext.count,
            sha256: encrypted.plaintextSHA256.base64EncodedString(),
            fileKey: encrypted.key.base64EncodedString(),
            fileNonce: encrypted.nonce.base64EncodedString()
        )
        let encoded = try JSONEncoder().encode(envelope)
        let decoded = try FileMessageEnvelope.decode(String(decoding: encoded, as: UTF8.self))
        let opened = try FileCrypto.decrypt(encrypted.ciphertext, envelope: decoded)
        precondition(opened == plaintext)
        precondition(FileMessageEnvelope.safeFileName("../bad:name.txt") == ".._bad_name.txt")

        var tampered = encrypted.ciphertext
        tampered[tampered.startIndex] ^= 1
        do {
            _ = try FileCrypto.decrypt(tampered, envelope: envelope)
            preconditionFailure("Tampered ciphertext must not decrypt")
        } catch {
            // AES-GCM authentication failure is expected.
        }

        let wrongHash = FileMessageEnvelope(
            kind: envelope.kind,
            fileId: envelope.fileId,
            fileName: envelope.fileName,
            mimeType: envelope.mimeType,
            size: envelope.size,
            sha256: Data(repeating: 0, count: 32).base64EncodedString(),
            fileKey: envelope.fileKey,
            fileNonce: envelope.fileNonce
        )
        do {
            _ = try FileCrypto.decrypt(encrypted.ciphertext, envelope: wrongHash)
            preconditionFailure("Wrong plaintext hash must be rejected")
        } catch FileCryptoError.integrityFailure {
            print("Encrypted file round-trip and tamper checks passed")
        }
    }
}
