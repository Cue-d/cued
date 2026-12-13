import XCTest
@testable import Interface

final class SourceStateTests: XCTestCase {
  private func state(_ rows: [(String, Bool)], availability: String = "available") -> SourceState {
    let capability = CapabilityStatus(availability: availability, setupVisible: true)
    let accounts = rows.enumerated().map { index, row in
      IntegrationStatus(
        platform: "gmail", accountKey: String(index), displayName: nil,
        authState: row.0, enabled: row.1, capability: capability
      )
    }
    return SourceState(PlatformConfig(
      platform: "gmail", title: "Gmail", capability: capability, accounts: accounts,
      placeholder: nil
    ))
  }

  func testOnlyGmailAndSlackUseTemporaryAccountKeys() throws {
    for platform in platformOrder where isRequestablePlatform(platform) {
      let placeholder = fallbackIntegration(for: platform)
      let config = PlatformConfig(
        platform: platform, title: platform, capability: placeholder.capability,
        accounts: [], placeholder: placeholder
      )
      let key = try XCTUnwrap(config.newAccountKey())
      if platform == "gmail" || platform == "slack" {
        XCTAssertTrue(config.supportsMultipleAccounts)
        XCTAssertTrue(key.hasPrefix("pending-\(platform)-"))
        XCTAssertTrue(hidesAccountKey(platform: platform, accountKey: key))
        XCTAssertFalse(hidesAccountKey(platform: platform, accountKey: "work"))
        let pending = IntegrationStatus(
          platform: platform, accountKey: key, displayName: nil, authState: "failed",
          enabled: true, capability: placeholder.capability
        )
        let retry = PlatformConfig(
          platform: platform, title: platform, capability: placeholder.capability,
          accounts: [pending], placeholder: nil
        )
        XCTAssertNotEqual(try XCTUnwrap(retry.newAccountKey()), key)
      } else {
        XCTAssertFalse(config.supportsMultipleAccounts)
        XCTAssertEqual(key, placeholder.accountKey)
      }
    }
  }

  func testMixedAccountsCannotHideAnIssue() {
    let ready = ("authenticated", true)
    let paused = ("authenticated", false)
    XCTAssertEqual(state([ready, paused]), .partial)
    XCTAssertEqual(state([paused]), .paused)
    XCTAssertEqual(state([ready, ("needs_auth", true)]), .attention)
    XCTAssertEqual(state([ready, ("in_progress", true)]), .signingIn)
    XCTAssertEqual(state([ready, ("failed", true), paused]), .attention)
  }

  @MainActor
  func testCommandCompletionDoesNotRequireASnapshotChange() {
    let model = RootViewModel()
    XCTAssertTrue(model.beginAccountChange(platform: "gmail", account: "a"))
    XCTAssertFalse(model.beginAccountChange(platform: "gmail", account: "b"))
    XCTAssertTrue(model.beginAccountChange(platform: "slack", account: "c"))
    model.finishAccountChange(platform: "gmail", succeeded: false)
    XCTAssertTrue(model.failedPlatforms.contains("gmail"))
    XCTAssertEqual(model.pendingAccounts, ["slack": "c"])
    XCTAssertTrue(model.beginAccountChange(platform: "gmail", account: "a"))
    model.finishAccountChange(platform: "gmail", succeeded: true)
    XCTAssertTrue(model.failedPlatforms.isEmpty)
  }

  func testAvailabilityTakesPrecedence() {
    XCTAssertEqual(state([]), .available)
    XCTAssertEqual(state([("authenticated", true)]), .connected)
    XCTAssertEqual(state([("authorized", true)], availability: "requires_permission"), .access)
    XCTAssertEqual(state([], availability: "requires_helper"), .unavailable)
  }
}
