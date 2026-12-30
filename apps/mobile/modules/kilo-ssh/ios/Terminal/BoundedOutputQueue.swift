import Foundation

/// Coalesces and bounds remote terminal output before posting work onto the
/// iOS main thread.
///
/// At most one drain closure is scheduled on the target queue at a time, and
/// total queued bytes never exceed `maxPendingBytes`. When a burst exceeds the
/// cap, the oldest unrendered bytes are discarded so the latest output (such as
/// the shell prompt) stays visible and the main queue stays bounded.
final class BoundedOutputQueue {
  static let defaultMaxPendingBytes = 1024 * 1024
  static let defaultMaxDrainBytes = 64 * 1024

  private struct CloseSignal {
    let exitStatus: Int?
    let error: String?
  }

  private let maxPendingBytes: Int
  private let maxDrainBytes: Int
  private let scheduleDrain: (@escaping () -> Void) -> Void
  private let deliverData: (Data) -> Void
  private let deliverClosed: (Int?, String?) -> Void

  private let lock = NSLock()
  private var chunks: [Data] = []
  private var headChunkIndex = 0
  private var headOffset = 0
  private var pendingBytes = 0
  private var drainScheduled = false
  private var pendingClose: CloseSignal?
  private var generation: UInt64 = 0
  private(set) var droppedBytes: UInt64 = 0
  private(set) var compactionMovedChunks: UInt64 = 0

  init(
    maxPendingBytes: Int = BoundedOutputQueue.defaultMaxPendingBytes,
    maxDrainBytes: Int = BoundedOutputQueue.defaultMaxDrainBytes,
    scheduleDrain: @escaping (@escaping () -> Void) -> Void,
    deliverData: @escaping (Data) -> Void,
    deliverClosed: @escaping (Int?, String?) -> Void
  ) {
    precondition(maxPendingBytes > 0, "maxPendingBytes must be positive")
    precondition(maxDrainBytes > 0, "maxDrainBytes must be positive")
    self.maxPendingBytes = maxPendingBytes
    self.maxDrainBytes = maxDrainBytes
    self.scheduleDrain = scheduleDrain
    self.deliverData = deliverData
    self.deliverClosed = deliverClosed
  }

  func currentPendingBytes() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return pendingBytes
  }

  func enqueue(_ bytes: Data, expectedGeneration: UInt64? = nil) {
    guard !bytes.isEmpty else {
      return
    }
    var shouldSchedule = false
    var token: UInt64 = 0

    lock.lock()
    if let expectedGeneration, expectedGeneration != generation {
      lock.unlock()
      return
    }
    let retained: Data
    if bytes.count > maxPendingBytes {
      droppedBytes += UInt64(bytes.count - maxPendingBytes)
      retained = Data(bytes.suffix(maxPendingBytes))
    } else {
      retained = bytes
    }
    let overflow = pendingBytes + retained.count - maxPendingBytes
    if overflow > 0 {
      dropOldestLocked(overflow)
    }
    chunks.append(retained)
    pendingBytes += retained.count
    if !drainScheduled {
      drainScheduled = true
      shouldSchedule = true
    }
    token = generation
    lock.unlock()

    if shouldSchedule {
      scheduleDrain { [weak self] in
        self?.drain(token: token)
      }
    }
  }

  func enqueueClose(exitStatus: Int?, error: String?, expectedGeneration: UInt64? = nil) {
    var shouldSchedule = false
    var token: UInt64 = 0

    lock.lock()
    if let expectedGeneration, expectedGeneration != generation {
      lock.unlock()
      return
    }
    if pendingClose != nil {
      lock.unlock()
      return
    }
    pendingClose = CloseSignal(exitStatus: exitStatus, error: error)
    if !drainScheduled {
      drainScheduled = true
      shouldSchedule = true
    }
    token = generation
    lock.unlock()

    if shouldSchedule {
      scheduleDrain { [weak self] in
        self?.drain(token: token)
      }
    }
  }

  /// Drops queued output, invalidates in-flight drains, and returns the new binding generation.
  @discardableResult
  func reset() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    generation &+= 1
    chunks.removeAll(keepingCapacity: false)
    headChunkIndex = 0
    headOffset = 0
    pendingBytes = 0
    pendingClose = nil
    drainScheduled = false
    return generation
  }

  private func drain(token: UInt64) {
    var batch: Data?
    var closeToDeliver: CloseSignal?
    var reschedule = false

    lock.lock()
    guard token == generation else {
      lock.unlock()
      return
    }
    if pendingBytes > 0 {
      let toRead = min(pendingBytes, maxDrainBytes)
      var out = Data()
      out.reserveCapacity(toRead)
      var remaining = toRead
      while remaining > 0, headChunkIndex < chunks.count {
        let head = chunks[headChunkIndex]
        let available = head.count - headOffset
        let take = min(available, remaining)
        let start = head.startIndex + headOffset
        out.append(head[start..<(start + take)])
        remaining -= take
        headOffset += take
        if headOffset >= head.count {
          headChunkIndex += 1
          headOffset = 0
        }
      }
      compactChunksLocked()
      pendingBytes -= out.count
      batch = out
    }
    if pendingBytes > 0 {
      reschedule = true
    } else {
      closeToDeliver = pendingClose
      pendingClose = nil
      drainScheduled = false
    }
    lock.unlock()

    if let batch {
      deliverData(batch)
    }
    if let closeToDeliver {
      deliverClosed(closeToDeliver.exitStatus, closeToDeliver.error)
    }
    if reschedule {
      scheduleDrain { [weak self] in
        self?.drain(token: token)
      }
    }
  }

  private func dropOldestLocked(_ bytesToDrop: Int) {
    var remaining = bytesToDrop
    while remaining > 0, headChunkIndex < chunks.count {
      let head = chunks[headChunkIndex]
      let available = head.count - headOffset
      if available <= remaining {
        headChunkIndex += 1
        headOffset = 0
        pendingBytes -= available
        droppedBytes += UInt64(available)
        remaining -= available
      } else {
        headOffset += remaining
        pendingBytes -= remaining
        droppedBytes += UInt64(remaining)
        remaining = 0
      }
    }
    compactChunksLocked()
  }

  private func compactChunksLocked() {
    if headChunkIndex == 0 {
      return
    }
    if headChunkIndex >= chunks.count {
      chunks.removeAll(keepingCapacity: false)
      headChunkIndex = 0
      headOffset = 0
    } else if headChunkIndex >= 32, headChunkIndex >= chunks.count - headChunkIndex {
      compactionMovedChunks += UInt64(chunks.count - headChunkIndex)
      chunks.removeFirst(headChunkIndex)
      headChunkIndex = 0
    }
  }
}
