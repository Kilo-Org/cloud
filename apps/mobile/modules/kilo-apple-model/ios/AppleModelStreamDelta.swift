import Foundation

#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

// Buffers nonempty appended delta fragments until a short timer or a terminal
// boundary flushes them as one bridge event. Keeping the exact string
// concatenation preserves UTF-8 content and order regardless of how the
// provider split snapshots.
struct AppleModelDeltaCoalescer: Equatable {
  private(set) var pending = ""
  private(set) var received = 0
  private(set) var emitted = 0
  private(set) var flushScheduled = false

  mutating func append(_ delta: String) -> Bool {
    guard !delta.isEmpty else { return false }
    pending += delta
    received += 1
    guard !flushScheduled else { return false }
    flushScheduled = true
    return true
  }

  mutating func flush() -> String? {
    flushScheduled = false
    guard !pending.isEmpty else { return nil }
    let text = pending
    pending = ""
    emitted += 1
    return text
  }

  mutating func cancel() {
    flushScheduled = false
    pending = ""
  }
}

// Streaming snapshots are cumulative: every snapshot must keep the previous
// snapshot as an exact UTF-8 prefix. Comparing contiguous UTF-8 buffers avoids
// generic collection prefix iteration, and decoding only the appended suffix
// avoids rescanning the whole response on every snapshot.
enum AppleModelStreamDelta {
  /// Short bounded window before buffered deltas reach JavaScript even when
  /// snapshots stop arriving.
  static let coalesceIntervalNanoseconds: UInt64 = 30_000_000

  static func appendOnlyDelta(from output: String, to next: String) -> String? {
    if output.isEmpty { return next }
    var old = output
    var new = next
    return old.withUTF8 { oldBuffer in
      new.withUTF8 { newBuffer in
        if oldBuffer.count > newBuffer.count { return nil }
        if memcmp(oldBuffer.baseAddress!, newBuffer.baseAddress!, oldBuffer.count) != 0 {
          return nil
        }
        if oldBuffer.count == newBuffer.count { return "" }
        let suffix = UnsafeBufferPointer(rebasing: newBuffer[oldBuffer.count...])
        return String(decoding: suffix, as: UTF8.self)
      }
    }
  }
}
