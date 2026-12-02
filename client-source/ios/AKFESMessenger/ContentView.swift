import SwiftUI
import UniformTypeIdentifiers

private struct VisibleReadRequest: Equatable {
    let marker: IncomingReadMarker
    let connection: Int
}

private enum ProtectionViewMode: String, CaseIterable, Identifiable {
    case general = "일반 보기"
    case security = "보안 보기"

    var id: Self { self }
}

struct ContentView: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var calls: CallStore
    @Environment(\.dismiss) private var dismiss
    let session: AuthSession
    let conversation: ConversationSummary
    @ObservedObject var realtime: RealtimeStore
    @ObservedObject private var deliveryRecovery: ConversationDeliveryRecovery
    let inboxObscured: Bool
    let onRead: () async -> Void
    let onLogout: () -> Void

    @StateObject private var security: ConversationSecurityStore
    @StateObject private var messageStore: ConversationMessageStore

    @State private var showingProtection = false
    @State private var showingProfile = false
    @State private var showingDevices = false
    @State private var showingArduinoGuide = false
    @State private var showingSearch = false
    @State private var messageQuery = ""
    @State private var visibleRowIDs: Set<String> = []
    @State private var acknowledgedPosition: ConversationReadPosition?
    @State private var peerReceipt: PeerReadReceipt?
    @AppStorage("akfes.protection.view") private var protectionMode: ProtectionViewMode = .general
    @ObservedObject private var composerDraft: ConversationDraft
    @State private var requestedOriginalID: String?
    @State private var confirmingDeliveryRetry = false
    @State private var confirmingDeliveryDismissal = false
    @State private var deliveryConfirmationID: String?
    @State private var isImportingFile = false
    @State private var failedFile: URL?
    @State private var showingFileImporter = false
    @State private var showingFileExporter = false
    @State private var exportDocument: DecryptedFileDocument?
    @State private var exportFileName = "encrypted-file"
    @State private var typingSharingEnabled = false
    @State private var typingPeerUserIDs: Set<String> = []
    @State private var lastTypingSentAt: Date?
    @State private var localTypingStopTask: Task<Void, Never>?
    @State private var peerTypingExpiryTasks: [String: Task<Void, Never>] = [:]
    @FocusState private var composerFocused: Bool

    init(
        session: AuthSession, conversation: ConversationSummary, realtime: RealtimeStore,
        draft: ConversationDraft, deliveryRecovery: ConversationDeliveryRecovery, inboxObscured: Bool,
        onRead: @escaping () async -> Void, onLogout: @escaping () -> Void
    ) {
        _composerDraft = ObservedObject(wrappedValue: draft)
        self.session = session
        self.conversation = conversation
        self.inboxObscured = inboxObscured
        self.onRead = onRead
        _realtime = ObservedObject(wrappedValue: realtime)
        _deliveryRecovery = ObservedObject(wrappedValue: deliveryRecovery)
        self.onLogout = onLogout
        _security = StateObject(wrappedValue: ConversationSecurityStore(session: session, conversation: conversation))
        _messageStore = StateObject(wrappedValue: ConversationMessageStore(
            session: session, conversation: conversation, recovery: deliveryRecovery
        ))
    }

    var body: some View {
        ZStack {
            AppPalette.background
                .ignoresSafeArea()

            VStack(spacing: 0) {
                conversationHeader
                trustStrip

                if showingSearch { messageSearch }

                ScrollViewReader { proxy in
                  GeometryReader { viewport in
                    let viewportBounds = CGRect(origin: .zero, size: viewport.size)
                    let displayed = visibleMessages
                    let community = conversation.type != "direct"
                    let authors = community ? security.communityAuthors : [:]
                    ScrollView {
                        LazyVStack(spacing: community ? 4 : 10) {
                            if messageStore.hasMore {
                                Button("이전 메시지 불러오기") {
                                    Task { await messageStore.load(security: security, older: true) }
                                }
                                .disabled(messageStore.isLoading)
                            }
                            ForEach(Array(displayed.enumerated()), id: \.element.id) { index, message in
                                let previous = index > 0 ? displayed[index - 1] : nil
                                let previousDate = previous?.sentDate
                                let author = message.securityError == nil ? authors[message.senderDeviceID] : nil
                                let previousAuthor = previous.flatMap { $0.securityError == nil ? authors[$0.senderDeviceID] : nil }
                                if let date = message.sentDate,
                                   previousDate.map({ Calendar.autoupdatingCurrent.isDate($0, inSameDayAs: date) }) != true {
                                    MessageDay(date: date)
                                }
                                MessageBubble(message: message, community: community, author: author,
                                    startsRun: community && CommunityTimeline.startsRun(author: author, after: previousAuthor,
                                        at: message.sentDate, previousDate: previousDate, searching: !messageQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty),
                                    readByPeer: peerReceipt?.includes(message) == true,
                                    original: messageStore.original(for: message.replyTo, security: security),
                                    canReply: canSend && messageStore.reference(for: message, security: security) != nil,
                                    onReply: {
                                        composerDraft.reply = messageStore.reference(for: message, security: security)
                                        composerFocused = true
                                    }, onShowOriginal: { original in
                                        showingSearch = false
                                        messageQuery = ""
                                        composerFocused = false
                                        requestedOriginalID = original.id
                                    }, onOpenFile: openFile)
                                    .onGeometryChange(for: Bool.self) { row in
                                        MessageViewport.isVisible(bounds: row.frame(in: .named("messageTimeline")),
                                            viewport: viewportBounds)
                                    } action: { visible in
                                        if visible { visibleRowIDs.insert(message.id) }
                                        else { visibleRowIDs.remove(message.id) }
                                    }
                                    .onDisappear { visibleRowIDs.remove(message.id) }
                                    .id(message.id)
                            }

                            if showingSearch && displayed.isEmpty && !messageStore.isLoading {
                                Text("불러온 메시지에서 검색 결과가 없습니다.")
                                    .font(.footnote).foregroundStyle(AppPalette.tertiaryText)
                                    .padding(.vertical, 20)
                            }

                            if !typingPeerUserIDs.isEmpty {
                                HStack {
                                    TypingIndicator()
                                    Spacer(minLength: 56)
                                }
                                .transition(.opacity.combined(with: .move(edge: .bottom)))
                            }

                            if messageStore.messages.isEmpty && !messageStore.isLoading {
                                VStack(spacing: 9) {
                                    Image(systemName: "lock.bubble")
                                        .font(.system(size: 28, weight: .light))
                                    Text("아직 메시지가 없습니다")
                                        .font(.system(size: 13, weight: .medium))
                                }
                                .foregroundStyle(AppPalette.tertiaryText)
                                .padding(.top, 38)
                            }
                        }
                        .frame(maxWidth: 840)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                        .padding(.bottom, 18)
                    }
                    .scrollIndicators(.hidden)
                    .coordinateSpace(name: "messageTimeline")
                    .onChange(of: requestedOriginalID) { _, id in
                        guard let id else { return }
                        withAnimation { proxy.scrollTo(id, anchor: .center) }
                        requestedOriginalID = nil
                    }
                    .onChange(of: messageStore.messages.last?.id) { previous, newestID in
                        guard timelineVisible, let newestID,
                              previous.map({ visibleRowIDs.contains($0) }) ?? true else { return }
                        proxy.scrollTo(newestID, anchor: .bottom)
                    }
                    .overlay(alignment: .bottomTrailing) {
                        if !showingSearch, let newestID = messageStore.messages.last?.id,
                           !visibleRowIDs.contains(newestID) {
                            Button {
                                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(newestID, anchor: .bottom) }
                            } label: {
                                Label("최신 메시지", systemImage: "arrow.down")
                                    .font(.caption.bold()).padding(.horizontal, 12).padding(.vertical, 9)
                            }
                            .background(.regularMaterial, in: Capsule()).padding(10)
                        }
                    }
                  }
                }

                if let error = messageStore.errorMessage {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .font(.system(size: 11))
                        .foregroundStyle(AppPalette.danger)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 5)
                        .lineLimit(2)
                }

                if let pending = deliveryRecovery.pending[conversation.conversationID] {
                    deliveryNotice(pending)
                } else if let failedFile {
                    ViewThatFits(in: .horizontal) {
                        HStack { failedFileActions(failedFile) }
                        VStack(alignment: .leading) { failedFileActions(failedFile) }
                    }
                    .font(.footnote)
                    .frame(maxWidth: 840, alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 6)
                }

                if let replyTarget = composerDraft.reply {
                    HStack(spacing: 8) {
                        ReplyPreview(original: messageStore.original(for: replyTarget, security: security), composing: true)
                        Spacer()
                        Button {
                            composerDraft.reply = nil
                        } label: {
                            Image(systemName: "xmark").frame(width: 44, height: 44)
                        }
                        .disabled(messageStore.isSending || isImportingFile || messageStore.pendingDelivery != nil)
                        .accessibilityLabel("답장 취소")
                        .accessibilityIdentifier("reply.cancel")
                    }
                    .padding(.horizontal, 22).padding(.top, 8)
                    .frame(maxWidth: 840, alignment: .leading)
                }

                composer
                    .frame(maxWidth: 840)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity)
                    .background(AppPalette.surface)
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .task(id: visibleReadRequest) {
            guard let request = visibleReadRequest else { return }
            await acknowledge(request)
        }
        .confirmationDialog("같은 메시지를 다시 보낼까요?", isPresented: $confirmingDeliveryRetry, titleVisibility: .visible) {
            Button("다시 보내기") {
                guard let id = deliveryConfirmationID else { return }
                Task { await messageStore.checkDelivery(security: security, retryID: id) }
            }
        } message: {
            Text("서버에 먼저 확인한 뒤 필요한 경우 기존 전송을 이어서 시도합니다.")
        }
        .confirmationDialog("전송 확인을 중단할까요?", isPresented: $confirmingDeliveryDismissal, titleVisibility: .visible) {
            Button("확인 중단", role: .destructive) {
                if let id = deliveryConfirmationID, messageStore.stopCheckingDelivery(logicalID: id) {
                    clearPendingDraft(id)
                }
            }
        } message: {
            Text("서버가 이 메시지를 이미 받았을 수 있습니다. 앱에 보관한 재전송 정보와 연결된 초안이 지워집니다.")
        }
        .onChange(of: messageStore.confirmedDeliveryID) {
            if let id = messageStore.confirmedDeliveryID { clearPendingDraft(id) }
        }
        .onChange(of: PeerReadReceipt(conversation.peerLastReadAt, logicalID: conversation.peerLastReadLogicalMessageID), initial: true) {
            _, receipt in peerReceipt = conversation.type == "direct" ? receipt : nil
        }
        .sheet(isPresented: $showingProtection) {
            ProtectionSheet(mode: $protectionMode, security: security)
                .presentationDetents([.fraction(0.68), .large])
                .presentationDragIndicator(.visible)
                .presentationCornerRadius(28)
                .presentationBackground(AppPalette.sheetBackground)
        }
        .sheet(isPresented: $showingProfile) { ProfileSettingsView(session: session) }
        .sheet(isPresented: $showingDevices) { AccountDevicesView(session: session) }
        .sheet(isPresented: $showingArduinoGuide) { ArduinoSetupGuide() }
        .fileImporter(
            isPresented: $showingFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: false,
            onCompletion: importFile
        )
        .fileExporter(
            isPresented: $showingFileExporter,
            document: exportDocument,
            contentType: .data,
            defaultFilename: exportFileName
        ) { result in
            if case .failure(let error) = result {
                messageStore.errorMessage = "파일 저장 실패: \(error.localizedDescription)"
            }
            exportDocument = nil
        }
        .task {
            if let client = try? APIClient(),
               let profile = try? await client.profilePrivacy(session: session) {
                typingSharingEnabled = profile.shareTypingIndicators
            }
            await refreshVisibleConversation()
        }
        .onChange(of: security.devices) {
            Task { await messageStore.load(security: security) }
        }
        .onChange(of: realtime.connectionSequence) {
            Task { await refreshVisibleConversation() }
        }
        .onChange(of: scenePhase) {
            if scenePhase == .active { Task { await refreshVisibleConversation() } }
        }
        .onChange(of: conversation.members) {
            if conversation.type != "direct" { Task { await refreshVisibleConversation() } }
        }
        .onReceive(realtime.events) { event in
            guard event.conversationID == conversation.conversationID else { return }
            if event.type == "new_message" {
                Task {
                    if let sender = event.senderDeviceID, sender != session.deviceID,
                       !security.devices.contains(where: { $0.deviceID == sender }) {
                        await security.load()
                    }
                    await messageStore.load(security: security)
                }
            } else if event.type == "conversation_accepted" {
                Task { await refreshVisibleConversation() }
            } else if event.type == "read_receipt", conversation.type == "direct",
                      let peerID = conversation.peer?.userID, event.readerUserID == peerID,
                      let receipt = PeerReadReceipt(event.readAt, logicalID: event.readLogicalMessageID),
                      peerReceipt.map({ $0 < receipt }) ?? true {
                peerReceipt = receipt
            } else if ["typing_start", "typing_stop"].contains(event.type),
                      event.userID != session.userID {
                applyPeerTyping(event)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .akfesRemoteNotification)) { notification in
            let target = notification.userInfo?["conversation_id"] as? String
            guard target == nil || target == conversation.conversationID else { return }
            Task { await messageStore.load(security: security) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .akfesProfileChanged)) { notification in
            typingSharingEnabled = notification.userInfo?["shareTypingIndicators"] as? Bool ?? false
            if !typingSharingEnabled { stopLocalTyping() }
        }
        .onChange(of: composerDraft.text) {
            updateLocalTyping()
        }
        .onChange(of: realtime.state) {
            if realtime.state != .online { stopLocalTyping() }
        }
        .onDisappear {
            stopLocalTyping()
            for task in peerTypingExpiryTasks.values { task.cancel() }
            peerTypingExpiryTasks.removeAll()
            typingPeerUserIDs.removeAll()
        }
    }

    private var timelineVisible: Bool {
        scenePhase == .active && !inboxObscured && calls.active == nil && calls.errorMessage == nil
            && !showingSearch && !showingProtection && !showingProfile && !showingDevices && !showingArduinoGuide && !showingFileImporter
            && !showingFileExporter && !confirmingDeliveryRetry && !confirmingDeliveryDismissal
    }

    private var visibleReadRequest: VisibleReadRequest? {
        var viewport = MessageViewport()
        for message in messageStore.messages where visibleRowIDs.contains(message.id) {
            viewport.observeVisible(message, newestID: messageStore.messages.last?.id)
        }
        guard let marker = viewport.readMarker(timelineVisible: timelineVisible,
            supportsReadMarker: conversation.supportsReadMarker == true,
            newestIncomingID: messageStore.messages.last(where: { !$0.outgoing })?.id),
              acknowledgedPosition.map({ $0 < marker.position }) ?? true else { return nil }
        return VisibleReadRequest(marker: marker, connection: realtime.connectionSequence)
    }

    private func acknowledge(_ request: VisibleReadRequest) async {
        for delay: Duration in [.milliseconds(250), .seconds(2), .seconds(8)] {
            // Cancel when a row only flashes past or the timeline is covered.
            do { try await Task.sleep(for: delay) } catch { return }
            guard visibleReadRequest == request else { return }
            do {
                _ = try await APIClient().markConversationRead(
                    conversationID: conversation.id, messageID: request.marker.messageID, session: session
                )
                if acknowledgedPosition.map({ $0 < request.marker.position }) ?? true {
                    acknowledgedPosition = request.marker.position
                }
                Task { await onRead() }
                return
            } catch APIRequestError.http(let status, _) where status < 500 && status != 429 {
                return
            } catch {
                if Task.isCancelled { return }
            }
        }
    }

    private func refreshVisibleConversation() async {
        await security.load()
        await messageStore.load(security: security)
        await messageStore.checkDelivery(security: security)
    }

    private var conversationHeader: some View {
        HStack(spacing: 4) {
            if sizeClass != .regular {
                Button { dismiss() } label: {
                    Image(systemName: "chevron.left").frame(width: 44, height: 44)
                }
                .accessibilityLabel("대화 목록으로")
            }
            if !typeSize.isAccessibilitySize { ConversationAvatar(conversation: conversation, size: 36) }
            VStack(alignment: .leading, spacing: 2) {
                Text(conversation.inboxTitle)
                    .font(.headline)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                Text(conversation.peer.map { "@\($0.username)" } ?? [conversation.serverName, "참여자 \(security.members.count)명"].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .foregroundStyle(AppPalette.tertiaryText)
            }
            .padding(.leading, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            if conversation.type == "direct" && !typeSize.isAccessibilitySize {
                callActions
            }
            Menu {
                Text("@\(session.username)")
                Button("대화 검색", systemImage: "magnifyingglass") {
                    composerFocused = false
                    showingSearch = true
                }
                if conversation.type == "direct" && typeSize.isAccessibilitySize { callActions }
                Button("프로필 및 개인정보") { showingProfile = true }
                Button("기기 관리") { showingDevices = true }
                Button("Arduino 비밀채팅 안내") { showingArduinoGuide = true }
                Button("로그아웃", role: .destructive, action: onLogout)
            } label: {
                Image(systemName: "ellipsis.circle").frame(width: 44, height: 44)
            }
            .accessibilityLabel("계정 메뉴")
        }
        .font(.body.weight(.medium))
        .foregroundStyle(AppPalette.primaryText)
        .padding(.leading, sizeClass == .regular ? 16 : 4)
        .padding(.trailing, 8)
        .padding(.vertical, 4)
        .background(AppPalette.surface)
    }

    @ViewBuilder
    private var callActions: some View {
        Button { Task { await calls.start(conversation, video: false) } } label: {
            if typeSize.isAccessibilitySize { Label("음성 통화", systemImage: "phone") }
            else { Image(systemName: "phone").frame(width: 44, height: 44) }
        }
        .accessibilityLabel("음성 통화")
        .accessibilityIdentifier("call.audio")
        .disabled(realtime.state != .online || calls.active != nil)

        Button { Task { await calls.start(conversation, video: true) } } label: {
            if typeSize.isAccessibilitySize { Label("영상 통화", systemImage: "video") }
            else { Image(systemName: "video").frame(width: 44, height: 44) }
        }
        .accessibilityLabel("영상 통화")
        .accessibilityIdentifier("call.video")
        .disabled(realtime.state != .online || calls.active != nil)
    }

    private var visibleMessages: [DecryptedMessage] {
        let query = messageQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard showingSearch, !query.isEmpty else { return messageStore.messages }
        return messageStore.messages.filter {
            $0.securityError == nil && ($0.text.localizedStandardContains(query)
                || ($0.fileEnvelope?.fileName.localizedStandardContains(query) ?? false))
        }
    }

    private var messageSearch: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image(systemName: "magnifyingglass")
                TextField("메시지 또는 파일 이름 검색", text: $messageQuery)
                    .accessibilityIdentifier("message.search")
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.search)
                Button("닫기") { showingSearch = false; messageQuery = "" }
                    .accessibilityIdentifier("message.search.close")
            }
            Text("불러온 메시지 \(messageStore.messages.count)개 중 \(visibleMessages.count)개 · 이 기기에서 검색")
                .font(.caption).foregroundStyle(AppPalette.tertiaryText)
            if messageStore.hasMore {
                Text("이전 메시지를 불러오면 검색 범위가 넓어집니다.")
                    .font(.caption).foregroundStyle(AppPalette.tertiaryText)
            }
        }
        .foregroundStyle(AppPalette.primaryText)
        .padding(12)
        .background(AppPalette.incomingBubble, in: RoundedRectangle(cornerRadius: 14))
        .padding(.horizontal, 18).padding(.top, 8)
    }

    private var trustStrip: some View {
        Button {
            composerFocused = false
            showingProtection = true
        } label: {
            HStack(spacing: 8) {
                Image(systemName: trustIcon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(trustColor)
                VStack(alignment: .leading, spacing: 2) {
                    Text(trustTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(trustColor)
                    if !security.allVerified || security.ownChangedCount > 0 || protectionMode == .security {
                        Text(trustSubtitle).font(.caption).foregroundStyle(AppPalette.tertiaryText)
                    }
                }
                Spacer(minLength: 4)
                if !typeSize.isAccessibilitySize {
                    Text("보안 정보").font(.caption).foregroundStyle(AppPalette.tertiaryText)
                }
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold)).foregroundStyle(AppPalette.tertiaryText)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 4)
            .frame(minHeight: 44)
            .background(AppPalette.surface)
            .overlay(alignment: .bottom) { Rectangle().fill(AppPalette.line).frame(height: 1) }
        }
        .buttonStyle(.plain)
        .accessibilityHint("대화 보호 정보 열기")
        .accessibilityIdentifier("security.info")
        .foregroundStyle(AppPalette.primaryText)
    }

    private var trustIcon: String {
        if security.changedCount > 0 { return "exclamationmark.shield" }
        if security.ownChangedCount > 0 { return "exclamationmark.icloud" }
        if security.allVerified { return "checkmark.shield" }
        return "shield.lefthalf.filled"
    }

    private var trustColor: Color {
        (security.changedCount > 0 || security.ownChangedCount > 0) ? AppPalette.danger : (security.allVerified ? AppPalette.secure : AppPalette.secondaryAccent)
    }

    private var trustTitle: String {
        if security.changedCount > 0 { return "상대 장치 신원 변경 감지" }
        if security.ownChangedCount > 0 { return "내 장치 동기화 중단" }
        if security.allVerified { return "안전번호 확인 완료" }
        if security.isLoading { return "상대 장치 확인 중" }
        return "안전번호 확인 필요"
    }

    private var trustSubtitle: String {
        if security.changedCount > 0 { return "메시지 전송이 안전하게 차단되었습니다" }
        if security.ownChangedCount > 0 { return "변경된 내 장치는 동기화에서 제외됩니다" }
        if security.allVerified {
            return "상대 승인 장치 \(security.peerDevices.filter { $0.status == .verified }.count)대 확인됨"
        }
        if conversation.type != "direct" {
            return "안전번호를 확인한 참여자 \(security.verifiedPeerCount)/\(security.peerCount)명"
        }
        return "전송 전에 상대와 번호를 비교하세요"
    }

    private var composer: some View {
        let sendEnabled = canSend && !composerDraft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack(alignment: .bottom, spacing: 2) {
            Button {
                composerFocused = false
                showingFileImporter = true
            } label: {
                Image(systemName: "paperclip")
                    .font(.body.weight(.medium))
                    .foregroundStyle(AppPalette.tertiaryText)
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel("파일 첨부")
            .disabled(!canSend)

            TextField(composerPlaceholder, text: $composerDraft.text, axis: .vertical)
                .accessibilityIdentifier("message.composer")
                .focused($composerFocused)
                .font(.body)
                .lineLimit(1...4)
                .textInputAutocapitalization(.sentences)
                .submitLabel(.send)
                .onSubmit(sendDraft)
                .disabled(!canSend)
                .padding(.vertical, 8)
                .frame(minHeight: 44)

            Button(action: sendDraft) {
                Image(systemName: "arrow.up")
                    .font(.body.weight(.bold))
                    .foregroundStyle(sendEnabled ? AppPalette.onAccent : AppPalette.tertiaryText)
                    .frame(width: 34, height: 34)
                    .background(sendEnabled ? AppPalette.secure : AppPalette.raised, in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .disabled(!sendEnabled)
            .accessibilityLabel("메시지 전송")
        }
        .padding(2)
        .background(AppPalette.composerSurface, in: RoundedRectangle(cornerRadius: 23, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 23, style: .continuous)
                .strokeBorder(composerFocused ? AppPalette.secure.opacity(0.65) : AppPalette.line, lineWidth: 1)
        }
        .foregroundStyle(AppPalette.primaryText)
    }

    private var composerPlaceholder: String {
        if messageStore.pendingDelivery != nil { return "이전 전송 확인 후 입력 가능" }
        if messageStore.isSending || isImportingFile { return "전송을 준비하고 있습니다" }
        return canSend ? "메시지" : "안전번호 확인 후 입력"
    }

    private func deliveryNotice(_ attempt: ConversationDeliveryRecovery.Attempt) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Label(
                attempt.canRetry ? "서버에서 아직 전송을 찾지 못했습니다." : "이전 메시지의 전송 결과를 확인해 주세요.",
                systemImage: "clock.arrow.circlepath"
            )
            .font(.footnote)
            Text("전송이 뒤늦게 완료될 수 있습니다.")
                .font(.caption)
                .foregroundStyle(AppPalette.tertiaryText)
            ViewThatFits(in: .horizontal) {
                HStack { deliveryActions(attempt) }
                VStack(alignment: .leading) { deliveryActions(attempt) }
            }
            .font(.footnote.weight(.medium))
            .disabled(messageStore.isSending)
        }
        .frame(maxWidth: 840, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.vertical, 6)
    }

    @ViewBuilder
    private func deliveryActions(_ attempt: ConversationDeliveryRecovery.Attempt) -> some View {
        Button("전송 확인") {
            Task { await messageStore.checkDelivery(security: security) }
        }
        if attempt.canRetry {
            Button("다시 보내기") {
                deliveryConfirmationID = attempt.logicalID
                confirmingDeliveryRetry = true
            }
        }
        Button("확인 중단") {
            deliveryConfirmationID = attempt.logicalID
            confirmingDeliveryDismissal = true
        }
        .foregroundStyle(AppPalette.tertiaryText)
    }

    @ViewBuilder
    private func failedFileActions(_ file: URL) -> some View {
        Label(file.lastPathComponent, systemImage: "paperclip")
            .lineLimit(1)
        Button("파일 다시 보내기") { sendFile(at: file) }
            .disabled(!canSend)
        Button("첨부 해제") { failedFile = nil }
            .foregroundStyle(AppPalette.tertiaryText)
            .disabled(isImportingFile)
    }

    private func sendDraft() {
        Task {
            let value = composerDraft.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty, canSend else { return }
            stopLocalTyping()
            let logicalID = UUID().uuidString.lowercased()
            composerDraft.pending = (logicalID, composerDraft.text, composerDraft.reply)
            if await messageStore.send(value, logicalID: logicalID, replyTo: composerDraft.reply, security: security) {
                clearPendingDraft(logicalID)
            } else if messageStore.confirmedDeliveryID == logicalID {
                clearPendingDraft(logicalID)
            } else if messageStore.pendingDelivery?.logicalID != logicalID {
                composerDraft.pending = nil
            }
        }
    }

    private func clearPendingDraft(_ logicalID: String) {
        guard let completed = composerDraft.pending, completed.logicalID == logicalID else { return }
        composerDraft.pending = nil
        if composerDraft.reply == completed.reference { composerDraft.reply = nil }
        guard let sent = completed.text, composerDraft.text == sent else { return }
        composerDraft.text = ""
        composerFocused = false
    }

    private func importFile(_ result: Result<[URL], Error>) {
        guard canSend else { return }
        switch result {
        case .failure(let error):
            messageStore.errorMessage = "파일 선택 실패: \(error.localizedDescription)"
        case .success(let urls):
            guard let url = urls.first else { return }
            sendFile(at: url)
        }
    }

    private func sendFile(at url: URL) {
        guard canSend else { return }
        stopLocalTyping()
        failedFile = nil
        isImportingFile = true
        let target = composerDraft.reply
        let logicalID = UUID().uuidString.lowercased()
        let granted = url.startAccessingSecurityScopedResource()
        Task {
            defer {
                isImportingFile = false
                if granted { url.stopAccessingSecurityScopedResource() }
            }
            do {
                let data = try await Task.detached(priority: .userInitiated) {
                    let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
                    guard values.isRegularFile == true else { throw FileCryptoError.invalidEnvelope }
                    if let size = values.fileSize, size > FileCrypto.maximumPlaintextBytes {
                        throw FileCryptoError.fileTooLarge
                    }
                    let file = try FileHandle(forReadingFrom: url)
                    defer { try? file.close() }
                    var data = Data()
                    while let chunk = try file.read(upToCount: min(
                        256 * 1024, FileCrypto.maximumPlaintextBytes + 1 - data.count
                    )), !chunk.isEmpty {
                        data.append(chunk)
                        guard data.count <= FileCrypto.maximumPlaintextBytes else {
                            throw FileCryptoError.fileTooLarge
                        }
                    }
                    return data
                }.value
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                    ?? "application/octet-stream"
                composerDraft.pending = (logicalID, nil, target)
                switch await messageStore.sendFile(
                    data, fileName: url.lastPathComponent, mimeType: mime,
                    logicalID: logicalID, replyTo: target, security: security
                ) {
                case .sent: clearPendingDraft(logicalID)
                case .unconfirmed: break
                case .rejected:
                    composerDraft.pending = nil
                    failedFile = url
                }
            } catch {
                messageStore.errorMessage = error.localizedDescription
            }
        }
    }

    private func openFile(_ envelope: FileMessageEnvelope) {
        Task {
            guard let data = await messageStore.downloadFile(envelope) else { return }
            exportDocument = DecryptedFileDocument(data: data)
            exportFileName = FileMessageEnvelope.safeFileName(envelope.fileName)
            showingFileExporter = true
        }
    }

    private func updateLocalTyping() {
        localTypingStopTask?.cancel()
        guard typingSharingEnabled,
              realtime.state == .online,
              canSend,
              !composerDraft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            stopLocalTyping()
            return
        }

        let now = Date()
        if lastTypingSentAt == nil || now.timeIntervalSince(lastTypingSentAt!) >= 1.8 {
            realtime.setTyping(conversationID: conversation.conversationID, isTyping: true)
            lastTypingSentAt = now
        }
        localTypingStopTask = Task {
            try? await Task.sleep(for: .seconds(2.2))
            guard !Task.isCancelled else { return }
            realtime.setTyping(conversationID: conversation.conversationID, isTyping: false)
            lastTypingSentAt = nil
        }
    }

    private func stopLocalTyping() {
        localTypingStopTask?.cancel()
        localTypingStopTask = nil
        guard lastTypingSentAt != nil else { return }
        realtime.setTyping(conversationID: conversation.conversationID, isTyping: false)
        lastTypingSentAt = nil
    }

    private func applyPeerTyping(_ event: RealtimeEvent) {
        guard let userID = event.userID,
              security.members.contains(where: { $0.userID == userID }) else { return }
        peerTypingExpiryTasks[userID]?.cancel()
        guard event.type == "typing_start" else {
            peerTypingExpiryTasks.removeValue(forKey: userID)
            withAnimation(.easeOut(duration: 0.18)) { _ = typingPeerUserIDs.remove(userID) }
            return
        }
        withAnimation(.easeOut(duration: 0.18)) { _ = typingPeerUserIDs.insert(userID) }
        let milliseconds = min(max(event.expiresInMilliseconds ?? 5_000, 1_000), 10_000)
        peerTypingExpiryTasks[userID] = Task {
            try? await Task.sleep(for: .milliseconds(milliseconds))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.18)) { _ = typingPeerUserIDs.remove(userID) }
            peerTypingExpiryTasks.removeValue(forKey: userID)
        }
    }

    private var canSend: Bool {
        security.allVerified && conversation.requestStatus == "accepted" && !messageStore.isSending
            && messageStore.pendingDelivery == nil && !isImportingFile
    }
}

