import Foundation

@main struct ReplyCompatibilityCheck {
    static func main() throws {
        let sender = "31b92612-dcef-421c-811a-6c06396246a4"
        let original = "fedcba98-7654-4321-8abc-0123456789ab"
        let enclosing = "00112233-4455-4677-8899-aabbccddeeff"
        let token = "MbkmEtzvQhyBGmwGOWJGpP7cuph2VEMhirwBI0VniasAESIzRFVGd4iZqrvM3e7_"
        let reference = ReplyReference(senderDeviceID: sender, logicalMessageID: original)!
        let encoded = try reference.token(for: enclosing.uppercased())
        precondition(encoded == token)
        precondition(ReplyReference.decode(token, for: enclosing) == reference)
        precondition(ReplyReference(senderDeviceID: "older-device", logicalMessageID: original) == nil)
        precondition(ReplyReference(senderDeviceID: sender, logicalMessageID: "legacy") == nil)
        precondition(ReplyReference(senderDeviceID: sender + "\u{0}", logicalMessageID: original) == nil)
        precondition(ReplyReference.decode(token, for: enclosing + "\u{0}") == nil)
        let body = "여기서 이어서 할게요. 🔐\n둘째 줄입니다."
        let text = try reference.encodeText(body, enclosingID: enclosing)
        let expected = body + "\n\n↪ akfes:reply:v1:" + token
        precondition(text == expected)
        let decoded = ReplyReference.decodeText(text, enclosingID: enclosing)
        precondition(decoded.body == body && decoded.reference == reference)
        for literal in [body, expected + " ", expected + "\n", expected + "=", String(expected.dropLast()) + "!",
                        "\n\n↪ akfes:reply:v1:" + token] {
            let result = ReplyReference.decodeText(literal, enclosingID: enclosing)
            precondition(result.body == literal && result.reference == nil)
        }
        precondition(ReplyReference.decodeText(text, enclosingID: sender).body == text)
        precondition((try? reference.token(for: original)) == nil)
        let repeated = try reference.encodeText(text, enclosingID: enclosing)
        precondition(ReplyReference.decodeText(repeated, enclosingID: enclosing).body == text)

        let zero32 = Data(repeating: 0, count: 32).base64EncodedString()
        let file = FileMessageEnvelope(kind: "file", fileId: enclosing, fileName: "보고서.txt", mimeType: "text/plain",
            size: 10, sha256: zero32, fileKey: zero32, fileNonce: Data(repeating: 0, count: 12).base64EncodedString())
        let bytes = try JSONEncoder().encode(FileReplyPayload(file: file, token: token))
        let json = String(decoding: bytes, as: UTF8.self)
        let opened = try FileMessageEnvelope.decode(json)
        precondition(opened == file && FileReplyPayload.reference(in: json, enclosingID: enclosing) == reference)
        var object = try JSONSerialization.jsonObject(with: bytes) as! [String: Any]
        object["akfesReply"] = 123
        let malformed = String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
        let legacy = try FileMessageEnvelope.decode(malformed)
        precondition(legacy == file && FileReplyPayload.reference(in: malformed, enclosingID: enclosing) == nil)
        print("Web/iOS reply token, literal text and file compatibility passed.")
    }
}
