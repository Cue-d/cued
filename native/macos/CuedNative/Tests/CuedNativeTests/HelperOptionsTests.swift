import XCTest
@testable import CuedNative

final class HelperOptionsTests: XCTestCase {
  private func assertInvalid<T>(
    _ expression: @autoclosure () throws -> T, _ message: String,
    file: StaticString = #filePath, line: UInt = #line
  ) {
    XCTAssertThrowsError(try expression(), file: file, line: line) { error in
      XCTAssertEqual((error as? CLIError)?.errorDescription, message, file: file, line: line)
    }
  }

  func testWatchPathsAndDumpDefaults() throws {
    let messages = try IMessageDumpOptions.parse([])
    let calls = try CallHistoryDumpOptions.parse([])
    XCTAssertEqual(messages.dbPath, appMessagesDBPath)
    XCTAssertEqual(calls.dbPath, defaultCallHistoryDBPath)
    XCTAssertEqual(calls.chatDBPath, appMessagesDBPath)
    XCTAssertEqual([messages.limit, calls.limit], [500, 500])
    XCTAssertEqual([messages.afterRowID, messages.mutationsAfterRowID, calls.afterPK], [0, 0, 0])
    XCTAssertEqual(try watchDatabasePath([], defaultPath: "default"), "default")
    XCTAssertEqual(try watchDatabasePath(["--db-path", "db"], defaultPath: "default"), "db")
    assertInvalid(try watchDatabasePath(["--limit"], defaultPath: "db"), "unknown option: --limit")
    assertInvalid(try watchDatabasePath(["--db-path"], defaultPath: "db"), "--db-path requires a value")
  }

  func testDumpOptionsPreserveOrderAndValidateEveryOccurrence() throws {
    let args = ["imessage", "dump", "--after-rowid", "8", "--mutations-after-rowid", "3",
                "--db-path", "chat db", "--limit", "5", "--limit", "7"]
    let messages = try IMessageDumpOptions.parse(args.dropFirst(2))
    XCTAssertEqual(messages.dbPath, "chat db")
    XCTAssertEqual([messages.afterRowID, messages.mutationsAfterRowID, messages.limit], [8, 3, 7])
    let calls = try CallHistoryDumpOptions.parse([
      "--after-pk", "2", "--chat-db-path", "chat", "--db-path", "calls", "--limit", "10",
    ])
    XCTAssertEqual([calls.dbPath, calls.chatDBPath], ["calls", "chat"])
    XCTAssertEqual([calls.afterPK, calls.limit], [2, 10])
    assertInvalid(try CallHistoryDumpOptions.parse(["--after-rowid", "0"]), "unknown option: --after-rowid")
    assertInvalid(try IMessageDumpOptions.parse(["--limit", "x", "--limit", "5"]), "--limit requires an integer")
    assertInvalid(try CallHistoryDumpOptions.parse(["--after-pk"]), "--after-pk requires an integer")
    assertInvalid(
      try IMessageDumpOptions.parse(["--mutations-after-rowid", "-1"]),
      "--mutations-after-rowid requires a nonnegative integer"
    )
  }

  func testSignInRequiresNonemptyFieldsAndKeepsSubtitleOptional() throws {
    let auth = try AuthOpenOptions.parse([
      "--platform", "slack", "--account-key", "work", "--session-id", "1", "--db-path", "db",
    ])
    XCTAssertEqual([auth.platform, auth.accountKey, auth.sessionID, auth.dbPath], ["slack", "work", "1", "db"])
    assertInvalid(try AuthOpenOptions.parse(["--platform", "slack"]), "--account-key is required")
    let qr = try AuthQROptions.parse(["--title", "Sign in", "--uri", "test:qr"])
    XCTAssertEqual([qr.title, qr.subtitle, qr.uri], ["Sign in", "", "test:qr"])
    assertInvalid(try AuthQROptions.parse(["--title", "Title", "--uri", ""]), "--uri is required")
  }
}
