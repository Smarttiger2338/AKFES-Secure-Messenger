import Foundation

@main
enum SafetyNumberVectorCheck {
    static func main() throws {
        let first = Data(repeating: 1, count: 32).base64EncodedString()
        let second = Data(repeating: 2, count: 32).base64EncodedString()
        let forward = try TrustStore.makeSafetyNumber(local: first, remote: second)
        let reverse = try TrustStore.makeSafetyNumber(local: second, remote: first)
        let expected = "9247 9437 7794 7059 2967 1787 5918 6349 8992 7538"

        precondition(forward == reverse, "Safety Number must be symmetric")
        precondition(forward == expected, "Safety Number protocol vector changed")
        precondition(forward.split(separator: " ").count == 10, "Safety Number must contain ten groups")
        precondition(forward.filter(\.isNumber).count == 40, "Safety Number must contain forty digits")
        print(forward)
    }
}
