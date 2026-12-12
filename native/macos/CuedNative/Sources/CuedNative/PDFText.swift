import Foundation
import PDFKit

struct PDFText: Encodable {
  let text: String
  let truncated: Bool

  // Read the cached file directly. Spotlight may never index Cued's private directory.
  // Bound the page walk even when a document has no text layer.
  static func extract(from url: URL, limit: Int) -> PDFText {
    guard let document = PDFDocument(url: url), !document.isLocked, document.allowsCopying else {
      return PDFText(text: "", truncated: false)
    }
    let pages = min(document.pageCount, 2_000)
    var output = ""
    var remaining = limit
    for index in 0..<pages {
      guard let page = autoreleasepool(invoking: {
        document.page(at: index)?.string?.trimmingCharacters(in: .whitespacesAndNewlines)
      }), !page.isEmpty else { continue }

      // Use UTF-16 units to match the daemon's JavaScript string length.
      let chunk = output.isEmpty ? page : "\n" + page
      let length = chunk.utf16.count
      if length > remaining {
        var prefix = chunk.utf16.prefix(remaining)
        if let last = prefix.last, UTF16.isLeadSurrogate(last) { prefix = prefix.dropLast() }
        output += String(decoding: prefix, as: UTF16.self)
        return PDFText(text: output, truncated: true)
      }
      output += chunk
      remaining -= length
    }
    return PDFText(text: output, truncated: pages < document.pageCount)
  }
}
