import Foundation
import CoreGraphics

struct UserSummary: Decodable, Equatable {
    let userID: String
    let username: String
    let nickname: String?

    enum CodingKeys: String, CodingKey {
        case username, nickname
        case userID = "user_id"
    }
}

struct ConversationMember: Decodable, Equatable {
    let userID: String
    let username: String
    let nickname: String?
    let role: String

    enum CodingKeys: String, CodingKey {
        case username, nickname, role
        case userID = "user_id"
    }
}

struct LastMessageSummary: Decodable, Equatable {
    let messageID: String
    let senderDeviceID: String
    let messageType: String
    let createdAt: String?

    enum CodingKeys: String, CodingKey {
        case messageID = "message_id"
        case senderDeviceID = "sender_device_id"
        case messageType = "message_type"
        case createdAt = "created_at"
    }
}

/// API timestamps are UTC when the older SQLite response omits the time zone.
enum ChatTimestamp {
    static func parse(_ value: String?) -> Date? {
        guard let value else { return nil }
        let hasTimeZone = value.dropFirst(19).contains { $0 == "Z" || $0 == "+" || $0 == "-" }
        let format = Date.ISO8601FormatStyle(includingFractionalSeconds: value.contains("."))
        return try? format.parse(hasTimeZone ? value : value + "Z")
    }
}

extension ConversationMember {
    var timelineName: String {
        let name = nickname?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? username : name
    }
}

enum CommunityTimeline {
    static func startsRun(author: ConversationMember?, after previousAuthor: ConversationMember?,
                          at date: Date?, previousDate: Date?, searching: Bool) -> Bool {
        guard !searching, let author, author.userID == previousAuthor?.userID, let date, let previousDate,
              Calendar.autoupdatingCurrent.isDate(date, inSameDayAs: previousDate) else { return true }
        return !(0..<300).contains(date.timeIntervalSince(previousDate))
    }
}

struct ConversationSummary: Decodable, Identifiable, Equatable {
    let conversationID: String
    let type: String
    let peer: UserSummary?
    let title: String?
    let members: [ConversationMember]
    let lastMessage: LastMessageSummary?
    let unreadCount: Int
    let supportsReadMarker: Bool?
    let peerLastReadAt: String?
    let peerLastReadLogicalMessageID: String?
    let pinned: Bool
    let muted: Bool
    let archived: Bool
    let requestStatus: String
    let incomingRequest: Bool
    var serverID: String? = nil
    var serverName: String? = nil

    var id: String { conversationID }
    var remoteMembers: [ConversationMember] {
        if !members.isEmpty { return members }
        guard let peer else { return [] }
        return [ConversationMember(userID: peer.userID, username: peer.username, nickname: peer.nickname, role: "member")]
    }
    var displayName: String {
        title ?? peer?.nickname ?? peer?.username ?? members.map(\.nicknameOrUsername).joined(separator: ", ")
    }

    var inboxTitle: String {
        if type == "channel" { return "# " + (title ?? "채널") }
        return displayName.isEmpty ? "이름 없는 대화" : displayName
    }

    func matchesInboxSearch(_ query: String) -> Bool {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return true }
        let labels = [inboxTitle, peer.map { "@" + $0.username }, serverName].compactMap { $0 }
        return labels.contains { $0.localizedCaseInsensitiveContains(text) }
    }

    enum CodingKeys: String, CodingKey {
        case type, peer, title, members, pinned, muted, archived
        case conversationID = "conversation_id"
        case serverID = "server_id", serverName = "server_name"
        case lastMessage = "last_message"
        case unreadCount = "unread_count"
        case supportsReadMarker = "supports_read_marker"
        case peerLastReadAt = "peer_last_read_at"
        case peerLastReadLogicalMessageID = "peer_last_read_logical_message_id"
        case requestStatus = "request_status"
        case incomingRequest = "incoming_request"
    }
}

private extension ConversationMember {
    var nicknameOrUsername: String { nickname ?? username }
}

struct ConversationListResponse: Decodable {
    let conversations: [ConversationSummary]
}

struct UserSearchResponse: Decodable { let users: [UserSummary] }

struct Friendship: Decodable, Identifiable {
    let id: String
    let status: String
    let incoming: Bool
    let user: UserSummary

