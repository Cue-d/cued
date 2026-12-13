import AppKit
import SwiftUI

extension RootView {
  var useCasesPage: some View {
    let availability = ExampleAvailability(
      hasSnapshot: viewModel.hasLoadedSnapshot,
      summary: viewModel.relationshipSummary,
      sources: viewModel.platformConfigurations
    )
    let targets = readyExampleTargets(viewModel.agentTargetStatuses)
    return pageContainer {
      Text(viewModel.isOnboarding ? "Ask your first question" : "Ask your agent")
        .font(.largeTitle.weight(.semibold))

      exampleStatus(availability)
        .font(.body)
        .foregroundStyle(.secondary)

      VStack(spacing: 10) {
        ForEach(AgentExampleID.allCases) { example in
          ExampleCard(example: example, isSelected: selectedExample == example) {
            selectedExample = example
            viewModel.clearAgentLaunchFeedback()
          }
        }
      }
      .disabled(viewModel.isLaunchingExample)

      HStack(spacing: 10) {
        if case .available = availability {
          ForEach(targets) { target in
            Button {
              viewModel.clearAgentLaunchFeedback()
              onLaunchAgentExample(selectedExample, target)
            } label: {
              Text("Open in \(target.title)")
            }
            .buttonStyle(PermissionActionButtonStyle(variant: .prominent))
          }
        }

        Button(action: copyExample) {
          Label("Copy prompt", systemImage: "doc.on.doc")
        }
        .buttonStyle(PermissionActionButtonStyle(variant: .secondary))
      }
      .disabled(viewModel.isLaunchingExample)

      if let feedback = viewModel.agentLaunchFeedback {
        agentLaunchFeedback(feedback)
      } else if case .available = availability, targets.isEmpty {
        if viewModel.agentTargetStatuses.values.contains(where: { $0.readiness == .unknown }) {
          Text("Checking for installed agents…").foregroundStyle(.secondary)
        } else {
          Text("Sign in to Codex or Claude Code, or paste the prompt into any agent with local CLI access.")
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
        }
      }

      Text("These prompts request read-only access. Your agent may share message content with its provider.")
        .font(.caption)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)

      DisclosureGroup("Preview full prompt") {
        Text(selectedExample.prompt)
          .font(.callout)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.top, 6)
      }
      .frame(maxWidth: 520)
    }
  }

  @ViewBuilder
  private func exampleStatus(_ availability: ExampleAvailability) -> some View {
    switch availability {
    case .loading:
      Text("Checking for local messages…")
    case .needsSource, .waitingForMessages:
      HStack {
        Text(availability == .needsSource
          ? "Connect a messaging account to try these questions."
          : "No local messages yet. You can copy a question for later.")
        Button("View sources") {
          withAnimation { viewModel.currentPage = RootPage.platforms.rawValue }
        }
        .buttonStyle(.link)
        .foregroundStyle(Color.accentColor)
      }
    case .available(let count):
      Text("\(formatCount(count)) \(count == 1 ? "message" : "messages") on this Mac. Choose a question for your agent.")
    }
  }

  private func copyExample() {
    NSPasteboard.general.clearContents()
    let copied = NSPasteboard.general.setString(selectedExample.prompt, forType: .string)
    viewModel.showAgentLaunchFeedback(AgentLaunchFeedback(
      title: copied ? "Prompt copied" : "Couldn’t copy the prompt",
      detail: copied ? "Paste it into an agent that can run cued on this Mac." : "Try copying again.",
      isError: !copied
    ))
  }

  func agentLaunchFeedback(_ feedback: AgentLaunchFeedback) -> some View {
    HStack(spacing: 10) {
      Image(systemName: feedback.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
        .foregroundStyle(feedback.isError ? Color.orange : Color.green)
      VStack(alignment: .leading, spacing: 2) {
        Text(feedback.title)
          .font(.subheadline.weight(.semibold))
        Text(feedback.detail)
          .font(.caption)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
          .textSelection(.enabled)
      }
      Spacer(minLength: 0)
    }
    .padding(12)
    .background(rowBackground(cornerRadius: 14))
  }

}
