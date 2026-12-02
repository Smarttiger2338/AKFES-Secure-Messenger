import AVFoundation
import Combine
import SwiftUI
@preconcurrency import WebRTC

struct ActiveCall: Identifiable {
    let id: String
    let conversation: ConversationSummary
    let media: String
    let incoming: Bool
    var status = "ringing"
    var remoteDeviceID: String?
    var offer: CallSignal.Description?
}

/// One foreground call per signed-in session. Signaling always uses the authenticated socket.
@MainActor
final class CallStore: ObservableObject {
    @Published private(set) var active: ActiveCall?
    @Published private(set) var muted = false
    @Published private(set) var cameraOff = false
    @Published private(set) var localVideo: RTCVideoTrack?
    @Published private(set) var remoteVideo: RTCVideoTrack?
    @Published var errorMessage: String?
    private let session: AuthSession
    private let realtime: RealtimeStore
    private var engine: NativeCallEngine?
    private var timeout: Task<Void, Never>?
    private var signalTask: Task<Void, Never>?
    private var queuedICE: [CallSignal] = []
    private var localICE: [CallSignal.Candidate] = []
    private var descriptionSent = false
    private var expectedDevices: Set<String> = []
    private var rejectedDevices: Set<String> = []
    private var starting = false
    private var generation = 0
    private var seenOffers: [String: Date] = [:]

    init(session: AuthSession, realtime: RealtimeStore) { self.session = session; self.realtime = realtime }

    func start(_ conversation: ConversationSummary, video: Bool) async {
        guard active == nil, !starting else { return }
        starting = true
        let attemptID = UUID().uuidString.lowercased()
        let revision = generation
        defer { starting = false }
        do {
            guard conversation.type == "direct", conversation.requestStatus == "accepted" else {
                throw CallError.message("수락된 1:1 대화에서만 통화할 수 있습니다.")
            }
            expectedDevices = Set(try await trustedKeys(conversation).map(\.deviceID))
            guard active == nil, generation == revision, realtime.state == .online else { return }
            let call = ActiveCall(id: attemptID, conversation: conversation, media: video ? "video" : "audio", incoming: false)
            active = call
            armTimeout(45, message: "상대방이 통화에 응답하지 않았습니다.")
            let pc = try await prepare(call)
            let description = try await pc.offer()
            guard active?.id == call.id else { return }
            try await send(type: "call_offer", call: call, description: description)
            try await flushLocalICE(call)
        } catch { if active == nil || active?.id == attemptID { fail(error) } }
    }

    func accept() async {
        guard var call = active, call.incoming, call.status == "ringing", let offer = call.offer else { return }
        starting = true
        defer { starting = false }
        call.status = "connecting"; active = call
        armTimeout(20, message: "통화 연결 시간이 초과되었습니다.")
        do {
            _ = try await trustedKeys(call.conversation, signal: CallSignal(type: "call_offer", conversationID: call.conversation.id, callID: call.id,
                senderDeviceID: call.remoteDeviceID, media: call.media, description: offer, signature: incomingOfferSignature))
            let pc = try await prepare(call)
            try await pc.setRemote(offer)
            try await drainICE(deviceID: call.remoteDeviceID)
            let answer = try await pc.answer()
            guard active?.id == call.id else { return }
            try await send(type: "call_answer", call: call, description: answer)
            try await flushLocalICE(call)
        } catch { if active?.id == call.id { fail(error) } }
    }

    private var incomingOfferSignature: String?

    func end(notifyPeer: Bool = true) {
        generation &+= 1
        let previous = active
        active = nil
        timeout?.cancel(); timeout = nil
        engine?.close(); engine = nil
        localVideo = nil; remoteVideo = nil
        muted = false; cameraOff = false
        queuedICE.removeAll(); localICE.removeAll(); descriptionSent = false
        expectedDevices.removeAll(); rejectedDevices.removeAll(); incomingOfferSignature = nil
        if notifyPeer, let previous { Task { try? await send(type: "call_end", call: previous) } }
    }

    func toggleMute() { muted.toggle(); engine?.audioTrack?.isEnabled = !muted }
    func toggleCamera() { cameraOff.toggle(); localVideo?.isEnabled = !cameraOff }

    func enqueue(_ signal: CallSignal, conversations: [ConversationSummary]) {
        let previous = signalTask
        signalTask = Task { [weak self] in
            await previous?.value
            await self?.handle(signal, conversations: conversations)
        }
    }