    enum CodingKeys: String, CodingKey {
        case id = "friendship_id"
        case status, incoming, user
    }
}

struct FriendshipListResponse: Decodable { let friends: [Friendship] }

struct FriendRequestBody: Encodable {
    let userID: String
    enum CodingKeys: String, CodingKey { case userID = "user_id" }
}

struct CreateGroupBody: Encodable, Equatable {
    let name: String
    let memberUserIDs: [String]
    enum CodingKeys: String, CodingKey { case name, memberUserIDs = "member_user_ids" }
}

struct CommunityServer: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let role: String
    let memberCount: Int
    let channels: [ConversationSummary]
    let members: [ConversationMember]

    enum CodingKeys: String, CodingKey {
        case id = "server_id", memberCount = "member_count"
        case name, role, channels, members
    }

    var canManage: Bool { role == "owner" || role == "admin" }

    func canRemove(_ target: ConversationMember, currentUserID: String) -> Bool {
        guard target.role == "member" || target.role == "admin" else { return false }
        if target.userID == currentUserID { return role != "owner" }
        return role == "owner" || (role == "admin" && target.role == "member")
    }
}

struct CommunityList: Decodable { let servers: [CommunityServer] }
struct CommunityName: Encodable { let name: String }
struct CommunityRoleChange: Encodable { let role: String }

struct ConversationSettings: Codable {
    var pinned: Bool?
    var muted: Bool?
    var archived: Bool?
}

struct ProfileSettings: Codable, Equatable {
    var nickname: String
    var bio: String
    var statusText: String
    var accentColor: String
    var profileVisibility: String
    var discoverableByUsername: Bool
    var shareReadReceipts: Bool
    var shareTypingIndicators: Bool
    // Preserve images when editing text and privacy from this client.
    var avatarDataURL: String?
    var coverDataURL: String?

    enum CodingKeys: String, CodingKey {
        case nickname, bio
        case statusText = "status_text", accentColor = "accent_color"
        case profileVisibility = "profile_visibility"
        case discoverableByUsername = "discoverable_by_username"
        case shareReadReceipts = "share_read_receipts", shareTypingIndicators = "share_typing_indicators"
        case avatarDataURL = "avatar_data_url", coverDataURL = "cover_data_url"
    }
}

extension Notification.Name {
    static let akfesProfileChanged = Notification.Name("akfesProfileChanged")
}

extension ConversationSummary {
    func applying(_ settings: ConversationSettings) -> Self {
        Self(conversationID: conversationID, type: type, peer: peer, title: title, members: members,
             lastMessage: lastMessage, unreadCount: unreadCount,
             supportsReadMarker: supportsReadMarker, peerLastReadAt: peerLastReadAt,
             peerLastReadLogicalMessageID: peerLastReadLogicalMessageID,
             pinned: settings.pinned ?? pinned, muted: settings.muted ?? muted,
             archived: settings.archived ?? archived, requestStatus: requestStatus, incomingRequest: incomingRequest, serverID: serverID, serverName: serverName)
    }
}

struct CreateDirectBody: Encodable {
    let peerUserID: String
    enum CodingKeys: String, CodingKey { case peerUserID = "peer_user_id" }
}

struct PreKeyUploadBody: Encodable {
    let deviceID: String
    let prekeys: [PublicPreKey]

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case prekeys
    }
}

struct PreKeyUploadResponse: Decodable {
    let status: String
    let count: Int
}

struct SignedPreKeyInfo: Decodable, Equatable {
    let keyID: Int
    let publicKey: String
    let signature: String

    enum CodingKeys: String, CodingKey {
        case keyID = "key_id"
        case publicKey = "public_key"
        case signature
    }
}

struct OneTimePreKeyInfo: Decodable, Equatable {
    let keyID: Int
    let publicKey: String

    enum CodingKeys: String, CodingKey {
        case keyID = "key_id"
        case publicKey = "public_key"
    }
}

