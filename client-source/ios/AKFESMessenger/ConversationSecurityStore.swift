import Combine
import Foundation

@MainActor
final class ConversationSecurityStore: ObservableObject {
    @Published private(set) var devices: [PeerDeviceTrust] = []
    @Published private(set) var members: [ConversationMember]
    @Published private(set) var isLoading = false
    @Published var errorMessage: String?

    let session: AuthSession
    let conversation: ConversationSummary
    private let trustStore = TrustStore()
    private var keys: [String: DeviceKeyInfo] = [:]
    private var loadingTask: Task<Void, Never>?
    private var rosterError: String?

    init(session: AuthSession, conversation: ConversationSummary) {
        self.session = session
        self.conversation = conversation
        members = conversation.remoteMembers
    }

    var peerDevices: [PeerDeviceTrust] { devices.filter { $0.peerUserID != session.userID } }
    var ownDevices: [PeerDeviceTrust] { devices.filter { $0.peerUserID == session.userID } }
    var communityAuthors: [String: ConversationMember] {
        let roster = Dictionary(members.map { ($0.userID, $0) }, uniquingKeysWith: { first, _ in first })
        var byDevice: [String: ConversationMember] = [:]
        for device in devices where device.status == .verified {
            byDevice[device.deviceID] = roster[device.peerUserID]
        }
        byDevice[session.deviceID] = roster[session.userID] ?? ConversationMember(userID: session.userID,
            username: session.username, nickname: nil, role: "member")
        return byDevice
    }
    var peerCount: Int { members.filter { $0.userID != session.userID }.count }
    var verifiedPeerCount: Int {
        Dictionary(grouping: peerDevices, by: \.peerUserID).values.filter { group in
            group.allSatisfy { $0.status == .verified }
        }.count
    }
    var changedCount: Int { peerDevices.filter { $0.status == .changed }.count }
    var ownChangedCount: Int { ownDevices.filter { $0.status == .changed }.count }
    var verifiedCount: Int { devices.filter { $0.status == .verified }.count }
    var allVerified: Bool {
        !isLoading && rosterError == nil && Self.hasVerifiedDeviceCoverage(
            peerIDs: members.map(\.userID).filter { $0 != session.userID }, devices: peerDevices)
    }

    static func hasVerifiedDeviceCoverage(peerIDs: [String], devices: [PeerDeviceTrust]) -> Bool {
        let expected = Set(peerIDs)
        return !expected.isEmpty && expected.count == peerIDs.count
            && expected == Set(devices.map(\.peerUserID)) && devices.allSatisfy { $0.status == .verified }
            && Set(devices.map(\.deviceID)).count == devices.count
    }

    func verifiedDestinations() throws -> [(PeerDeviceTrust, DeviceKeyInfo)] {
        guard allVerified else { throw MessageFlowError.incompleteRecipients }
        let required = peerDevices
        guard required.count <= 100 else { throw MessageFlowError.tooManyDevices }
        let optional = ownDevices.filter { $0.status == .verified }.prefix(100 - required.count)
        return try (required + optional).map { trust in
            guard let key = keys[trust.deviceID] else { throw MessageFlowError.incompleteRecipients }
            return (trust, key)
        }
    }

    func allowsRetry(to previous: [PeerDeviceTrust]) -> Bool {
        allVerified && Self.previouslyAddressed(previous, stillMatch: devices, ownUserID: session.userID)
    }

    static func previouslyAddressed(_ previous: [PeerDeviceTrust], stillMatch devices: [PeerDeviceTrust], ownUserID: String) -> Bool {
        let originalPeers = previous.filter { $0.peerUserID != ownUserID }
        let currentPeers = devices.filter { $0.peerUserID != ownUserID }
        guard !currentPeers.isEmpty, Set(previous.map(\.deviceID)).count == previous.count,
              Set(originalPeers.map(\.id)) == Set(currentPeers.map(\.id)) else { return false }
        return previous.allSatisfy { original in
            devices.contains { current in
                current.id == original.id && current.status == .verified
                    && current.identityPublicKey == original.identityPublicKey && current.devicePublicKey == original.devicePublicKey
            }
        }
    }