    private func trustedKeys(_ conversation: ConversationSummary, signal: CallSignal? = nil) async throws -> [DeviceKeyInfo] {
        guard let peer = conversation.peer else { throw CallError.message("1:1 상대 장치를 확인할 수 없습니다.") }
        let keys = try await APIClient().userKeys(userID: peer.userID, session: session)
            .filter { signal == nil || $0.deviceID == signal?.senderDeviceID }
        guard !keys.isEmpty else { throw CallError.message("상대 승인 장치를 확인할 수 없습니다.") }
        for key in keys {
            let trust = try TrustStore().evaluate(localUsername: session.username, peerUserID: peer.userID,
                                                 peerName: peer.nickname ?? peer.username, device: key)
            guard trust.status == .verified else { throw CallError.message("안전번호를 확인한 상대 장치와만 통화할 수 있습니다.") }
            try signal?.verify(identityPublicKey: key.identityPublicKey)
        }
        return keys
    }

    private func handle(_ signal: CallSignal, conversations: [ConversationSummary]) async {
        let revision = generation
        guard realtime.state == .online else { return }
        do {
            if signal.type == "call_offer" {
                guard UUID(uuidString: signal.callID) != nil,
                      let conversation = conversations.first(where: { $0.id == signal.conversationID }),
                      conversation.type == "direct", conversation.requestStatus == "accepted",
                      signal.description?.type == "offer", ["audio", "video"].contains(signal.media) else { return }
                _ = try await trustedKeys(conversation, signal: signal)
                guard generation == revision, realtime.state == .online else { return }
                seenOffers = seenOffers.filter { $0.value > Date().addingTimeInterval(-120) }
                guard seenOffers[signal.callID] == nil else { return }
                seenOffers[signal.callID] = Date()
                guard active == nil, !starting else {
                    try await realtime.sendCall(CallSignal(type: "call_reject", conversationID: signal.conversationID, callID: signal.callID, targetDeviceID: signal.senderDeviceID))
                    return
                }
                incomingOfferSignature = signal.signature
                active = ActiveCall(id: signal.callID, conversation: conversation, media: signal.media!, incoming: true,
                                    remoteDeviceID: signal.senderDeviceID, offer: signal.description)
                armTimeout(45, message: "받지 않은 통화가 종료되었습니다.")
                return
            }
            guard let call = active, call.id == signal.callID, call.conversation.id == signal.conversationID else { return }
            if signal.type == "call_claimed" {
                guard call.incoming, signal.senderDeviceID != session.deviceID, signal.description?.type == "answer" else { return }
                let keys = try await APIClient().userKeys(userID: session.userID, session: session)
                guard let key = keys.first(where: { $0.deviceID == signal.senderDeviceID }) else { return }
                var proof = signal; proof.type = "call_answer"
                try proof.verify(identityPublicKey: key.identityPublicKey)
                guard active?.id == call.id else { return }
                end(notifyPeer: false)
                return
            }
            _ = try await trustedKeys(call.conversation, signal: signal)
            guard active?.id == call.id else { return }
            if let device = call.remoteDeviceID, device != signal.senderDeviceID { return }
            switch signal.type {
            case "call_answer":
                guard !call.incoming, call.remoteDeviceID == nil, let description = signal.description, description.type == "answer", signal.media == call.media else { return }
                active?.remoteDeviceID = signal.senderDeviceID; active?.status = "connecting"
                armTimeout(20, message: "통화 연결 시간이 초과되었습니다.")
                try await engine?.setRemote(description)
                try await drainICE(deviceID: signal.senderDeviceID)
            case "call_ice":
                guard signal.candidate != nil else { return }
                if engine?.hasRemoteDescription == true { try await engine?.addICE(signal.candidate!) }
                else if queuedICE.count < 256 { queuedICE.append(signal) }
            case "call_end": end(notifyPeer: false)
            case "call_reject":
                if let device = signal.senderDeviceID { rejectedDevices.insert(device) }
                if call.remoteDeviceID != nil || (!expectedDevices.isEmpty && expectedDevices.isSubset(of: rejectedDevices)) { end(notifyPeer: false) }
            default: break
            }
        } catch { errorMessage = error.localizedDescription }
    }

