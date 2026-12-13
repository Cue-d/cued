import XCTest
@testable import CuedNative

final class LaunchPresentationTests: XCTestCase {
  func testIncompleteOnboardingShowsFirstOnboardingPage() {
    XCTAssertEqual(
      launchPresentationForCuedOpen(
        onboardingCompletedVersion: nil,
        hasPermissionRelaunchSetupIntent: false,
        savedOnboardingPage: 3,
        permissionsPage: 1
      ),
      .onboarding(forceActivePermissionRefresh: false, initialPage: 3)
    )
  }

  func testAnUpdateKeepsCompletedSetup() {
    XCTAssertEqual(
      launchPresentationForCuedOpen(
        onboardingCompletedVersion: "0.1.35",
        hasPermissionRelaunchSetupIntent: false,
        savedOnboardingPage: 2,
        permissionsPage: 1
      ),
      .none
    )
  }

  func testPermissionsReopenInRegularNavigationAfterSetup() {
    XCTAssertEqual(
      launchPresentationForCuedOpen(
        onboardingCompletedVersion: "0.1.36",
        hasPermissionRelaunchSetupIntent: true,
        savedOnboardingPage: 4,
        permissionsPage: 1
      ),
      .permissions
    )
  }

  func testPermissionRelaunchIntentForcesActivePermissionRefresh() {
    XCTAssertEqual(
      launchPresentationForCuedOpen(
        onboardingCompletedVersion: nil,
        hasPermissionRelaunchSetupIntent: true,
        savedOnboardingPage: 4,
        permissionsPage: 1
      ),
      .onboarding(forceActivePermissionRefresh: true, initialPage: 1)
    )
  }
}
