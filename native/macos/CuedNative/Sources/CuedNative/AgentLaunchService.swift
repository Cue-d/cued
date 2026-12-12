import AppKit
import Foundation
import Interface

enum AgentLaunchService {
  private static let codexBundleIdentifier = "com.openai.codex"

  nonisolated static func targetStatuses() -> [AgentTarget: AgentTargetStatus] {
    let cliStatus = codexCLIStatus()
    return [
      .codexApp: codexAppStatus(cliStatus: cliStatus),
      .codexCLI: cliStatus,
      .claudeCode: claudeCodeStatus(),
    ]
  }

  @MainActor
  static func launch(exampleID: AgentExampleID, target: AgentTarget) async -> AgentLaunchFeedback {
    let status = await Task.detached(priority: .userInitiated) {
      Self.status(for: target)
    }.value
    guard status.readiness == .ready else {
      return AgentLaunchFeedback(
        title: "\(target.title) is not ready",
        detail: status.remediation ?? status.detail,
        isError: true
      )
    }

    let prompt = exampleID.prompt
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(prompt, forType: .string)

    let workspace: String
    do {
      workspace = try exampleWorkspace()
    } catch {
      return AgentLaunchFeedback(
        title: "Couldn’t open a workspace",
        detail: "Paste the copied prompt into your agent on this Mac.",
        isError: true
      )
    }

    switch target {
    case .codexApp:
      return launchCodexApp(workspace: workspace, prompt: prompt)
    case .codexCLI:
      return launchCommandFileAgent(
        title: "Opened Codex CLI",
        command: "cd \(shellEscape(workspace)) && codex \(shellEscape(prompt))"
      )
    case .claudeCode:
      return launchCommandFileAgent(
        title: "Opened Claude Code",
        command: "cd \(shellEscape(workspace)) && claude \(shellEscape(prompt))"
      )
    }
  }

  private nonisolated static func status(for target: AgentTarget) -> AgentTargetStatus {
    switch target {
    case .codexApp:
      return codexAppStatus(cliStatus: codexCLIStatus())
    case .codexCLI:
      return codexCLIStatus()
    case .claudeCode:
      return claudeCodeStatus()
    }
  }

  private nonisolated static func codexAppStatus(cliStatus: AgentTargetStatus) -> AgentTargetStatus {
    guard codexAppExists() else {
      return AgentTargetStatus(
        readiness: .missing,
        detail: "Codex.app was not found on this Mac.",
        remediation: "Install Codex.app, then reopen this page."
      )
    }

    if cliStatus.readiness == .notLoggedIn {
      return AgentTargetStatus(
        readiness: .notLoggedIn,
        detail: "Codex.app is installed, but Codex auth is not ready.",
        remediation: "Open Codex.app or run `codex login` before launching this example."
      )
    }

    return AgentTargetStatus(
      readiness: .ready,
      detail: cliStatus.readiness == .ready
        ? "Codex.app is installed and Codex auth is ready."
        : "Codex.app is installed. CLI auth preflight is unavailable, so the app may ask you to sign in."
    )
  }

  private nonisolated static func codexCLIStatus() -> AgentTargetStatus {
    let commandPath = commandPath("codex")
    let result = runShell("codex login status")
    let output = "\(result?.stdout ?? "")\n\(result?.stderr ?? "")"
    return codexCLIStatus(commandPath: commandPath, loginStatus: result?.status, output: output)
  }

  nonisolated static func codexCLIStatus(
    commandPath: String?,
    loginStatus: Int32?,
    output: String
  ) -> AgentTargetStatus {
    guard commandPath != nil else {
      return AgentTargetStatus(
        readiness: .missing,
        detail: "`codex` was not found on PATH.",
        remediation: "Install Codex CLI or make sure your shell PATH is available to Cued."
      )
    }

    if loginStatus == 0 && output.localizedCaseInsensitiveContains("logged in") {
      return AgentTargetStatus(readiness: .ready, detail: "Codex CLI is authenticated.")
    }

    return AgentTargetStatus(
      readiness: .notLoggedIn,
      detail: "Codex CLI is installed but not authenticated.",
      remediation: "Run `codex login`, then refresh this page."
    )
  }

  private nonisolated static func claudeCodeStatus() -> AgentTargetStatus {
    let commandPath = commandPath("claude")
    let result = runShell("claude auth status")
    let output = "\(result?.stdout ?? "")\n\(result?.stderr ?? "")"
    return claudeCodeStatus(commandPath: commandPath, authStatus: result?.status, output: output)
  }

  nonisolated static func claudeCodeStatus(
    commandPath: String?,
    authStatus: Int32?,
    output: String
  ) -> AgentTargetStatus {
    guard commandPath != nil else {
      return AgentTargetStatus(
        readiness: .missing,
        detail: "`claude` was not found on PATH.",
        remediation: "Install Claude Code or make sure your shell PATH is available to Cued."
      )
    }

    let lowercasedOutput = output.lowercased()
    let notLoggedIn = lowercasedOutput.contains("not logged")
      || lowercasedOutput.contains("please login")
      || lowercasedOutput.contains("not authenticated")
      || lowercasedOutput.contains("no active session")

    if authStatus == 0 && !notLoggedIn {
      return AgentTargetStatus(readiness: .ready, detail: "Claude Code is authenticated.")
    }

    return AgentTargetStatus(
      readiness: .notLoggedIn,
      detail: "Claude Code is installed but not authenticated.",
      remediation: "Run `claude auth login`, then refresh this page."
    )
  }

