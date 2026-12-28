import AppKit
import UserNotifications
import XCTest
@testable import CuedNative

@MainActor
final class UpdateNotificationsTests: XCTestCase {
  private func store() throws -> UserDefaults {
    let suite = "cued-update-tests.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    addTeardownBlock { UserDefaults.standard.removePersistentDomain(forName: suite) }
    return defaults
  }

  func testAvailableUpdateIsTheFirstTopLevelAction() {
    let store = AppStatusStore(dbPath: "/nonexistent/cued-test.db")
    func actions(_ update: [String: String], active: UpdateCommand? = nil) -> [NSMenuItem] {
      let snapshot = store.parseStatusPayload(["update": update], daemonLockState: (false, nil, nil))
      return MenuBarAppController.primaryMenuItems(snapshot: snapshot, activeUpdate: active)
    }
    let offer = ["availableVersion": "1.2.0"]
    let items = actions(offer)
    XCTAssertEqual(items.map(\.title), ["Update Available: v1.2.0", "Open Cued"])
    XCTAssertNotNil(items.first?.action)
    XCTAssertNil(items.first?.submenu)
    XCTAssertNil(actions(offer, active: .install("1.2.0")).first?.action)
    XCTAssertEqual(actions([:]).map(\.title), ["Open Cued", "Check for Updates"])
    for extra in [["currentVersion": "1.2.0"], ["releaseChannel": "dev"]] {
      XCTAssertEqual(actions(offer.merging(extra) { _, new in new }).last?.title, "Check for Updates")
    }
  }

  func testBackgroundOfferAndExplicitInstallAction() async throws {
    let defaults = try store()
    var posted: [UNNotificationRequest] = []
    var removed: [String] = []
    var permissions = 0
    func makeNotifications() -> UpdateNotifications {
      UpdateNotifications(
        defaults: defaults, authorize: { permissions += 1; return true },
        post: { posted.append($0) }, remove: { removed.append($0) },
        perform: { _ in XCTFail("Delivery must not start the installer") }
      )
    }
    let status = AppStatusStore(dbPath: "/nonexistent/cued-test.db")
    let snapshot = status.parseStatusPayload(
      ["update": ["currentVersion": "1.1.0", "availableVersion": "1.2.0", "releaseChannel": "stable"]],
      daemonLockState: (running: true, pid: nil, updatedAt: nil)
    )
    let notifications = makeNotifications()
    XCTAssertNil(notifications.observe(nil))
    let delivery = notifications.observe(snapshot.availableUpdateVersion)
    XCTAssertNil(notifications.observe("1.2.0"))
    await delivery?.value
    XCTAssertNil(makeNotifications().observe("1.2.0"))
    XCTAssertEqual(permissions, 1)
    XCTAssertEqual(posted.count, 1)
    let request = try XCTUnwrap(posted.first)
    let category = UpdateNotifications.category()
    XCTAssertEqual(request.content.categoryIdentifier, category.identifier)
    XCTAssertTrue(request.content.title.contains("1.2.0"))
    XCTAssertNil(request.trigger)
    let action = try XCTUnwrap(category.actions.first)
    XCTAssertEqual(action.title, "Install and Restart")
    XCTAssertTrue(action.options.contains(.authenticationRequired))
    XCTAssertEqual(
      UpdateNotifications.command(for: request, action: action.identifier)?.arguments,
      ["update", "install", "--expected-version", "1.2.0"]
    )
    XCTAssertEqual(
      UpdateNotifications.command(for: request, action: UNNotificationDefaultActionIdentifier)?.arguments,
      ["update", "check", "--force"]
    )
    XCTAssertNil(UpdateNotifications.command(for: request, action: UNNotificationDismissActionIdentifier))
    XCTAssertNil(UpdateNotifications.command(for: request, action: "unrecognized"))
    let unrelated = UNNotificationRequest(identifier: "other", content: request.content, trigger: nil)
    XCTAssertNil(UpdateNotifications.command(for: unrelated, action: action.identifier))

    await notifications.observe("1.3.0")?.value
    XCTAssertEqual(posted.count, 2)
    XCTAssertEqual(removed, [request.identifier])
    notifications.observe(nil)
    XCTAssertEqual(removed, posted.map(\.identifier))
  }

  func testDeniedPermissionKeepsMenuAndDoesNotRepeatThePrompt() async throws {
    var prompts = 0
    let notifications = UpdateNotifications(
      defaults: try store(), authorize: { prompts += 1; return false },
      post: { _ in XCTFail() }, remove: { _ in }, perform: { _ in XCTFail() }
    )
    let snapshot = AppStatusStore(dbPath: "/nonexistent/cued-test.db").parseStatusPayload(
      ["update": ["availableVersion": "1.2.0"]], daemonLockState: (false, nil, nil)
    )
    await notifications.observe(snapshot.availableUpdateVersion)?.value
    await notifications.observe(snapshot.availableUpdateVersion)?.value
    XCTAssertEqual(prompts, 1)
    XCTAssertEqual(snapshot.updateMenuTitle, "Update Available: v1.2.0")
  }

  func testWithdrawalOrManualReviewCancelsPendingDelivery() async throws {
    let notifications = UpdateNotifications(
      defaults: try store(), authorize: { true }, post: { _ in XCTFail("Stale offer") },
      remove: { _ in }, perform: { _ in XCTFail() }
    )
    let withdrawn = notifications.observe("1.2.0")
    notifications.observe(nil)
    await withdrawn?.value
    let manual = notifications.observe("1.3.0")
    notifications.markPresented("1.3.0")
    await manual?.value
    XCTAssertNil(notifications.observe("1.3.0"))
  }
}
