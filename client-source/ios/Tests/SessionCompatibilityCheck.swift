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
        let login = Data(#"{"user_id":"u","username":"user","device_id":"d","session_token":"test","is_new_device":true,"requires_approval":false,"key_changed":false,"bootstrap_required":false,"registration_resumed":false,"arduino_setup_required":true}"#.utf8)
        let decoder = JSONDecoder()
        let older = try decoder.decode(AuthResponse.self, from: login).session()
        precondition(older.arduinoDeviceApproval == nil && !older.requiresApproval)
        var pending = try JSONSerialization.jsonObject(with: login) as! [String: Any]
        pending["arduino_device_approval"] = true
        pending["requires_approval"] = true
        pending["arduino_setup_required"] = false
        pending["approval_code"] = "A1B2C3D4"
        let newLogin = try decoder.decode(AuthResponse.self, from: JSONSerialization.data(withJSONObject: pending)).session()
        let cached = try decoder.decode(AuthSession.self, from: JSONEncoder().encode(newLogin))
        precondition(cached.arduinoDeviceApproval == true && cached.requiresApproval && cached.approvalCode == "A1B2C3D4")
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
