import SwiftUI

extension RootView {
  func platformCard(_ config: PlatformConfig) -> some View {
    let accounts = config.accounts
    let state = SourceState(config)
    let busy = viewModel.pendingAccounts[config.platform] != nil
    let signInPending = busy || accounts.contains { $0.isSigningIn }
    let showsAccounts = config.isRequestable && !accounts.isEmpty
    return VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        PlatformIcon(platform: config.platform)
          .scaleEffect(0.85)
          .frame(width: 34, height: 34)
        VStack(alignment: .leading, spacing: 4) {
          Text(config.title).font(.headline)
          if !showsAccounts {
            Text(platformDescription(for: config))
              .font(.callout)
              .foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        Spacer()
        if config.needsPermission {
          Button("Review access") { viewModel.currentPage = RootPage.permissions.rawValue }
        } else if !config.isConnectable {
          Label(state.rawValue, systemImage: state.symbol)
            .foregroundStyle(state.tint)
            .font(.callout)
        } else if config.supportsMultipleAccounts || accounts.isEmpty {
          let noun = accountNoun(for: config.platform)
          Button(accounts.isEmpty ? "Connect" : "Add \(noun)") { addAccount(config) }
            .disabled(signInPending)
        }
      }

      if viewModel.failedPlatforms.contains(config.platform) {
        Label("Couldn’t confirm the change. Check the account before trying again.", systemImage: "exclamationmark.triangle")
          .font(.callout)
          .foregroundStyle(.orange)
      }

      if showsAccounts {
        ForEach(accounts) { account in
          accountRow(config, account: account)
        }
        .padding(.leading, 46)
        .disabled(busy)
      }

      if let status = viewModel.signInBrowser, status.platform == config.platform {
        if status.isFailed {
          signInBrowserFailure(status) {
            onConnectIntegration(status.platform, status.accountKey)
          }
          .disabled(signInPending)
        } else {
          signInBrowserProgress(status).padding(.leading, 46)
        }
      }
    }
  }

  private func addAccount(_ config: PlatformConfig) {
    if !config.supportsMultipleAccounts {
      guard let account = config.placeholder ?? config.accounts.first else { return }
      onConnectIntegration(account.platform, account.accountKey)
    } else if supportsAutomaticAccountDiscovery(config.platform) {
      onConnectIntegration(config.platform, viewModel.suggestedAccountKey(for: config.platform))
    } else {
      addAccountPrompt = AddAccountPrompt(
        platform: config.platform,
        platformTitle: config.title,
        suggestedAccountKey: viewModel.suggestedAccountKey(for: config.platform)
      )
    }
  }

  private func accountRow(_ config: PlatformConfig, account: IntegrationStatus) -> some View {
    let title = accountTitle(for: config, integration: account)
    let signingIn = account.isSigningIn
    let connected = isConnectedAuthState(account.authState)
    let pending = viewModel.pendingAccounts[config.platform] == account.accountKey
    return HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 3) {
        Text(title).fontWeight(.medium).textSelection(.enabled)
        Text(accountDetail(account, title: title))
          .font(.callout)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
          .textSelection(.enabled)
      }
      Spacer(minLength: 8)
      if pending || signingIn {
        ProgressView().controlSize(.small)
      }
      if config.isConnectable && !signingIn {
        if !connected {
          Button("Reconnect") { onConnectIntegration(account.platform, account.accountKey) }
            .disabled(config.accounts.contains { $0.isSigningIn })
        } else if !account.enabled {
          Button("Resume") { onSetIntegrationEnabled(account.platform, account.accountKey, true) }
        }
      }
      Menu {
        if connected && account.enabled {
          Button("Pause sync") { onSetIntegrationEnabled(account.platform, account.accountKey, false) }
          Divider()
        }
        Button("Remove account…", role: .destructive) {
          removalPrompt = RemovalPrompt(
            platform: config.platform, platformTitle: config.title,
            accountKey: account.accountKey, accountTitle: title
          )
        }
      } label: {
        Image(systemName: "ellipsis.circle")
      }
      .menuStyle(.borderlessButton)
      .menuIndicator(.hidden)
      .fixedSize()
      .accessibilityLabel("Actions for \(title)")
      .help("Manage \(title)")
    }
  }

  private func accountDetail(_ account: IntegrationStatus, title: String) -> String {
    var parts = [String]()
    if !hidesAccountKey(platform: account.platform, accountKey: account.accountKey),
       normalizedTitle(title) != normalizedTitle(account.accountKey) {
      parts.append(account.accountKey)
    }
    if isConnectedAuthState(account.authState) {
      parts.append(account.enabled ? "Connected" : "Sync paused")
    } else {
      parts.append(readableAuthState(account.platform, account.authState))
    }
    if let summary = dataSummary(account) { parts.append(summary) }
    return parts.joined(separator: " · ")
  }

  func accountTitle(
    for configuration: PlatformConfig,
    integration: IntegrationStatus
  ) -> String {
    if hidesAccountKey(platform: integration.platform, accountKey: integration.accountKey) {
      return fallbackAccountTitle(for: configuration.platform, authState: integration.authState)
    }

    let title = integration.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let title, !title.isEmpty {
      return title
    }
    if !hidesAccountKey(platform: integration.platform, accountKey: integration.accountKey) {
      return integration.accountKey
    }
    return fallbackAccountTitle(for: configuration.platform, authState: integration.authState)
  }

  func dataSummary(_ integration: IntegrationStatus) -> String? {
    guard let stats = integration.projectionStats else {
      return nil
    }
    if !isConnectedAuthState(integration.authState) && integration.platform != "whatsapp" {
      return nil
    }

    if stats.projectedMessages > 0 {
      return "\(formatCount(stats.projectedMessages)) messages indexed"
    }
    if stats.projectedContacts > 0 {
      return "\(formatCount(stats.projectedContacts)) contacts indexed"
    }

    let projectedItems =
      stats.projectedContacts + stats.projectedConversations + stats.projectedMessages
    if stats.rawEvents > 0 && projectedItems == 0 {
      return "\(formatCount(stats.rawEvents)) items captured, indexing"
    }
    return nil
  }
}
