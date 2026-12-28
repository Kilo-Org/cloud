// One call of the newest tool-call entry in a session transcript.
struct PendingToolCall: Equatable, Sendable {
  let id: String
  let name: String
  let arguments: String
}

// The calls of the newest tool-call entry this generation wrote.
struct AppleModelNewestToolCall: Equatable, Sendable {
  let id: String
  let calls: [PendingToolCall]
}

// Incrementally scans a session transcript for its newest tool-call entry.
// Entries before `history` were sent by JavaScript and are skipped; each entry
// after it is visited at most once, including while a multi-call round asks
// for the newest entry repeatedly. A transcript rollback (shorter transcript)
// clears the cache so the rolled-back entries are rescanned.
struct AppleModelNewestToolCallCache {
  private var cursor = 0
  private var newest: AppleModelNewestToolCall?
  private(set) var inspectedEntries = 0

  mutating func reset() {
    cursor = 0
    newest = nil
  }

  mutating func newest<C: Collection>(
    in entries: C,
    history: Int,
    toolCalls: (C.Element) -> AppleModelNewestToolCall?
  ) -> AppleModelNewestToolCall? {
    let count = entries.count
    let start = min(max(history, 0), count)
    if cursor > count || cursor < start {
      cursor = start
      newest = nil
    }
    if cursor < count {
      var index = entries.index(entries.startIndex, offsetBy: cursor)
      while index < entries.endIndex {
        inspectedEntries += 1
        if let entryCalls = toolCalls(entries[index]) {
          newest = entryCalls
        }
        index = entries.index(after: index)
        cursor += 1
      }
    }
    return newest
  }
}

// Claims the unclaimed call matching a given name and arguments in transcript
// order. Building the index once makes each claim O(1) amortized, while
// duplicate calls keep the FIFO order of the transcript.
final class AppleModelToolCallIndex {
  private struct Key: Hashable {
    let name: String
    let arguments: String
  }

  private struct Bucket {
    var positions: [Int]
    var head = 0
  }

  private let calls: [PendingToolCall]
  private var buckets: [Key: Bucket]
  private(set) var indexedCalls = 0
  private(set) var claims = 0

  init(calls: [PendingToolCall]) {
    self.calls = calls
    var buckets: [Key: Bucket] = [:]
    for (position, call) in calls.enumerated() {
      let key = Key(name: call.name, arguments: call.arguments)
      buckets[key, default: Bucket(positions: [])].positions.append(position)
    }
    self.buckets = buckets
    indexedCalls = calls.count
  }

  func claim(name: String, arguments: String) -> PendingToolCall? {
    let key = Key(name: name, arguments: arguments)
    guard var bucket = buckets[key], bucket.head < bucket.positions.count else { return nil }
    let call = calls[bucket.positions[bucket.head]]
    bucket.head += 1
    buckets[key] = bucket
    claims += 1
    return call
  }
}
