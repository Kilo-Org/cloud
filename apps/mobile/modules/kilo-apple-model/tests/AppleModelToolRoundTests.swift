private struct TestEntry {
  let calls: AppleModelNewestToolCall?
}

@main struct AppleModelToolRoundTests {
  static func main() {
    let first = AppleModelNewestToolCall(
      id: "turn-1",
      calls: [PendingToolCall(id: "a", name: "read", arguments: "{\"path\":\"a\"}")]
    )
    let second = AppleModelNewestToolCall(
      id: "turn-2",
      calls: [
        PendingToolCall(id: "b", name: "read", arguments: "{\"path\":\"a\"}"),
        PendingToolCall(id: "c", name: "read", arguments: "{\"path\":\"a\"}"),
      ]
    )
    var cache = AppleModelNewestToolCallCache()
    var entries = [
      TestEntry(calls: first), // history: must stay ignored
      TestEntry(calls: nil),
      TestEntry(calls: second),
    ]
    var serialized = 0
    var inspected = 0

    func newest(history: Int) -> AppleModelNewestToolCall? {
      cache.newest(in: entries, history: history) { entry in
        inspected += 1
        guard let calls = entry.calls else { return nil }
        serialized += 1
        return calls
      }
    }

    precondition(newest(history: 1) == second)
    precondition(inspected == 2)
    precondition(serialized == 1)
    precondition(cache.inspectedEntries == 2)

    // Repeated lookups in the same tool round do not rescan or reserialize.
    precondition(newest(history: 1) == second)
    precondition(inspected == 2)
    precondition(serialized == 1)

    // Only the newly appended entry is inspected.
    entries.append(TestEntry(calls: nil))
    precondition(newest(history: 1) == second)
    precondition(inspected == 3)
    precondition(serialized == 1)

    let third = AppleModelNewestToolCall(
      id: "turn-3",
      calls: [PendingToolCall(id: "d", name: "time", arguments: "{}")]
    )
    entries.append(TestEntry(calls: third))
    precondition(newest(history: 1) == third)
    precondition(inspected == 4)
    precondition(serialized == 2)

    // A rollback clears the cache and rescans the surviving entries.
    entries.removeLast(2)
    precondition(newest(history: 1) == second)
    precondition(inspected == 6)
    precondition(serialized == 3)

    // An explicit reset drops the retained newest entry and rescans from history.
    var cleared = AppleModelNewestToolCallCache()
    precondition(cleared.newest(in: [TestEntry(calls: first)], history: 0) { $0.calls } == first)
    cleared.reset()
    var rescanned = 0
    precondition(
      cleared.newest(in: [TestEntry(calls: nil)], history: 0) { entry in
        rescanned += 1
        return entry.calls
      } == nil
    )
    precondition(rescanned == 1)

    // Entries before the history cursor are ignored entirely.
    var fresh = AppleModelNewestToolCallCache()
    var skipped = 0
    precondition(
      fresh.newest(in: [TestEntry(calls: first), TestEntry(calls: second)], history: 2) { entry in
        skipped += 1
        return entry.calls
      } == nil
    )
    precondition(skipped == 0)
    precondition(fresh.inspectedEntries == 0)

    // The index claims duplicates in FIFO order and returns nil once exhausted.
    let calls = [
      PendingToolCall(id: "a1", name: "read", arguments: "{}"),
      PendingToolCall(id: "b1", name: "time", arguments: "{}"),
      PendingToolCall(id: "a2", name: "read", arguments: "{}"),
      PendingToolCall(id: "a3", name: "read", arguments: "{\"x\":1}"),
    ]
    let index = AppleModelToolCallIndex(calls: calls)
    precondition(index.indexedCalls == 4)
    precondition(index.claim(name: "read", arguments: "{}")?.id == "a1")
    precondition(index.claim(name: "read", arguments: "{}")?.id == "a2")
    precondition(index.claim(name: "read", arguments: "{}") == nil)
    precondition(index.claim(name: "time", arguments: "{}")?.id == "b1")
    precondition(index.claim(name: "read", arguments: "{\"x\":1}")?.id == "a3")
    precondition(index.claim(name: "read", arguments: "{\"x\":1}") == nil)
    precondition(index.claims == 4)
    print("AppleModelToolRound: all checks passed")
  }
}
