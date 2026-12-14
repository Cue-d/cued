import XCTest
@testable import CuedNative
import Interface

final class LaunchPresentationTests: XCTestCase {
  private func open(completedVersion: String?, afterPermissionRequest: Bool) -> LaunchPresentation {
    launchPresentationForCuedOpen(
      onboardingCompletedVersion: completedVersion,
      hasPermissionRelaunchSetupIntent: afterPermissionRequest,
      savedOnboardingPage: RootPage.useCases.rawValue,
      permissionsPage: RootPage.permissions.rawValue
    )
  }

  func testIncompleteSetupResumesUnlessPermissionsNeedRefresh() {
    XCTAssertEqual(
      open(completedVersion: nil, afterPermissionRequest: false),
      .onboarding(forceActivePermissionRefresh: false, initialPage: RootPage.useCases.rawValue)
    )
    XCTAssertEqual(
      open(completedVersion: nil, afterPermissionRequest: true),
      .onboarding(forceActivePermissionRefresh: true, initialPage: RootPage.permissions.rawValue)
    )
  }

  func testCompletedSetupNeverReplaysOnboarding() {
    XCTAssertEqual(open(completedVersion: "0.1.35", afterPermissionRequest: false), .none)
    XCTAssertEqual(open(completedVersion: "0.1.35", afterPermissionRequest: true), .permissions)
  }
}
