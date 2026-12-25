import Foundation

#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

// Streaming snapshots are cumulative: every snapshot must keep the previous
// snapshot as an exact UTF-8 prefix. Comparing contiguous UTF-8 buffers avoids
// generic collection prefix iteration, and decoding only the appended suffix
// avoids rescanning the whole response on every snapshot.
enum AppleModelStreamDelta {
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