    private func prepare(_ call: ActiveCall) async throws -> NativeCallEngine {
        guard await AVCaptureDevice.requestAccess(for: .audio) else { throw CallError.message("설정에서 AKFES의 마이크 사용을 허용해 주세요.") }
        if call.media == "video" {
            guard await AVCaptureDevice.requestAccess(for: .video) else { throw CallError.message("설정에서 AKFES의 카메라 사용을 허용해 주세요.") }
        }
        guard active?.id == call.id else { throw CancellationError() }
        let pc = try await NativeCallEngine(video: call.media == "video", isCurrent: { self.active?.id == call.id })
        guard active?.id == call.id else { pc.close(); throw CancellationError() }
        engine = pc
        pc.onICE = { [weak self] candidate in
            guard let self, self.active?.id == call.id else { return }
            if !self.descriptionSent { if self.localICE.count < 256 { self.localICE.append(candidate) }; return }
            Task { do { try await self.send(type: "call_ice", call: self.active ?? call, candidate: candidate) } catch { self.fail(error) } }
        }
        pc.onState = { [weak self] state in
            guard let self, self.active?.id == call.id else { return }
            if state == .connected { self.active?.status = "connected"; self.timeout?.cancel() }
            if state == .failed { self.fail(CallError.message("통화 연결이 끊어졌습니다.")) }
        }
        pc.onVideo = { [weak self] track in
            guard self?.active?.id == call.id else { return }; self?.remoteVideo = track
        }
        localVideo = pc.videoTrack
        return pc
    }

    private func send(type: String, call: ActiveCall, description: CallSignal.Description? = nil, candidate: CallSignal.Candidate? = nil) async throws {
        try await realtime.sendCall(CallSignal(type: type, conversationID: call.conversation.id, callID: call.id,
            targetDeviceID: call.remoteDeviceID, media: description == nil ? nil : call.media, description: description, candidate: candidate))
    }
    private func flushLocalICE(_ call: ActiveCall) async throws {
        guard active?.id == call.id else { return }
        // Do not trickle candidates before the signed offer/answer is delivered.
        let candidates = localICE; localICE.removeAll(); descriptionSent = true
        for candidate in candidates { try await send(type: "call_ice", call: active ?? call, candidate: candidate) }
    }
    private func drainICE(deviceID: String?) async throws {
        let signals = queuedICE; queuedICE.removeAll()
        for signal in signals where signal.senderDeviceID == deviceID { if let candidate = signal.candidate { try await engine?.addICE(candidate) } }
    }
    private func armTimeout(_ seconds: Double, message: String) {
        timeout?.cancel()
        timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)); self?.errorMessage = message; self?.end() } catch { }
        }
    }
    private func fail(_ error: Error) {
        if !(error is CancellationError) { errorMessage = error.localizedDescription }
        end()
    }
}

