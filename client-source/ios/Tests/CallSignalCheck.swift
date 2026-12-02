import Foundation

@main
enum CallSignalCheck {
    static func main() throws {
        // Public test vectors signed independently by Node's Ed25519 implementation
        // over the production TypeScript callSignalPayload, including CRLF SDP and null ICE fields.
        let identity = "7UjPkJ9MBLq35SMZBWsy7rlVaqNFXxUKEotKJzIlooU="
        let json = #"[{"conversation_id":"11111111-1111-4111-8111-111111111111","call_id":"22222222-2222-4222-8222-222222222222","sender_device_id":"33333333-3333-4333-8333-333333333333","type":"call_offer","media":"video","description":{"type":"offer","sdp":"v=0\r\na=fingerprint:sha-256 AA:BB\r\n"},"signature":"/QOYgQl1btqqeYL76Jsze4DJZd17H8T3hNwcaw9bZpQtiEeqDE5XHBqunrYxuz8jQ3YQej6Wo1y9s5A8WJhyBw=="},{"conversation_id":"11111111-1111-4111-8111-111111111111","call_id":"22222222-2222-4222-8222-222222222222","sender_device_id":"33333333-3333-4333-8333-333333333333","type":"call_ice","candidate":{"candidate":"candidate:1 1 udp 2122260223 192.0.2.1 54321 typ host","sdpMid":"0","sdpMLineIndex":0,"usernameFragment":null},"signature":"5lOns3eiVwXFVd1QB1OzPzOKlvesIjUhMkjmhyjnAW/y0KPpRMHaxBCATxe0GTh8zq0t1BnlQdnfF81Y2kMZAg=="}]"#
        let signals = try JSONDecoder().decode([CallSignal].self, from: Data(json.utf8))
        for signal in signals { try signal.verify(identityPublicKey: identity) }
        var changed = signals[0]; changed.media = "audio"
        expectRejected(changed, identity)
        changed = signals[0]; changed.description = .init(type: "offer", sdp: "attacker")
        expectRejected(changed, identity)
        changed = signals[1]; changed.signature = nil
        expectRejected(changed, identity)
        changed = signals[1]; changed.senderDeviceID = "other-device"
        expectRejected(changed, identity)
        print("Web/iOS signed SDP and ICE compatibility; tampering and unsigned signals rejected")
    }
    static func expectRejected(_ signal: CallSignal, _ identity: String) {
        do { try signal.verify(identityPublicKey: identity); preconditionFailure("Untrusted call signal accepted") } catch { }
    }
}
