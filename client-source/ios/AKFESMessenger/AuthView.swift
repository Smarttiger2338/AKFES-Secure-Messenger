import SwiftUI
import UIKit

struct RootView: View {
    @ObservedObject var auth: AuthStore
    @State private var showingArduinoGuide = false

    var body: some View {
        Group {
            if auth.isRestoring {
                LaunchView()
            } else if let session = auth.session {
                if session.requiresApproval {
                    DeviceApprovalView(auth: auth, session: session)
                } else {
                    ConversationHomeView(session: session) {
                        Task { await auth.logout() }
                    }
                    .id("\(session.userID):\(session.deviceID)")
                    .safeAreaInset(edge: .bottom) {
                        if auth.offersArduinoRegistration {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("비밀채팅에 Arduino를 사용할까요?").font(.headline)
                                Text("일반 대화는 바로 시작할 수 있어요. 보드는 Windows 앱에서 등록합니다.").font(.subheadline)
                                HStack {
                                    Button("Windows 등록 안내") { showingArduinoGuide = true }
                                    Spacer()
                                    Button("건너뛰기") { auth.offersArduinoRegistration = false }
                                        .accessibilityIdentifier("arduino.skip")
                                }
                            }
                            .padding().background(.regularMaterial)
                        }
                    }
                    .sheet(isPresented: $showingArduinoGuide, onDismiss: { auth.offersArduinoRegistration = false }) {
                        ArduinoSetupGuide()
                    }
                }
            } else {
                AuthView(auth: auth)
            }
        }
        .animation(.easeInOut(duration: 0.25), value: auth.session?.deviceID)
    }
}

private struct LaunchView: View {
    var body: some View {
        ZStack {
            AppPalette.background.ignoresSafeArea()
            VStack(spacing: 16) {
                BrandTile(size: 84)
                ProgressView()
                    .tint(AppPalette.secondaryAccent)
                Text("보호된 세션 확인 중")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(AppPalette.tertiaryText)
            }
        }
    }
}

struct AuthView: View {
    @Environment(\.openURL) private var openURL
    @Environment(\.horizontalSizeClass) private var sizeClass
    @ObservedObject var auth: AuthStore
    @State private var mode: AuthMode = .login
    @State private var username = ""
    @State private var password = ""
    @State private var inviteCode = ""
    @FocusState private var focusedField: Field?

    private enum Field { case username, password, invite }