@MainActor
private final class NativeCallEngine: NSObject, RTCPeerConnectionDelegate {
    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory(audioDeviceModuleType: .audioEngine, bypassVoiceProcessing: false,
            encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory(), audioProcessingModule: nil)
    }()
    private var peer: RTCPeerConnection!
    private var capturer: RTCCameraVideoCapturer?
    private var activatedAudio = false
    var audioTrack: RTCAudioTrack?
    var videoTrack: RTCVideoTrack?
    var onICE: ((CallSignal.Candidate) -> Void)?
    var onState: ((RTCPeerConnectionState) -> Void)?
    var onVideo: ((RTCVideoTrack) -> Void)?
    var hasRemoteDescription: Bool { peer.remoteDescription != nil }

    init(video: Bool, isCurrent: @MainActor () -> Bool) async throws {
        super.init()
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.iceServers = [RTCIceServer(urlStrings: ["stun:stun.cloudflare.com:3478"])]
        guard let peer = Self.factory.peerConnection(with: config, constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil), delegate: self) else {
            throw CallError.message("통화 엔진을 준비하지 못했습니다.")
        }
        self.peer = peer
        do {
            try await Task.detached(priority: .userInitiated) {
                let audio = RTCAudioSession.sharedInstance()
                audio.lockForConfiguration()
                defer { audio.unlockForConfiguration() }
                audio.useManualAudio = true
                try audio.setCategory(.playAndRecord, mode: video ? .videoChat : .voiceChat,
                                      options: [.defaultToSpeaker, .allowBluetoothHFP])
                try audio.setActive(true)
                audio.isAudioEnabled = true
            }.value
            activatedAudio = true
            guard isCurrent() else { throw CancellationError() }
            let audioSource = Self.factory.audioSource(with: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil))
            audioTrack = Self.factory.audioTrack(with: audioSource, trackId: "akfes-audio")
            audioTrack?.isEnabled = true
            guard peer.add(audioTrack!, streamIds: ["akfes"]) != nil else {
                throw CallError.message("마이크 송신 트랙을 준비하지 못했습니다.")
            }
            let module = Self.factory.audioDeviceModule
            guard module.setEngineAvailability(RTCAudioEngineAvailability(isInputAvailable: true, isOutputAvailable: true)) == 0,
                  module.initAndStartRecording() == 0, module.initPlayout() == 0, module.startPlayout() == 0 else {
                throw CallError.message("마이크와 스피커를 시작하지 못했습니다.")
            }
            #if DEBUG
            print("AKFES audio inputAvailable=\(AVAudioSession.sharedInstance().isInputAvailable) enabled=\(audioTrack?.isEnabled ?? false) manual=\(RTCAudioSession.sharedInstance().useManualAudio) audioEnabled=\(RTCAudioSession.sharedInstance().isAudioEnabled)")
            #endif
            if video {
                guard let device = RTCCameraVideoCapturer.captureDevices().first(where: { $0.position == .front }) ?? RTCCameraVideoCapturer.captureDevices().first,
                      let format = RTCCameraVideoCapturer.supportedFormats(for: device).filter({ CMVideoFormatDescriptionGetDimensions($0.formatDescription).width <= 1280 }).last else {
                    throw CallError.message("영상 통화에 사용할 카메라가 없습니다.")
                }
                let source = Self.factory.videoSource()
                let camera = RTCCameraVideoCapturer(delegate: source)
                capturer = camera
                videoTrack = Self.factory.videoTrack(with: source, trackId: "akfes-video")
                peer.add(videoTrack!, streamIds: ["akfes"])
                try await camera.startCapture(with: device, format: format, fps: Int(min(30, format.videoSupportedFrameRateRanges.map(\.maxFrameRate).max() ?? 30)))
            }
            guard isCurrent() else { throw CancellationError() }
        } catch { close(); throw error }
    }
    func close() {
        capturer?.stopCapture(); capturer = nil
        audioTrack?.isEnabled = false; videoTrack?.isEnabled = false
        peer?.close()
        _ = Self.factory.audioDeviceModule.stopRecording()
        _ = Self.factory.audioDeviceModule.stopPlayout()
        _ = Self.factory.audioDeviceModule.setEngineAvailability(RTCAudioEngineAvailability(isInputAvailable: false, isOutputAvailable: false))
        if activatedAudio {
            let audio = RTCAudioSession.sharedInstance()
            audio.lockForConfiguration()
            audio.isAudioEnabled = false
            audio.unlockForConfiguration()
            activatedAudio = false
            // RTCAudioSession balances activation counts under its lock, so a
            // new call can start safely even if this deactivation finishes later.
            Task.detached(priority: .userInitiated) {
                let session = RTCAudioSession.sharedInstance()
                session.lockForConfiguration()
                defer { session.unlockForConfiguration() }
                try? session.setActive(false)
            }
        }
    }
    private var constraints: RTCMediaConstraints { RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil) }
    func offer() async throws -> CallSignal.Description { try await description(answer: false) }
    func answer() async throws -> CallSignal.Description { try await description(answer: true) }
    private func description(answer: Bool) async throws -> CallSignal.Description {
        let value: RTCSessionDescription = try await withCheckedThrowingContinuation { continuation in
            let done: @Sendable (RTCSessionDescription?, Error?) -> Void = { description, error in
                if let error { continuation.resume(throwing: error) }
                else if let description { continuation.resume(returning: description) }
                else { continuation.resume(throwing: CallError.message("통화 연결 정보를 만들지 못했습니다.")) }
            }
            if answer { peer.answer(for: constraints, completionHandler: done) }
            else { peer.offer(for: constraints, completionHandler: done) }
        }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            peer.setLocalDescription(value) { error in if let error { continuation.resume(throwing: error) } else { continuation.resume() } }
        }
        return .init(type: answer ? "answer" : "offer", sdp: value.sdp)
    }
    func setRemote(_ description: CallSignal.Description) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            peer.setRemoteDescription(RTCSessionDescription(type: description.type == "offer" ? .offer : .answer, sdp: description.sdp)) {
                if let error = $0 { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }
    func addICE(_ candidate: CallSignal.Candidate) async throws {
        guard let index = candidate.sdpMLineIndex, let value = Int32(exactly: index) else { throw CallError.message("통화 네트워크 정보가 올바르지 않습니다.") }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            peer.add(RTCIceCandidate(sdp: candidate.candidate, sdpMLineIndex: value, sdpMid: candidate.sdpMid)) {
                if let error = $0 { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        Task { @MainActor in
            guard peerConnection === self.peer else { return }
            self.onICE?(.init(candidate: candidate.sdp, sdpMid: candidate.sdpMid, sdpMLineIndex: Int(candidate.sdpMLineIndex), usernameFragment: nil))
        }
    }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        Task { @MainActor in
            guard peerConnection === self.peer else { return }
            self.onState?(newState)
            #if DEBUG
            if newState == .connected {
                try? await Task.sleep(for: .seconds(2))
                guard peerConnection === self.peer, peerConnection.connectionState == .connected else { return }
                peerConnection.statistics { report in
                    for stat in report.statistics.values where ["outbound-rtp", "inbound-rtp", "media-source"].contains(stat.type) {
                        let fields = stat.values.filter { ["kind", "mediaType", "packetsSent", "packetsReceived", "totalAudioEnergy", "audioLevel", "totalSamplesDuration", "framesDecoded", "framesReceived", "framesSent", "framesEncoded"].contains($0.key) }
                        print("AKFES media \(stat.type) \(fields)")
                    }
                }
            }
            #endif
        }
    }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver, streams: [RTCMediaStream]) {
        Task { @MainActor in if peerConnection === self.peer, let track = rtpReceiver.track as? RTCVideoTrack { self.onVideo?(track) } }
    }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) { }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) { }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) { }
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) { }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) { }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) { }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) { }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) { }
}

