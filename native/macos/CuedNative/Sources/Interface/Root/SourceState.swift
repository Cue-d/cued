import SwiftUI

extension IntegrationStatus {
  public var isSigningIn: Bool { authState == "requested" || authState == "in_progress" }
}

enum SourceState: String {
  case access = "Needs access"
  case unavailable = "Unavailable"
  case attention = "Check account"
  case signingIn = "Signing in"
  case partial = "Partly paused"
  case paused = "Paused"
  case connected = "Connected"
  case available = "Not connected"

  init(_ config: PlatformConfig) {
    let accounts = config.accounts
    if config.needsPermission {
      self = .access
    } else if ["unsupported", "requires_helper"].contains(config.capability.availability) {
      self = .unavailable
    } else if accounts.contains(where: { $0.enabled && ["needs_auth", "failed", "blocked", "check_failed", "cancelled"].contains($0.authState) }) {
      self = .attention
    } else if accounts.contains(where: \.isSigningIn) {
      self = .signingIn
    } else if accounts.contains(where: { !$0.enabled }) {
      self = accounts.contains { $0.enabled && isConnectedAuthState($0.authState) } ? .partial : .paused
    } else if !accounts.isEmpty && accounts.allSatisfy({ isConnectedAuthState($0.authState) }) {
      self = .connected
    } else {
      self = .available
    }
  }

  var symbol: String {
    switch self {
    case .connected: return "checkmark.circle.fill"
    case .signingIn: return "arrow.triangle.2.circlepath"
    case .partial, .paused: return "pause.circle"
    case .access, .attention: return "exclamationmark.triangle.fill"
    case .available, .unavailable: return "minus.circle"
    }
  }

  var tint: Color {
    switch self {
    case .connected: return .green
    case .access, .attention: return .orange
    default: return .secondary
    }
  }
}
