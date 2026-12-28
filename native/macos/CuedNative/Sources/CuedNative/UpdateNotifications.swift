import Foundation
import UserNotifications

enum UpdateCommand: Equatable, Sendable {
  case check
  case install(String)

  var arguments: [String] {
    switch self {
    case .check: ["update", "check", "--force"]
    case .install(let version): ["update", "install", "--expected-version", version]
    }
  }
}

@MainActor
final class UpdateNotifications: NSObject, UNUserNotificationCenterDelegate {
  private static let lastVersionKey = "lastPresentedUpdateVersion"
  nonisolated private static let categoryID = "cued.update"
  nonisolated private static let installID = "cued.update.install"
  private let defaults: UserDefaults
  private let authorize: () async throws -> Bool
  private let post: (UNNotificationRequest) async throws -> Void
  private let remove: (String) -> Void
  private let perform: (UpdateCommand) -> Void
  private var observedVersion: String?
  private var delivery: Task<Void, Never>?

  init(
    defaults: UserDefaults,
    authorize: @escaping () async throws -> Bool,
    post: @escaping (UNNotificationRequest) async throws -> Void,
    remove: @escaping (String) -> Void,
    perform: @escaping (UpdateCommand) -> Void
  ) {
    self.defaults = defaults
    self.authorize = authorize
    self.post = post
    self.remove = remove
    self.perform = perform
    observedVersion = defaults.string(forKey: Self.lastVersionKey)
  }

  static func register(perform: @escaping (UpdateCommand) -> Void) -> UpdateNotifications? {
    // The command-line executable may also run outside a notification-capable app bundle.
    guard Bundle.main.bundleURL.pathExtension == "app" else { return nil }
    let center = UNUserNotificationCenter.current()
    let notifications = UpdateNotifications(
      defaults: .standard,
      authorize: { try await center.requestAuthorization(options: [.alert]) },
      post: { try await center.add($0) },
      remove: { identifier in
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
      },
      perform: perform
    )
    center.delegate = notifications
    center.setNotificationCategories([category()])
    return notifications
  }

  static func category() -> UNNotificationCategory {
    let install = UNNotificationAction(
      identifier: installID, title: "Install and Restart", options: [.foreground, .authenticationRequired]
    )
    return UNNotificationCategory(
      identifier: categoryID, actions: [install], intentIdentifiers: [], options: []
    )
  }

  nonisolated private static func identifier(_ version: String) -> String { "\(categoryID).\(version)" }

  // Status snapshots arrive frequently. Only a change of release should start work.
  @discardableResult
  func observe(_ version: String?) -> Task<Void, Never>? {
    guard version != observedVersion else { return nil }
    delivery?.cancel()
    if let previous = observedVersion { remove(Self.identifier(previous)) }
    observedVersion = version
    guard let version, version != defaults.string(forKey: Self.lastVersionKey) else { return nil }

    let task = Task { [weak self] in
      guard let self else { return }
      do {
        guard !Task.isCancelled, try await authorize(), !Task.isCancelled else { return }
        let content = UNMutableNotificationContent()
        content.title = "Cued v\(version) is available"
        content.body = "Choose Install and Restart to update now, or open Cued to review the update."
        content.categoryIdentifier = Self.categoryID
        content.userInfo = ["version": version]
        let identifier = Self.identifier(version)
        try await post(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
        guard !Task.isCancelled else {
          remove(identifier)
          return
        }
        defaults.set(version, forKey: Self.lastVersionKey)
      } catch {
        // Keep the menu available and allow the next launch to retry.
        NSLog("Could not schedule Cued update notification: %@", error.localizedDescription)
      }
    }
    delivery = task
    return task
  }

  func markPresented(_ version: String) {
    delivery?.cancel()
    if let observedVersion { remove(Self.identifier(observedVersion)) }
    observedVersion = version
    defaults.set(version, forKey: Self.lastVersionKey)
  }

  nonisolated static func command(for request: UNNotificationRequest, action: String) -> UpdateCommand? {
    guard request.content.categoryIdentifier == Self.categoryID,
      let version = request.content.userInfo["version"] as? String, !version.isEmpty,
      request.identifier == Self.identifier(version)
    else { return nil }
    switch action {
    case Self.installID: return .install(version)
    case UNNotificationDefaultActionIdentifier: return .check
    default: return nil
    }
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    [.banner, .list]
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
  ) async {
    if let command = Self.command(for: response.notification.request, action: response.actionIdentifier) {
      await MainActor.run { perform(command) }
    }
  }
}
