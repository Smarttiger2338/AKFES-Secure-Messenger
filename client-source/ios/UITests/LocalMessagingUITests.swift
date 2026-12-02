import XCTest

@MainActor
final class LocalMessagingUITests: XCTestCase {
    private let app = XCUIApplication()

    func testRegistrationLoginAndWebInteroperability() async throws {
        continueAfterFailure = false
        let fixture = try await control("fixture")
        let username = try XCTUnwrap(fixture["username"])
        let password = try XCTUnwrap(fixture["password"])
        addUIInterruptionMonitor(withDescription: "Optional notifications") { alert in
            guard alert.label.localizedCaseInsensitiveContains("notification") || alert.label.contains("알림") else { return false }
            for title in ["Don't Allow", "허용 안 함"] where alert.buttons[title].exists {
                alert.buttons[title].tap(); return true
            }
            return false
        }
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        XCTAssertTrue(app.textFields["auth.username"].waitForExistence(timeout: 20))
        app.segmentedControls["auth.mode"].buttons["가입"].tap()
        enter(app.textFields["auth.username"], username)
        enter(app.secureTextFields["auth.password"], password)
        enter(app.secureTextFields["auth.invite"], try XCTUnwrap(fixture["invite"]))
        capture("00-registration-form")
        app.secureTextFields["auth.invite"].typeText("\n")
        allowPermissionIfPresented()
        if fixture["physical"] == "true", app.buttons["auth.network-settings"].waitForExistence(timeout: 8) {
            app.buttons["auth.network-settings"].tap()
            let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
            let network = settings.switches.matching(NSPredicate(format: "label IN %@", ["Local Network", "로컬 네트워크"])).firstMatch
            let tree = XCTAttachment(string: settings.debugDescription)
            tree.name = "test-app-network-permission-settings"; tree.lifetime = .keepAlways; add(tree)
            XCTAssertTrue(network.waitForExistence(timeout: 10), settings.debugDescription)
            if (network.value as? String) == "0" { network.tap() }
            app.activate()
            enter(app.secureTextFields["auth.password"], password)
            app.buttons["auth.submit"].tap()
        }
        XCTAssertTrue(app.buttons["새 대화"].firstMatch.waitForExistence(timeout: 25), app.debugDescription)
        capture("01-registration")
        let accountCheck = fixture["accountCheck"] == "true"
        if accountCheck {
            let skip = app.buttons["arduino.skip"]
            XCTAssertTrue(skip.waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["Windows 등록 안내"].exists)
            skip.tap()
            XCTAssertTrue(skip.waitForNonExistence(timeout: 5))

            app.buttons["계정 메뉴"].tap()
            app.buttons["기기 관리"].tap()
            XCTAssertTrue(app.navigationBars["기기 관리"].waitForExistence(timeout: 10))
            let fields = app.descendants(matching: .any)
            let off = fields.matching(NSPredicate(format: "label CONTAINS %@ OR value == %@", "꺼짐", "꺼짐")).firstMatch
            XCTAssertTrue(off.waitForExistence(timeout: 10))
            XCTAssertTrue(app.staticTexts["이 기기"].waitForExistence(timeout: 10))
            app.buttons["닫기"].tap()

            app.buttons["계정 메뉴"].tap()
            app.buttons["Arduino 비밀채팅 안내"].tap()
            XCTAssertTrue(app.navigationBars["Arduino 비밀채팅"].waitForExistence(timeout: 10))
            app.buttons["완료"].tap()
        }

        app.buttons["계정 메뉴"].tap()
        app.buttons["로그아웃"].tap()
        XCTAssertTrue(app.textFields["auth.username"].waitForExistence(timeout: 15))
        enter(app.textFields["auth.username"], username)
        enter(app.secureTextFields["auth.password"], "incorrect-password-2026!")
        app.buttons["auth.submit"].tap()
        XCTAssertTrue(app.staticTexts["아이디 또는 비밀번호가 올바르지 않습니다."].waitForExistence(timeout: 15))
        enter(app.secureTextFields["auth.password"], password)
        app.buttons["auth.submit"].tap()
        XCTAssertTrue(app.buttons["새 대화"].firstMatch.waitForExistence(timeout: 20))
        capture("02-returning-device-login")
        if accountCheck {
            XCTAssertFalse(app.buttons["arduino.skip"].exists)
            return
        }
        let peer = try XCTUnwrap(fixture["peer"])

        if fixture["communityCheck"] == "true" {
            try await checkCommunity(fixture)
            return
        }

        if fixture["groupCheck"] == "true" {
            try await checkGroup(fixture)
            return
        }

        app.buttons["새 대화"].firstMatch.tap()
        enter(app.textFields["conversation.search"], peer)
        app.buttons["검색"].tap()
        XCTAssertTrue(app.buttons["대화 요청"].waitForExistence(timeout: 15))
        app.buttons["대화 요청"].tap()
        let accepted = try await control("accept")
        let number = try XCTUnwrap(accepted["number"])
        let conversation = app.buttons["conversation.\(peer)"]
        XCTAssertTrue(conversation.waitForExistence(timeout: 20), app.debugDescription)
        conversation.tap()
        app.buttons["security.info"].tap()
        let generalMode = app.buttons["일반 보기"]
        if generalMode.waitForExistence(timeout: 3) { generalMode.tap() }
        XCTAssertTrue(app.buttons["안전번호 확인하기"].waitForExistence(timeout: 15), app.debugDescription)
        app.buttons["안전번호 확인하기"].tap()
        let peerLabel = fixture["designPeerName"] ?? peer
        let device = app.buttons["security.device.\(peerLabel)"]
        XCTAssertTrue(device.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(device.label.contains(number), "The two real clients must display the same Safety Number")
        device.tap()
        let confirmationField = app.textFields["security.confirmation"]
        enter(confirmationField, number.filter(\.isNumber))
        XCTAssertEqual(confirmationField.value as? String, number.filter(\.isNumber))
        if fixture["physical"] == "true" { confirmationField.typeText("\n") }
        if confirmationField.waitForNonExistence(timeout: 2) == false {
            let confirm = app.buttons["비교한 번호 확인"]
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: confirm)], timeout: 5), .completed)
            confirm.tap()
            if confirmationField.waitForNonExistence(timeout: 2) == false { confirm.tap() }
        }
        XCTAssertTrue(app.textFields["security.confirmation"].waitForNonExistence(timeout: 5), app.debugDescription)
        capture("03-safety-number-confirmed")
        app.buttons["보호 정보 닫기"].tap()
        let composer = app.textFields["message.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(composer.isEnabled)
        if fixture["designCheck"] == "true" {
            _ = try await control("design-first")
            XCTAssertTrue(app.staticTexts[try XCTUnwrap(fixture["designFirst"])].waitForExistence(timeout: 15))
        }
        enter(composer, try XCTUnwrap(fixture["nativeText"]))
        app.buttons["메시지 전송"].tap()
        XCTAssertTrue(app.staticTexts[try XCTUnwrap(fixture["nativeText"])].waitForExistence(timeout: 15), app.debugDescription)
        _ = try await control("check-text")
        if fixture["designCheck"] == "true" {
            try await checkConversationLayout(fixture, peer: peer)
            return
        }
        if fixture["replyCheck"] == "true" {
            try await checkConversationReplies(fixture)
            return
        }
        if fixture["readCheck"] == "true" {
            try await checkVisibleReadMarkers()
            return
        }
        let reply = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "message.reply.")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        reply.tap()
        let preview = app.staticTexts["reply.preview"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5))
        XCTAssertTrue(preview.label.contains(try XCTUnwrap(fixture["nativeText"])))
        app.buttons["reply.cancel"].tap()
        XCTAssertTrue(preview.waitForNonExistence(timeout: 5))
        _ = try await control("send")
        XCTAssertTrue(app.staticTexts[try XCTUnwrap(fixture["webText"])].waitForExistence(timeout: 20), app.debugDescription)
        capture("04-bidirectional-text")

        // Real native WebRTC <-> browser WebRTC, including encrypted RTP traffic.
        // Physical checks cover capture. Simulator capture is opt-in because the
        // host's RemoteIO device can be unavailable even with valid DTLS/ICE.
        if fixture["physical"] == "true" || fixture["simulatorCalls"] == "true" {
        app.buttons["call.audio"].tap()
        for surface in [app, XCUIApplication(bundleIdentifier: "com.apple.springboard")] {
            let allow = surface.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["Allow", "허용", "OK", "확인"])).firstMatch
            if allow.waitForExistence(timeout: 3) { allow.tap(); break }
        }
        _ = try await control("accept-call")
        XCTAssertTrue(app.staticTexts["통화 연결됨"].waitForExistence(timeout: 25), app.debugDescription)
        _ = try await control("check-call")
        app.buttons["call.mute"].tap()
        XCTAssertEqual(app.buttons["call.mute"].label, "음소거 해제")
        capture("04a-native-web-call")
        app.buttons["call.end"].tap()
        _ = try await control("check-call-ended")

        if fixture["physical"] == "true" {
            _ = try await control("start-call")
            XCTAssertTrue(app.buttons["call.accept"].waitForExistence(timeout: 15), app.debugDescription)
            app.buttons["call.accept"].tap()
            XCTAssertTrue(app.staticTexts["통화 연결됨"].waitForExistence(timeout: 25), app.debugDescription)
            _ = try await control("check-call")
            _ = try await control("end-call")
            XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)
            _ = try await control("start-video")
            XCTAssertTrue(app.buttons["call.reject"].waitForExistence(timeout: 15), app.debugDescription)
            app.buttons["call.reject"].tap()
            _ = try await control("check-call-ended")
            _ = try await control("start-video")
            XCTAssertTrue(app.buttons["call.accept"].waitForExistence(timeout: 15), app.debugDescription)
            app.buttons["call.accept"].tap()
            allowPermissionIfPresented()
            XCTAssertTrue(app.staticTexts["통화 연결됨"].waitForExistence(timeout: 25), app.debugDescription)
            _ = try await control("check-video")
            app.buttons["call.camera"].tap()
            XCTAssertEqual(app.buttons["call.camera"].label, "카메라 켜기")
            app.buttons["call.camera"].tap()
            _ = try await control("check-video")
            app.buttons["call.end"].tap()
            _ = try await control("check-call-ended")
            app.buttons["call.video"].tap()
            _ = try await control("accept-video")
            XCTAssertTrue(app.staticTexts["통화 연결됨"].waitForExistence(timeout: 25), app.debugDescription)
            _ = try await control("check-video")
            app.buttons["call.end"].tap()
            _ = try await control("check-call-ended")
            return // Physical call run uses a separate app; Files are tested by the simulator run.
        }

        _ = try await control("start-call")
        XCTAssertTrue(app.buttons["call.accept"].waitForExistence(timeout: 15), app.debugDescription)
        app.buttons["call.accept"].tap()
        XCTAssertTrue(app.staticTexts["통화 연결됨"].waitForExistence(timeout: 25), app.debugDescription)
        _ = try await control("check-call")
        _ = try await control("end-call")
        XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)

        _ = try await control("start-video")
        XCTAssertTrue(app.staticTexts["영상 통화가 왔습니다"].waitForExistence(timeout: 15), app.debugDescription)
        app.buttons["call.reject"].tap()
        _ = try await control("check-call-ended")
        }

        app.buttons["파일 첨부"].tap()
        XCTAssertTrue(app.navigationBars["FullDocumentManagerViewControllerNavigationBar"].waitForExistence(timeout: 15), app.debugDescription)
        capture("05-file-picker")
        browseToFixtureFolder()
        let nativeFile = try XCTUnwrap(fixture["nativeFile"])
        let nativeBase = (nativeFile as NSString).deletingPathExtension
        let file = app.cells.matching(NSPredicate(format: "identifier BEGINSWITH %@ OR label BEGINSWITH %@", nativeBase, nativeBase)).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 10), app.debugDescription)
        for _ in 0..<8 {
            let iconY = file.frame.minY + file.frame.height * 0.25
            if file.isHittable && iconY < app.frame.height - 130 { break }
            app.collectionViews["File View"].swipeUp()
        }
        XCTAssertTrue(file.isHittable, app.debugDescription)
        file.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)).tap()
        _ = try await control("check-file")
        XCTAssertTrue(app.staticTexts[nativeFile].waitForExistence(timeout: 15), app.debugDescription)
        capture("06-native-file-sent")
        let incomingFile = try XCTUnwrap(fixture["webFile"])
        let received = app.buttons.containing(.staticText, identifier: incomingFile).firstMatch
        if !received.isHittable { app.swipeDown() }
        XCTAssertTrue(received.waitForExistence(timeout: 15), app.debugDescription)
        received.tap()
        capture("07-file-exporter")
        browseToFixtureFolder()
        let save = app.buttons["Export"].exists ? app.buttons["Export"] : app.buttons["Save"]
        XCTAssertTrue(save.waitForExistence(timeout: 10), app.debugDescription)
        save.tap()
        _ = try await control("check-export")
        capture("08-file-received-and-saved")

        // Search only decrypted, loaded content, including file names.
        app.buttons.matching(identifier: "계정 메뉴").allElementsBoundByIndex.last!.tap()
        app.buttons["대화 검색"].tap()
        let search = app.textFields["message.search"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        enter(search, "iOS to web")
        XCTAssertTrue(app.staticTexts[try XCTUnwrap(fixture["nativeText"])].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts[try XCTUnwrap(fixture["webText"])].exists)
        replace(search, "no-such-message-92831")
        XCTAssertTrue(app.staticTexts["불러온 메시지에서 검색 결과가 없습니다."].waitForExistence(timeout: 5))
        replace(search, nativeFile)
        XCTAssertTrue(app.staticTexts[nativeFile].waitForExistence(timeout: 5))
        capture("08a-local-file-search")
        app.buttons["message.search.close"].tap()

        app.buttons.matching(identifier: "계정 메뉴").allElementsBoundByIndex.last!.tap()
        app.buttons["프로필 및 개인정보"].tap()
        let nickname = app.textFields["profile.nickname"]
        XCTAssertTrue(nickname.waitForExistence(timeout: 10))
        replace(nickname, "")
        XCTAssertFalse(app.buttons["profile.save"].isEnabled)
        enter(nickname, try XCTUnwrap(fixture["nickname"]))
        replace(app.textFields["profile.bio"], "Shared web and native profile")
        replace(app.textFields["profile.status"], "Testing on Mac")
        replace(app.textFields["profile.color"], "bad-color")
        XCTAssertFalse(app.buttons["profile.save"].isEnabled)
        replace(app.textFields["profile.color"], "#65dc9a")
        app.buttons["입력 완료"].tap()
        app.buttons["profile.visibility"].tap()
        app.buttons["나만"].tap()
        for id in ["profile.discoverable", "profile.read-receipts", "profile.typing"] {
            let toggle = app.switches[id]
            for _ in 0..<3 where !toggle.isHittable { app.swipeUp() }
            XCTAssertTrue(toggle.isHittable, app.debugDescription)
            XCTAssertEqual(toggle.value as? String, "1")
            let row = app.coordinate(withNormalizedOffset: .zero).withOffset(
                CGVector(dx: app.frame.width / 2, dy: toggle.frame.midY - app.frame.minY))
            row.tap()
            XCTAssertEqual(toggle.value as? String, "0", "Tapping the visible privacy row must switch it off")
        }
        app.buttons["profile.save"].tap()
        XCTAssertTrue(nickname.waitForNonExistence(timeout: 10), app.debugDescription)
        if app.buttons["대화 목록으로"].exists { app.buttons["대화 목록으로"].tap() }

        setConversation(peer, action: "상단에 고정")
        setConversation(peer, action: "알림 끄기")
        setConversation(peer, action: "대화 보관")
        XCTAssertTrue(app.buttons["conversation.\(peer)"].waitForNonExistence(timeout: 10))

        // A real process restart must restore this account's Keychain session,
        // trust pins and ratchets without another registration or device approval.
        app.terminate()
        app.launch()
        XCTAssertTrue(app.segmentedControls["conversation.folder"].waitForExistence(timeout: 20))
        app.segmentedControls["conversation.folder"].buttons["보관함"].tap()
        XCTAssertTrue(app.buttons["conversation.\(peer)"].waitForExistence(timeout: 20), app.debugDescription)
        app.buttons["conversation.options.\(peer)"].tap()
        for label in ["고정 해제", "알림 켜기", "보관함에서 복원"] {
            XCTAssertTrue(app.buttons[label].waitForExistence(timeout: 5), app.debugDescription)
        }
        capture("09a-persisted-conversation-settings")
        app.buttons["보관함에서 복원"].tap()
        _ = try await control("check-native-profile-private")
        app.segmentedControls["conversation.folder"].buttons["대화"].tap()
        setConversation(peer, action: "고정 해제")
        setConversation(peer, action: "알림 켜기")

        app.buttons["계정 메뉴"].firstMatch.tap()
        app.buttons["프로필 및 개인정보"].tap()
        XCTAssertTrue(nickname.waitForExistence(timeout: 10))
        XCTAssertEqual(nickname.value as? String, fixture["nickname"])
        XCTAssertEqual(app.textFields["profile.status"].value as? String, "Testing on Mac")
        XCTAssertTrue(app.buttons["profile.visibility"].label.contains("나만"))
        for id in ["profile.discoverable", "profile.read-receipts", "profile.typing"] {
            let toggle = app.switches[id]
            for _ in 0..<3 where !toggle.isHittable { app.swipeUp() }
            XCTAssertEqual(toggle.value as? String, "0")
        }
        let discoverable = app.switches["profile.discoverable"]
        if !discoverable.isHittable { app.swipeDown() }
        discoverable.coordinate(withNormalizedOffset: CGVector(dx: 0.94, dy: 0.5)).tap()
        XCTAssertEqual(discoverable.value as? String, "1", "The switch must turn discoverability back on")
        app.buttons["profile.save"].tap()
        XCTAssertTrue(nickname.waitForNonExistence(timeout: 10))
        _ = try await control("check-native-profile-discoverable")
        app.buttons["conversation.\(peer)"].tap()
        if app.buttons["보호 정보 닫기"].waitForExistence(timeout: 5) { app.buttons["보호 정보 닫기"].tap() }
        XCTAssertTrue(app.staticTexts[try XCTUnwrap(fixture["webText"])].waitForExistence(timeout: 15), app.debugDescription)
        capture("09-relaunch-history")
    }

    private func checkCommunity(_ fixture: [String: String]) async throws {
        let peer = try XCTUnwrap(fixture["peer"])
        let nativeServer = try XCTUnwrap(fixture["nativeServer"])
        let webServer = try XCTUnwrap(fixture["webServer"])
        let nativeChannel = try XCTUnwrap(fixture["nativeChannel"])
        let webChannel = try XCTUnwrap(fixture["webChannel"])
        let nativeText = try XCTUnwrap(fixture["nativeText"])
        let webText = try XCTUnwrap(fixture["webText"])
        let social = app.buttons["social.open"]
        func tap(_ id: String) {
            let button = app.buttons[id].firstMatch
            if id.hasPrefix("community."), !button.waitForExistence(timeout: 1) {
                let lowerSection = ["invite.", "promote.", "demote.", "remove.", "leave"]
                    .contains { id.hasPrefix("community." + $0) }
                for _ in 0..<3 where !button.exists {
                    if lowerSection { app.swipeUp() } else { app.swipeDown() }
                }
            }
            XCTAssertTrue(button.waitForExistence(timeout: 15), id + " " + app.debugDescription)
            let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: button)
            XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 12), .completed, id)
            button.tap()
        }
        func confirm(_ action: String) {
            let alert = app.alerts.firstMatch
            XCTAssertTrue(alert.waitForExistence(timeout: 8), app.debugDescription)
            let identifier = alert.buttons.matching(identifier: "community.confirm").firstMatch
            (identifier.exists ? identifier : alert.buttons.matching(identifier: action).firstMatch).tap()
        }
        func verifyMessage(_ id: String, _ text: String, sender: String? = nil) {
            let body = app.staticTexts["message.body." + id]
            XCTAssertTrue(body.waitForExistence(timeout: 15), app.debugDescription)
            XCTAssertEqual(body.label, text)
            if let sender { XCTAssertEqual(app.staticTexts["message.sender." + id].label, sender) }
        }

        tap("social.open")
        _ = try await control("community-request")
        tap("social.accept." + peer)
        tap("social.serversTab")
        let serverName = app.textFields["community.serverName"]
        XCTAssertTrue(serverName.waitForExistence(timeout: 15), app.debugDescription)
        enter(serverName, nativeServer)
        tap("community.createServer")
        XCTAssertTrue(app.buttons["community.channel.일반"].waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertFalse(app.buttons["community.leave"].exists)
        tap("community.invite." + peer)
        _ = try await control("community-member")
        tap("community.promote." + peer)
        _ = try await control("community-admin-channel")
        XCTAssertTrue(app.buttons["community.channel." + webChannel].waitForExistence(timeout: 15), app.debugDescription)
        tap("community.demote." + peer)
        _ = try await control("community-member")
        let channelName = app.textFields["community.channelName"]
        enter(channelName, nativeChannel)
        tap("community.createChannel")
        tap("community.channel." + nativeChannel)
        let numbers = try await control("community-number")
        let room = try XCTUnwrap(numbers["roomID"])
        let number = try XCTUnwrap(numbers["number"])
        tap("security.info")
        tap("보안 보기")
        let device = app.buttons["security.device." + peer]
        XCTAssertTrue(device.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(device.label.contains(number), "Web and iOS independently display the same safety number")
        device.tap()
        let confirmation = app.textFields["security.confirmation"]
        enter(confirmation, number.filter(\.isNumber))
        if UIDevice.current.userInterfaceIdiom == .pad {
            // The iPad keyboard moves the sheet while editing. Submit from the focused field.
            confirmation.typeText("\n")
        } else { tap("security.confirm") }
        XCTAssertTrue(confirmation.waitForNonExistence(timeout: 15), "The device must be verified before closing its sheet")
        XCTAssertTrue(device.label.contains("확인됨"))
        tap("보호 정보 닫기")
        let composer = app.textFields["message.composer"]
        let canCompose = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: composer)
        XCTAssertEqual(XCTWaiter.wait(for: [canCompose], timeout: 15), .completed)
        enter(composer, nativeText)
        tap("메시지 전송")
        let ids = try await control("community-exchange")
        let nativeID = try XCTUnwrap(ids["nativeID"])
        let webID = try XCTUnwrap(ids["webID"])
        verifyMessage(nativeID, nativeText, sender: try XCTUnwrap(fixture["username"]))
        verifyMessage(webID, webText, sender: peer)
        let firstFollowup = "First from the same sender"
        let nextFollowup = "Another line from the same sender"
        for text in [firstFollowup, nextFollowup] {
            enter(composer, text)
            tap("메시지 전송")
            XCTAssertTrue(app.staticTexts[text].waitForExistence(timeout: 15))
        }
        let firstBody = app.staticTexts[firstFollowup]
        let nextBody = app.staticTexts[nextFollowup]
        XCTAssertTrue(app.staticTexts[firstBody.identifier.replacingOccurrences(of: "message.body.", with: "message.sender.")].exists)
        XCTAssertFalse(app.staticTexts[nextBody.identifier.replacingOccurrences(of: "message.body.", with: "message.sender.")].exists)
        capture("community-channel-exchange")

        app.terminate()
        app.launch()
        tap("그룹방")
        XCTAssertFalse(app.buttons["conversation." + room].exists)
        tap(nativeServer)
        tap("conversation." + room)
        verifyMessage(nativeID, nativeText)
        verifyMessage(webID, webText, sender: peer)
        _ = try await control("community-history")
        let savedDraft = "Keep this text in its channel"
        enter(composer, savedDraft)
        if app.buttons["대화 목록으로"].exists { tap("대화 목록으로") }
        let otherChannel = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'conversation.' AND label CONTAINS %@", webChannel)).firstMatch
        XCTAssertTrue(otherChannel.waitForExistence(timeout: 15), app.debugDescription)
        otherChannel.tap()
        XCTAssertNotEqual(composer.value as? String, savedDraft)
        if app.buttons["대화 목록으로"].exists { tap("대화 목록으로") }
        tap("conversation." + room)
        XCTAssertEqual(composer.value as? String, savedDraft)
        capture("community-restored-draft")
        if app.buttons["대화 목록으로"].exists { tap("대화 목록으로") }
        tap("서버 관리")
        tap("community.remove." + peer)
        confirm("내보내기")
        tap("community.back")
        let joined = try await control("community-owner-removed")
        let secondRoom = try XCTUnwrap(joined["roomID"])
        tap("community.server." + webServer)
        XCTAssertFalse(app.textFields["community.channelName"].exists, app.debugDescription)
        XCTAssertFalse(app.buttons["community.promote." + peer].exists)
        tap("community.channel.일반")
        XCTAssertTrue(composer.waitForExistence(timeout: 15), app.debugDescription)
        enter(composer, "Unsent channel draft")
        _ = try await control("community-remove-native")
        XCTAssertTrue(social.waitForExistence(timeout: 15), "Removal must close the active channel")
        XCTAssertTrue(composer.waitForNonExistence(timeout: 15))
        XCTAssertFalse(app.buttons["conversation." + secondRoom].exists)

        tap("social.open")
        tap("social.serversTab")
        XCTAssertFalse(app.buttons["community.server." + webServer].exists)
        let rejoined = try await control("community-invite-again")
        XCTAssertEqual(rejoined["roomID"], secondRoom)
        tap("community.server." + webServer)
        tap("community.leave")
        confirm("나가기")
        _ = try await control("community-left")
        XCTAssertTrue(app.buttons["community.server." + webServer].waitForNonExistence(timeout: 15), app.debugDescription)
        XCTAssertTrue(app.buttons["community.server." + nativeServer].exists)
        capture("community-left")
    }

    private func checkGroup(_ fixture: [String: String]) async throws {
        let first = try XCTUnwrap(fixture["peer"])
        let second = try XCTUnwrap(fixture["other"])
        let title = try XCTUnwrap(fixture["groupTitle"])
        let social = app.buttons["social.open"]
        XCTAssertTrue(social.waitForExistence(timeout: 15))
        social.tap()
        _ = try await control("group-request")
        let accept = app.buttons["social.accept.\(first)"]
        XCTAssertTrue(accept.waitForExistence(timeout: 15), app.debugDescription)
        accept.tap()
        enter(app.textFields["social.search"], second)
        app.buttons["social.find"].tap()
        let request = app.buttons["social.request.\(second)"]
        XCTAssertTrue(request.waitForExistence(timeout: 15), app.debugDescription)
        request.tap()
        _ = try await control("group-accept")
        app.buttons["social.groupsTab"].tap()
        let create = app.buttons["social.createGroup"]
        XCTAssertFalse(create.isEnabled)
        for name in [first, second] {
            let member = app.buttons["social.member.\(name)"]
            XCTAssertTrue(member.waitForExistence(timeout: 15), app.debugDescription)
            member.tap()
        }
        enter(app.textFields["social.groupName"], title)
        XCTAssertTrue(create.isEnabled)
        create.tap()
        XCTAssertTrue(app.buttons["security.info"].waitForExistence(timeout: 15), app.debugDescription)
        let numbers = try await control("group-numbers")
        let room = try XCTUnwrap(numbers["roomID"])
        app.buttons["security.info"].tap()
        app.buttons["보안 보기"].tap()
        for (peer, key) in [(first, "firstNumber"), (second, "secondNumber")] {
            let number = try XCTUnwrap(numbers[key])
            let card = app.buttons["security.device.\(peer)"]
            XCTAssertTrue(card.waitForExistence(timeout: 15), app.debugDescription)
            XCTAssertTrue(card.label.contains(number), "The two devices must independently show the same safety number")
            card.tap()
            let input = app.textFields["security.confirmation"]
            enter(input, number.filter(\.isNumber))
            let confirm = app.buttons["security.confirm"]
            XCTAssertTrue(confirm.isEnabled)
            confirm.tap()
            XCTAssertTrue(input.waitForNonExistence(timeout: 5), app.debugDescription)
        }
        app.buttons["보호 정보 닫기"].tap()
        _ = try await control("group-verified")
        let composer = app.textFields["message.composer"]
        XCTAssertTrue(composer.isEnabled)
        let nativeText = try XCTUnwrap(fixture["groupNativeText"])
        enter(composer, nativeText)
        app.buttons["메시지 전송"].tap()
        let ids = try await control("group-send")
        let records = [
            (try XCTUnwrap(ids["nativeID"]), nativeText, nil as String?),
            (try XCTUnwrap(ids["firstID"]), try XCTUnwrap(fixture["groupPeerText"]), first),
            (try XCTUnwrap(ids["secondID"]), try XCTUnwrap(fixture["groupOtherText"]), second),
        ]
        func checkHistory() {
            for (id, text, sender) in records {
                let body = app.staticTexts["message.body.\(id)"]
                XCTAssertTrue(body.waitForExistence(timeout: 15), app.debugDescription)
                XCTAssertEqual(body.label, text)
                if let sender {
                    let byline = app.staticTexts["message.sender.\(id)"]
                    XCTAssertTrue(byline.exists)
                    XCTAssertEqual(byline.label, sender)
                }
            }
        }
        checkHistory()
        capture("group-three-way")
        app.terminate()
        app.launch()
        let reopened = app.buttons["conversation.\(room)"]
        XCTAssertTrue(reopened.waitForExistence(timeout: 20), app.debugDescription)
        reopened.tap()
        checkHistory()
        _ = try await control("group-history")
        capture("group-restored")
    }

    private func checkConversationLayout(_ fixture: [String: String], peer: String) async throws {
        _ = try await control("send")
        XCTAssertTrue(app.staticTexts[try XCTUnwrap(fixture["webText"])].waitForExistence(timeout: 15))
        let composer = app.textFields["message.composer"]
        enter(composer, try XCTUnwrap(fixture["designAnswer"]))
        app.buttons["메시지 전송"].tap()
        _ = try await control("design-finish")
        let lastMessage = app.staticTexts[try XCTUnwrap(fixture["designLast"])]
        XCTAssertTrue(lastMessage.waitForExistence(timeout: 15))
        app.buttons["대화 목록으로"].tap()
        let accept = app.buttons["수락"].firstMatch
        XCTAssertTrue(accept.waitForExistence(timeout: 15))
        accept.tap()
        XCTAssertTrue(app.buttons["conversation.jiwon"].waitForExistence(timeout: 15))
        _ = try await control("design-request")
        XCTAssertTrue(accept.waitForExistence(timeout: 15))
        setConversation(peer, action: "상단에 고정")
        capture("design-inbox")
        let conversation = app.buttons["conversation." + peer]
        conversation.tap()
        XCTAssertTrue(lastMessage.waitForExistence(timeout: 15))
        let standardBodyHeight = lastMessage.frame.height
        capture("design-chat")
        app.terminate()
        app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
        app.launch()
        XCTAssertTrue(conversation.waitForExistence(timeout: 15))
        capture("design-inbox-large")
        conversation.tap()
        XCTAssertTrue(lastMessage.waitForExistence(timeout: 15))
        XCTAssertGreaterThan(lastMessage.frame.height, standardBodyHeight * 1.2,
                             "Message text should grow when the user enables an accessibility text size")
        XCTAssertTrue(composer.isHittable)
        capture("design-chat-large")
    }

    private func setConversation(_ peer: String, action: String) {
        let menu = app.buttons["conversation.options.\(peer)"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: menu)], timeout: 10), .completed)
        menu.tap()
        XCTAssertTrue(app.buttons[action].waitForExistence(timeout: 5))
        app.buttons[action].tap()
    }

    private func checkConversationReplies(_ fixture: [String: String]) async throws {
        let peer = try XCTUnwrap(fixture["peer"])
        let original = try XCTUnwrap(fixture["nativeText"])
        let fromWeb = try XCTUnwrap(fixture["webReply"])
        let fromIOS = try XCTUnwrap(fixture["nativeReply"])
        let web = try await control("send-web-reply")
        let sourceID = try XCTUnwrap(web["sourceID"])
        let webID = try XCTUnwrap(web["logicalID"])

        func verifyText(_ id: String, _ text: String) {
            let body = app.staticTexts["message.body.\(id)"]
            XCTAssertTrue(body.waitForExistence(timeout: 20), app.debugDescription)
            XCTAssertEqual(body.label, text)
        }
        func verifyQuote(_ id: String, _ source: String) -> XCUIElement {
            let quote = app.buttons["message.quote.\(id)"]
            XCTAssertTrue(quote.waitForExistence(timeout: 20), app.debugDescription)
            XCTAssertTrue(quote.label.contains(source), quote.label)
            return quote
        }
        verifyText(webID, fromWeb)
        verifyQuote(webID, original).tap()
        verifyText(sourceID, original)
        XCTAssertFalse(app.buttons["message.quote.\(sourceID)"].exists)

        let reply = app.buttons["message.reply.\(webID)"]
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        reply.tap()
        let preview = app.staticTexts["reply.preview"]
        XCTAssertTrue(preview.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(preview.label.contains(fromWeb), preview.label)
        app.buttons["reply.cancel"].tap()
        XCTAssertTrue(preview.waitForNonExistence(timeout: 5))
        reply.tap()
        enter(app.textFields["message.composer"], fromIOS)
        app.buttons["메시지 전송"].tap()
        XCTAssertTrue(preview.waitForNonExistence(timeout: 10))
        let file = try await control("check-native-reply-and-answer-file")
        let nativeID = try XCTUnwrap(file["sourceID"])
        let fileID = try XCTUnwrap(file["logicalID"])
        verifyText(nativeID, fromIOS)
        _ = verifyQuote(nativeID, fromWeb)
        _ = verifyQuote(fileID, fromIOS)
        capture("reply-bidirectional-and-file")

        let pasted = try await control("send-pasted-reply-as-text")
        let pastedID = try XCTUnwrap(pasted["logicalID"])
        verifyText(pastedID, try XCTUnwrap(pasted["text"]))
        XCTAssertFalse(app.buttons["message.quote.\(pastedID)"].exists)

        app.terminate()
        app.launch()
        let conversation = app.buttons["conversation.\(peer)"]
        XCTAssertTrue(conversation.waitForExistence(timeout: 20), app.debugDescription)
        conversation.tap()
        verifyText(webID, fromWeb)
        verifyText(nativeID, fromIOS)
        _ = verifyQuote(webID, original)
        _ = verifyQuote(nativeID, fromWeb)
        _ = verifyQuote(fileID, fromIOS)
        _ = try await control("reopen-web-replies")
        capture("reply-after-relaunch")
    }

    private func checkVisibleReadMarkers() async throws {
        XCTAssertTrue(app.staticTexts["읽음"].waitForExistence(timeout: 15))
        app.buttons.matching(identifier: "계정 메뉴").allElementsBoundByIndex.last!.tap()
        app.buttons["대화 검색"].tap()
        enter(app.textFields["message.search"], "no-such-message")
        let first = try await control("send-read-check")
        let twoLoaded = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "불러온 메시지 2개 중 0개")).firstMatch
        XCTAssertTrue(twoLoaded.waitForExistence(timeout: 15), app.debugDescription)
        try await Task.sleep(for: .seconds(1))
        let whileSearching = try await control("native-read-marker")
        XCTAssertEqual(whileSearching["logicalID"], "")
        app.buttons["message.search.close"].tap()
        let firstID = try XCTUnwrap(first["logicalID"])
        XCTAssertTrue(app.staticTexts[try XCTUnwrap(first["text"])].waitForExistence(timeout: 15))
        try await waitForReadMarker(firstID)

        XCUIDevice.shared.press(.home)
        let second = try await control("send-read-check")
        try await Task.sleep(for: .seconds(1))
        let whileInBackground = try await control("native-read-marker")
        XCTAssertEqual(whileInBackground["logicalID"], firstID)
        app.activate()
        XCTAssertTrue(app.staticTexts[try XCTUnwrap(second["text"])].waitForExistence(timeout: 15), app.debugDescription)
        try await waitForReadMarker(try XCTUnwrap(second["logicalID"]))

        let long = try await control("send-long-read-check")
        let longID = try XCTUnwrap(long["logicalID"])
        try await waitForReadMarker(longID)
        app.scrollViews.firstMatch.swipeDown()
        let latest = app.buttons["최신 메시지"]
        XCTAssertTrue(latest.waitForExistence(timeout: 5), app.debugDescription)
        let offscreen = try await control("send-read-check")
        try await Task.sleep(for: .seconds(1))
        XCTAssertTrue(latest.isHittable, app.debugDescription)
        let whileScrolledBack = try await control("native-read-marker")
        XCTAssertEqual(whileScrolledBack["logicalID"], longID)
        latest.tap()
        try await waitForReadMarker(try XCTUnwrap(offscreen["logicalID"]))
    }

    private func waitForReadMarker(_ expected: String) async throws {
        let deadline = Date().addingTimeInterval(15)
        while Date() < deadline {
            let marker = try await control("native-read-marker")
            if marker["logicalID"] == expected { return }
            try await Task.sleep(for: .milliseconds(250))
        }
        XCTFail("The web peer did not receive the visible message's read marker")
    }

    private func replace(_ field: XCUIElement, _ value: String) {
        field.tap()
        if let current = field.value as? String, !current.isEmpty, current != field.placeholderValue {
            field.typeKey("a", modifierFlags: .command)
            field.typeText(XCUIKeyboardKey.delete.rawValue)
        }
        if !value.isEmpty {
            field.typeText(value)
            XCTAssertEqual(field.value as? String, value)
        }
    }

    private func enter(_ field: XCUIElement, _ value: String) {
        guard field.identifier == "auth.password" else {
            field.tap()
            field.typeText(value)
            return
        }
        for attempt in 0..<3 {
            field.tap()
            // iOS may offer to generate a password before accepting typed input.
            // Dismiss that system sheet rather than disabling Password AutoFill.
            for surface in [app, XCUIApplication(bundleIdentifier: "com.apple.springboard")] {
                let generator = surface.buttons["GenerateStrongPasswordButton"]
                guard generator.waitForExistence(timeout: 2) else { continue }
                let close = surface.buttons.matching(NSPredicate(format: "identifier == %@ OR label IN %@", "xmark", ["Close", "닫기"])).firstMatch
                for _ in 0..<3 {
                    guard close.waitForExistence(timeout: 2) else { break }
                    close.tap()
                    if generator.waitForNonExistence(timeout: 2) { break }
                }
                XCTAssertFalse(generator.exists, "Password AutoFill still covers the software keyboard")
                break
            }
            if attempt > 0, let current = field.value as? String,
               !current.isEmpty, current != field.placeholderValue {
                field.typeKey("a", modifierFlags: .command)
            }
            app.typeText(value)
            let filled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value.length == %d", value.count), object: field)
            if XCTWaiter.wait(for: [filled], timeout: 2) == .completed { return }
        }
        XCTFail("The password field did not receive the full test input")
    }

    private func allowPermissionIfPresented() {
        for surface in [app, XCUIApplication(bundleIdentifier: "com.apple.springboard")] {
            let allow = surface.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["Allow", "허용", "OK", "확인"])).firstMatch
            if allow.waitForExistence(timeout: 3) { allow.tap(); break }
        }
    }

    private func browseToFixtureFolder() {
        let navigation = app.navigationBars["FullDocumentManagerViewControllerNavigationBar"]
        XCTAssertTrue(navigation.waitForExistence(timeout: 15), app.debugDescription)
        if navigation.staticTexts["AKFES-UI"].exists || navigation.buttons["AKFES-UI, Actions Menu"].exists { return }
        let browse = app.tabBars.buttons["Browse"].firstMatch
        if browse.waitForExistence(timeout: 3) { browse.tap() }
        let local = app.staticTexts.matching(NSPredicate(format: "label IN %@", ["On My iPhone", "On My iPad", "나의 iPhone", "나의 iPad"])).firstMatch
        if local.waitForExistence(timeout: 5) { local.tap() }
        let folder = app.cells["AKFES-UI, Folder"]
        XCTAssertTrue(folder.waitForExistence(timeout: 10), app.debugDescription)
        // In icon mode, tapping the filename can focus the name rather than
        // opening the folder. Use the observed cell's icon region.
        folder.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)).tap()
    }

    private func control(_ path: String) async throws -> [String: String] {
        let info = Bundle(for: LocalMessagingUITests.self)
        let configured = info.object(forInfoDictionaryKey: "AKFES_UI_CONTROL_BASE") as? String ?? ""
        if configured == "usb" {
            let directory = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            let id = UUID().uuidString
            let value = ["id": id, "path": path, "runID": info.object(forInfoDictionaryKey: "AKFES_UI_RUN_ID") as? String ?? ""]
            try JSONEncoder().encode(value).write(to: directory.appendingPathComponent("akfes-ui-request.json"), options: .atomic)
            let deadline = Date().addingTimeInterval(65)
            while Date() < deadline {
                if let data = try? Data(contentsOf: directory.appendingPathComponent("akfes-ui-response.json")),
                   let response = try? JSONDecoder().decode(USBControlResponse.self, from: data), response.id == id {
                    XCTAssertEqual(response.status, 200, response.result["error"] ?? "USB coordinator failed")
                    return response.result
                }
                try await Task.sleep(for: .milliseconds(200))
            }
            throw URLError(.timedOut)
        }
        let base = configured.isEmpty ? "http://127.0.0.1:18161" : configured
        let url = try XCTUnwrap(URL(string: "\(base)/\(path)"))
        guard url.scheme == "https" || (url.scheme == "http" && url.host == "127.0.0.1") else { throw URLError(.badURL) }
        var request = URLRequest(url: url, timeoutInterval: 45)
        request.httpMethod = path == "fixture" ? "GET" : "POST"
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, String(decoding: data, as: UTF8.self))
        return try JSONDecoder().decode([String: String].self, from: data)
    }

    private func capture(_ name: String) {
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = name
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }
}

private struct USBControlResponse: Decodable {
    let id: String
    let status: Int
    let result: [String: String]
}
