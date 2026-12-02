import SwiftUI

private enum InboxWorkspace: Hashable {
    case home, groups, server(String)

    func includes(_ room: ConversationSummary) -> Bool {
        switch self {
        case .home: return true
        case .groups: return room.type == "group"
        case .server(let id): return room.type == "channel" && room.serverID == id
        }
    }
}

private struct InboxServer: Identifiable {
    let id: String
    let name: String
    var unread: Int
}

struct ConversationHomeView: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var store: MessagingStore
    @StateObject private var realtime: RealtimeStore
    @StateObject private var communities: CommunityStore
    @StateObject private var social: FriendsAndGroupsStore
    @StateObject private var calls: CallStore
    @StateObject private var deliveryRecovery = ConversationDeliveryRecovery()
    @State private var selectedConversationID: String?
    @State private var lastChannel: [String: String] = [:]
    @State private var showingNewConversation = false
    @State private var showingProfile = false
    @State private var showingDevices = false
    @State private var showingArduinoGuide = false
    @State private var showingSocial = false
    @State private var compactPath: [String] = []
    @State private var workspace = InboxWorkspace.home
    @State private var socialStart = FriendsAndGroupsView.Tab.friends
    @State private var managedServerID: String?
    @State private var showingArchived = false
    @State private var searchQuery = ""
    @State private var inboxQuery = ""
    let onLogout: () -> Void

    init(session: AuthSession, onLogout: @escaping () -> Void) {
        _store = StateObject(wrappedValue: MessagingStore(session: session))
        _communities = StateObject(wrappedValue: CommunityStore(session: session))
        _social = StateObject(wrappedValue: FriendsAndGroupsStore(session: session))
        let realtime = RealtimeStore(session: session)
        _realtime = StateObject(wrappedValue: realtime)
        _calls = StateObject(wrappedValue: CallStore(session: session, realtime: realtime))
        self.onLogout = onLogout
    }

    var body: some View {
        Group {
            if sizeClass == .regular {
                HStack(spacing: 0) {
                    if showsRail {
                        serverRail
                        Divider().overlay(AppPalette.line)
                    }
                    sidebar.frame(width: showsRail ? 256 : 320)
                    Divider().overlay(AppPalette.line)
                    if let conversation = store.conversations.first(where: { $0.id == selectedConversationID && $0.requestStatus == "accepted" }) {
                        ContentView(session: store.session, conversation: conversation, realtime: realtime,
                            draft: store.draft(for: conversation.id), deliveryRecovery: deliveryRecovery, inboxObscured: showingNewConversation || showingProfile || showingSocial,
                            onRead: { await store.refreshConversations() }, onLogout: performLogout).id(conversation.id)
                    } else {
                        emptyState(hasConversations: !store.conversations.isEmpty)
                            .background(AppPalette.background)
                    }
                }
            } else { sidebar }
        }
        .environmentObject(calls)
        .fullScreenCover(isPresented: Binding(get: { calls.active != nil }, set: { if !$0 { calls.end() } })) { CallView(calls: calls) }
        .alert("통화 안내", isPresented: Binding(get: { calls.errorMessage != nil }, set: { if !$0 { calls.errorMessage = nil } })) {
            Button("확인") { calls.errorMessage = nil }
        } message: { Text(calls.errorMessage ?? "") }
        .onChange(of: scenePhase) { if scenePhase == .background { calls.end() } }
        .onChange(of: realtime.state) { if realtime.state != .online { calls.end(notifyPeer: false) } }
        .onChange(of: store.conversations.map(\.id)) { _, ids in
            if let selectedConversationID, !ids.contains(selectedConversationID) { self.selectedConversationID = nil }
            compactPath.removeAll { !ids.contains($0) }
            lastChannel = lastChannel.filter { ids.contains($0.value) }
        }
        .onChange(of: sizeClass == .regular ? selectedConversationID : compactPath.last) { _, id in
            if let room = store.conversations.first(where: { $0.id == id }), room.type == "channel", let server = room.serverID {
                lastChannel[server] = room.id
            }
        }
        .onChange(of: inboxServers.map(\.id)) { _, ids in
            if case .server(let id) = workspace, !ids.contains(id) { workspace = .home }
        }
        .onChange(of: sizeClass) { old, new in
            if new == .regular {
                selectedConversationID = compactPath.last
                compactPath = []
            } else if new == .compact, old == .regular, let id = selectedConversationID {
                compactPath = [id]
            }
        }
    }

    private var sidebar: some View {
        NavigationStack(path: $compactPath) {
            ZStack {
                AppPalette.surface.ignoresSafeArea()
                VStack(spacing: 10) {
                    if !showsRail { workspaceStrip }
                    Picker("대화함", selection: $showingArchived) {
                        Text("대화").tag(false)
                        Text("보관함").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("conversation.folder")
                    .padding(.horizontal, 16)
                    .padding(.top, 4)
                    if let error = store.errorMessage, !store.conversations.isEmpty {
                        Text(error).font(.footnote).foregroundStyle(AppPalette.danger).padding(.horizontal)
                    }
                    if workspace != .home {
                        HStack {
                            Text(workspaceTitle).font(.headline).lineLimit(1)
                            Spacer()
                            Button {
                                if case .server(let id) = workspace { openSocial(.servers, serverID: id) }
                                else { openSocial(.groups) }
                            } label: {
                                Image(systemName: workspace == .groups ? "plus" : "slider.horizontal.3")
                                    .frame(width: 44, height: 44)
                            }
                            .accessibilityLabel(workspace == .groups ? "그룹방 만들기" : "서버 관리")
                        }
                        .padding(.horizontal, 16)
                    }
                    content
                }
            }
            .foregroundStyle(AppPalette.primaryText)
            .navigationDestination(for: String.self) { id in
                if let conversation = store.conversations.first(where: { $0.id == id && $0.requestStatus == "accepted" }) {
                    ContentView(session: store.session, conversation: conversation, realtime: realtime,
                        draft: store.draft(for: conversation.id), deliveryRecovery: deliveryRecovery, inboxObscured: showingNewConversation || showingProfile || showingSocial,
                        onRead: { await store.refreshConversations() }, onLogout: performLogout).id(id)
                }
            }
            .searchable(text: $inboxQuery, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "대화·서버 검색")
            .navigationTitle("대화")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 7) {
                        Image("AKFESMark")
                            .resizable()
                            .renderingMode(.original)
                            .scaledToFit()
                            .frame(width: 23, height: 23)
                            .accessibilityHidden(true)
                        Text("대화").font(.headline)
                    }
                }
                ToolbarItem(placement: .topBarLeading) { securityStatus }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { openSocial(.friends) } label: { Image(systemName: "person.2") }
                        .accessibilityLabel("친구, 그룹 및 커뮤니티 서버")
                        .accessibilityIdentifier("social.open")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showingNewConversation = true } label: {
                        Image(systemName: "square.and.pencil")
                    }
                    .accessibilityLabel("새 대화")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Text("@\(store.session.username)")
                        Button("프로필 및 개인정보") { showingProfile = true }
                        Button("기기 관리") { showingDevices = true }
                        Button("Arduino 비밀채팅 안내") { showingArduinoGuide = true }
                        Button("로그아웃", role: .destructive, action: performLogout)
                    } label: {
                        Image(systemName: "person.crop.circle")
                            .font(.system(size: 21, weight: .medium))
                    }
                    .accessibilityLabel("계정 메뉴")
                }
            }
        }
        .sheet(isPresented: $showingNewConversation) { newConversationSheet }
        .sheet(isPresented: $showingProfile) { ProfileSettingsView(session: store.session) }
        .sheet(isPresented: $showingDevices) { AccountDevicesView(session: store.session) }
        .sheet(isPresented: $showingArduinoGuide) { ArduinoSetupGuide() }
        .sheet(isPresented: $showingSocial) {
            FriendsAndGroupsView(store: social, communities: communities, initialTab: socialStart, initialServerID: managedServerID, onChanged: {
                Task { await store.refreshConversations() }
            }, onDeferred: {
                workspace = .groups
                showingSocial = false
                showingArchived = false
                Task { await store.refreshConversations() }
            }) { conversation in
                inboxQuery = ""
                guard store.includeConversation(conversation) else {
                    showingSocial = false
                    Task { await store.refreshConversations() }
                    return
                }
                if conversation.type == "group" { workspace = .groups }
                else if let serverID = conversation.serverID, conversation.type == "channel" { workspace = .server(serverID) }
                else { workspace = .home }
                showingArchived = conversation.archived
                showingSocial = false
                if sizeClass == .regular { selectedConversationID = conversation.id }
                else { compactPath = [conversation.id] }
            }
        }
        .task {
            realtime.onCallSignal = { [weak calls = self.calls, weak store = self.store] signal in
                guard let store else { return }; calls?.enqueue(signal, conversations: store.conversations)
            }
            realtime.start()
            await store.bootstrap()
        }
        .onReceive(realtime.events) { event in
            if event.type == "session_revoked" {
                performLogout()
            } else if event.type == "friendship_changed" && showingSocial {
                Task { await social.reload() }
            } else if event.type == "community_changed" || event.type == "conversation_accepted" {
                if event.type == "community_changed", event.removed == true, let server = event.serverID {
                    let removed = store.removeServer(server)
                    lastChannel[server] = nil
                    if let selectedConversationID, removed.contains(selectedConversationID) { self.selectedConversationID = nil }
                    compactPath.removeAll { removed.contains($0) }
                    if workspace == .server(server) { workspace = .home }
                }
                Task { await store.refreshConversations() }
                if showingSocial { Task { await communities.reload() } }
            } else if ["new_message", "conversation_request", "read_receipt"].contains(event.type) {
                Task { await store.refreshConversations() }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .akfesRemoteNotification)) { _ in
            Task { await store.refreshConversations() }
        }
        .onChange(of: realtime.connectionSequence) {
            Task { await refreshAvailableConversations() }
            if showingSocial { Task { await social.reload(); await communities.reload() } }
        }
        .onChange(of: scenePhase) {
            if scenePhase == .active { Task { await refreshAvailableConversations() } }
            if scenePhase == .active && showingSocial { Task { await social.reload(); await communities.reload() } }
        }
        .refreshable { await store.refreshConversations() }
    }

    private func refreshAvailableConversations() async {
        if store.preKeysReady { await store.refreshConversations() }
        else { await store.bootstrap() }
    }

    @ViewBuilder
    private var content: some View {
        if store.isLoading && store.conversations.isEmpty {
            VStack(spacing: 14) {
                ProgressView().tint(.white)
                Text(store.preKeysReady ? "대화 목록을 불러오는 중" : "이 기기의 암호화 키 준비 중")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(AppPalette.tertiaryText)
            }
        } else if let error = store.errorMessage, store.conversations.isEmpty {
            ContentUnavailableView {
                Label("대화를 불러오지 못했어요", systemImage: "wifi.exclamationmark")
            } description: {
                Text(error)
            } actions: {
                Button("다시 시도") { Task { await store.bootstrap() } }
                    .buttonStyle(.borderedProminent)
            }
            .foregroundStyle(AppPalette.primaryText)
        } else if store.conversations.isEmpty && workspace == .groups {
            ContentUnavailableView("아직 그룹방이 없어요", systemImage: "person.3")
        } else if store.conversations.isEmpty {
            if sizeClass == .regular {
                Text("아직 대화가 없습니다")
                    .font(.subheadline)
                    .foregroundStyle(AppPalette.tertiaryText)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                emptyState(hasConversations: false)
            }
        } else {
            ScrollView {
                LazyVStack(spacing: 2) {
                    if visibleConversations.isEmpty && !inboxQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        ContentUnavailableView.search(text: inboxQuery)
                    } else if visibleConversations.isEmpty && !showingArchived && workspace != .home {
                        ContentUnavailableView(workspace == .groups ? "표시할 그룹방이 없어요" : "표시할 채널이 없어요",
                                               systemImage: workspace == .groups ? "person.3" : "number")
                    } else if visibleConversations.isEmpty {
                        ContentUnavailableView(showingArchived ? "보관된 대화가 없어요" : "표시할 대화가 없어요", systemImage: "archivebox",
                            description: Text("대화 메뉴에서 보관하거나 보관함에서 다시 꺼낼 수 있어요."))
                    }
                    ForEach(visibleConversations) { conversation in
                        let isSelected = sizeClass == .regular && selectedConversationID == conversation.id
                        let row = ConversationRow(conversation: conversation, channelList: workspace != .home && conversation.type == "channel",
                            needsDeliveryCheck: deliveryRecovery.pending[conversation.id] != nil)
                        VStack(alignment: .leading, spacing: 0) {
                            HStack(spacing: 0) {
                                if conversation.requestStatus == "accepted" {
                                    if sizeClass == .regular {
                                        Button { selectedConversationID = conversation.id } label: { row }
                                            .buttonStyle(.plain)
                                            .accessibilityAddTraits(isSelected ? .isSelected : [])
                                            .accessibilityIdentifier("conversation.\(conversation.peer?.username ?? conversation.id)")
                                    } else {
                                        NavigationLink(value: conversation.id) { row }
                                            .buttonStyle(.plain)
                                            .accessibilityIdentifier("conversation.\(conversation.peer?.username ?? conversation.id)")
                                    }
                                } else {
                                    row
                                }
                                Menu {
                                    Button(conversation.pinned ? "고정 해제" : "상단에 고정", systemImage: "pin") {
                                        Task { await store.update(conversation, settings: ConversationSettings(pinned: !conversation.pinned)) }
                                    }
                                    Button(conversation.muted ? "알림 켜기" : "알림 끄기", systemImage: "bell.slash") {
                                        Task { await store.update(conversation, settings: ConversationSettings(muted: !conversation.muted)) }
                                    }
                                    Button(conversation.archived ? "보관함에서 복원" : "대화 보관", systemImage: "archivebox") {
                                        Task { await store.update(conversation, settings: ConversationSettings(archived: !conversation.archived)) }
                                    }
                                } label: {
                                    Image(systemName: "ellipsis")
                                        .foregroundStyle(AppPalette.tertiaryText)
                                        .frame(width: 44, height: 44)
                                }
                                .accessibilityLabel("대화 설정")
                                .accessibilityIdentifier("conversation.options.\(conversation.peer?.username ?? conversation.id)")
                                .disabled(store.isUpdating || store.isLoading)
                            }
                            if conversation.incomingRequest && conversation.requestStatus == "pending" {
                                HStack(spacing: 12) {
                                    Button("수락") {
                                        Task { await store.respond(to: conversation, accept: true) }
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(AppPalette.secure)
                                    .foregroundStyle(AppPalette.onAccent)
                                    Button("거절", role: .destructive) {
                                        Task { await store.respond(to: conversation, accept: false) }
                                    }
                                }
                                .disabled(store.isUpdating || store.isLoading)
                                .font(.subheadline.weight(.semibold))
                                .padding(.leading, 64)
                                .padding(.bottom, 12)
                            }
                        }
                        .background(isSelected ? AppPalette.selectedRoom : (conversation.incomingRequest && conversation.requestStatus == "pending" ? AppPalette.raised : Color.clear),
                            in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(alignment: .bottom) {
                            if !isSelected && conversation.requestStatus != "pending" {
                                Divider().overlay(AppPalette.line).padding(.leading, 64)
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollIndicators(.hidden)
        }
    }

    private func emptyState(hasConversations: Bool) -> some View {
        VStack(spacing: 12) {
            BrandTile(size: 92)
                .padding(.bottom, 4)
            Text(hasConversations ? "대화를 선택하세요" : "첫 대화를 시작하세요")
                .font(.title2.weight(.semibold))
                .foregroundStyle(AppPalette.primaryText)
                .accessibilityAddTraits(.isHeader)
            Text(hasConversations ? "목록에서 대화를 열거나 사용자를 찾아보세요." : "상대방의 아이디를 검색해 대화 요청을 보내세요.")
                .font(.subheadline)
                .foregroundStyle(AppPalette.tertiaryText)
            Button { showingNewConversation = true } label: {
                Label("사용자 찾기", systemImage: "magnifyingglass")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(AppPalette.secondaryAccent)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .background(AppPalette.raised, in: RoundedRectangle(cornerRadius: 13))
            }
            .buttonStyle(.plain)
        }
        .multilineTextAlignment(.center)
        .padding(26)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var inboxServers: [InboxServer] {
        var servers: [String: InboxServer] = [:]
        for room in store.conversations where room.type == "channel" && room.requestStatus == "accepted" {
            guard let id = room.serverID, room.members.contains(where: { $0.userID == store.session.userID }) else { continue }
            if servers[id] == nil { servers[id] = InboxServer(id: id, name: room.serverName ?? "서버", unread: 0) }
            servers[id]?.unread += room.unreadCount
        }
        return servers.values.sorted {
            let order = $0.name.localizedStandardCompare($1.name)
            return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
        }
    }

    private var showsRail: Bool { sizeClass == .regular && !typeSize.isAccessibilitySize }

    private var serverRail: some View {
        ScrollView {
            VStack(spacing: 5) {
                workspaceButton("전체 대화", icon: "bubble.left.and.bubble.right", scope: .home)
                workspaceButton("그룹방", icon: "person.3", scope: .groups)
                Divider().overlay(AppPalette.line).padding(.horizontal, 7)
                ForEach(inboxServers) { server in
                    workspaceButton(server.name, icon: "number", scope: .server(server.id), unread: server.unread)
                }
            }.padding(.vertical, 8)
        }
        .scrollIndicators(.hidden)
        .frame(width: 68)
        .background(AppPalette.background)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workspace.rail")
    }

    private var workspaceTitle: String {
        switch workspace {
        case .home: return "대화"
        case .groups: return "그룹방"
        case .server(let id): return inboxServers.first { $0.id == id }?.name ?? "서버"
        }
    }

    private var workspaceStrip: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                workspaceButton("전체 대화", icon: "bubble.left.and.bubble.right", scope: .home)
                workspaceButton("그룹방", icon: "person.3", scope: .groups)
                if !inboxServers.isEmpty { Divider().frame(height: 22).padding(.horizontal, 2) }
                ForEach(inboxServers) { server in
                    workspaceButton(server.name, icon: "number", scope: .server(server.id), unread: server.unread)
                }
            }
            .padding(.horizontal, 16)
        }
        .scrollIndicators(.hidden)
    }

    private func workspaceButton(_ title: String, icon: String, scope: InboxWorkspace, unread: Int = 0) -> some View {
        let active = scope == workspace
        return Button {
            guard !active else { return }
            workspace = scope
            inboxQuery = ""
            showingArchived = false
            if sizeClass == .regular, case .server(let id) = scope {
                let channels = serverChannels(id).filter { !$0.archived }
                selectedConversationID = channels.first { $0.id == lastChannel[id] }?.id ?? channels.first?.id
            } else { selectedConversationID = nil }
            compactPath = []
        } label: {
            Group {
                if showsRail {
                    VStack(spacing: 4) {
                        Group {
                            if case .server = scope { Text(verbatim: String(title.prefix(2))).font(.callout.bold()) }
                            else { Image(systemName: icon) }
                        }
                        .frame(width: 36, height: 36)
                        .background(active ? AppPalette.secure.opacity(0.18) : AppPalette.raised,
                                    in: RoundedRectangle(cornerRadius: 12))
                        Text(verbatim: title).font(.caption2).lineLimit(1)
                    }.padding(.vertical, 4).padding(.horizontal, 4).frame(width: 64)
                } else { Label(title, systemImage: icon) }
            }
                .font(.subheadline.weight(.semibold))
                .lineLimit(1)
                .padding(.horizontal, showsRail ? 0 : 12)
                .frame(minHeight: 44)
                .foregroundStyle(active ? AppPalette.secure : AppPalette.tertiaryText)
                .background(showsRail ? Color.clear : (active ? AppPalette.selectedRoom : AppPalette.raised), in: RoundedRectangle(cornerRadius: 12))
                .overlay(alignment: .leading) {
                    if showsRail && active { Capsule().fill(AppPalette.secure).frame(width: 3, height: 22) }
                }
                .overlay(alignment: .topTrailing) {
                    if unread > 0 { Circle().fill(AppPalette.secure).frame(width: 7, height: 7).padding(4) }
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: title))
        .accessibilityValue(unread > 0 ? "안 읽은 메시지 \(unread)개" : "")
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func serverChannels(_ id: String) -> [ConversationSummary] {
        store.conversations.filter {
            $0.type == "channel" && $0.serverID == id && $0.requestStatus == "accepted"
                && $0.members.contains { $0.userID == store.session.userID }
        }.sorted {
            if ($0.title == "일반") != ($1.title == "일반") { return $0.title == "일반" }
            let order = $0.inboxTitle.localizedStandardCompare($1.inboxTitle)
            return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
        }
    }

    private func openSocial(_ section: FriendsAndGroupsView.Tab, serverID: String? = nil) {
        socialStart = section
        managedServerID = serverID
        showingSocial = true
    }

    private var visibleConversations: [ConversationSummary] {
        let rooms: [ConversationSummary]
        if case .server(let id) = workspace { rooms = serverChannels(id) }
        else { rooms = store.conversations.filter { workspace.includes($0) } }
        return rooms.filter { $0.archived == showingArchived && $0.matchesInboxSearch(inboxQuery) }
    }

    private var newConversationSheet: some View {
        NavigationStack {
            VStack(spacing: 16) {
                Text("상대방의 사용자 아이디를 입력하세요.")
                    .font(.subheadline).foregroundStyle(.secondary)
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(AppPalette.tertiaryText)
                    TextField("사용자 아이디", text: $searchQuery)
                        .accessibilityIdentifier("conversation.search")
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .submitLabel(.search)
                        .onSubmit { Task { await store.search(searchQuery) } }
                    Button("검색") { Task { await store.search(searchQuery) } }
                        .disabled(store.isSearching || store.isUpdating)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 46)
                .background(AppPalette.raised, in: RoundedRectangle(cornerRadius: 13))
                if store.isSearching { ProgressView("사용자 찾는 중") }
                if let error = store.searchError {
                    Text(error).font(.footnote).foregroundStyle(AppPalette.danger)
                }
                List(store.searchResults, id: \.userID) { user in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(user.nickname ?? user.username)
                            Text("@\(user.username)").font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("대화 요청") {
                            Task {
                                if await store.startConversation(userID: user.userID) {
                                    workspace = .home
                                    inboxQuery = ""
                                    showingArchived = false
                                    showingNewConversation = false
                                }
                            }
                        }
                        .disabled(store.isUpdating || store.isLoading)
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
            }
            .padding()
            .background(AppPalette.surface)
            .navigationTitle("새 대화")
            .toolbar { ToolbarItem(placement: .cancellationAction) {
                Button("닫기") { showingNewConversation = false }
            } }
        }
        .preferredColorScheme(.dark)
    }

    private func performLogout() {
        calls.end()
        realtime.stop()
        onLogout()
    }

    private var securityStatus: some View {
        Label(
            statusLabel,
            systemImage: realtime.state == .online ? "bolt.horizontal.circle.fill" : (store.preKeysReady ? "checkmark.shield" : "shield")
        )
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(realtime.state == .online ? AppPalette.secure : (store.preKeysReady ? AppPalette.secondaryAccent : AppPalette.tertiaryText))
    }

    private var statusLabel: String {
        switch realtime.state {
        case .online: return "실시간 연결"
        case .connecting: return "연결 중"
        case .revoked: return "세션 종료"
        case .unavailable: return "실시간 중단"
        case .offline: return store.preKeysReady ? "키 준비됨" : "키 준비 중"
        }
    }
}

struct ProfileSettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @StateObject private var store: ProfileSettingsStore
    @FocusState private var editing: Bool

    init(session: AuthSession) {
        _store = StateObject(wrappedValue: ProfileSettingsStore(session: session))
    }

    var body: some View {
        NavigationStack {
            Form {
                if store.profile != nil {
                    Section("프로필") {
                        LabeledContent("아이디", value: "@\(store.session.username)")
                        TextField("닉네임", text: field(\.nickname))
                            .focused($editing)
                            .accessibilityIdentifier("profile.nickname")
                        TextField("소개", text: field(\.bio), axis: .vertical)
                            .focused($editing)
                            .accessibilityIdentifier("profile.bio")
                        TextField("상태 메시지", text: field(\.statusText))
                            .focused($editing)
                            .accessibilityIdentifier("profile.status")
                        TextField("강조색 (#RRGGBB)", text: field(\.accentColor))
                            .focused($editing)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("profile.color")
                    }
                    Section {
                        Picker("프로필 공개 범위", selection: field(\.profileVisibility)) {
                            Text("전체 공개").tag("public")
                            Text("친구만").tag("friends")
                            Text("나만").tag("private")
                        }
                        .pickerStyle(.menu)
                        .accessibilityIdentifier("profile.visibility")
                        privacyToggle("아이디로 검색 허용", field(\.discoverableByUsername), id: "profile.discoverable")
                        privacyToggle("읽음 확인 공유", field(\.shareReadReceipts), id: "profile.read-receipts")
                        privacyToggle("입력 중 표시 공유", field(\.shareTypingIndicators), id: "profile.typing")
                    } header: { Text("개인정보") } footer: {
                        Text("공개 범위는 프로필에 적용됩니다. 메시지와 파일의 종단간 암호화는 모든 설정에서 유지됩니다.")
                    }
                    if !isValid {
                        Text("닉네임 1–64자, 소개 160자, 상태 메시지 48자 이내로 입력하고 올바른 강조색을 지정하세요.")
                            .font(.footnote).foregroundStyle(AppPalette.danger)
                    }
                } else if store.isLoading { ProgressView("프로필 불러오는 중") }
                if let error = store.errorMessage {
                    Section {
                        Text(error).foregroundStyle(AppPalette.danger)
                        if store.profile == nil { Button("다시 시도") { Task { await store.load() } } }
                    }
                }
            }
            .disabled(store.isSaving)
            .scrollContentBackground(.hidden)
            .background(AppPalette.background)
            .tint(AppPalette.secondaryAccent)
            .navigationTitle("프로필 및 개인정보")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("입력 완료") { editing = false }
                }
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() }.disabled(store.isSaving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(store.isSaving ? "저장 중" : "저장") {
                        Task { if await store.save() { dismiss() } }
                    }
                    .accessibilityIdentifier("profile.save")
                    .disabled(!isValid || store.isSaving)
                }
            }
        }
        .preferredColorScheme(.dark)
        .interactiveDismissDisabled(store.isSaving)
        .task { await store.load() }
    }

    private func field<Value>(_ key: WritableKeyPath<ProfileSettings, Value>) -> Binding<Value> {
        Binding(get: { store.profile![keyPath: key] }, set: { store.profile?[keyPath: key] = $0 })
    }

    private func privacyToggle(_ title: String, _ value: Binding<Bool>, id: String) -> some View {
        HStack(spacing: 0) {
            Button { value.wrappedValue.toggle() } label: {
                Text(title)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHidden(true)

            Toggle(title, isOn: value)
                .labelsHidden()
                .fixedSize()
                .accessibilityLabel(title)
                .accessibilityIdentifier(id)
        }
    }

    private var isValid: Bool {
        guard let profile = store.profile else { return false }
        return !profile.nickname.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && profile.nickname.unicodeScalars.count <= 64 && profile.bio.unicodeScalars.count <= 160
            && profile.statusText.unicodeScalars.count <= 48
            && profile.accentColor.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil
    }
}

struct ConversationAvatar: View {
    let conversation: ConversationSummary
    var size: CGFloat = 44

    var body: some View {
        Group {
            switch conversation.type {
            case "channel":
                Image(systemName: "number").foregroundStyle(AppPalette.secure)
            case "group":
                Image(systemName: "person.2.fill").foregroundStyle(AppPalette.secure)
            default:
                Text(String(conversation.displayName.prefix(1)).uppercased())
                    .foregroundStyle(AppPalette.primaryText)
            }
        }
        .font(.system(size: size * 0.42, weight: .semibold))
        .frame(width: size, height: size)
        .background(conversation.type == "direct" ? AnyShapeStyle(AppPalette.avatarGradient) : AnyShapeStyle(AppPalette.selectedRoom),
                    in: RoundedRectangle(cornerRadius: size * 0.33, style: .continuous))
        .accessibilityHidden(true)
    }
}

private struct ConversationRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let conversation: ConversationSummary
    var channelList = false
    var needsDeliveryCheck = false

    var body: some View {
        HStack(spacing: 10) {
            if channelList {
                Image(systemName: "number").foregroundStyle(AppPalette.tertiaryText).accessibilityHidden(true)
            } else { ConversationAvatar(conversation: conversation) }
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(channelList ? conversation.title ?? "채널" : conversation.inboxTitle)
                        .font(.headline.weight(conversation.unreadCount > 0 ? .bold : .semibold))
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    if conversation.pinned {
                        Image(systemName: "pin.fill").font(.caption2)
                            .foregroundStyle(AppPalette.secure).accessibilityLabel("고정됨")
                    }
                    if conversation.muted {
                        Image(systemName: "bell.slash").font(.caption2)
                            .foregroundStyle(AppPalette.tertiaryText).accessibilityLabel("알림 꺼짐")
                    }
                }
                if !channelList || needsDeliveryCheck {
                    Text(([conversation.serverName, detailText].compactMap { $0 }).joined(separator: " · "))
                    .font(.subheadline)
                    .foregroundStyle(needsDeliveryCheck ? AppPalette.secondaryAccent : AppPalette.tertiaryText)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                }
                if typeSize.isAccessibilitySize {
                    HStack(spacing: 8) { activityTime; unreadBadge }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !typeSize.isAccessibilitySize {
                VStack(alignment: .trailing, spacing: 6) { activityTime; unreadBadge }
            }
        }
        .padding(.leading, 10)
        .padding(.vertical, 12)
        .frame(minHeight: channelList ? 44 : 70)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var activityTime: some View {
        if let date = ChatTimestamp.parse(conversation.lastMessage?.createdAt) {
            Group {
                if Calendar.autoupdatingCurrent.isDateInToday(date) {
                    Text(date, style: .time)
                } else if Calendar.autoupdatingCurrent.isDateInYesterday(date) {
                    Text("어제")
                } else if Calendar.autoupdatingCurrent.isDate(date, equalTo: .now, toGranularity: .year) {
                    Text(date, format: .dateTime.month(.twoDigits).day(.twoDigits))
                } else {
                    Text(date, style: .date)
                }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(AppPalette.tertiaryText)
            .fixedSize(horizontal: true, vertical: false)
        }
    }

    @ViewBuilder
    private var unreadBadge: some View {
        if conversation.unreadCount > 0 {
            Text(conversation.unreadCount > 99 ? "99+" : String(conversation.unreadCount))
                .font(.caption.weight(.bold).monospacedDigit())
                .padding(.horizontal, 6)
                .frame(minWidth: 22, minHeight: 22)
                .foregroundStyle(AppPalette.onAccent)
                .background(AppPalette.secure, in: Capsule())
                .accessibilityLabel("읽지 않은 메시지 \(conversation.unreadCount)개")
        }
    }

    private var detailText: String {
        if conversation.requestStatus == "pending" {
            return conversation.incomingRequest ? "대화 요청을 확인해 주세요" : "상대의 수락을 기다리는 중"
        }
        if conversation.requestStatus == "rejected" { return "대화 요청이 거절되었습니다" }
        if conversation.requestStatus == "blocked" { return "차단된 대화입니다" }
        if needsDeliveryCheck { return "전송 확인 필요" }
        guard let last = conversation.lastMessage else { return "아직 메시지가 없습니다" }
        switch last.messageType {
        case "file", "secret_file": return "암호화된 파일"
        case "secret_text": return "비밀 메시지"
        default: return "암호화된 메시지"
        }
    }
}
