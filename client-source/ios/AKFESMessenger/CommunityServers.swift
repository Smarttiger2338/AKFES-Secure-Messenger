import SwiftUI

@MainActor
final class CommunityStore: ObservableObject {
    let session: AuthSession
    @Published private(set) var servers: [CommunityServer] = []
    @Published private(set) var loaded = false
    @Published private(set) var busy = false
    @Published private(set) var listError: String?
    @Published private(set) var actionError: String?
    @Published var serverName = ""
    @Published var channelNames: [String: String] = [:]
    private var revision = 0
    private struct Intent { let name: String; let id: UUID }
    private var serverIntent: Intent?
    private var channelIntents: [String: Intent] = [:]

    init(session: AuthSession) { self.session = session }

    func server(_ id: String) -> CommunityServer? { servers.first { $0.id == id } }

    static func validName(_ text: String) -> String? {
        let name = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return (1...80).contains(name.unicodeScalars.count) ? name : nil
    }

    @discardableResult
    func reload() async -> Bool {
        revision += 1
        let request = revision
        do {
            let result = try await APIClient().listCommunities(session: session)
            guard revision == request, !Task.isCancelled else { return false }
            servers = result
            loaded = true
            listError = nil
            let allowed = Set(result.map(\.id))
            channelNames = channelNames.filter { allowed.contains($0.key) }
            channelIntents = channelIntents.filter { allowed.contains($0.key) }
            return true
        } catch {
            if revision == request && !Task.isCancelled { listError = error.localizedDescription }
            return false
        }
    }

    private func begin() -> Bool {
        guard !busy else { return false }
        busy = true
        actionError = nil
        return true
    }

    func createServer() async -> String? {
        guard let name = Self.validName(serverName), begin() else { return nil }
        defer { busy = false }
        let request = serverIntent.flatMap { $0.name == name ? $0 : nil } ?? Intent(name: name, id: UUID())
        serverIntent = request
        do {
            let created = try await APIClient().createCommunity(name: name, requestID: request.id, session: session)
            guard UUID(uuidString: created.id) != nil, created.name == name, created.role == "owner" else {
                throw APIRequestError.invalidResponse
            }
            revision += 1
            servers.removeAll { $0.id == created.id }
            servers.append(created)
            serverName = ""
            serverIntent = nil
            await reload()
            return server(created.id)?.id
        } catch {
            actionError = error.localizedDescription
            await reload()
            return nil
        }
    }

    func createChannel(in serverID: String) async -> Bool {
        guard let server = server(serverID), server.canManage, server.channels.count < 100,
              let name = Self.validName(channelNames[serverID] ?? ""), begin() else { return false }
        defer { busy = false }
        let request = channelIntents[serverID].flatMap { $0.name == name ? $0 : nil } ?? Intent(name: name, id: UUID())
        channelIntents[serverID] = request
        do {
            let channel = try await APIClient().createCommunityChannel(serverID: serverID, name: name,
                                                                       requestID: request.id, session: session)
            guard UUID(uuidString: channel.id) != nil, channel.type == "channel", channel.title == name,
                  channel.serverID == serverID else { throw APIRequestError.invalidResponse }
            channelNames[serverID] = nil
            channelIntents[serverID] = nil
            await reload()
            return true
        } catch {
            actionError = error.localizedDescription
            await reload()
            return false
        }
    }

    enum MemberAction {
        case invite(String), role(String, String), remove(String)
    }

    func change(_ action: MemberAction, in serverID: String, acceptedFriendIDs: Set<String>) async {
        guard let server = server(serverID), begin() else { return }
        defer { busy = false }
        do {
            let client = try APIClient()
            switch action {
            case .invite(let userID):
                guard server.canManage, server.memberCount < 20, acceptedFriendIDs.contains(userID),
                      !server.members.contains(where: { $0.userID == userID }) else { return }
                try await client.inviteCommunityMember(serverID: serverID, userID: userID, session: session)
            case .role(let userID, let role):
                guard server.role == "owner", ["admin", "member"].contains(role),
                      let target = server.members.first(where: { $0.userID == userID }),
                      target.role != "owner", target.role != role else { return }
                try await client.setCommunityRole(serverID: serverID, userID: userID, role: role, session: session)
            case .remove(let userID):
                guard let target = server.members.first(where: { $0.userID == userID }),
                      server.canRemove(target, currentUserID: session.userID) else { return }
                try await client.removeCommunityMember(serverID: serverID, userID: userID, session: session)
                if userID == session.userID {
                    revision += 1
                    servers.removeAll { $0.id == serverID }
                }
            }
        } catch {
            let failure = error.localizedDescription
            guard await reload() else { actionError = failure; return }
            // A lost reply may follow a committed invitation, role change, or removal.
            let latest = self.server(serverID)
            let reflected: Bool
            switch action {
            case .invite(let id):
                reflected = latest?.members.contains { $0.userID == id } == true
            case .role(let id, let role):
                reflected = latest?.members.contains { $0.userID == id && $0.role == role } == true
            case .remove(let id):
                reflected = latest.map { !$0.members.contains { $0.userID == id } } ?? (id == session.userID)
            }
            if !reflected { actionError = failure }
            return
        }
        await reload()
    }

