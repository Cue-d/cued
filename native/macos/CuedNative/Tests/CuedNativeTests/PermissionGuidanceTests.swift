import XCTest
@testable import Interface

final class PermissionGuidanceTests: XCTestCase {
  private func action(_ key: String, _ status: String) -> PermissionAction {
    permissionAction(
      for: PermissionStatus(key: key, status: status, summary: "", requestFlags: []),
      descriptor: permissionDescriptor(for: key)
    )
  }

  func testPromptablePermissionsUseSettingsAfterDenial() {
    XCTAssertEqual(action("contacts", "unknown"), .requestPrompt)
    XCTAssertEqual(action("contacts", "needs_action"), .guideInSettings)
    XCTAssertEqual(action("messages_automation", "needs_action"), .guideInSettings)
  }

  func testFullDiskAccessAlwaysRequiresSettings() {
    XCTAssertEqual(action("full_disk_access", "unknown"), .guideInSettings)
    XCTAssertEqual(action("full_disk_access", "needs_action"), .guideInSettings)
  }
}
