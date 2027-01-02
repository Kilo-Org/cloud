import Foundation

@main struct TerminalPasteTests {
  static func main() {
    precondition(TerminalPaste.encode("echo hello", bracketed: false) == "echo hello")
    precondition(TerminalPaste.encode("echo hello", bracketed: true) == "\u{1B}[200~echo hello\u{1B}[201~")

    // ESC and C1 controls are removed while ordinary escape-sequence text stays.
    precondition(TerminalPaste.encode("a\u{1B}[31mb\u{85}c", bracketed: false) == "a[31mbc")
    precondition(TerminalPaste.encode("\u{1B}\u{85}", bracketed: true) == "")

    // Other C0 controls and DEL are removed; HT, LF, and CR are not.
    precondition(TerminalPaste.encode("a\u{00}b\u{03}c\u{04}d\u{08}e\u{0B}f\u{0C}g\u{0F}h\u{1A}i\u{1B}j\u{1F}k\u{7F}l", bracketed: false) == "abcdefghijkl")
    precondition(TerminalPaste.encode("\u{03}\u{04}\u{0B}\u{0C}\u{0F}\u{1A}\u{1B}\u{7F}\u{85}", bracketed: true) == "")

    // Stripped scalars do not alter CRLF/LF normalization.
    precondition(TerminalPaste.encode("a\r\u{03}\nb", bracketed: false) == "a\rb")

    // CRLF and LF become CR; existing CR is preserved.
    precondition(TerminalPaste.encode("a\r\nb\nc\rd", bracketed: false) == "a\rb\rc\rd")

    // Tabs and non-ASCII characters are preserved.
    precondition(TerminalPaste.encode("\tπ", bracketed: true) == "\u{1B}[200~\tπ\u{1B}[201~")

    print("TerminalPaste: all checks passed")
  }
}