    func openChannel(_ channelID: String, in serverID: String) async -> ConversationSummary? {
        guard server(serverID)?.channels.contains(where: { $0.id == channelID }) == true, begin() else { return nil }
        defer { busy = false }
        do {
            let channels = try await APIClient().listConversations(session: session)
            guard let community = server(serverID),
                  let channel = channels.first(where: { $0.id == channelID }),
                  channel.type == "channel", channel.serverID == serverID, channel.requestStatus == "accepted",
                  channel.members.contains(where: { $0.userID == session.userID }),
                  Set(channel.members.map(\.userID)).count == channel.members.count,
                  Set(channel.members.map(\.userID)) == Set(community.members.map(\.userID)) else {
                actionError = "채널 참여자 목록이 바뀌었습니다. 목록을 확인하고 다시 열어 주세요."
                await reload()
                return nil
            }
            return channel
        } catch {
            actionError = error.localizedDescription
            await reload()
            return nil
        }
    }
}

struct CommunityServersForm: View {
    @ObservedObject var store: CommunityStore
    @ObservedObject var social: FriendsAndGroupsStore
    let onChanged: () -> Void
    let onOpen: (ConversationSummary) -> Void
    @State private var selectedID: String?
    @State private var confirmation: Removal?
    @FocusState private var typing: Bool

    init(store: CommunityStore, social: FriendsAndGroupsStore, initialServerID: String? = nil,
         onChanged: @escaping () -> Void, onOpen: @escaping (ConversationSummary) -> Void) {
        self.store = store
        self.social = social
        _selectedID = State(initialValue: initialServerID)
        self.onChanged = onChanged
        self.onOpen = onOpen
    }

    private struct Removal: Identifiable {
        let serverID: String
        let member: ConversationMember
        var id: String { member.userID }
    }

    private var currentUser: String { store.session.userID }
    private var friendIDs: Set<String> { Set(social.accepted.map(\.user.userID)) }

