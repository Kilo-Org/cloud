enum TerminalPaste {
  /// Sanitizes pasted text for the PTY: strips C0 controls except HT/LF/CR,
  /// DEL, and C1 controls, turns CRLF and LF into CR, and wraps non-empty
  /// output in bracketed paste markers when DECSET 2004 is active.
  static func encode(_ text: String, bracketed: Bool) -> String {
    var scalars: [Unicode.Scalar] = []
    scalars.reserveCapacity(text.unicodeScalars.count)
    var previousWasCR = false

    for scalar in text.unicodeScalars {
      let value = scalar.value
      let isStrippedC0 =
        value <= 0x1F && value != 0x09 && value != 0x0A && value != 0x0D
      if isStrippedC0 || value == 0x7F || (value >= 0x80 && value <= 0x9F) {
        continue
      }
      if scalar == "\r" {
        scalars.append(scalar)
        previousWasCR = true
        continue
      }
      if scalar == "\n" {
        if !previousWasCR {
          scalars.append("\r")
        }
        previousWasCR = false
        continue
      }
      scalars.append(scalar)
      previousWasCR = false
    }

    guard !scalars.isEmpty else {
      return ""
    }

    let body = String(String.UnicodeScalarView(scalars))
    if bracketed {
      return "\u{1B}[200~" + body + "\u{1B}[201~"
    }
    return body
  }
}
