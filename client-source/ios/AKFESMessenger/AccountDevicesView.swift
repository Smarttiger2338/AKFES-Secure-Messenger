import SwiftUI

struct AccountDevicesView: View {
    let session: AuthSession
    @Environment(\.dismiss) private var dismiss
    @State private var devices: [AccountDevice] = []
    @State private var target: AccountDevice?
    @State private var confirmingRemoval = false
    @State private var password = ""
    @State private var busy = false
    @State private var notice: String?
    @State private var approvalPolicy: Bool?

    var body: some View {
        NavigationStack {
            List {
                if let notice { Text(notice).font(.callout) }
                if let enabled = approvalPolicy ?? session.arduinoDeviceApproval {
                    Section("새 기기 로그인") {
                        LabeledContent("Arduino 2차 인증", value: enabled ? "사용 중" : "꺼짐")
                        Text("변경하려면 등록된 보드를 Mac이나 Windows에 연결하고, AKFES 앱의 기기 관리를 여세요. USB 직렬 연결을 지원하는 브라우저에서도 변경할 수 있습니다.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
                ForEach(devices) { device in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(device.name ?? "기기")
                            Text(device.isCurrent ? "이 기기" : device.status == "revoked" ? "연결 해제됨" :
                                 device.status == "approved" ? "로그인 기기" : "로그인 확인 대기")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if !device.isCurrent && device.status != "revoked" {
                            Button("연결 해제", role: .destructive) {
                                password = ""
                                target = device
                                confirmingRemoval = true
                            }
                            .disabled(busy)
                        }
                    }
                }
                if busy { ProgressView() }
            }
            .navigationTitle("기기 관리")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button { Task { await reload() } } label: { Image(systemName: "arrow.clockwise") }
                        .accessibilityLabel("기기 목록 새로고침").disabled(busy)
                }
            }
            .task { await reload() }
            .alert("기기 연결을 해제할까요?", isPresented: $confirmingRemoval, presenting: target) { device in
                SecureField("계정 비밀번호", text: $password).textContentType(.password)
                Button("취소", role: .cancel) { password = "" }
                Button("연결 해제", role: .destructive) {
                    let confirmation = password
                    password = ""
                    Task { await remove(device, password: confirmation) }
                }.disabled(password.isEmpty)
            } message: { device in
                Text("\(device.name ?? "선택한 기기")의 세션을 종료하고 해당 기기의 접근을 차단합니다.")
            }
        }
    }

    @MainActor private func reload() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let api = try APIClient()
            devices = try await api.accountDevices(session: session)
            approvalPolicy = try await api.deviceStatus(token: session.token).arduinoDeviceApproval
            notice = nil
        } catch { notice = error.localizedDescription }
    }

    @MainActor private func remove(_ device: AccountDevice, password: String) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try await APIClient().revokeDevice(device.id, password: password, session: session)
            devices.removeAll { $0.id == device.id }
            notice = "기기 연결을 해제했습니다."
        } catch APIRequestError.http(409, "Disable new-device Arduino approval before removing the last enrolled device") {
            notice = "마지막 보드가 등록된 기기입니다. 보드를 사용할 수 있는 기기에서 새 기기 2차 인증을 먼저 끄세요."
        } catch APIRequestError.http(403, "Incorrect account password") {
            notice = "계정 비밀번호를 확인하고 다시 시도하세요."
        } catch { notice = error.localizedDescription }
    }
}

struct ArduinoSetupGuide: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section("보드 등록") {
                    Text("펌웨어가 준비된 Windows용 AKFES에서 같은 계정으로 로그인하세요. Arduino를 USB로 연결하고 Arduino 메뉴에서 첫 보드를 등록하세요.")
                }
                Section("비밀채팅 사용") {
                    Text("등록한 보드를 컴퓨터에 연결해 AKFES 앱이나 USB 직렬 연결을 지원하는 브라우저에서 비밀 메시지와 파일을 여세요. iPhone과 iPad에서는 일반 대화를 이용할 수 있습니다.")
                }
                Section("새 기기 로그인") {
                    Text("보드를 로그인 2차 인증에도 쓰려면 등록한 뒤 기기 관리에서 별도로 켜세요. 기본값은 꺼짐입니다.")
                }
            }
            .navigationTitle("Arduino 비밀채팅")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("완료") { dismiss() } } }
        }
    }
}
