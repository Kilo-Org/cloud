import Foundation

@main struct TerminalPasteTests {
  static func main() {
    precondition(TerminalPaste.encode("echo hello", bracketed: false) == "echo hello")
    precondition(TerminalPaste.encode("echo hello", bracketed: true) == "\u{1B}[200~echo hello\u{1B}[201~")

    // ESC and C1 controls are removed while ordinary escape-sequence text stays.
    precondition(TerminalPaste.encode("a\u{1B}[31mb\u{85}c", bracketed: false) == "a[31mbc")
    precondition(TerminalPaste.encode("\u{1B}\u{85}", bracketed: true) == "")

    // CRLF and LF become CR; existing CR is preserved.
    precondition(TerminalPaste.encode("a\r\nb\nc\rd", bracketed: false) == "a\rb\rc\rd")

    // Tabs and non-ASCII characters are preserved.
    precondition(TerminalPaste.encode("\tπ", bracketed: true) == "\u{1B}[200~\tπ\u{1B}[201~")

    print("TerminalPaste: all checks passed")
  }
}
