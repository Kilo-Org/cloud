@main struct AppleModelStreamDeltaTests {
  static func main() {
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "", to: "hello") == "hello")
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "", to: "") == "")
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "hello", to: "hello") == "")
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "hello", to: "hello world") == " world")
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "hello", to: "hell") == nil)
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "hello", to: "hallo world") == nil)
    // Canonically equivalent rewrites of the prefix are still non-append-only.
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "\u{E9}", to: "e\u{301}") == nil)
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "e\u{301}", to: "\u{E9}") == nil)
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "abc", to: "ab") == nil)
    // A later snapshot may add a combining mark to the previous final character.
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "e", to: "e\u{301}") == "\u{301}")
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "cafe", to: "cafe\u{301}") == "\u{301}")
    // Multi-byte UTF-8 suffixes decode only the appended characters.
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "a", to: "a🙂") == "🙂")
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "🙂", to: "🙂👍") == "👍")
    precondition(AppleModelStreamDelta.appendOnlyDelta(from: "🙂", to: "🙃") == nil)
    // Streaming a grapheme one UTF-8 fragment at a time preserves exact deltas.
    let full = "he\u{301}llo 🌍"
    var built = ""
    for character in full {
      let next = built + String(character)
      let delta = AppleModelStreamDelta.appendOnlyDelta(from: built, to: next)
      precondition(delta == String(character))
      built = next
    }
    precondition(built == full)
    print("AppleModelStreamDelta: all checks passed")
  }
}
