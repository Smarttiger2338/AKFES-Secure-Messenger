import CryptoKit
import Foundation

// Exercise the app's actual API client against the Mac's isolated local server.
// Keys stay in memory; this check does not modify the user's Keychain.
@main
enum LocalConversationFlowCheck {
    static func main() async throws {
        guard CommandLine.arguments.count == 2 else {
            fatalError("Pass the local invitation file path")
        }
        let invite = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let client = try APIClient()
        let suffix = UUID().uuidString.lowercased().prefix(8)
        let password = "AKFES-Swift-Integration-2026!"
        let aliceName = "iosflow-a-\(suffix)", bobName = "iosflow-b-\(suffix)"
        let aliceKey = Curve25519.Signing.PrivateKey()
        let bobKey = Curve25519.Signing.PrivateKey()
        let aliceIdentity = try identity(aliceKey), bobIdentity = try identity(bobKey)
        let alice = try await client.register(username: aliceName, password: password,
            inviteCode: invite, identity: aliceIdentity).session()
        let bob = try await client.register(username: bobName, password: password,
            inviteCode: invite, identity: bobIdentity).session()
        precondition(!alice.requiresApproval && !bob.requiresApproval)
        let found = try await client.searchUsers(query: " \(bobName) ", session: alice)
        precondition(found.contains { $0.userID == bob.userID })
        let requested = try await client.createDirect(userID: bob.userID, session: alice)
        precondition(requested.requestStatus == "pending" && !requested.incomingRequest)
        precondition(requested.remoteMembers.contains { $0.userID == bob.userID })
        do {
            _ = try await client.acceptConversation(id: requested.id, session: alice)
            fatalError("A requester must not accept their own request")
        } catch APIRequestError.http(let status, _) { precondition(status == 403) }
        let incoming = try await client.listConversations(session: bob)
        precondition(incoming.contains { $0.id == requested.id && $0.incomingRequest })
        let accepted = try await client.acceptConversation(id: requested.id, session: bob)
        precondition(accepted.requestStatus == "accepted")
        let conversations = try await client.listConversations(session: alice)
        precondition(conversations.contains {
            $0.id == requested.id && $0.requestStatus == "accepted"
                && $0.remoteMembers.contains { $0.userID == bob.userID }
        })

        let third = try await client.register(username: "iosflow-c-\(suffix)", password: password,
            inviteCode: invite, identity: identity(Curve25519.Signing.PrivateKey())).session()
        let declined = try await client.createDirect(userID: third.userID, session: bob)
        try await client.rejectConversation(id: declined.id, session: third)
        let rejected = try await client.listConversations(session: bob)
        precondition(!rejected.contains { $0.id == declined.id }, "Declined requests must leave the active list")
        let previous = try await client.createDirect(userID: third.userID, session: bob)
        precondition(previous.id == declined.id && previous.requestStatus == "rejected")
        do {
            _ = try await client.acceptConversation(id: declined.id, session: third)
            fatalError("A rejected request must not become accepted")
        } catch APIRequestError.http(let status, _) { precondition(status == 409) }

        let challenge = try await client.challenge(username: aliceName, deviceID: alice.deviceID)
        let proof = try aliceKey.signature(for: Data(
            "AKFES-DEVICE-POP-v1|\(challenge.challengeID)|\(aliceName)|\(alice.deviceID)|\(challenge.nonce)".utf8
        )).base64EncodedString()
        let login = try await client.login(username: aliceName, password: password,
            deviceID: alice.deviceID, challengeID: challenge.challengeID, deviceProof: proof,
            identity: aliceIdentity)
        precondition(login.deviceID == alice.deviceID && !login.requiresApproval)
        let renewed = try await client.refreshSession(token: login.sessionToken)
        precondition(renewed.userID == alice.userID && renewed.deviceID == alice.deviceID)
        try await client.logout(token: renewed.sessionToken)
        do {
            _ = try await client.deviceStatus(token: renewed.sessionToken)
            fatalError("Logged-out credentials must be rejected")
        } catch APIRequestError.http(let status, _) { precondition(status == 401) }
        print("Native API: registration, search, request/accept/reject authorization, device proof, renewal and logout passed")
    }

    static func identity(_ key: Curve25519.Signing.PrivateKey) throws -> PublicDeviceIdentity {
        let device = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation.base64EncodedString()
        return PublicDeviceIdentity(
            identityPublicKey: key.publicKey.rawRepresentation.base64EncodedString(),
            devicePublicKey: device,
            deviceKeySignature: try key.signature(for: Data("AKFES-DEVICE-KEY-v1|\(device)".utf8)).base64EncodedString()
        )
    }
}