struct CallView: View {
    @ObservedObject var calls: CallStore
    @State private var previousIdleTimerSetting = false
    var body: some View {
        ZStack {
            AppPalette.background.ignoresSafeArea()
            if let call = calls.active {
                VStack(spacing: 20) {
                    Image(systemName: "lock.shield").foregroundStyle(AppPalette.secure)
                    Text(call.conversation.displayName).font(.title2.bold()).lineLimit(1)
                    Text(call.incoming && call.status == "ringing" ? "\(call.media == "video" ? "영상" : "음성") 통화가 왔습니다" : call.status == "connected" ? "통화 연결됨" : call.status == "ringing" ? "연결 요청 중…" : "연결 중…")
                        .accessibilityIdentifier("call.status")
                    Text(call.status == "connected" ? "안전번호로 확인된 장치 · 암호화된 통화" : "안전번호로 확인된 장치 · 통화 연결 준비")
                        .font(.caption).foregroundStyle(AppPalette.tertiaryText)
                    if call.media == "video" {
                        ZStack(alignment: .bottomTrailing) {
                            CallVideo(track: calls.remoteVideo).background(.black)
                            CallVideo(track: calls.cameraOff ? nil : calls.localVideo).frame(width: 120, height: 160).background(.black).clipShape(RoundedRectangle(cornerRadius: 14)).padding()
                        }.clipShape(RoundedRectangle(cornerRadius: 24))
                    } else {
                        Image(systemName: "waveform").font(.system(size: 64, weight: .ultraLight)).frame(maxHeight: .infinity).foregroundStyle(AppPalette.secondaryAccent)
                    }
                    HStack(spacing: 16) {
                        if call.incoming && call.status == "ringing" {
                            Button("받기") { Task { await calls.accept() } }.buttonStyle(.borderedProminent).accessibilityIdentifier("call.accept")
                            Button("거절", role: .destructive) { calls.end() }.buttonStyle(.bordered).accessibilityIdentifier("call.reject")
                        } else {
                            Button(calls.muted ? "음소거 해제" : "음소거") { calls.toggleMute() }.buttonStyle(.bordered).accessibilityIdentifier("call.mute")
                            if call.media == "video" { Button(calls.cameraOff ? "카메라 켜기" : "카메라 끄기") { calls.toggleCamera() }.buttonStyle(.bordered).accessibilityIdentifier("call.camera") }
                            Button("통화 종료", role: .destructive) { calls.end() }.buttonStyle(.borderedProminent).tint(AppPalette.danger).accessibilityIdentifier("call.end")
                        }
                    }
                }.padding(28).frame(maxWidth: 900)
            }
        }.foregroundStyle(AppPalette.primaryText).interactiveDismissDisabled()
        .onAppear {
            previousIdleTimerSetting = UIApplication.shared.isIdleTimerDisabled
            UIApplication.shared.isIdleTimerDisabled = true
        }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = previousIdleTimerSetting }
    }
}

private struct CallVideo: UIViewRepresentable {
    let track: RTCVideoTrack?
    final class Coordinator { var track: RTCVideoTrack? }
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> RTCMTLVideoView { let view = RTCMTLVideoView(frame: .zero); view.videoContentMode = .scaleAspectFit; return view }
    func updateUIView(_ view: RTCMTLVideoView, context: Context) {
        if context.coordinator.track !== track {
            context.coordinator.track?.remove(view); track?.add(view); context.coordinator.track = track
        }
    }
    static func dismantleUIView(_ view: RTCMTLVideoView, coordinator: Coordinator) { coordinator.track?.remove(view) }
}
