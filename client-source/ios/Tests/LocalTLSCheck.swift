import Foundation
import Security

@main
enum LocalTLSCheck {
    static func main() throws {
        guard CommandLine.arguments.count == 5 else { fatalError("Pass CA, leaf, unrelated CA, and expected host") }
        let anchor = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        let leaf = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))
        let other = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[3]))
        let host = CommandLine.arguments[4]
        func trust() -> SecTrust {
            let certificate = SecCertificateCreateWithData(nil, leaf as CFData)!
            var value: SecTrust?
            precondition(SecTrustCreateWithCertificates(certificate, SecPolicyCreateSSL(true, host as CFString), &value) == errSecSuccess)
            return value!
        }
        precondition(LocalDevelopmentTLS.evaluate(trust(), host: host, expectedHost: host, anchor: anchor))
        precondition(!LocalDevelopmentTLS.evaluate(trust(), host: host, expectedHost: host, anchor: other))
        precondition(!LocalDevelopmentTLS.evaluate(trust(), host: "192.168.199.254", expectedHost: "192.168.199.254", anchor: anchor))
        precondition(!LocalDevelopmentTLS.evaluate(trust(), host: host, expectedHost: "10.200.100.1", anchor: anchor))
        precondition(!LocalDevelopmentTLS.evaluate(trust(), host: "example.com", expectedHost: "example.com", anchor: anchor))
        let expired = trust()
        SecTrustSetVerifyDate(expired, Date(timeIntervalSinceNow: 45 * 86_400) as CFDate)
        precondition(!LocalDevelopmentTLS.evaluate(expired, host: host, expectedHost: host, anchor: anchor))
        for bad in ["192.168.0.999", "192.168.0.1.evil.example", "8.8.8.8", "172.32.0.1"] {
            precondition(!LocalDevelopmentTLS.isLocalHost(bad))
        }
        print("Local TLS: trusted CA accepted; wrong CA, host, public endpoint and expired leaf rejected")
    }
}