struct DeviceKeyInfo: Decodable, Equatable {
    let deviceID: String
    let identityPublicKey: String
    let devicePublicKey: String?
    let deviceKeySignature: String?
    let signedPreKey: SignedPreKeyInfo?
    let oneTimePreKey: OneTimePreKeyInfo?

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case identityPublicKey = "identity_public_key"
        case devicePublicKey = "device_public_key"
        case deviceKeySignature = "device_key_signature"
        case signedPreKey = "signed_prekey"
        case oneTimePreKey = "one_time_prekey"
    }
}

struct UserKeysResponse: Decodable {
    let userID: String
    let devices: [DeviceKeyInfo]

    enum CodingKeys: String, CodingKey {
        case userID = "user_id"
        case devices
    }
}

struct OutgoingMessageEnvelope: Encodable {
    let logicalMessageID: String
    let recipientDeviceID: String
    let ciphertext: String
    let nonce: String
    let messageType: String
    let e2eeVersion: Int
    let signedPreKeyID: Int
    let oneTimePreKeyID: Int?
    let messageNumber: Int
    let ratchetSessionID: String
    let ephemeralPublicKey: String?
    let encryptedFileID: String?

    enum CodingKeys: String, CodingKey {
        case ciphertext, nonce
        case logicalMessageID = "logical_message_id"
        case recipientDeviceID = "recipient_device_id"
        case messageType = "message_type"
        case e2eeVersion = "e2ee_version"
        case signedPreKeyID = "signed_prekey_id"
        case oneTimePreKeyID = "one_time_prekey_id"
        case messageNumber = "message_number"
        case ratchetSessionID = "ratchet_session_id"
        case ephemeralPublicKey = "ephemeral_public_key"
        case encryptedFileID = "encrypted_file_id"
    }
}

struct WireMessage: Decodable, Identifiable, Equatable {
    let messageID: String
    let logicalMessageID: String
    let conversationID: String
    let senderDeviceID: String
    let recipientDeviceID: String?
    let ciphertext: String
    let nonce: String
    let e2eeVersion: Int
    let signedPreKeyID: Int?
    let oneTimePreKeyID: Int?
    let messageNumber: Int?
    let ratchetSessionID: String?
    let ephemeralPublicKey: String?
    let messageType: String
    let createdAt: String?

    var id: String { messageID }

    enum CodingKeys: String, CodingKey {
        case ciphertext, nonce
        case messageID = "message_id"
        case logicalMessageID = "logical_message_id"
        case conversationID = "conversation_id"
        case senderDeviceID = "sender_device_id"
        case recipientDeviceID = "recipient_device_id"
        case e2eeVersion = "e2ee_version"
        case signedPreKeyID = "signed_prekey_id"
        case oneTimePreKeyID = "one_time_prekey_id"
        case messageNumber = "message_number"
        case ratchetSessionID = "ratchet_session_id"
        case ephemeralPublicKey = "ephemeral_public_key"
        case messageType = "message_type"
        case createdAt = "created_at"
    }
}

struct MessageListResponse: Decodable {
    let messages: [WireMessage]
    let hasMore: Bool
    let sessionStarts: [WireMessage]

    enum CodingKeys: String, CodingKey {
        case messages
        case hasMore = "has_more"
        case sessionStarts = "session_starts"
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        messages = try values.decode([WireMessage].self, forKey: .messages)
        hasMore = try values.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
        sessionStarts = try values.decodeIfPresent([WireMessage].self, forKey: .sessionStarts) ?? []
    }
}

struct MessageBatchBody: Encodable {
    let messages: [OutgoingMessageEnvelope]
}

struct MessageBatchResponse: Decodable {
    let messages: [WireMessage]
}

struct ConversationReadResponse: Decodable {
    let conversationID: String
    let unreadCount: Int
    let lastReadAt: String?

    enum CodingKeys: String, CodingKey {
        case conversationID = "conversation_id"
        case unreadCount = "unread_count"
        case lastReadAt = "last_read_at"
    }
}

// Server times are UTC. PostgreSQL includes +00:00; SQLite may omit it.
// Keep the fractional digits so receipts in the same millisecond stay ordered.
private func readTimestamp(_ value: String) -> String {
    var utc = value[...]
    if utc.hasSuffix("+00:00") { utc = utc.dropLast(6) }
    else if utc.hasSuffix("Z") { utc = utc.dropLast() }
    if utc.contains(".") {
        while utc.last == "0" { utc = utc.dropLast() }
        if utc.last == "." { utc = utc.dropLast() }
    }
    return String(utc)
}

