import SwiftUI

struct ExampleCard: View {
  let example: AgentExampleID
  let isSelected: Bool
  let onSelect: () -> Void

  var body: some View {
    Button(action: onSelect) {
      HStack(spacing: 14) {
        Image(systemName: example.icon)
          .font(.system(size: 18, weight: .medium))
          .foregroundStyle(Color.accentColor)
          .frame(width: 28)
        VStack(alignment: .leading, spacing: 4) {
          Text(example.question)
            .font(.headline)
          Text(example.detail)
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
        Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
          .font(.title3)
          .foregroundStyle(isSelected ? Color.accentColor : Color.secondary.opacity(0.55))
      }
      .padding(16)
      .background {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        shape.fill(isSelected ? Color.accentColor.opacity(0.09) : Color(NSColor.controlBackgroundColor))
          .overlay(shape.strokeBorder(isSelected ? Color.accentColor : Color(NSColor.separatorColor), lineWidth: 1))
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }
}
