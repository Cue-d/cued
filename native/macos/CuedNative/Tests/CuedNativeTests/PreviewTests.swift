import Foundation
import XCTest
@testable import Interface
@testable import PreviewSupport

final class PreviewTests: XCTestCase {
  func testPreviewLookupPreservesPageWhenResizing() throws {
    let size = CGSize(width: 700, height: 800)
    let preview = try XCTUnwrap(Preview.previewCase(named: "platforms-mixed", size: size))
    XCTAssertEqual(preview.name, "platforms-mixed")
    XCTAssertEqual(preview.page, RootPage.platforms.rawValue)
    XCTAssertEqual(preview.size, size)
    XCTAssertNil(Preview.previewCase(named: "missing"))
  }

  @MainActor
  func testRendersEveryPageWithoutOverwritingFixtures() throws {
    let outputDirectory = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: outputDirectory) }

    let results = try Preview.renderAll(outputDirectory: outputDirectory)
    XCTAssertEqual(results.count, Preview.cases.count)
    XCTAssertEqual(Set(results.map(\.url)).count, results.count)
    XCTAssertEqual(Set(results.map(\.previewCase.page)), Set(RootPage.allCases.map(\.rawValue)))
    for result in results {
      XCTAssertGreaterThanOrEqual(result.metrics.width, Int(result.previewCase.size.width))
      XCTAssertGreaterThanOrEqual(result.metrics.height, Int(result.previewCase.size.height))
      XCTAssertTrue(result.metrics.isVisuallyNonBlank, "\(result.previewCase.name) rendered blank")
      XCTAssertTrue(FileManager.default.fileExists(atPath: result.url.path))
    }
  }
}
