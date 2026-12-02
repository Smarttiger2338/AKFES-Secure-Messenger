import UIKit
import UserNotifications

extension Notification.Name {
    static let akfesRemoteNotification = Notification.Name("AKFESRemoteNotification")
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in
            await PushNotificationManager.shared.receivedDeviceToken(token)
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        Task { @MainActor in
            PushNotificationManager.shared.registrationFailed(error)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let userInfo = Self.refreshPayload(notification.request.content.userInfo)
        Task { @MainActor in
            NotificationCenter.default.post(name: .akfesRemoteNotification, object: nil, userInfo: userInfo)
        }
        completionHandler([])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = Self.refreshPayload(response.notification.request.content.userInfo)
        Task { @MainActor in
            NotificationCenter.default.post(name: .akfesRemoteNotification, object: nil, userInfo: userInfo)
        }
        completionHandler()
    }

    nonisolated private static func refreshPayload(_ userInfo: [AnyHashable: Any]) -> [String: String] {
        var payload: [String: String] = [:]
        for key in ["event", "conversation_id"] {
            if let value = userInfo[key] as? String { payload[key] = value }
        }
        return payload
    }
}

@MainActor
final class PushNotificationManager {
    static let shared = PushNotificationManager()

    private var session: AuthSession?
    private var deviceToken: String?
    private(set) var lastError: String?

    private init() {}

    func configure(session: AuthSession?) async {
        self.session = session
        #if AKFES_LOCAL_PHONE
        // The local-device scheme works with a Personal Team and has no APNs entitlement.
        return
        #else
        guard let session, !session.requiresApproval else { return }
        let center = UNUserNotificationCenter.current()
        var settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            do {
                _ = try await center.requestAuthorization(options: [.alert, .badge, .sound])
                settings = await center.notificationSettings()
            } catch {
                lastError = error.localizedDescription
                return
            }
        }
        guard [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus) else { return }
        UIApplication.shared.registerForRemoteNotifications()
        await registerIfReady()
        #endif
    }

    func receivedDeviceToken(_ token: String) async {
        deviceToken = token
        await registerIfReady()
    }

    func registrationFailed(_ error: Error) {
        lastError = error.localizedDescription
    }

    private func registerIfReady() async {
        guard let session, !session.requiresApproval, let deviceToken else { return }
        let environment = (Bundle.main.object(forInfoDictionaryKey: "AKFES_APNS_ENVIRONMENT") as? String)
            == "production" ? "production" : "sandbox"
        do {
            try await APIClient().registerPushToken(
                deviceToken,
                environment: environment,
                session: session
            )
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
    }
}
