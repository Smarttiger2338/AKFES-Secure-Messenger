import SwiftUI

@MainActor
final class FriendsAndGroupsStore: ObservableObject {
    let session: AuthSession
    @Published private(set) var friends: [Friendship] = []
    @Published private(set) var loaded = false
    @Published private(set) var listError: String?
    @Published private(set) var isSaving = false
    @Published private(set) var searchResult: UserSummary?
    @Published private(set) var searchNote: String?
    @Published private(set) var searching = false
    @Published private(set) var actionError: String?
    @Published var query = "" {
        didSet {
            if oldValue != query {
                searchRevision += 1
                searchResult = nil
                searchNote = nil
                searching = false
            }
        }
    }
    @Published var groupName = ""
    @Published private(set) var selection = Set<String>()
    @Published private(set) var createdGroupID: String?
    private var lastGroupRequest: (body: CreateGroupBody, id: UUID)?
    private var listRevision = 0
    private var searchRevision = 0

    init(session: AuthSession) { self.session = session }

    var accepted: [Friendship] { friends.filter { $0.status == "accepted" } }
    var trimmedName: String { groupName.trimmingCharacters(in: .whitespacesAndNewlines) }
    var validGroup: Bool {
        !trimmedName.isEmpty && trimmedName.unicodeScalars.count <= 80 && (1...19).contains(selection.count)
    }

    func reload() async {
        listRevision += 1
        let revision = listRevision
        do {
            let updated = try await APIClient().listFriends(session: session)
            guard revision == listRevision, !Task.isCancelled else { return }
            friends = updated
            loaded = true
            listError = nil
            if createdGroupID == nil { selection.formIntersection(accepted.map(\.user.userID)) }
        } catch {
            if revision == listRevision && !Task.isCancelled { listError = error.localizedDescription }
        }
    }

    func find() async {
        guard !searching else { return }
        searchRevision += 1
        let revision = searchRevision
        let value = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        searchResult = nil
        searchNote = nil
        actionError = nil
        guard value.range(of: #"^[a-z0-9_.-]{3,64}$"#, options: .regularExpression) != nil else {
            searchNote = "아이디를 정확히 입력해 주세요 (영문, 숫자, _, ., - 사용, 3~64자)."
            return
        }
        searching = true
        defer { if revision == searchRevision { searching = false } }
        do {
            let results = try await APIClient().searchUsers(query: value, session: session)
            guard revision == searchRevision, !Task.isCancelled else { return }
            searchResult = results.first { $0.username.lowercased() == value }
            if searchResult == nil { searchNote = "이 아이디로 검색할 수 있는 사용자가 없습니다." }
        } catch {
            if revision == searchRevision && !Task.isCancelled { searchNote = error.localizedDescription }
        }
    }

    enum FriendAction { case request(UserSummary), accept(Friendship), remove(Friendship) }

    func change(_ action: FriendAction) async {
        guard !isSaving else { return }
        isSaving = true
        actionError = nil
        defer { isSaving = false }
        do {
            let client = try APIClient()
            let changed: Friendship
            switch action {
            case let .request(user):
                changed = try await client.requestFriend(userID: user.userID, session: session)
            case let .accept(item):
                changed = try await client.acceptFriend(id: item.id, session: session)
            case let .remove(item):
                try await client.removeFriend(id: item.id, session: session)
                friends.removeAll { $0.id == item.id }
                if createdGroupID == nil { selection.remove(item.user.userID) }
                await reload()
                return
            }
            friends.removeAll { $0.id == changed.id }
            friends.insert(changed, at: 0)
        } catch { actionError = error.localizedDescription }
        await reload()
    }

    func toggle(_ userID: String) {
        guard !isSaving, createdGroupID == nil, accepted.contains(where: { $0.user.userID == userID }) else { return }
        if selection.contains(userID) { selection.remove(userID) }
        else if selection.count < 19 { selection.insert(userID) }
    }

    func deferOpeningCreatedGroup() -> Bool {
        guard createdGroupID != nil, !isSaving else { return false }
        clearCreatedGroup()
        return true
    }

    private func clearCreatedGroup() {
        groupName = ""
        selection.removeAll()
        lastGroupRequest = nil
        createdGroupID = nil
        actionError = nil
    }

