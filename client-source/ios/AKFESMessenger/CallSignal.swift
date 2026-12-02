import CryptoKit
import Foundation

/// Wire format shared with client/src/call-signal.ts and the realtime server.
struct CallSignal: Codable, Equatable, Sendable {
    struct Description: Codable, Equatable, Sendable { let type: String; let sdp: String }
    struct Candidate: Codable, Equatable, Sendable {
        let candidate: String
        let sdpMid: String?
        let sdpMLineIndex: Int?
        let usernameFragment: String?
    }
    var type: String
    let conversationID: String
    let callID: String
    var senderDeviceID: String?
    var targetDeviceID: String?
    var media: String?
    var description: Description?
    var candidate: Candidate?
    var signature: String?

    enum CodingKeys: String, CodingKey {
        case type, media, description, candidate, signature
        case conversationID = "conversation_id", callID = "call_id"
        case senderDeviceID = "sender_device_id", targetDeviceID = "target_device_id"
    }

    func payload(senderDeviceID: String) -> String {
        var body = ""
        if let description { body = "\(description.type)|\(description.sdp)" }
        else if let candidate {
            let values: [Any] = [candidate.candidate, candidate.sdpMid as Any? ?? NSNull(),
                                 candidate.sdpMLineIndex as Any? ?? NSNull(), candidate.usernameFragment as Any? ?? NSNull()]
            body = String(data: try! JSONSerialization.data(withJSONObject: values, options: [.withoutEscapingSlashes]), encoding: .utf8)!
        }
        return "\(callID)|\(conversationID)|\(type)|\(senderDeviceID)|\(body)|\(media ?? "")"
    }

    func verify(identityPublicKey: String) throws {
        guard let senderDeviceID, let signature, let raw = Data(base64Encoded: signature), raw.count == 64,
              let identity = Data(base64Encoded: identityPublicKey), identity.count == 32,
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: identity),
              key.isValidSignature(raw, for: Data("AKFES-CALL-SIGNAL-v1|\(payload(senderDeviceID: senderDeviceID))".utf8)) else {
            throw CallError.message("통화 신호의 장치 서명을 확인할 수 없습니다.")
        }
    }
}

enum CallError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let value) = self { return value }; return nil }
}
