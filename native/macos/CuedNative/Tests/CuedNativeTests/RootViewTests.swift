import XCTest
@testable import CuedNative
@testable import Interface

final class RootViewTests: XCTestCase {
  func testOnlyFullDiskAccessIsForwardedToTheCLI() {
    let contacts = permissionKeys(for: ["--contacts"])
    let disk = permissionKeys(for: ["--full-disk-access"])
    let all = permissionKeys(for: ["--all"])
    XCTAssertEqual(contacts, ["contacts"])
    XCTAssertEqual(disk, ["full_disk_access"])
    XCTAssertEqual(all, contacts.union(disk))
    XCTAssertEqual(permissionRequestFlagsExcludingSwiftContacts(for: contacts), [])
    XCTAssertEqual(permissionRequestFlagsExcludingSwiftContacts(for: disk), ["--full-disk-access"])
    XCTAssertEqual(permissionRequestFlagsExcludingSwiftContacts(for: all), ["--full-disk-access"])
  }

  func testActivePermissionRefreshIsForcedForLiveVerifiableRequests() {
    XCTAssertTrue(shouldActivelyRefreshPermissions(for: ["--contacts"]))
    XCTAssertTrue(shouldActivelyRefreshPermissions(for: ["--full-disk-access"]))
    XCTAssertTrue(shouldActivelyRefreshPermissions(for: ["--all"]))
  }

  func testActivePermissionSnapshotRefreshAlsoRefreshesManagedIntegrations() {
    XCTAssertEqual(
      onboardingSnapshotArguments(refreshPermissions: true),
      ["onboarding", "snapshot", "--refresh-managed", "--refresh-permissions"]
    )
    XCTAssertEqual(
      onboardingSnapshotArguments(refreshPermissions: false),
      ["onboarding", "snapshot"]
    )
  }

  func testFastContactsPermissionStatusMapping() {
    XCTAssertEqual(
      RootWindowController.fastContactsPermissionStatus(authorizationStatus: .authorized).status,
      "granted"
    )
    XCTAssertEqual(
      RootWindowController.fastContactsPermissionStatus(authorizationStatus: .notDetermined).status,
      "unknown"
    )
    XCTAssertEqual(
      RootWindowController.fastContactsPermissionStatus(authorizationStatus: .denied).status,
      "needs_action"
    )
    XCTAssertEqual(
      RootWindowController.fastContactsPermissionStatus(authorizationStatus: .restricted).status,
      "needs_action"
    )
  }

  func testFastFullDiskAccessStatusReportsMissingDatabaseAsUnknown() {
    let missingPath = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path

    let status = RootWindowController.fastFullDiskAccessPermissionStatus(messagesDBPath: missingPath)

    XCTAssertEqual(status.key, "full_disk_access")
    XCTAssertEqual(status.status, "unknown")
  }

  func testCodexCLIStatusReportsMissingAuthAndReadyStates() {
    XCTAssertEqual(
      AgentLaunchService.codexCLIStatus(commandPath: nil, loginStatus: nil, output: "").readiness,
      .missing
    )
    XCTAssertEqual(
      AgentLaunchService.codexCLIStatus(commandPath: "/usr/local/bin/codex", loginStatus: 1, output: "not logged in").readiness,
      .notLoggedIn
    )
    XCTAssertEqual(
      AgentLaunchService.codexCLIStatus(commandPath: "/usr/local/bin/codex", loginStatus: 0, output: "Logged in using ChatGPT").readiness,
      .ready
    )
  }

  func testClaudeCodeStatusReportsMissingAuthAndReadyStates() {
    XCTAssertEqual(
      AgentLaunchService.claudeCodeStatus(commandPath: nil, authStatus: nil, output: "").readiness,
      .missing
    )
    XCTAssertEqual(
      AgentLaunchService.claudeCodeStatus(commandPath: "/opt/homebrew/bin/claude", authStatus: 1, output: "Please login").readiness,
      .notLoggedIn
    )
    XCTAssertEqual(
      AgentLaunchService.claudeCodeStatus(commandPath: "/opt/homebrew/bin/claude", authStatus: 0, output: "{\"authenticated\":true}").readiness,
      .ready
    )
  }