    func createOrOpenGroup() async -> ConversationSummary? {
        guard !isSaving, validGroup || createdGroupID != nil else { return nil }
        isSaving = true
        actionError = nil
        defer { isSaving = false }
        if createdGroupID == nil {
            let body = CreateGroupBody(name: trimmedName, memberUserIDs: selection.sorted())
            if lastGroupRequest?.body != body { lastGroupRequest = (body, UUID()) }
        }
        guard let intent = lastGroupRequest else { return nil }
        do {
            let client = try APIClient()
            var group: ConversationSummary?
            if createdGroupID == nil {
                let created = try await client.createGroup(intent.body, requestID: intent.id, session: session)
                guard UUID(uuidString: created.id) != nil else { throw APIRequestError.invalidResponse }
                createdGroupID = created.id
                group = created
            }
            let expectedMembers = Set(intent.body.memberUserIDs + [session.userID])
            func hasRoster(_ item: ConversationSummary?) -> Bool {
                guard let item, item.type == "group", item.requestStatus == "accepted" else { return false }
                return Set(item.members.map(\.userID)) == expectedMembers
            }
            if !hasRoster(group) {
                let list = try await client.listConversations(session: session)
                group = list.first { $0.id == createdGroupID }
            }
            guard let group, hasRoster(group) else { throw APIRequestError.invalidResponse }
            clearCreatedGroup()
            return group
        } catch {
            actionError = createdGroupID == nil ? error.localizedDescription
                : "그룹을 만들었습니다. 멤버 목록을 다시 불러오려면 ‘그룹 열기’를 눌러 주세요."
            if createdGroupID == nil { await reload() }
            return nil
        }
    }
}

