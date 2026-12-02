import Foundation

@main enum GroupRecipientCheck {
    @MainActor static func main() throws {
        func device(_ user: String, _ id: String, _ status: PeerTrustStatus = .verified,
                    key: String = "device-key") -> PeerDeviceTrust {
            PeerDeviceTrust(peerUserID: user, peerName: user, deviceID: id, identityPublicKey: "identity",
                devicePublicKey: key, safetyNumber: "", fingerprint: "", status: status, verifiedAt: nil)
        }

        let peers = ["first", "second"]
        let first = device("first", "first-phone"), second = device("second", "second-phone")
        let firstTablet = device("first", "first-tablet"), own = device("me", "laptop")
        let covers = ConversationSecurityStore.hasVerifiedDeviceCoverage
        precondition(covers(peers, [second, first, firstTablet]))
        precondition(!covers(peers, [first, firstTablet]))
        precondition(!covers([], []))
        precondition(!covers(["first", "first"], [first]))
        precondition(!covers(peers, [first, device("second", "first-phone")]))
        precondition(!covers(peers, [first, device("second", "second-phone", .unverified)]))
        precondition(!covers(peers, [first, device("second", "second-phone", .changed)]))

        let original = [first, second]
        let matches = ConversationSecurityStore.previouslyAddressed
        precondition(matches(original, [second, first, own], "me"))
        precondition(!matches(original, [first], "me"))
        precondition(!matches(original, [first, second, firstTablet], "me"))
        precondition(!matches(original, [first, device("second", "second-phone", key: "new-key")], "me"))
        precondition(!matches(original + [own], [first, second], "me"))
        precondition(!matches(original, [first, device("second", "second-phone", .changed)], "me"))
        precondition(!matches(original + [second], original, "me"))

        let update = Data(#"{"type":"new_message","conversation_id":"room","sender_device_id":"second-phone"}"#.utf8)
        let event = try JSONDecoder().decode(RealtimeEvent.self, from: update)
        precondition(event.conversationID == "room" && event.senderDeviceID == second.deviceID)
        let author = ConversationMember(userID: "first", username: "first", nickname: "민서", role: "member")
        let namesake = ConversationMember(userID: "second", username: "second", nickname: "민서", role: "member")
        let date = Calendar.autoupdatingCurrent.date(bySettingHour: 12, minute: 0, second: 0, of: Date())!
        let midnight = Calendar.autoupdatingCurrent.startOfDay(for: date)
        let starts = CommunityTimeline.startsRun
        precondition(!starts(author, author, date.addingTimeInterval(299.9), date, false))
        precondition(starts(author, author, date.addingTimeInterval(300), date, false))
        precondition(starts(author, author, midnight, midnight.addingTimeInterval(-1), false))
        precondition(starts(author, author, date.addingTimeInterval(-1), date, false))
        precondition(starts(author, namesake, date, date, false))
        precondition(starts(nil, nil, date, date, false))
        precondition(starts(author, author, nil, date, false))
        precondition(starts(author, author, date, date, true))

        let removal = try JSONDecoder().decode(RealtimeEvent.self, from: Data(
            #"{"type":"community_changed","server_id":"studio","removed":true}"#.utf8))
        precondition(removal.removed == true && removal.serverID == "studio")
        let store = MessagingStore(session: AuthSession(userID: author.userID, username: author.username,
            deviceID: "own", token: "test", requiresApproval: false, bootstrapRequired: false,
            arduinoSetupRequired: false, approvalCode: nil))
        func room(_ id: String, server: String?) -> ConversationSummary {
            ConversationSummary(conversationID: id, type: server == nil ? "group" : "channel",
                peer: nil, title: id, members: [author], lastMessage: nil, unreadCount: 0, supportsReadMarker: true,
                peerLastReadAt: nil, peerLastReadLogicalMessageID: nil, pinned: false, muted: false, archived: false,
                requestStatus: "accepted", incomingRequest: false, serverID: server, serverName: server)
        }
        let rooms = [room("general", server: "studio"), room("ideas", server: "studio"), room("friends", server: nil)]
        store.applyConversations(rooms, fetchedAt: store.conversationRevision)
        for room in rooms { store.draft(for: room.id).text = room.id }
        let inFlight = store.conversationRevision
        precondition(store.removeServer("studio") == ["general", "ideas"])
        precondition(!store.applyConversations(rooms, fetchedAt: inFlight))
        precondition(!store.includeConversation(rooms[1]))
        precondition(store.conversations.map(\.id) == ["friends"])
        precondition(store.applyConversations(rooms, fetchedAt: store.conversationRevision))
        precondition(store.includeConversation(rooms[1]))
        precondition(store.draft(for: "general").text.isEmpty && store.draft(for: "ideas").text.isEmpty)
        precondition(store.draft(for: "friends").text == "friends")
        print("Group recipients, live senders, timeline boundaries and drafts across removal and immediate rejoin passed.")
    }
}
