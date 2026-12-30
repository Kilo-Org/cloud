import Foundation

@main struct BoundedOutputQueueTests {
  static func main() {
    // 1. Burst coalescing and maxPendingBytes cap.
    var scheduled: [() -> Void] = []
    var delivered = Data()
    var closeEvents: [(Int?, String?)] = []

    let queue = BoundedOutputQueue(
      maxPendingBytes: 128,
      maxDrainBytes: 64,
      scheduleDrain: { scheduled.append($0) },
      deliverData: { delivered.append($0) },
      deliverClosed: { closeEvents.append(($0, $1)) }
    )

    var allInput = Data()
    for i in 0..<200 {
      let chunk = Data((0..<10).map { UInt8((i * 10 + $0) & 0xFF) })
      allInput.append(chunk)
      queue.enqueue(chunk)
      precondition(queue.currentPendingBytes() <= 128, "pending bytes must never exceed cap")
    }
    precondition(scheduled.count == 1, "burst must coalesce to one scheduled drain")
    precondition(queue.droppedBytes == UInt64(2000 - 128), "droppedBytes tracks overflow")

    scheduled.removeFirst()()
    precondition(delivered.count == 64)
    precondition(scheduled.count == 1)
    scheduled.removeFirst()()
    precondition(delivered == Data(allInput.suffix(128)), "tail 128 bytes must match")
    precondition(scheduled.isEmpty)
    precondition(closeEvents.isEmpty)

    // 2. Generation fencing rejects stale bytes/close after reset(), accepts new token.
    let gen1 = queue.reset()
    delivered.removeAll()
    closeEvents.removeAll()
    queue.enqueue(Data("old".utf8), expectedGeneration: gen1)
    let gen2 = queue.reset()
    queue.enqueue(Data("stale".utf8), expectedGeneration: gen1)
    queue.enqueueClose(exitStatus: 9, error: "stale", expectedGeneration: gen1)
    queue.enqueue(Data("fresh".utf8), expectedGeneration: gen2)
    queue.enqueueClose(exitStatus: 0, error: nil, expectedGeneration: gen2)

    while !scheduled.isEmpty {
      scheduled.removeFirst()()
    }
    precondition(String(data: delivered, encoding: .utf8) == "fresh")
    precondition(closeEvents.count == 1 && closeEvents[0].0 == 0 && closeEvents[0].1 == nil)

    // 3. Large >64 KiB burst + close without reset drains all tail slices before close.
    var tailScheduled: [() -> Void] = []
    var tailDelivered = Data()
    var tailCloses: [(Int?, String?)] = []
    let tailQueue = BoundedOutputQueue(
      scheduleDrain: { tailScheduled.append($0) },
      deliverData: { tailDelivered.append($0) },
      deliverClosed: { tailCloses.append(($0, $1)) }
    )
    let payload = Data((0..<(160 * 1024)).map { UInt8($0 & 0xFF) })
    tailQueue.enqueue(payload)
    tailQueue.enqueueClose(exitStatus: 0, error: nil)
    var drains = 0
    while !tailScheduled.isEmpty {
      tailScheduled.removeFirst()()
      drains += 1
      if drains < 3 {
        precondition(tailCloses.isEmpty, "close must wait until tail bytes finish draining")
      }
    }
    precondition(drains == 3)
    precondition(tailDelivered == payload)
    precondition(tailCloses.count == 1 && tailCloses[0].0 == 0)

    // 4. Large overflow-and-drain burst keeps compaction moves linear in chunks.
    var burstScheduled: [() -> Void] = []
    var burstDelivered = Data()
    let burstQueue = BoundedOutputQueue(
      maxPendingBytes: 256,
      maxDrainBytes: 64,
      scheduleDrain: { burstScheduled.append($0) },
      deliverData: { burstDelivered.append($0) },
      deliverClosed: { _, _ in }
    )
    let burstCount = 8192
    var burstInput = Data()
    for i in 0..<burstCount {
      let chunk = Data([UInt8(i & 0xFF)])
      burstInput.append(chunk)
      burstQueue.enqueue(chunk)
    }
    precondition(burstQueue.currentPendingBytes() == 256)
    precondition(burstQueue.droppedBytes == UInt64(burstCount - 256))
    var burstDrains = 0
    while !burstScheduled.isEmpty {
      burstScheduled.removeFirst()()
      burstDrains += 1
    }
    precondition(burstDrains == 4, "256 pending bytes drain in four 64-byte slices")
    precondition(burstDelivered == Data(burstInput.suffix(256)), "tail 256 bytes must match")
    precondition(
      burstQueue.compactionMovedChunks <= UInt64(burstCount * 2),
      "compaction moves must stay linear in the number of enqueued chunks"
    )

    print("BoundedOutputQueue: all checks passed")
  }
}