struct FriendsAndGroupsView: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var store: FriendsAndGroupsStore
    @ObservedObject var communities: CommunityStore
    let onChanged: () -> Void
    let onDeferred: () -> Void
    let onCreated: (ConversationSummary) -> Void
    enum Tab { case friends, groups, servers }
    let initialServerID: String?
    @State private var selectedTab = Tab.friends
    @State private var friendToRemove: Friendship?
    @FocusState private var editing: Bool

    init(store: FriendsAndGroupsStore, communities: CommunityStore, initialTab: Tab = .friends,
         initialServerID: String? = nil, onChanged: @escaping () -> Void,
         onDeferred: @escaping () -> Void, onCreated: @escaping (ConversationSummary) -> Void) {
        self.store = store
        self.communities = communities
        self.initialServerID = initialServerID
        _selectedTab = State(initialValue: initialTab)
        self.onChanged = onChanged
        self.onDeferred = onDeferred
        self.onCreated = onCreated
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 4) {
                    tab("친구", .friends, identifier: "social.friendsTab")
                    tab("그룹 만들기", .groups, identifier: "social.groupsTab")
                    tab("서버", .servers, identifier: "social.serversTab")
                }
                .padding(4)
                .background(AppPalette.background, in: RoundedRectangle(cornerRadius: 13))
                .padding(.horizontal)
                if selectedTab == .servers {
                    CommunityServersForm(store: communities, social: store, initialServerID: initialServerID, onChanged: onChanged, onOpen: onCreated)
                } else {
                    Form {
                        if let error = store.listError {
                            Section {
                                Text(error).foregroundStyle(AppPalette.danger)
                                Button("친구 목록 다시 불러오기") { Task { await store.reload() } }
                            }
                        } else if !store.loaded {
                            ProgressView("친구 목록을 불러오는 중")
                        }
                        if let error = store.actionError { Text(error).foregroundStyle(AppPalette.danger) }
                        if selectedTab == .groups { groupForm } else { friendsForm }
                    }
                    .scrollContentBackground(.hidden)
                    .scrollDismissesKeyboard(.interactively)
                    .refreshable { await store.reload() }
                }
            }
            .background(AppPalette.surface)
            .navigationTitle("커뮤니티")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("닫기") { dismiss() }.disabled(store.isSaving || communities.busy)
                }
            }
            .safeAreaInset(edge: .bottom) {
                if selectedTab == .groups {
                    VStack(spacing: 4) {
                        Button {
                            editing = false
                            Task { if let group = await store.createOrOpenGroup() { onCreated(group) } }
                        } label: {
                            HStack {
                                if store.isSaving { ProgressView() }
                                Text(store.createdGroupID == nil ? "그룹 만들기" : "그룹 열기")
                            }
                            .font(.headline).frame(maxWidth: .infinity, minHeight: 40)
                        }
                        .accessibilityIdentifier("social.createGroup")
                        .buttonStyle(.borderedProminent)
                        .disabled(store.isSaving || (!store.validGroup && store.createdGroupID == nil))
                        if store.createdGroupID != nil {
                            Button("나중에 대화 목록에서 열기") {
                                if store.deferOpeningCreatedGroup() { onDeferred() }
                            }
                            .accessibilityIdentifier("social.openGroupLater")
                            .frame(minHeight: 44)
                            .disabled(store.isSaving)
                        }
                    }
                    .padding(.horizontal).padding(.bottom, 6)
                    .background(AppPalette.surface)
                }
            }
        }
        .tint(AppPalette.secondaryAccent)
        .preferredColorScheme(.dark)
        .interactiveDismissDisabled(store.isSaving || communities.busy)
        .task { await store.reload() }
        .alert("친구를 삭제할까요?", isPresented: Binding(get: { friendToRemove != nil }, set: { if !$0 { friendToRemove = nil } }),
               presenting: friendToRemove) { item in
            Button("친구 삭제", role: .destructive) { Task { await store.change(.remove(item)) } }
            Button("취소", role: .cancel) {}
        } message: { item in Text("@\(item.user.username) 님을 친구 목록에서 삭제합니다.") }
    }

    private func tab(_ title: String, _ page: Tab, identifier: String) -> some View {
        Button {
            editing = false
            selectedTab = page
        } label: {
            Text(title).font(.subheadline.weight(.semibold))
                .frame(maxWidth: .infinity, minHeight: 40)
                .foregroundStyle(selectedTab == page ? AppPalette.primaryText : AppPalette.tertiaryText)
                .background(selectedTab == page ? AppPalette.raised : .clear, in: RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
        .accessibilityAddTraits(selectedTab == page ? .isSelected : [])
        .disabled(store.isSaving || communities.busy)
    }

    @ViewBuilder private var friendsForm: some View {
        Section("아이디로 친구 찾기") {
            HStack {
                TextField("사용자 아이디", text: $store.query)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("social.search")
                    .focused($editing)
                    .submitLabel(.search)
                    .onSubmit { editing = false; Task { await store.find() } }
                Button("찾기") { editing = false; Task { await store.find() } }
                    .buttonStyle(.borderless).accessibilityIdentifier("social.find")
                    .disabled(store.searching || store.query.isEmpty)
            }
            if store.searching { ProgressView("사용자를 찾는 중") }
            if let note = store.searchNote { Text(note).font(.footnote) }
            if let user = store.searchResult {
                HStack {
                    person(user)
                    Spacer()
                    if let item = store.friends.first(where: { $0.user.userID == user.userID }) {
                        Text(relationshipLabel(item))
                            .font(.footnote).foregroundStyle(.secondary)
                    } else {
                        Button("친구 요청") { Task { await store.change(.request(user)) } }
                            .accessibilityIdentifier("social.request.\(user.username)")
                            .disabled(store.isSaving || !store.loaded)
                    }
                }
            }
        }
        let incoming = store.friends.filter { $0.incoming && $0.status == "pending" }
        if !incoming.isEmpty {
            Section("받은 요청") {
                ForEach(incoming) { item in
                    HStack {
                        person(item.user)
                        Spacer()
                        Button("거절") { Task { await store.change(.remove(item)) } }
                            .accessibilityIdentifier("social.dismiss.\(item.user.username)")
                        Button("수락") { Task { await store.change(.accept(item)) } }
                            .accessibilityIdentifier("social.accept.\(item.user.username)")
                    }.buttonStyle(.borderless).disabled(store.isSaving)
                }
            }
        }
        let outgoing = store.friends.filter { !$0.incoming && $0.status == "pending" }
        if !outgoing.isEmpty {
            Section("보낸 요청") {
                ForEach(outgoing) { item in
                    HStack {
                        person(item.user)
                        Spacer()
                        Button("요청 취소") { Task { await store.change(.remove(item)) } }
                            .accessibilityIdentifier("social.cancel.\(item.user.username)")
                    }.disabled(store.isSaving)
                }
            }
        }
        Section("내 친구") {
            if store.loaded && store.accepted.isEmpty { Text("아직 추가한 친구가 없습니다.").foregroundStyle(.secondary) }
            ForEach(store.accepted) { item in
                HStack {
                    person(item.user)
                    Spacer()
                    Button { friendToRemove = item } label: { Image(systemName: "person.badge.minus") }
                        .accessibilityLabel("친구 삭제")
                        .accessibilityIdentifier("social.remove.\(item.user.username)")
                }.disabled(store.isSaving)
            }
        }
    }

    @ViewBuilder private var groupForm: some View {
        Section("그룹 이름") {
            TextField("그룹 이름", text: $store.groupName)
                .focused($editing).submitLabel(.done)
                .accessibilityIdentifier("social.groupName")
                .disabled(store.isSaving || store.createdGroupID != nil)
            if store.trimmedName.unicodeScalars.count > 80 {
                Text("그룹 이름은 80자까지 입력할 수 있습니다.").font(.footnote).foregroundStyle(AppPalette.danger)
            }
        }
        Section {
            if store.loaded && store.accepted.isEmpty {
                Text("친구 요청을 수락한 뒤 그룹에 초대할 수 있습니다.").foregroundStyle(.secondary)
            }
            ForEach(store.accepted) { item in
                let selected = store.selection.contains(item.user.userID)
                Button {
                    editing = false
                    store.toggle(item.user.userID)
                } label: {
                    HStack {
                        person(item.user)
                        Spacer()
                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(selected ? AppPalette.secondaryAccent : AppPalette.tertiaryText)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("social.member.\(item.user.username)")
                .accessibilityAddTraits(selected ? .isSelected : [])
                .disabled(store.isSaving || store.createdGroupID != nil || (!selected && store.selection.count >= 19))
            }
        } header: {
            Text("초대할 친구 · \(store.selection.count)/19명")
        }
    }

    private func relationshipLabel(_ item: Friendship) -> String {
        switch item.status {
        case "accepted": return "친구"
        case "pending": return item.incoming ? "받은 요청" : "요청 보냄"
        default: return "친구 요청 불가"
        }
    }

    private func person(_ user: UserSummary) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(user.nickname ?? user.username).foregroundStyle(AppPalette.primaryText)
            Text("@\(user.username)").font(.caption).foregroundStyle(AppPalette.tertiaryText)
        }
    }
}
