import Foundation

@main
enum RatchetProtocolVectorCheck {
    static func main() throws {
        let vector = try CommandLine.arguments.dropFirst().first.map { try Data(contentsOf: URL(fileURLWithPath: $0)) }
        let selfTestPassed = try RatchetEngine.protocolSelfTest(interoperabilityVector: vector)
        precondition(selfTestPassed, "Ratchet self-test failed")
        let aad = try RatchetEngine.buildMessageAAD(
            conversationID: "11111111-1111-4111-8111-111111111111",
            senderDeviceID: "22222222-2222-4222-8222-222222222222",
            recipientDeviceID: "33333333-3333-4333-8333-333333333333",
            logicalMessageID: "44444444-4444-4444-8444-444444444444",
            sessionID: "00112233445566778899aabbccddeeff",
            messageNumber: 7,
            messageType: "secret_file"
        )
        let expected = "AKFES-E2EE-v4|11111111-1111-4111-8111-111111111111|22222222-2222-4222-8222-222222222222|33333333-3333-4333-8333-333333333333|44444444-4444-4444-8444-444444444444|00112233445566778899aabbccddeeff|7|secret_file"
        precondition(String(data: aad, encoding: .utf8) == expected, "E2EE v4 AAD vector changed")

        do {
            _ = try RatchetEngine.buildMessageAAD(
                conversationID: "bad|id",
                senderDeviceID: "s",
                recipientDeviceID: "r",
                logicalMessageID: "l",
                sessionID: "0011223344556677",
                messageNumber: 0,
                messageType: "text"
            )
            preconditionFailure("AAD delimiters must be rejected")
        } catch RatchetError.invalidAAD {
            print("AAD protocol vector passed")
        }
    }
}
