import Combine
import Foundation

@MainActor
final class ConversationDraft: ObservableObject {
    @Published var text = ""
    @Published var reply: ReplyReference?
    var pending: (logicalID: String, text: String?, reference: ReplyReference?)?
}

@MainActor
final class MessagingStore: ObservableObject {
    @Published private(set) var conversations: [ConversationSummary] = []
    @Published private(set) var isLoading = false
    @Published private(set) var preKeysReady = false
    @Published var errorMessage: String?
    @Published private(set) var searchResults: [UserSummary] = []
    @Published private(set) var isSearching = false
    @Published private(set) var isUpdating = false
    @Published var searchError: String?

    let session: AuthSession
    private let preKeyStore = PreKeyStore()
    private var needsConversationRefresh = false
    private(set) var conversationRevision = 0
    private var drafts: [String: ConversationDraft] = [:]
    private var removedServers = Set<String>()

    init(session: AuthSession) {
        self.session = session
    }

    func draft(for roomID: String) -> ConversationDraft {
        if let draft = drafts[roomID] { return draft }
        let draft = ConversationDraft()
        drafts[roomID] = draft
        return draft
    }

    func bootstrap() async {
        guard !isLoading, !isUpdating, !Task.isCancelled else { return }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false; schedulePendingRefresh() }
        do {
            let client = try APIClient()
            let bundle = try preKeyStore.ensureBundle(username: session.username)
            _ = try await client.uploadPreKeys(bundle.prekeys, session: session)
            try Task.checkCancellation()
            preKeysReady = true
            try await loadConversations(client: client)
        } catch {
            if !Task.isCancelled { errorMessage = error.localizedDescription }
        }
    }

    func refreshConversations() async {
        guard !Task.isCancelled else { return }
        if isLoading || isUpdating {
            needsConversationRefresh = true
            return
        }
        isLoading = true
        defer { isLoading = false }
        repeat {
            needsConversationRefresh = false
            errorMessage = nil
            do { try await loadConversations(client: APIClient()) }
            catch { if !Task.isCancelled { errorMessage = error.localizedDescription } }
        } while needsConversationRefresh && !Task.isCancelled
    }

    private func loadConversations(client: APIClient) async throws {
        let revision = conversationRevision
        let updated = try await client.listConversations(session: session)
        try Task.checkCancellation()
        if !applyConversations(updated, fetchedAt: revision) { needsConversationRefresh = true }
    }

    @discardableResult
    func applyConversations(_ updated: [ConversationSummary], fetchedAt revision: Int) -> Bool {
        guard revision == conversationRevision else { return false }
        for room in updated where room.type == "channel" && room.requestStatus == "accepted"
            && room.members.contains(where: { $0.userID == session.userID }) {
            if let server = room.serverID { removedServers.remove(server) }
        }
        conversations = updated
        let accepted = Set(updated.filter { $0.requestStatus == "accepted" }.map(\.id))
        drafts = drafts.filter { accepted.contains($0.key) }
        return true
    }

    @discardableResult
    func includeConversation(_ conversation: ConversationSummary) -> Bool {
        if let server = conversation.serverID, removedServers.contains(server) { return false }
        conversationRevision += 1
        conversations.removeAll { $0.id == conversation.id }
        conversations.insert(conversation, at: 0)
        return true
    }

    func removeServer(_ serverID: String) -> Set<String> {
        conversationRevision += 1
        removedServers.insert(serverID)
        let ids = Set(conversations.filter { $0.serverID == serverID }.map(\.id))
        conversations.removeAll { ids.contains($0.id) }
        for id in ids { drafts[id] = nil }
        return ids
    }

    private func schedulePendingRefresh() {
        guard needsConversationRefresh, !Task.isCancelled else { return }
        needsConversationRefresh = false
        Task { [weak self] in await self?.refreshConversations() }
    }

    func search(_ query: String) async {
        guard !isSearching else { return }
        searchResults = []
        searchError = nil
        guard query.trimmingCharacters(in: .whitespacesAndNewlines).count >= 3 else {
            searchError = "사용자 아이디를 3자 이상 입력하세요."
            return
        }
        isSearching = true
        defer { isSearching = false }
        do { searchResults = try await APIClient().searchUsers(query: query, session: session) }
        catch { searchError = error.localizedDescription }
    }

    func startConversation(userID: String) async -> Bool {
        guard !isUpdating, !isLoading else { return false }
        isUpdating = true
        searchError = nil
        defer { isUpdating = false; schedulePendingRefresh() }
        do {
            let client = try APIClient()
            let created = try await client.createDirect(userID: userID, session: session)
            guard ["accepted", "pending"].contains(created.requestStatus) else {
                searchError = created.requestStatus == "rejected"
                    ? "상대방이 이 대화 요청을 거절했습니다."
                    : "지금은 이 사용자와 대화를 시작할 수 없습니다."
                return false
            }
            try await loadConversations(client: client)
            errorMessage = nil
            return true
        } catch { searchError = error.localizedDescription; return false }
    }

    func respond(to conversation: ConversationSummary, accept: Bool) async {
        guard !isUpdating, !isLoading, conversation.incomingRequest, conversation.requestStatus == "pending" else { return }
        isUpdating = true
        errorMessage = nil
        defer { isUpdating = false; schedulePendingRefresh() }
        do {
            let client = try APIClient()
            if accept { _ = try await client.acceptConversation(id: conversation.conversationID, session: session) }
            else { try await client.rejectConversation(id: conversation.conversationID, session: session) }
            try await loadConversations(client: client)
        } catch { errorMessage = error.localizedDescription }
    }

    func update(_ conversation: ConversationSummary, settings: ConversationSettings) async {
        guard !isUpdating, !isLoading else { return }
        isUpdating = true
        errorMessage = nil
        defer { isUpdating = false; schedulePendingRefresh() }
        do {
            let saved = try await APIClient().updateConversationSettings(id: conversation.id, settings: settings, session: session)
            conversations = conversations.map { $0.id == conversation.id ? $0.applying(saved) : $0 }
                .enumerated().sorted {
                    if $0.element.archived != $1.element.archived { return !$0.element.archived }
                    if $0.element.pinned != $1.element.pinned { return $0.element.pinned }
                    return $0.offset < $1.offset
                }.map(\.element)
        } catch { errorMessage = error.localizedDescription }
    }
}

@MainActor
final class ProfileSettingsStore: ObservableObject {
    @Published var profile: ProfileSettings?
    @Published private(set) var isLoading = false
    @Published private(set) var isSaving = false
    @Published var errorMessage: String?
    let session: AuthSession

    init(session: AuthSession) { self.session = session }

    func load() async {
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do { profile = try await APIClient().profile(session: session) }
        catch { errorMessage = error.localizedDescription }
    }

    func save() async -> Bool {
        guard let profile, !isSaving else { return false }
        isSaving = true
        errorMessage = nil
        defer { isSaving = false }
        do {
            self.profile = try await APIClient().updateProfile(profile, session: session)
            NotificationCenter.default.post(name: .akfesProfileChanged, object: nil,
                userInfo: ["shareTypingIndicators": self.profile?.shareTypingIndicators ?? false])
            return true
        } catch { errorMessage = error.localizedDescription; return false }
    }
}
