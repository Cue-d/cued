import SwiftUI

extension RootView {
  var platformsPage: some View {
    let sources = viewModel.platformConfigurations.filter { $0.platform != "phone_calls" }
    return pageContainer {
      VStack(alignment: .leading, spacing: 6) {
        Text("Sources").font(.largeTitle.weight(.semibold))
        Text("Choose which accounts sync to this Mac.")
          .foregroundStyle(.secondary)
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      if sources.isEmpty {
        Text(viewModel.hasLoadedSnapshot ? "No sources available" : "Loading sources…")
          .foregroundStyle(.secondary)
      } else {
        card(spacing: 0, padding: 0) {
          ForEach(sources) { source in
            if source.id != sources.first?.id { Divider() }
            platformCard(source).padding(14)
          }
        }
      }
    }
  }
}