private struct TypingIndicator: View {
    var body: some View {
        HStack(spacing: 5) {
            ForEach(0..<3, id: \.self) { _ in
                Circle()
                    .fill(AppPalette.tertiaryText)
                    .frame(width: 7, height: 7)
            }
        }
        .padding(.horizontal, 17)
        .frame(height: 42)
        .background(AppPalette.incomingBubble, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityLabel("상대방이 입력 중")
    }
}

private struct ReplyPreview: View {
    let original: DecryptedMessage?
    let composing: Bool

    var body: some View {
        HStack(spacing: 8) {
            RoundedRectangle(cornerRadius: 2).fill(AppPalette.secondaryAccent).frame(width: 3)
            VStack(alignment: .leading, spacing: 3) {
                Text(original.map { $0.outgoing ? "내 메시지에 답장" : "\($0.senderName)에 답장" } ?? "이전 메시지에 답장")
                    .font(.caption.bold()).foregroundStyle(AppPalette.secondaryAccent)
                Text(verbatim: original?.replyPreview ?? "이 기기에서 원문을 찾을 수 없습니다")
                    .font(.footnote).lineLimit(2).foregroundStyle(AppPalette.primaryText)
                    .accessibilityIdentifier(composing ? "reply.preview" : "reply.excerpt")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct MessageDay: View {
    let date: Date

    var body: some View {
        HStack(spacing: 12) {
            Rectangle().fill(AppPalette.line).frame(height: 1)
            Group {
                if Calendar.autoupdatingCurrent.isDateInToday(date) {
                    Text("오늘")
                } else if Calendar.autoupdatingCurrent.isDateInYesterday(date) {
                    Text("어제")
                } else {
                    Text(date, style: .date)
                }
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(AppPalette.tertiaryText)
            .fixedSize(horizontal: true, vertical: false)
            .accessibilityLabel(Text(date, style: .date))
            .accessibilityAddTraits(.isHeader)
            Rectangle().fill(AppPalette.line).frame(height: 1)
        }
        .padding(.vertical, 4)
    }
}

private struct MessageBubble: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let message: DecryptedMessage
    let community: Bool
    let author: ConversationMember?
    let startsRun: Bool
    let readByPeer: Bool
    let original: DecryptedMessage?
    let canReply: Bool
    let onReply: () -> Void
    let onShowOriginal: (DecryptedMessage) -> Void
    let onOpenFile: (FileMessageEnvelope) -> Void

    var body: some View {
        if community {
            HStack(alignment: .top, spacing: 9) {
                Group {
                    if startsRun {
                        Text(verbatim: author?.timelineName.first?.uppercased() ?? "?")
                            .font(.subheadline.bold())
                            .foregroundStyle(authorTint)
                            .frame(width: 32, height: 32)
                            .background(authorTint.opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
                    } else { Color.clear.frame(width: 32, height: 1) }
                }
                .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    if startsRun { byline }
                    messageContent
                    receipt
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                replyButton
            }
            .padding(.top, startsRun ? 8 : 0)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(author?.timelineName ?? "작성자 정보 없음")
        } else {
            HStack(spacing: 0) {
                if message.outgoing {
                    Spacer(minLength: 4)
                    replyButton
                }
                VStack(alignment: message.outgoing ? .trailing : .leading, spacing: 5) {
                    messageContent
                        .padding(.horizontal, 13)
                        .padding(.vertical, 10)
                        .background(message.outgoing ? AppPalette.outgoingBubble : AppPalette.incomingBubble,
                            in: UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: message.outgoing ? 16 : 5,
                                bottomTrailingRadius: message.outgoing ? 5 : 16, topTrailingRadius: 16))
                    receipt
                }
                if !message.outgoing {
                    replyButton
                    Spacer(minLength: 4)
                }
            }
        }
    }

    private var authorTint: Color {
        let tones = [AppPalette.secure, AppPalette.secondaryAccent, Color(red: 0.86, green: 0.78, blue: 0.65),
                     Color(red: 0.80, green: 0.72, blue: 0.85), Color(red: 0.88, green: 0.73, blue: 0.67)]
        guard let author else { return AppPalette.tertiaryText }
        return tones[author.userID.utf8.reduce(0) { ($0 + Int($1)) % tones.count }]
    }

    private var byline: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 6))
        return layout {
            Text(verbatim: author?.timelineName ?? "작성자 정보 없음")
                .font(.subheadline.weight(.semibold)).foregroundStyle(AppPalette.primaryText)
                .accessibilityIdentifier("message.sender.\(message.logicalMessageID)")
            if let author, author.username != author.timelineName {
                Text(verbatim: "@" + author.username).font(.caption).foregroundStyle(AppPalette.tertiaryText)
            }
            if message.outgoing && author != nil {
                Text("나").font(.caption.weight(.medium)).foregroundStyle(AppPalette.secure)
            }
        }
    }

    private var messageContent: some View {
        VStack(alignment: .leading, spacing: 7) {
            if message.replyTo != nil {
                Button {
                    if let original { onShowOriginal(original) }
                } label: {
                    ReplyPreview(original: original, composing: false)
                }
                .buttonStyle(.plain)
                .disabled(original == nil)
                .accessibilityLabel("답장 원문, " + (original?.replyPreview ?? "이 기기에서 원문을 찾을 수 없습니다"))
                .accessibilityIdentifier("message.quote.\(message.logicalMessageID)")
            }
            if let file = message.fileEnvelope {
                Button { onOpenFile(file) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "doc").font(.title3.weight(.medium))
                        VStack(alignment: .leading, spacing: 3) {
                            Text(file.fileName)
                                .font(.body.weight(.semibold))
                                .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                            Text("\(ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file)) · 검증 후 저장")
                                .font(.caption).foregroundStyle(AppPalette.bubbleDetail)
                        }
                    }
                    .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
            } else {
                Text(verbatim: message.text)
                    .font(.body)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("message.body.\(message.logicalMessageID)")
            }
            if let securityError = message.securityError {
                Label(securityError, systemImage: "exclamationmark.shield")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(AppPalette.danger)
            }
        }
        .foregroundStyle(AppPalette.primaryText)
    }