  func testAgentLaunchShellPathIncludesUserLocalBins() {
    let path = AgentLaunchService.defaultShellPath("/custom/bin")

    XCTAssertTrue(path.contains("/custom/bin"))
    XCTAssertTrue(path.contains("\(NSHomeDirectory())/.local/bin"))
    XCTAssertTrue(path.contains("\(NSHomeDirectory())/.claude/local"))
    XCTAssertTrue(path.contains("\(NSHomeDirectory())/.npm-global/bin"))
  }

  func testPermissionGuideURLsMatchExpectedSystemSettingsPanes() {
    XCTAssertEqual(
      permissionGuideURL(for: "contacts"),
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts"
    )
    XCTAssertEqual(
      permissionGuideURL(for: "full_disk_access"),
      "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
    )
    XCTAssertEqual(
      permissionGuideURL(for: "messages_automation"),
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"
    )
    XCTAssertNil(permissionGuideURL(for: "missing"))
  }

  func testOnlyFullDiskAccessUsesDragGuide() {
    XCTAssertFalse(permissionGuideUsesDragSource(for: "contacts"))
    XCTAssertTrue(permissionGuideUsesDragSource(for: "full_disk_access"))
    XCTAssertFalse(permissionGuideUsesDragSource(for: "messages_automation"))
  }

  func testPermissionGuideWaitsForTheRequestedPermission() {
    let contacts = PermissionStatus(key: "contacts", status: "granted", summary: "", requestFlags: [])
    func dismissed(_ diskStatus: String) -> Bool {
      let disk = PermissionStatus(key: "full_disk_access", status: diskStatus, summary: "", requestFlags: [])
      return shouldDismissPermissionGuide(activePermissionKey: disk.key, permissions: [contacts, disk])
    }

    XCTAssertFalse(dismissed("unknown"))
    XCTAssertFalse(dismissed("needs_action"))
    XCTAssertTrue(dismissed("granted"))
    XCTAssertTrue(shouldDismissPermissionGuide(activePermissionKey: "full_disk_access", permissions: [contacts]))
  }

  func testPermissionGuideFrameComparisonDetectsResizeWithoutMovement() {
    XCTAssertTrue(
      permissionGuideFrameIsApproximatelyEqual(
        CGRect(x: 120, y: 80, width: 420, height: 126),
        CGRect(x: 120.4, y: 80.4, width: 420.3, height: 126.2)
      )
    )

    XCTAssertFalse(
      permissionGuideFrameIsApproximatelyEqual(
        CGRect(x: 120, y: 80, width: 420, height: 126),
        CGRect(x: 120, y: 80, width: 470, height: 126)
      )
    )
  }

  @MainActor
  func testDiagnosticsOptOutDoesNotBlockSetupOrHideMissingDiskAccess() {
    let viewModel = RootViewModel()
    viewModel.currentPage = RootPage.permissions.rawValue
    viewModel.setPermissionStatus(
      key: "diagnostics", status: "disabled", summary: "Disabled", requestFlags: ["--telemetry-disable"]
    )
    let diagnostics = viewModel.permissionStatuses.first { $0.key == "diagnostics" }
    XCTAssertEqual(diagnostics?.status, "disabled")
    XCTAssertEqual(diagnostics?.requestFlags, ["--telemetry-disable"])

    viewModel.apply(
      permissions: [
        PermissionStatus(key: "contacts", status: "granted", summary: "", requestFlags: ["--contacts"]),
        PermissionStatus(key: "diagnostics", status: "disabled", summary: "", requestFlags: ["--telemetry-enable"]),
      ],
      globalSkill: defaultSkillStatus(),
      relationshipSummary: RelationshipSummary(),
      allIntegrations: [],
      integrations: []
    )
    XCTAssertEqual(viewModel.buttonTitle, "Skip for now")
    viewModel.setPermissionStatus(
      key: "full_disk_access", status: "granted", summary: "", requestFlags: ["--full-disk-access"]
    )
    XCTAssertEqual(viewModel.permissionStatuses.first { $0.key == "diagnostics" }?.status, "disabled")
    XCTAssertEqual(viewModel.buttonTitle, "Continue")
  }
}
