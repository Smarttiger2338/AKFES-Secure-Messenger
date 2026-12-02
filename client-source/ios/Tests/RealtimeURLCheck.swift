import Foundation

@main
enum RealtimeURLCheck {
    static func main() throws {
        let derived = try APIClient.webSocketURL(
            configuredWebSocket: nil,
            configuredAPI: "https://api.akfes.example/control",
            allowLocalFallback: false
        )
        precondition(derived.absoluteString == "wss://api.akfes.example/ws")

        let explicit = try APIClient.webSocketURL(
            configuredWebSocket: "wss://realtime.akfes.example/ignored-path",
            configuredAPI: "https://api.akfes.example",
            allowLocalFallback: false
        )
        precondition(explicit.absoluteString == "wss://realtime.akfes.example/ws")

        let local = try APIClient.webSocketURL(
            configuredWebSocket: nil,
            configuredAPI: nil,
            allowLocalFallback: true
        )
        precondition(local.absoluteString == "ws://127.0.0.1:18001/ws")

        for unsafe in [
            "ws://api.akfes.example",
            "ws://127.0.0.1:8000",
            "wss://user:secret@api.akfes.example",
            "wss://api.akfes.example?token=secret"
        ] {
            do {
                _ = try APIClient.webSocketURL(
                    configuredWebSocket: unsafe,
                    configuredAPI: nil,
                    allowLocalFallback: false
                )
                preconditionFailure("Unsafe realtime URL must be rejected: \(unsafe)")
            } catch AuthError.invalidConfiguration {
                continue
            }
        }

        print("Realtime URL policy passed")
    }
}
