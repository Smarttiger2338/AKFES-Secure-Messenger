import Foundation

@main
enum SessionCompatibilityCheck {
    static func main() throws {
        let credentials = SessionCredentials.shared
        credentials.begin("original")
        let snapshot = AuthSession(userID: "u", username: "user", deviceID: "d", token: "original",
            requiresApproval: false, bootstrapRequired: false, arduinoSetupRequired: false, approvalCode: nil)
        credentials.renew(from: "original", to: "renewed")
        precondition(snapshot.token == "renewed", "Open message stores must use renewed credentials")
        credentials.renew(from: "unrelated-account", to: "bad")
        precondition(snapshot.token == "renewed")
        credentials.clear()
        credentials.begin("another-login")
        precondition(snapshot.token == "original", "An old store must not inherit a new account/session")
        let restored = try JSONDecoder().decode(AuthSession.self, from: JSONEncoder().encode(snapshot))
        precondition(restored == snapshot, "Existing Keychain JSON format must remain compatible")
        let exp = Data(#"{"exp":2000000000}"#.utf8).base64EncodedString()
        precondition(AuthSession.expiration(of: "header.\(exp).signature")?.timeIntervalSince1970 == 2_000_000_000)
        precondition(AuthSession.expiration(of: "malformed") == nil)
        let oldPage = try JSONDecoder().decode(MessageListResponse.self,
            from: Data(#"{"messages":[],"has_more":true}"#.utf8))
        precondition(oldPage.hasMore && oldPage.sessionStarts.isEmpty)
        let newPage = try JSONDecoder().decode(MessageListResponse.self,
            from: Data(#"{"messages":[],"has_more":false,"session_starts":[]}"#.utf8))
        precondition(!newPage.hasMore)
        credentials.clear()
        print("Session renewal, logout isolation, Keychain and old/new page decoding passed")
    }
}
