import Foundation

let defaultCallHistoryDBPath =
  FileManager.default.homeDirectoryForCurrentUser
  .appendingPathComponent("Library/Application Support/CallHistoryDB/CallHistory.storedata").path

private extension ArraySlice where Element == String {
  mutating func takeValue(for flag: String) throws -> String {
    guard let value = popFirst() else {
      throw CLIError.invalidOption("\(flag) requires a value")
    }
    return value
  }

  mutating func takeInteger(for flag: String) throws -> Int {
    guard let raw = popFirst(), let value = Int(raw) else {
      throw CLIError.invalidOption("\(flag) requires an integer")
    }
    return value
  }
}

func watchDatabasePath(_ arguments: ArraySlice<String>, defaultPath: String) throws -> String {
  var flags = arguments
  var path = defaultPath
  while let flag = flags.popFirst() {
    guard flag == "--db-path" else {
      throw CLIError.invalidOption("unknown option: \(flag)")
    }
    path = try flags.takeValue(for: flag)
  }
  return path
}

struct IMessageDumpOptions {
  var dbPath: String = appMessagesDBPath
  var afterRowID = 0
  var mutationsAfterRowID = 0
  var limit = 500

  static func parse(_ arguments: ArraySlice<String>) throws -> Self {
    var flags = arguments
    var options = Self()
    while let flag = flags.popFirst() {
      switch flag {
      case "--db-path": options.dbPath = try flags.takeValue(for: flag)
      case "--after-rowid": options.afterRowID = try flags.takeInteger(for: flag)
      case "--limit": options.limit = try flags.takeInteger(for: flag)
      case "--mutations-after-rowid":
        guard let raw = flags.popFirst(), let value = Int(raw), value >= 0 else {
          throw CLIError.invalidOption("--mutations-after-rowid requires a nonnegative integer")
        }
        options.mutationsAfterRowID = value
      default: throw CLIError.invalidOption("unknown option: \(flag)")
      }
    }
    return options
  }
}

struct CallHistoryDumpOptions {
  var dbPath: String = defaultCallHistoryDBPath
  var chatDBPath: String = appMessagesDBPath
  var afterPK = 0
  var limit = 500

  static func parse(_ arguments: ArraySlice<String>) throws -> Self {
    var flags = arguments
    var options = Self()
    while let flag = flags.popFirst() {
      switch flag {
      case "--db-path": options.dbPath = try flags.takeValue(for: flag)
      case "--chat-db-path": options.chatDBPath = try flags.takeValue(for: flag)
      case "--after-pk": options.afterPK = try flags.takeInteger(for: flag)
      case "--limit": options.limit = try flags.takeInteger(for: flag)
      default: throw CLIError.invalidOption("unknown option: \(flag)")
      }
    }
    return options
  }
}

struct AuthOpenOptions {
  var platform = ""
  var accountKey = ""
  var sessionID = ""
  var dbPath = ""

  static func parse(_ arguments: ArraySlice<String>) throws -> Self {
    var flags = arguments
    var options = Self()
    while let flag = flags.popFirst() {
      switch flag {
      case "--platform": options.platform = try flags.takeValue(for: flag)
      case "--account-key": options.accountKey = try flags.takeValue(for: flag)
      case "--session-id": options.sessionID = try flags.takeValue(for: flag)
      case "--db-path": options.dbPath = try flags.takeValue(for: flag)
      default: throw CLIError.invalidOption("unknown option: \(flag)")
      }
    }
    guard !options.platform.isEmpty else { throw CLIError.invalidOption("--platform is required") }
    guard !options.accountKey.isEmpty else { throw CLIError.invalidOption("--account-key is required") }
    guard !options.sessionID.isEmpty else { throw CLIError.invalidOption("--session-id is required") }
    guard !options.dbPath.isEmpty else { throw CLIError.invalidOption("--db-path is required") }
    return options
  }
}

struct AuthQROptions {
  var title = ""
  var subtitle = ""
  var uri = ""

  static func parse(_ arguments: ArraySlice<String>) throws -> Self {
    var flags = arguments
    var options = Self()
    while let flag = flags.popFirst() {
      switch flag {
      case "--title": options.title = try flags.takeValue(for: flag)
      case "--subtitle": options.subtitle = try flags.takeValue(for: flag)
      case "--uri": options.uri = try flags.takeValue(for: flag)
      default: throw CLIError.invalidOption("unknown option: \(flag)")
      }
    }
    guard !options.title.isEmpty else { throw CLIError.invalidOption("--title is required") }
    guard !options.uri.isEmpty else { throw CLIError.invalidOption("--uri is required") }
    return options
  }
}