struct ConversationReadPosition: Comparable {
    let createdAt: String
    let logicalID: String

    init(_ createdAt: String, logicalID: String) {
        self.createdAt = readTimestamp(createdAt)
        self.logicalID = logicalID
    }

    static func < (lhs: Self, rhs: Self) -> Bool {
        (lhs.createdAt, lhs.logicalID) < (rhs.createdAt, rhs.logicalID)
    }
}

struct IncomingReadMarker: Equatable {
    let messageID: String
    let position: ConversationReadPosition
}

struct PeerReadReceipt: Comparable {
    let createdAt: String
    let logicalID: String?

    init?(_ createdAt: String?, logicalID: String?) {
        guard let createdAt else { return nil }
        self.createdAt = readTimestamp(createdAt)
        self.logicalID = logicalID
    }

    static func < (lhs: Self, rhs: Self) -> Bool {
        if lhs.createdAt != rhs.createdAt { return lhs.createdAt < rhs.createdAt }
        // Legacy timestamp-only receipts cover all messages at exactly this time.
        guard let lhsID = lhs.logicalID else { return false }
        return rhs.logicalID.map { lhsID < $0 } ?? true
    }

    func includes(_ message: DecryptedMessage) -> Bool {
        guard message.outgoing, message.securityError == nil,
              let sent = PeerReadReceipt(message.createdAt, logicalID: message.logicalMessageID) else { return false }
        return sent <= self
    }
}

struct MessageViewport: Equatable {
    var atLatest = false
    var latestVisibleIncoming: IncomingReadMarker?

    static func isVisible(bounds: CGRect, viewport: CGRect) -> Bool {
        // A small sliver at an edge or the beginning of a long bubble is insufficient.
        let intersection = bounds.intersection(viewport)
        return !intersection.isEmpty && intersection.height >= min(24, bounds.height)
            && bounds.maxY <= viewport.maxY + 1
    }

    mutating func observeVisible(_ message: DecryptedMessage, newestID: String?) {
        if message.id == newestID { atLatest = true }
        guard !message.outgoing, message.securityError == nil, let createdAt = message.createdAt else { return }
        let position = ConversationReadPosition(createdAt, logicalID: message.logicalMessageID)
        if let current = latestVisibleIncoming, position <= current.position { return }
        latestVisibleIncoming = IncomingReadMarker(messageID: message.id, position: position)
    }

    func readMarker(timelineVisible: Bool, supportsReadMarker: Bool, newestIncomingID: String?) -> IncomingReadMarker? {
        guard timelineVisible, let marker = latestVisibleIncoming else { return nil }
        // Older servers mark the entire conversation. Never use that call mid-history.
        guard supportsReadMarker || (atLatest && marker.messageID == newestIncomingID) else { return nil }
        return marker
    }
}

struct ProfilePrivacyResponse: Decodable {
    let shareTypingIndicators: Bool

    enum CodingKeys: String, CodingKey {
        case shareTypingIndicators = "share_typing_indicators"
    }
}

struct APNSRegistrationBody: Encodable {
    let token: String
    let environment: String
}

struct APNSRegistrationResponse: Decodable {
    let status: String
    let deviceID: String

    enum CodingKeys: String, CodingKey {
        case status
        case deviceID = "device_id"
    }
}

struct EncryptedFileUploadResponse: Decodable {
    let fileID: String
    let sizeBytes: Int
    let sha256: String

    enum CodingKeys: String, CodingKey {
        case fileID = "file_id"
        case sizeBytes = "size_bytes"
        case sha256
    }
}

struct ReplyReference: Hashable {
    let senderDeviceID: UUID
    let logicalMessageID: UUID
    private static let trailer = "\n\n↪ akfes:reply:v1:"

    private static func uuid(_ value: String) -> UUID? {
        guard value.utf8.count == 36, let parsed = UUID(uuidString: value),
              parsed.uuidString.lowercased() == value.lowercased() else { return nil }
        return parsed
    }

