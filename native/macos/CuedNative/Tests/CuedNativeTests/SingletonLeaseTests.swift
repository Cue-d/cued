import Foundation
import XCTest
@testable import CuedNative

final class SingletonLeaseTests: XCTestCase {
  @MainActor
  func testLaunchFromAnotherBundleReopensTheOwnerAndRecoversAfterItsExit() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let lock = directory.appendingPathComponent("menu-bar.lock")
    let host = Process()
    host.executableURL = URL(fileURLWithPath: "/bin/sleep")
    host.arguments = ["30"]
    try host.run()
    defer { if host.isRunning { host.terminate() } }
    let owner = SingletonLockMetadata(
      kind: "menu-bar", pid: Int(host.processIdentifier), startedAt: 0,
      updatedAt: Int(Date().timeIntervalSince1970 * 1000), version: "older",
      executablePath: nil, appPath: "/Applications/Cued.app"
    )
    let data = try JSONEncoder().encode(owner)
    try data.write(to: lock)

    var reopens: [Int?] = []
    let duplicate = try acquireMenuBarLease(path: lock.path) { reopens.append($0) }
    XCTAssertNil(duplicate)
    XCTAssertEqual(reopens, [owner.pid])
    XCTAssertTrue(host.isRunning)
    XCTAssertEqual(try Data(contentsOf: lock), data)

    host.terminate()
    host.waitUntilExit()
    let replacement = try XCTUnwrap(acquireMenuBarLease(path: lock.path) { _ in
      XCTFail("An exited host cannot handle a reopen")
    })
    defer { replacement.release() }
    XCTAssertEqual(SingletonLockLease.read(path: lock.path)?.pid, Int(ProcessInfo.processInfo.processIdentifier))
  }

  func testHeartbeatIsVisibleAndPreventsSecondOwner() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let path = directory.appendingPathComponent("menu-bar.lock").path
    let lease = try SingletonLockLease.acquire(path: path, kind: "test", version: nil, probe: { _ in false })
    defer { lease.release() }
    let before = try XCTUnwrap(SingletonLockLease.read(path: path))
    Thread.sleep(forTimeInterval: 0.01)
    lease.heartbeat()
    let after = try XCTUnwrap(SingletonLockLease.read(path: path))
    XCTAssertGreaterThan(after.updatedAt, before.updatedAt)
    XCTAssertEqual(after.pid, before.pid)
    XCTAssertThrowsError(try SingletonLockLease.acquire(path: path, kind: "test", version: nil, probe: { _ in false }))
  }

  func testOldOwnerCannotOverwriteOrRemoveReplacementLease() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let path = directory.appendingPathComponent("menu-bar.lock").path
    let oldLease = try SingletonLockLease.acquire(path: path, kind: "old", version: nil, probe: { _ in false })
    try FileManager.default.removeItem(atPath: path)
    let replacement = try SingletonLockLease.acquire(path: path, kind: "new", version: nil, probe: { _ in false })
    defer { replacement.release() }
    oldLease.heartbeat()
    oldLease.release()
    XCTAssertEqual(SingletonLockLease.read(path: path)?.kind, "new")
  }
}
