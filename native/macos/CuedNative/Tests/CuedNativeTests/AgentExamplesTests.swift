import XCTest
@testable import CuedNative
@testable import Interface

final class AgentExamplesTests: XCTestCase {
  func testEachQuestionLaunchesTheSameReadOnlyTaskThatTheUserSees() {
    for example in AgentExampleID.allCases {
      XCTAssertTrue(example.prompt.hasPrefix("\(example.question) \(example.detail)"))
      XCTAssertTrue(example.prompt.contains("read-only queries through the local cued CLI"))
      XCTAssertTrue(example.prompt.contains("Do not send anything, change data, sync or repair Cued"))
      XCTAssertFalse(example.prompt.contains("repo"))
      XCTAssertTrue(example.prompt.contains("cued health"))
      XCTAssertTrue(example.prompt.contains("Never count drafts as replies"))
    }
    XCTAssertTrue(AgentExampleID.findFiles.prompt.contains("Do not download or open files"))
  }

  func testSkillInstallRequiresAnExplicitSuccess() {
    XCTAssertNil(SkillInstallResponse.failure((0, #"{"ok":true}"#, "")))
    XCTAssertEqual(SkillInstallResponse.failure((0, #"{"ok":false,"error":"missing npx"}"#, "")), "missing npx")
    XCTAssertNotNil(SkillInstallResponse.failure((0, "", "")))
    XCTAssertEqual(SkillInstallResponse.failure((1, #"{"ok":true}"#, "failed")), "failed")
    XCTAssertNotNil(SkillInstallResponse.failure(nil))
  }

  func testQuestionsOnlyLaunchOnceLocalMessagesAreAvailable() {
    let empty = RelationshipSummary(contacts: 20)
    XCTAssertEqual(ExampleAvailability(hasSnapshot: false, summary: empty, sources: []), .loading)
    XCTAssertEqual(
      ExampleAvailability(hasSnapshot: true, summary: empty, sources: [
        source("contacts"), source("phone_calls"), source("gmail", enabled: false),
        source("slack", auth: "needs_auth"),
      ]),
      .needsSource
    )
    XCTAssertEqual(
      ExampleAvailability(hasSnapshot: true, summary: empty, sources: [source("gmail")]),
      .waitingForMessages
    )
    // A previous sync can still be useful when an account is disconnected.
    XCTAssertEqual(
      ExampleAvailability(hasSnapshot: true, summary: RelationshipSummary(messages: 3), sources: []),
      .available(3)
    )
  }

  func testOnlyReadyAgentTargetsAppearAndCLIIsAFallback() {
    let ready = AgentTargetStatus(readiness: .ready, detail: "")
    let missing = AgentTargetStatus(readiness: .missing, detail: "")
    let signedOut = AgentTargetStatus(readiness: .notLoggedIn, detail: "")
    XCTAssertTrue(readyExampleTargets(defaultAgentTargetStatuses()).isEmpty)
    XCTAssertTrue(readyExampleTargets([.codexApp: missing, .claudeCode: signedOut]).isEmpty)
    XCTAssertEqual(readyExampleTargets([.codexApp: signedOut, .codexCLI: ready]), [.codexCLI])
    XCTAssertEqual(
      readyExampleTargets([.codexApp: ready, .codexCLI: ready, .claudeCode: ready]),
      [.codexApp, .claudeCode]
    )
  }

  func testLaunchWorkspaceIsReusableWithoutACheckout() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let path = try AgentLaunchService.exampleWorkspace(environment: [:], applicationSupport: root)
    XCTAssertEqual(path, root.appendingPathComponent("Cued/Examples").path)
    XCTAssertTrue(FileManager.default.fileExists(atPath: path))
    XCTAssertEqual(
      try AgentLaunchService.exampleWorkspace(environment: ["CUED_REPO_PATH": root.path], applicationSupport: root),
      path
    )
  }

  private func source(_ platform: String, enabled: Bool = true, auth: String = "authenticated") -> PlatformConfig {
    let capability = CapabilityStatus(availability: "available", setupVisible: true)
    let account = IntegrationStatus(
      platform: platform, accountKey: "local", displayName: nil, authState: auth,
      enabled: enabled, capability: capability
    )
    return PlatformConfig(
      platform: platform, title: platform, capability: capability,
      accounts: [account], placeholder: nil, supportsMultipleAccounts: false
    )
  }
}