    init?(senderDeviceID: String, logicalMessageID: String) {
        guard let sender = Self.uuid(senderDeviceID),
              let logical = Self.uuid(logicalMessageID) else { return nil }
        self.senderDeviceID = sender
        self.logicalMessageID = logical
    }

    func token(for enclosingID: String) throws -> String {
        guard let enclosing = Self.uuid(enclosingID), enclosing != logicalMessageID else {
            throw MessageReplyError.invalidReference
        }
        var data = Data()
        for id in [senderDeviceID, logicalMessageID, enclosing] {
            withUnsafeBytes(of: id.uuid) { data.append(contentsOf: $0) }
        }
        return data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
    }

    static func decode(_ token: String?, for enclosingID: String) -> Self? {
        guard let token, token.utf8.count == 64,
              token.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0)
                  || (48...57).contains($0) || $0 == 45 || $0 == 95 }),
              let data = Data(base64Encoded: token.replacingOccurrences(of: "-", with: "+")
                  .replacingOccurrences(of: "_", with: "/")), data.count == 48,
              let enclosing = uuid(enclosingID) else { return nil }
        func id(at offset: Int) -> UUID {
            var bytes = enclosing.uuid
            withUnsafeMutableBytes(of: &bytes) { $0.copyBytes(from: data[offset..<(offset + 16)]) }
            return UUID(uuid: bytes)
        }
        let source = id(at: 16)
        guard id(at: 32) == enclosing, source != enclosing else { return nil }
        return Self(senderDeviceID: id(at: 0).uuidString, logicalMessageID: source.uuidString)
    }

    func encodeText(_ body: String, enclosingID: String) throws -> String {
        try body + Self.trailer + token(for: enclosingID)
    }

    static func decodeText(_ text: String, enclosingID: String) -> (body: String, reference: Self?) {
        guard let range = text.range(of: trailer, options: [.backwards, .literal]),
              range.lowerBound > text.startIndex,
              let reference = decode(String(text[range.upperBound...]), for: enclosingID) else { return (text, nil) }
        return (String(text[..<range.lowerBound]), reference)
    }
}

// The attachment fields stay at the top level so previous clients can open the file.
struct FileReplyPayload: Encodable {
    let file: FileMessageEnvelope
    let token: String
    enum CodingKeys: String, CodingKey { case akfesReply }

    func encode(to encoder: Encoder) throws {
        try file.encode(to: encoder)
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(token, forKey: .akfesReply)
    }

    static func reference(in plaintext: String, enclosingID: String) -> ReplyReference? {
        struct Fields: Decodable { let akfesReply: String? }
        guard let fields = try? JSONDecoder().decode(Fields.self, from: Data(plaintext.utf8)) else { return nil }
        return ReplyReference.decode(fields.akfesReply, for: enclosingID)
    }
}

enum MessageReplyError: LocalizedError {
    case invalidReference

    var errorDescription: String? { "답장 원문을 확인할 수 없습니다. 답장을 취소하거나 원문을 다시 선택하세요." }
}

struct DecryptedMessage: Identifiable, Equatable {
    let id: String
    let logicalMessageID: String
    let text: String
    let outgoing: Bool
    let createdAt: String?
    let sentDate: Date?
    let securityError: String?
    let fileEnvelope: FileMessageEnvelope?
    let senderDeviceID: String
    let senderName: String
    let replyTo: ReplyReference?

    var historyKey: String { senderDeviceID.lowercased() + ":" + logicalMessageID.lowercased() }
    var replyPreview: String { String((fileEnvelope?.fileName ?? text).prefix(140)) }

    init(
        id: String,
        logicalMessageID: String,
        text: String,
        outgoing: Bool,
        createdAt: String?,
        securityError: String?,
        fileEnvelope: FileMessageEnvelope? = nil,
        senderDeviceID: String = "",
        senderName: String = "상대방",
        replyTo: ReplyReference? = nil
    ) {
        self.id = id
        self.logicalMessageID = logicalMessageID
        self.text = text
        self.outgoing = outgoing
        self.createdAt = createdAt
        self.sentDate = ChatTimestamp.parse(createdAt)
        self.securityError = securityError
        self.fileEnvelope = fileEnvelope
        self.senderDeviceID = senderDeviceID
        self.senderName = senderName
        self.replyTo = replyTo
    }
}
