import SwiftUI

@main
struct AKFESMessengerApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var auth = AuthStore()

    var body: some Scene {
        WindowGroup {
            RootView(auth: auth)
                .preferredColorScheme(.dark)
                .tint(AppPalette.secondaryAccent)
                .task(id: auth.session) {
                    await PushNotificationManager.shared.configure(session: auth.session)
                }
                .onChange(of: scenePhase) {
                    if scenePhase == .active { Task { await auth.refreshSessionIfNeeded() } }
                }
        }
    }
}