  private nonisolated static func codexAppExists() -> Bool {
    if FileManager.default.fileExists(atPath: "/Applications/Codex.app") {
      return true
    }
    if FileManager.default.fileExists(atPath: "\(NSHomeDirectory())/Applications/Codex.app") {
      return true
    }
    return runShell("/usr/bin/mdfind 'kMDItemCFBundleIdentifier == \"\(codexBundleIdentifier)\"'")?
      .stdout
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .isEmpty == false
  }

  private nonisolated static func commandPath(_ command: String) -> String? {
    let result = runShell("command -v \(shellEscape(command))")
    guard result?.status == 0 else {
      return nil
    }
    let path = result?.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
    return path?.isEmpty == false ? path : nil
  }

  @MainActor
  private static func launchCodexApp(workspace: String, prompt: String) -> AgentLaunchFeedback {
    var components = URLComponents()
    components.scheme = "codex"
    components.host = "new"
    components.queryItems = [
      URLQueryItem(name: "path", value: workspace),
      URLQueryItem(name: "prompt", value: prompt),
    ]

    guard let url = components.url else {
      return AgentLaunchFeedback(
        title: "Codex App did not open",
        detail: "Could not build the Codex deep link. The prompt is copied as a fallback.",
        isError: true
      )
    }

    if NSWorkspace.shared.open(url) {
      return AgentLaunchFeedback(
        title: "Opened Codex App",
        detail: "Codex opened a new thread with the example prompt."
      )
    }

    return AgentLaunchFeedback(
      title: "Codex App did not open",
      detail: "The prompt is copied. Open Codex manually and paste it into a new session.",
      isError: true
    )
  }

  @MainActor
  private static func launchCommandFileAgent(
    title: String,
    command: String
  ) -> AgentLaunchFeedback {
    do {
      let scriptURL = try writeCommandFile(command: command)
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
      process.arguments = ["-a", "Terminal", scriptURL.path]
      try process.run()
      process.waitUntilExit()
      guard process.terminationStatus == 0 else {
        return AgentLaunchFeedback(
          title: "\(title) failed",
          detail: "Terminal did not open the generated command file. The prompt is copied as a fallback.",
          isError: true
        )
      }
      return AgentLaunchFeedback(
        title: title,
        detail: "Terminal opened with the selected prompt."
      )
    } catch {
      return AgentLaunchFeedback(
        title: "\(title) failed",
        detail: "Could not create the Terminal command file. The prompt is copied as a fallback.",
        isError: true
      )
    }
  }

  private nonisolated static func writeCommandFile(command: String) throws -> URL {
    let directory = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
      .appendingPathComponent("cued-agent-launches", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

    let fileURL = directory.appendingPathComponent("cued-agent-\(UUID().uuidString).command")
    // Use the same search path as the readiness probe, including the Node interpreter.
    let path = shellEnvironment()["PATH"] ?? defaultShellPath("")
    let script = """
      #!/bin/zsh
      \(buildShellCommand(command, environment: ["PATH": path]))
      """
    try script.write(to: fileURL, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fileURL.path)
    return fileURL
  }

  // Packaged installs have no repository. Keep agents out of unrelated projects
  // and away from the directory containing the encrypted database and sessions.
  nonisolated static func exampleWorkspace(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    applicationSupport: URL = URL.applicationSupportDirectory
  ) throws -> String {
    let manager = FileManager.default
    if let configured = trimmedEnvironmentPath(environment, name: "CUED_REPO_PATH"),
       manager.fileExists(atPath: "\(configured)/package.json"),
       manager.fileExists(atPath: "\(configured)/native/macos/CuedNative/Package.swift") {
      return configured
    }

    let directory = applicationSupport.appending(path: "Cued/Examples", directoryHint: .isDirectory)
    try manager.createDirectory(
      at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]
    )
    return directory.path
  }

  private nonisolated static func runShell(_ command: String) -> (status: Int32, stdout: String, stderr: String)? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/zsh")
    process.arguments = ["-c", command]
    process.environment = shellEnvironment()
    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    process.standardOutput = stdoutPipe
    process.standardError = stderrPipe
    do {
      try process.run()
      let deadline = Date().addingTimeInterval(2.5)
      while process.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.03)
      }
      if process.isRunning {
        process.terminate()
        Thread.sleep(forTimeInterval: 0.1)
        if process.isRunning {
          process.interrupt()
        }
        return (124, "", "Timed out running launch readiness command.")
      }
      let stdout = String(data: stdoutPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      let stderr = String(data: stderrPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      return (process.terminationStatus, stdout, stderr)
    } catch {
      return nil
    }
  }

  private nonisolated static func shellEnvironment() -> [String: String] {
    var environment = ProcessInfo.processInfo.environment
    environment["PATH"] = defaultShellPath(environment["PATH"] ?? "")
    return environment
  }

  nonisolated static func defaultShellPath(_ path: String) -> String {
    let defaults = [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "\(NSHomeDirectory())/.local/bin",
      "\(NSHomeDirectory())/.claude/local",
      "\(NSHomeDirectory())/.npm-global/bin",
      "\(NSHomeDirectory())/.nvm/versions/node/v24.4.0/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]
    return ([path] + defaults).filter { !$0.isEmpty }.joined(separator: ":")
  }

}