    private var receipt: some View {
        HStack(spacing: 6) {
            if let date = message.sentDate { Text(date, style: .time).monospacedDigit() }
            if message.outgoing {
                Text(readByPeer ? "읽음" : "전송됨")
                    .foregroundStyle(readByPeer ? AppPalette.secure : AppPalette.tertiaryText)
            }
        }
        .font(.caption2)
        .foregroundStyle(AppPalette.tertiaryText)
        .padding(.horizontal, 2)
    }

    @ViewBuilder
    private var replyButton: some View {
        if canReply {
            Button(action: onReply) {
                Image(systemName: "arrowshape.turn.up.left")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(AppPalette.tertiaryText)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("답장")
            .accessibilityIdentifier("message.reply.\(message.logicalMessageID)")
        }
    }
}

private struct ProtectionSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Binding var mode: ProtectionViewMode
    @ObservedObject var security: ConversationSecurityStore
    @State private var selectedDeviceID: String?
    @State private var confirmation = ""
    @FocusState private var verificationFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                Text("대화 보호 정보")
                    .font(.system(size: 25, weight: .bold))
                    .tracking(-0.6)
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 16, weight: .semibold))
                        .frame(width: 44, height: 44)
                        .background(.white.opacity(0.07), in: Circle())
                }
                .accessibilityLabel("보호 정보 닫기")
            }

            Picker("보호 정보 표시 방식", selection: $mode) {
                ForEach(ProtectionViewMode.allCases) { mode in
                    Text(mode.rawValue).tag(mode)
                }
            }
            .pickerStyle(.segmented)

            Group {
                switch mode {
                case .general:
                    ScrollView { generalView }.scrollIndicators(.hidden)
                case .security:
                    securityView
                }
            }
            .transition(.opacity.combined(with: .move(edge: .trailing)))
            .animation(.easeInOut(duration: 0.22), value: mode)
        }
        .padding(.horizontal, 24)
        .padding(.top, 6)
        .padding(.bottom, 24)
        .foregroundStyle(AppPalette.primaryText)
    }

    private var generalView: some View {
        VStack(spacing: 15) {
            HStack(spacing: 14) {
                Image(systemName: hasAnyChange ? "exclamationmark.shield" : (security.allVerified ? "checkmark.shield" : "shield"))
                    .font(.system(size: 42, weight: .light))
                    .foregroundStyle(hasAnyChange ? AppPalette.danger : (security.allVerified ? AppPalette.secure : AppPalette.secondaryAccent))
                Text(generalTitle)
                    .font(.system(size: 22, weight: .bold))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if security.conversation.type != "direct" {
                SummaryRow(icon: "person.2", title: "안전번호를 확인한 참여자",
                           value: "\(security.verifiedPeerCount)/\(security.peerCount)명")
            }
            SummaryRow(
                icon: "iphone",
                title: "확인된 상대 장치",
                value: "\(security.peerDevices.filter { $0.status == .verified }.count)/\(security.peerDevices.count)대"
            )
            SummaryRow(icon: "shield", title: "키 변경 경고", value: security.changedCount > 0 ? "\(security.changedCount)대" : "없음")
            if !security.ownDevices.isEmpty {
                SummaryRow(icon: "arrow.triangle.2.circlepath", title: "확인된 내 동기화 장치", value: "\(security.ownDevices.filter { $0.status == .verified }.count)/\(security.ownDevices.count)대")
            }

            Button {
                mode = .security
            } label: {
                Label(security.allVerified ? "보안 세부 정보 보기" : "안전번호 확인하기", systemImage: security.allVerified ? "list.bullet.rectangle" : "number")
                    .font(.system(size: 14, weight: .bold))
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .foregroundStyle(AppPalette.onAccent)
                    .background(AppPalette.secondaryAccent, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(security.devices.isEmpty)
            .opacity(security.devices.isEmpty ? 0.55 : 1)

            if let error = security.errorMessage {
                Label(error, systemImage: "info.circle")
                    .font(.system(size: 11))
                    .foregroundStyle(hasAnyChange ? AppPalette.danger : AppPalette.tertiaryText)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("참여자 장치 다시 확인") { Task { await security.load() } }
                    .disabled(security.isLoading)
            }

            Label(criticalNotice, systemImage: hasAnyChange ? "exclamationmark.triangle" : "info.circle")
                .font(.system(size: 10))
                .foregroundStyle(hasAnyChange ? AppPalette.danger : AppPalette.tertiaryText)
                .frame(maxWidth: .infinity, alignment: .center)
        }
    }

    private var securityView: some View {
        ScrollView {
            VStack(spacing: 12) {
                if security.isLoading {
                    ProgressView("상대 장치키 검증 중")
                        .tint(.white)
                }
                if let error = security.errorMessage {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .font(.footnote).foregroundStyle(AppPalette.danger)
                    Button("참여자 장치 다시 확인") { Task { await security.load() } }
                        .disabled(security.isLoading)
                }

                ForEach(security.devices) { device in
                    deviceCard(device)
                    if device.deviceID == selectedDeviceID && device.status != .verified {
                        verificationForm(device)
                    }
                }

                SecurityRow(label: "메시지 암호화", value: "E2EE v4")
                SecurityRow(label: "Ratchet 세션", value: "장치별 자동 관리")

                Label(criticalNotice, systemImage: hasAnyChange ? "exclamationmark.triangle" : "info.circle")
                    .font(.system(size: 10))
                    .foregroundStyle(hasAnyChange ? AppPalette.danger : AppPalette.tertiaryText)
                    .padding(.top, 8)
            }
        }
        .scrollIndicators(.hidden)
    }

    private func deviceCard(_ device: PeerDeviceTrust) -> some View {
        Button {
            selectedDeviceID = device.deviceID
            confirmation = ""
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label(device.peerName, systemImage: "iphone")
                        .font(.system(size: 14, weight: .bold))
                    Spacer()
                    Text(statusLabel(device.status))
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(statusColor(device.status))
                }
                if security.conversation.type != "direct",
                   let owner = security.members.first(where: { $0.userID == device.peerUserID }) {
                    Text("@\(owner.username) · 장치 \(device.deviceID.prefix(8))")
                        .font(.caption).foregroundStyle(AppPalette.tertiaryText)
                }
                Text(device.safetyNumber)
                    .accessibilityIdentifier("security.number")
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .textSelection(.enabled)
                Text("지문 \(device.fingerprint)")
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(AppPalette.tertiaryText)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.white.opacity(0.055), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(device.status == .changed ? AppPalette.danger.opacity(0.8) : .white.opacity(0.08), lineWidth: 1)
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("security.device.\(device.peerName)")
    }

    private func verificationForm(_ device: PeerDeviceTrust) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("\(device.peerName) · \(device.status == .changed ? "변경된 번호를 다시 비교하세요" : "상대 화면의 안전번호를 입력하세요")")
                .font(.system(size: 12, weight: .bold))
            TextField("0000 0000 …", text: $confirmation)
                .accessibilityIdentifier("security.confirmation")
                .keyboardType(.numberPad)
                .textContentType(.oneTimeCode)
                .focused($verificationFocused)
                .submitLabel(.done)
                .onSubmit { confirmDevice(device) }
                .font(.system(size: 14, design: .monospaced))
                .padding(.horizontal, 13)
                .frame(minHeight: 46)
                .background(AppPalette.composerSurface, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            Button {
                confirmDevice(device)
            } label: {
                Label("비교한 번호 확인", systemImage: "checkmark.shield")
                    .font(.system(size: 13, weight: .bold))
                    .frame(maxWidth: .infinity, minHeight: 46)
                    .foregroundStyle(AppPalette.onAccent)
                    .background(AppPalette.secondaryAccent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("security.confirm")
            .disabled(security.isLoading || confirmation.filter(\.isNumber).count != 40)
            .opacity(confirmation.filter(\.isNumber).count == 40 ? 1 : 0.55)
        }
        .padding(14)
        .background(AppPalette.trustSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private func confirmDevice(_ device: PeerDeviceTrust) {
        verificationFocused = false
        security.confirm(deviceID: device.deviceID, enteredNumber: confirmation)
        if security.devices.first(where: { $0.deviceID == device.deviceID })?.status == .verified {
            confirmation = ""
            selectedDeviceID = nil
        }
    }

    private var generalTitle: String {
        if security.changedCount > 0 { return "상대 장치 신원이\n변경되었어요" }
        if security.ownChangedCount > 0 { return "내 장치 동기화를\n다시 확인하세요" }
        if security.allVerified { return "상대 장치를 모두\n확인했어요" }
        return "메시지를 보내기 전\n안전번호를 확인하세요"
    }

    private var criticalNotice: String {
        if security.changedCount > 0 { return "상대 장치 신원 변경이 감지되어 전송이 차단되었습니다." }
        if security.ownChangedCount > 0 { return "변경된 내 장치는 재확인 전까지 대화 동기화에서 제외됩니다." }
        return "위험이나 장치 변경은 두 보기 모두에서 즉시 알려드려요."
    }

    private var hasAnyChange: Bool {
        security.changedCount > 0 || security.ownChangedCount > 0
    }

    private func statusLabel(_ status: PeerTrustStatus) -> String {
        switch status {
        case .verified: return "확인됨"
        case .unverified: return "미확인"
        case .changed: return "변경됨"
        }
    }

    private func statusColor(_ status: PeerTrustStatus) -> Color {
        switch status {
        case .verified: return AppPalette.secure
        case .unverified: return AppPalette.secondaryAccent
        case .changed: return AppPalette.danger
        }
    }
}

private struct SummaryRow: View {
    let icon: String
    let title: String
    let value: String

    var body: some View {
        HStack {
            Label(title, systemImage: icon)
                .font(.system(size: 13))
            Spacer()
            Text(value)
                .font(.system(size: 13))
                .foregroundStyle(AppPalette.secondaryAccent)
        }
        .frame(minHeight: 38)
    }
}

private struct SecurityRow: View {
    let label: String
    let value: String

    var body: some View {
        HStack {
            Text(label)
                .foregroundStyle(AppPalette.tertiaryText)
            Spacer()
            Text(value)
                .foregroundStyle(AppPalette.primaryText)
        }
        .font(.system(size: 12))
        .padding(.vertical, 10)
        .overlay(alignment: .bottom) {
            Rectangle().fill(.white.opacity(0.08)).frame(height: 0.5)
        }
    }
}

enum AppPalette {
    static let background = hex(0x101925)
    static let surface = hex(0x152130)
    static let raised = hex(0x1d2b3d)
    static let sheetBackground = LinearGradient(
        colors: [raised, surface],
        startPoint: .top,
        endPoint: .bottom
    )
    static let avatarGradient = LinearGradient(colors: [hex(0x304e70), raised], startPoint: .topLeading, endPoint: .bottomTrailing)
    static let outgoingBubble = hex(0x294740)
    static let selectedRoom = hex(0x233b39)
    static let primaryText = hex(0xe6edf6)
    static let secondaryAccent = hex(0x88b2f0)
    static let onAccent = hex(0x10243b)
    static let tertiaryText = hex(0xa1afc1)
    static let secure = hex(0x96cdb7)
    static let danger = hex(0xff7f8d)
    static let line = hex(0xd3e1f0).opacity(0.10)
    static let trustSurface = hex(0x1b2c3a)
    static let incomingBubble = hex(0x202f42)
    static let composerSurface = hex(0x1a283a)
    static let bubbleDetail = hex(0xc1d1d5)

    static let brandField = LinearGradient(
        colors: [hex(0x23374c), hex(0x142331), hex(0x284241)],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
    )

    private static func hex(_ value: UInt32) -> Color {
        Color(red: Double((value >> 16) & 255) / 255, green: Double((value >> 8) & 255) / 255, blue: Double(value & 255) / 255)
    }
}

struct BrandTile: View {
    let size: CGFloat

    var body: some View {
        Image("AKFESMark")
            .resizable()
            .renderingMode(.original)
            .scaledToFit()
            .frame(width: size * 0.68, height: size * 0.68)
            .frame(width: size, height: size)
            .background(AppPalette.brandField, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                    .strokeBorder(AppPalette.line, lineWidth: 1)
            }
            .accessibilityHidden(true)
    }
}
