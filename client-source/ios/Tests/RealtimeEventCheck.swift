import Foundation

@main
enum RealtimeEventCheck {
    static func main() throws {
        let json = #"{"type":"typing_start","conversation_id":"11111111-1111-4111-8111-111111111111","user_id":"22222222-2222-4222-8222-222222222222","expires_in_ms":5000}"#
        let event = try JSONDecoder().decode(RealtimeEvent.self, from: Data(json.utf8))
        precondition(event.type == "typing_start")
        precondition(event.conversationID == "11111111-1111-4111-8111-111111111111")
        precondition(event.userID == "22222222-2222-4222-8222-222222222222")
        precondition(event.expiresInMilliseconds == 5_000)
        print("Realtime typing event decoding passed")
    }
}