    var body: some View {
        ZStack {
            AppPalette.background.ignoresSafeArea()

            ScrollView {
                let layout = sizeClass == .regular
                    ? AnyLayout(HStackLayout(spacing: 30))
                    : AnyLayout(VStackLayout(spacing: 22))
                layout {
                    brand.frame(maxWidth: 360)
                    accountForm.frame(maxWidth: 408)
                }
                .frame(maxWidth: .infinity)
                .padding(.horizontal, sizeClass == .regular ? 30 : 18)
                .padding(.vertical, 26)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .foregroundStyle(AppPalette.primaryText)
    }

    private var accountForm: some View {
        VStack(alignment: .leading, spacing: 18) {
            introduction

            Picker("계정 작업", selection: $mode) {
                ForEach(AuthMode.allCases) { item in
                    Text(item.rawValue).tag(item)
                }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("auth.mode")
            .onChange(of: mode) {
                auth.message = nil
                password = ""
            }

            fields

            if let message = auth.message {
                notice(message)
                #if AKFES_LOCAL_PHONE
                if message.contains("서버에 연결") {
                    Button("로컬 네트워크 설정 확인") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }
                    .accessibilityIdentifier("auth.network-settings")
                    .font(.footnote)
                    .foregroundStyle(AppPalette.secondaryAccent)
                }
                #endif
            }

            if auth.canRetryRestore {
                Button("기존 로그인 다시 연결") { Task { await auth.retrySessionRestore() } }
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(AppPalette.secondaryAccent)
            }

            Button(action: submitFromKeyboard) {
                HStack(spacing: 8) {
                    if auth.isBusy { ProgressView().tint(AppPalette.onAccent) }
                    Text(auth.isBusy ? "확인 중" : mode.rawValue)
                        .font(.system(size: 16, weight: .semibold))
                }
                .foregroundStyle(AppPalette.onAccent)
                .frame(maxWidth: .infinity, minHeight: 50)
                .background(AppPalette.secondaryAccent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("auth.submit")
            .disabled(auth.isBusy || username.isEmpty || password.isEmpty)
            .opacity(auth.isBusy || username.isEmpty || password.isEmpty ? 0.6 : 1)

            privacyNote
        }
        .padding(22)
        .background(AppPalette.surface, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(AppPalette.line, lineWidth: 1)
        }
    }

    private var brand: some View {
        let layout = sizeClass == .regular
            ? AnyLayout(VStackLayout(spacing: 20))
            : AnyLayout(HStackLayout(spacing: 14))
        return layout {
            BrandTile(size: sizeClass == .regular ? 148 : 54)
            VStack(alignment: .leading, spacing: 2) {
                Text("AKFES Messenger")
                    .font(.title3.weight(.semibold))
                Text("메시지와 파일은 종단간 암호화로 보호됩니다.")
                    .font(.footnote)
                    .foregroundStyle(AppPalette.tertiaryText)
            }
        }
    }

    private var introduction: some View {
        Text(mode == .login ? "로그인" : "계정 만들기")
            .font(.title.weight(.semibold))
            .tracking(-0.6)
            .accessibilityAddTraits(.isHeader)
    }

    private var fields: some View {
        VStack(spacing: 14) {
            AuthField(title: "아이디", icon: "person") {
                TextField("영문·숫자 3자 이상", text: $username)
                    .accessibilityIdentifier("auth.username")
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textContentType(.username)
                    .focused($focusedField, equals: .username)
                    .submitLabel(.next)
                    .onSubmit { focusedField = .password }
            }

            AuthField(title: "비밀번호", icon: "key") {
                SecureField("10자 이상", text: $password)
                    .accessibilityIdentifier("auth.password")
                    .textContentType(mode == .register ? .newPassword : .password)
                    .focused($focusedField, equals: .password)
                    .submitLabel(mode == .register ? .next : .go)
                    .onSubmit {
                        if mode == .register { focusedField = .invite }
                        else { submitFromKeyboard() }
                    }
            }

            if mode == .register {
                AuthField(title: "초대 코드", icon: "envelope.open") {
                    SecureField("관리자에게 받은 코드", text: $inviteCode)
                        .accessibilityIdentifier("auth.invite")
                        .textContentType(.oneTimeCode)
                        .textInputAutocapitalization(.never)
                        .focused($focusedField, equals: .invite)
                        .submitLabel(.go)
                        .onSubmit(submitFromKeyboard)
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .animation(.easeInOut(duration: 0.2), value: mode)
    }

    private func notice(_ text: String) -> some View {
        Label(text, systemImage: text.contains("완료") || text.contains("안전") ? "checkmark.circle" : "info.circle")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(AppPalette.primaryText)
            .lineSpacing(3)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(AppPalette.trustSurface, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
    }

    private var privacyNote: some View {
        HStack(alignment: .top, spacing: 9) {
            Image(systemName: "checkmark.shield")
            Text("비밀번호는 저장하지 않습니다. 장치 개인키와 로그인 세션은 이 기기에만 안전하게 보관됩니다.")
                .lineSpacing(3)
        }
        .font(.system(size: 11))
        .foregroundStyle(AppPalette.tertiaryText)
    }

    private func submitFromKeyboard() {
        guard !auth.isBusy, !username.isEmpty, !password.isEmpty else { return }
        focusedField = nil
        Task {
            await auth.submit(mode: mode, username: username, password: password, inviteCode: inviteCode)
            password = ""
        }
    }
}

private struct AuthField<Content: View>: View {
    let title: String
    let icon: String
    private let content: () -> Content

    init(title: String, icon: String, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.icon = icon
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: icon)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(AppPalette.tertiaryText)
            content()
                .font(.system(size: 16))
                .padding(.horizontal, 15)
                .frame(minHeight: 52)
                .background(AppPalette.background, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .strokeBorder(AppPalette.line, lineWidth: 1)
                }
        }
    }
}

private struct DeviceApprovalView: View {
    @ObservedObject var auth: AuthStore
    let session: AuthSession

    var body: some View {
        ZStack {
            AppPalette.background.ignoresSafeArea()
            VStack(spacing: 24) {
                Spacer()
                Image(systemName: "iphone.and.arrow.forward")
                    .font(.system(size: 54, weight: .light))
                    .foregroundStyle(AppPalette.secondaryAccent)
                VStack(spacing: 9) {
                    Text("장치 승인을 기다리고 있어요")
                        .font(.system(size: 25, weight: .bold))
                    Text(session.arduinoDeviceApproval == true
                         ? "이 계정은 새 기기에 Arduino 확인을 사용합니다. 보드를 사용할 수 있는 기존 로그인 기기에서 ‘기기 관리’를 열고 아래 코드로 이 기기를 승인하세요."
                         : session.bootstrapRequired
                         ? "현재 보안 정책에서는 첫 장치 활성화를\n데스크톱 AKFES에서 완료해야 합니다."
                         : "기존에 승인된 AKFES 장치에서\n이 기기를 확인해 주세요.")
                        .font(.system(size: 14))
                        .multilineTextAlignment(.center)
                        .foregroundStyle(AppPalette.tertiaryText)
                        .lineSpacing(4)
                }

                if let code = session.approvalCode, !code.isEmpty {
                    VStack(spacing: 7) {
                        Text("확인 코드")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(AppPalette.tertiaryText)
                        Text(code)
                            .font(.system(size: 25, weight: .bold, design: .monospaced))
                            .tracking(4)
                    }
                    .padding(.horizontal, 26)
                    .padding(.vertical, 17)
                    .background(.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                }

                if let message = auth.message {
                    Text(message)
                        .font(.system(size: 12))
                        .foregroundStyle(AppPalette.tertiaryText)
                        .multilineTextAlignment(.center)
                }

                Button {
                    Task { await auth.refreshApproval() }
                } label: {
                    Label("승인 상태 다시 확인", systemImage: "arrow.clockwise")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(AppPalette.onAccent)
                        .frame(maxWidth: .infinity, minHeight: 52)
                        .background(AppPalette.secondaryAccent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(auth.isBusy)

                Button("로그인 화면으로") { Task { await auth.logout() } }
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(AppPalette.tertiaryText)
                Spacer()
            }
            .padding(.horizontal, 28)
            .foregroundStyle(AppPalette.primaryText)
        }
    }
}