    func load() async {
        if let loadingTask {
            await loadingTask.value
            return
        }
        isLoading = true
        loadingTask = Task { await refreshKeys() }
        await loadingTask?.value
    }

    private func refreshKeys() async {
        defer {
            loadingTask = nil
            isLoading = false
        }
        do {
            let client = try APIClient()
            let current: ConversationSummary
            if conversation.type == "direct" {
                current = conversation
            } else {
                let list = try await client.listConversations(session: session)
                guard let latest = list.first(where: { $0.id == conversation.id }), latest.type == conversation.type,
                      latest.members.contains(where: { $0.userID == session.userID }) else {
                    throw MessageFlowError.incompleteRecipients
                }
                current = latest
            }
            guard current.requestStatus == "accepted" else { throw MessageFlowError.incompleteRecipients }
            members = current.remoteMembers
            let peers = members.filter { $0.userID != session.userID }
            guard !peers.isEmpty, Set(members.map(\.userID)).count == members.count else {
                throw MessageFlowError.incompleteRecipients
            }
            var evaluated: [PeerDeviceTrust] = []
            var fetched: [String: DeviceKeyInfo] = [:]
            var seenIDs: Set<String> = [session.deviceID]
            var unavailable: [String] = []
            var ownError: String?
            let displayNames = Dictionary(grouping: peers) { $0.nickname ?? $0.username }
            let owners = peers.map { peer in
                let name = peer.nickname ?? peer.username
                let label = (displayNames[name]?.count ?? 0) > 1 ? "\(name) (@\(peer.username))" : name
                return (id: peer.userID, name: label)
            } + [(id: session.userID, name: "내 다른 장치")]
            for owner in owners {
                let own = owner.id == session.userID
                do {
                    let response = try await client.userKeys(userID: owner.id, session: session)
                    let ownerKeys = response.filter { !own || $0.deviceID != session.deviceID }
                    guard own || !ownerKeys.isEmpty else { throw MessageFlowError.peerHasNoApprovedDevice }
                    var checked: [PeerDeviceTrust] = []
                    for key in ownerKeys {
                        guard !key.deviceID.isEmpty, seenIDs.insert(key.deviceID).inserted else {
                            throw APIRequestError.invalidResponse
                        }
                        checked.append(try trustStore.evaluate(localUsername: session.username,
                            peerUserID: owner.id, peerName: owner.name, device: key))
                    }
                    for key in ownerKeys { fetched[key.deviceID] = key }
                    evaluated.append(contentsOf: checked)
                } catch APIRequestError.invalidResponse {
                    // Ambiguous device ownership must never choose an arbitrary sender or recipient.
                    throw APIRequestError.invalidResponse
                } catch {
                    if own { ownError = "내 다른 장치의 키를 불러오지 못했습니다." }
                    else { unavailable.append(owner.name) }
                }
            }
            keys = fetched
            devices = evaluated.sorted { ($0.peerName, $0.deviceID) < ($1.peerName, $1.deviceID) }
            rosterError = unavailable.isEmpty ? nil : "\(unavailable.joined(separator: ", "))님의 승인 장치를 확인할 수 없습니다."
            errorMessage = rosterError ?? ownError
        } catch {
            keys = [:]
            devices = []
            rosterError = error.localizedDescription
            errorMessage = rosterError
        }
    }

    func confirm(deviceID: String, enteredNumber: String) {
        guard !isLoading, let index = devices.firstIndex(where: { $0.deviceID == deviceID }) else { return }
        do {
            devices[index] = try trustStore.confirm(
                localUsername: session.username,
                trust: devices[index],
                enteredNumber: enteredNumber
            )
            errorMessage = rosterError
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