    var body: some View {
        Form {
            if let error = store.listError {
                Section {
                    Text(error).foregroundStyle(AppPalette.danger)
                    Button("커뮤니티 다시 불러오기") { Task { await store.reload() } }
                }
            }
            if let error = store.actionError { Text(error).foregroundStyle(AppPalette.danger) }
            if let id = selectedID, let server = store.server(id) {
                details(server)
            } else { serverList }
        }
        .disabled(store.busy)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await store.reload(); await social.reload() }
        .task { await store.reload() }
        .onChange(of: store.servers.map(\.id)) { _, ids in
            if let id = selectedID, !ids.contains(id) { selectedID = nil; confirmation = nil }
        }
        .alert(confirmation?.member.userID == currentUser ? "서버에서 나갈까요?" : "멤버를 내보낼까요?",
               isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }),
               presenting: confirmation) { action in
            Button(action.member.userID == currentUser ? "나가기" : "내보내기", role: .destructive) {
                change(.remove(action.member.userID), in: action.serverID)
            }.accessibilityIdentifier("community.confirm")
            Button("취소", role: .cancel) {}
        } message: { action in
            Text(action.member.userID == currentUser ? "이 서버의 모든 채널에서 나갑니다."
                 : "@\(action.member.username) 님을 이 서버의 모든 채널에서 내보냅니다.")
        }
    }

    @ViewBuilder private var serverList: some View {
        Section("참여 중인 서버") {
            if !store.loaded && store.listError == nil { ProgressView("서버 목록을 불러오는 중") }
            if store.loaded && store.servers.isEmpty {
                Text("아직 참여 중인 서버가 없습니다.").foregroundStyle(.secondary)
            }
            ForEach(store.servers) { server in
                Button {
                    typing = false
                    selectedID = server.id
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(server.name).foregroundStyle(AppPalette.primaryText)
                            Text("\(roleLabel(server.role)) · \(server.memberCount)명")
                                .font(.caption).foregroundStyle(AppPalette.tertiaryText)
                        }
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption)
                    }
                }.accessibilityIdentifier("community.server.\(server.name)")
            }
        }
        Section("서버 만들기") {
            TextField("새 서버 이름", text: $store.serverName).focused($typing)
                .accessibilityIdentifier("community.serverName")
            if store.serverName.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.count > 80 {
                Text("서버 이름은 80자까지 입력할 수 있습니다.").font(.footnote).foregroundStyle(AppPalette.danger)
            }
            Button("서버 만들기") {
                typing = false
                Task {
                    if let id = await store.createServer() { selectedID = id; onChanged() }
                }
            }
            .disabled(!store.loaded || CommunityStore.validName(store.serverName) == nil)
            .accessibilityIdentifier("community.createServer")
        }
    }

    @ViewBuilder private func details(_ server: CommunityServer) -> some View {
        Section {
            Button { typing = false; selectedID = nil } label: { Label("서버 목록", systemImage: "chevron.left") }
                .accessibilityIdentifier("community.back")
        } header: { Text(server.name) }
        Section("채널") {
            ForEach(server.channels) { channel in
                Button {
                    typing = false
                    Task { if let room = await store.openChannel(channel.id, in: server.id) { onOpen(room) } }
                } label: { Label(channel.title ?? "채널", systemImage: "number") }
                .accessibilityIdentifier("community.channel.\(channel.title ?? channel.id)")
            }
            if server.canManage && server.channels.count < 100 {
                let draft = Binding(get: { store.channelNames[server.id] ?? "" },
                                    set: { store.channelNames[server.id] = $0 })
                TextField("새 채널 이름", text: draft).focused($typing)
                    .accessibilityIdentifier("community.channelName")
                if draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.count > 80 {
                    Text("채널 이름은 80자까지 입력할 수 있습니다.").font(.footnote).foregroundStyle(AppPalette.danger)
                }
                Button("채널 추가") {
                    typing = false
                    Task { if await store.createChannel(in: server.id) { onChanged() } }
                }.disabled(CommunityStore.validName(draft.wrappedValue) == nil)
                    .accessibilityIdentifier("community.createChannel")
            }
        }
        Section("멤버 · \(server.memberCount)명") {
            ForEach(server.members, id: \.userID) { member in
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(member.nickname ?? member.username)
                            Text("@\(member.username)").font(.caption).foregroundStyle(AppPalette.tertiaryText)
                        }
                        Spacer()
                        Text(roleLabel(member.role)).font(.footnote).foregroundStyle(.secondary)
                            .accessibilityIdentifier("community.role.\(member.username)")
                    }
                    HStack {
                        if server.role == "owner", ["admin", "member"].contains(member.role) {
                            let admin = member.role == "admin"
                            Button(admin ? "관리자 해제" : "관리자 지정") {
                                change(.role(member.userID, admin ? "member" : "admin"), in: server.id)
                            }
                            .accessibilityIdentifier("community.\(admin ? "demote" : "promote").\(member.username)")
                        }
                        if member.userID != currentUser, server.canRemove(member, currentUserID: currentUser) {
                            Button("내보내기", role: .destructive) { confirmation = Removal(serverID: server.id, member: member) }
                                .accessibilityIdentifier("community.remove.\(member.username)")
                        }
                    }.buttonStyle(.borderless)
                }
            }
        }
        if server.canManage && server.memberCount < 20 {
            let memberIDs = Set(server.members.map(\.userID))
            let available = social.accepted.filter { !memberIDs.contains($0.user.userID) }
            Section("친구 초대") {
                if let error = social.listError {
                    Text(error).foregroundStyle(AppPalette.danger)
                    Button("친구 목록 다시 불러오기") { Task { await social.reload() } }
                } else if available.isEmpty {
                    Text("초대할 친구가 없습니다.").foregroundStyle(.secondary)
                }
                ForEach(available) { friend in
                    Button { change(.invite(friend.user.userID), in: server.id) } label: {
                        Label("@\(friend.user.username) 초대", systemImage: "person.badge.plus")
                    }.accessibilityIdentifier("community.invite.\(friend.user.username)")
                }
            }
        }
        if let member = server.members.first(where: { $0.userID == currentUser }),
           server.canRemove(member, currentUserID: currentUser) {
            Section {
                Button("서버 나가기", role: .destructive) { confirmation = Removal(serverID: server.id, member: member) }
                    .accessibilityIdentifier("community.leave")
            }
        }
    }

    private func change(_ action: CommunityStore.MemberAction, in id: String) {
        typing = false
        Task {
            await store.change(action, in: id, acceptedFriendIDs: friendIDs)
            onChanged()
        }
    }

    private func roleLabel(_ role: String) -> String {
        switch role {
        case "owner": "소유자"
        case "admin": "관리자"
        case "member": "멤버"
        default: role
        }
    }
}
