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

    // Coalescing preserves exact Unicode text and order while reducing the
    // emitted event count, and schedules at most one flush per batch.
    precondition(
      AppleModelStreamDelta.coalesceIntervalNanoseconds > 0
        && AppleModelStreamDelta.coalesceIntervalNanoseconds <= 100_000_000
    )
    var coalescer = AppleModelDeltaCoalescer()
    precondition(coalescer.append("") == false)
    precondition(coalescer.received == 0)
    precondition(coalescer.append("he\u{301}") == true)
    precondition(coalescer.append("llo") == false)
    precondition(coalescer.append(" 🌍🙂") == false)
    precondition(coalescer.append("\u{301}") == false)
    precondition(coalescer.flushScheduled)
    precondition(coalescer.received == 4)
    precondition(coalescer.flush() == "he\u{301}llo 🌍🙂\u{301}")
    precondition(!coalescer.flushScheduled)
    precondition(coalescer.flush() == nil)
    precondition(coalescer.emitted == 1)

    // A timer flush emits the pending batch once; a terminal flush emits the
    // next batch before its terminal event, and an empty terminal flush emits none.
    precondition(coalescer.append("next") == true)
    precondition(coalescer.append(" batch") == false)
    precondition(coalescer.flush() == "next batch")
    precondition(coalescer.emitted == 2)
    precondition(coalescer.flush() == nil)
    precondition(coalescer.emitted == 2)
    precondition(coalescer.append("terminal") == true)
    precondition(coalescer.flush() == "terminal")
    precondition(coalescer.emitted == 3)

    // Cancellation, release, retry, and replacement discard pending data so no
    // stale event can escape afterwards.
    precondition(coalescer.append("stale") == true)
    coalescer.cancel()
    precondition(!coalescer.flushScheduled)
    precondition(coalescer.pending == "")
    precondition(coalescer.flush() == nil)
    precondition(coalescer.emitted == 3)

    // Work count: many snapshots in one cadence produce one bridge event.
    var batched = AppleModelDeltaCoalescer()
    var expected = ""
    var schedules = 0
    for index in 0..<200 {
      let fragment = "x\(index)🙂"
      expected += fragment
      if batched.append(fragment) { schedules += 1 }
    }
    let event = batched.flush()
    precondition(event == expected)
    precondition(batched.received == 200)
    precondition(batched.emitted == 1)
    precondition(schedules == 1)
    print("AppleModelStreamDelta: all checks passed")
  }
}
