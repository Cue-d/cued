import SwiftUI

extension RootView {
  var applicationPage: some View {
    let summary = viewModel.relationshipSummary
    let sources = viewModel.platformConfigurations.filter {
      $0.platform != "phone_calls" && (!$0.accounts.isEmpty || $0.needsPermission)
    }
    return pageContainer {
      VStack(alignment: .leading, spacing: 8) {
        Text("On this Mac").font(.largeTitle.weight(.semibold))
        indexStatus
          .foregroundStyle(.secondary)
          .accessibilityElement(children: .combine)
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      card {
        HStack(spacing: 18) {
          total("Messages", summary.messages)
          Divider()
          total("Contacts", summary.contacts)
          Divider()
          total("Phone calls", summary.phoneCalls)
        }
        .fixedSize(horizontal: false, vertical: true)
      }

      HStack {
        Text("Sources").font(.title2.weight(.semibold))
        Spacer()
        Button("Manage sources") { viewModel.currentPage = RootPage.platforms.rawValue }
      }
      .padding(.top, 8)
      if !sources.isEmpty {
        card(spacing: 0, padding: 0) {
          ForEach(sources) { source in
            if source.id != sources.first?.id { Divider().padding(.leading, 58) }
            sourceLine(source)
          }
        }
      } else if viewModel.hasLoadedSnapshot {
        Text("Connect a source to start building your local history.")
          .foregroundStyle(.secondary)
      }
      Label("~/.cued/local.db", systemImage: "lock")
        .font(.caption)
        .foregroundStyle(.secondary)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  @ViewBuilder
  private var indexStatus: some View {
    let summary = viewModel.relationshipSummary
    if viewModel.refreshFailed {
      Label("Couldn’t refresh local status", systemImage: "exclamationmark.triangle")
    } else if !viewModel.hasLoadedSnapshot {
      Label("Checking local history…", systemImage: "clock")
    } else if summary.source == "unavailable" {
      Label("Local counts unavailable", systemImage: "questionmark.circle")
    } else if summary.source == "menu_bar_cache" {
      let pending = summary.pendingProjectionEvents
      Label(pending > 0 ? "Last saved counts · \(formatCount(pending)) pending" : "Showing the last saved counts", systemImage: "clock")
    } else if summary.pendingProjectionEvents > 0 {
      Label("Processing \(formatCount(summary.pendingProjectionEvents)) changes", systemImage: "arrow.triangle.2.circlepath")
    } else {
      Label("No changes waiting for processing", systemImage: "checkmark.circle")
    }
  }

  private func total(_ title: String, _ count: Int) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(viewModel.hasLoadedSnapshot && viewModel.relationshipSummary.source != "unavailable" ? formatCount(count) : "—")
        .font(.system(size: 27, weight: .semibold, design: .rounded))
        .monospacedDigit()
        .lineLimit(1)
        .minimumScaleFactor(0.65)
      Text(title).foregroundStyle(.secondary)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }

  private func sourceLine(_ source: PlatformConfig) -> some View {
    let state = SourceState(source)
    return HStack(spacing: 12) {
      PlatformIcon(platform: source.platform)
        .scaleEffect(0.7)
        .frame(width: 28, height: 28)
      Text(source.title).fontWeight(.medium)
      Spacer()
      Text(sourceDetail(source))
        .monospacedDigit()
        .foregroundStyle(.secondary)
      HStack(spacing: 6) {
        Image(systemName: state.symbol).foregroundStyle(state.tint)
        Text(state.rawValue)
      }
      .frame(width: 124, alignment: .leading)
    }
    .font(.callout)
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .accessibilityElement(children: .combine)
  }

  private func sourceDetail(_ source: PlatformConfig) -> String {
    let stats = source.accounts.compactMap(\.projectionStats)
    let messages = stats.reduce(0) { $0 + $1.projectedMessages }
    let contacts = stats.reduce(0) { $0 + $1.projectedContacts }
    if messages > 0 && contacts > 0 { return "\(formatCount(messages)) messages · \(formatCount(contacts)) contacts" }
    if messages > 0 { return "\(formatCount(messages)) messages" }
    if contacts > 0 { return "\(formatCount(contacts)) contacts" }
    return source.accounts.count > 1 ? "\(source.accounts.count) accounts" : ""
  }
}
