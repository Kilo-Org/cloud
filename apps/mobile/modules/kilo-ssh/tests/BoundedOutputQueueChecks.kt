import ai.kilo.reactnativessh.terminal.BoundedOutputQueue
import java.io.ByteArrayOutputStream
import java.util.ArrayDeque

private fun expect(condition: Boolean, message: String) {
  if (!condition) throw IllegalStateException(message)
}

private fun drainAll(scheduled: ArrayDeque<() -> Unit>) {
  var guard = 0
  while (scheduled.isNotEmpty()) {
    guard++
    expect(guard <= 10_000, "drain did not settle")
    scheduled.removeFirst().invoke()
  }
}

@Suppress("UNCHECKED_CAST")
private fun ownedBuffers(queue: BoundedOutputQueue): List<ByteArray> {
  val chunksField = queue.javaClass.getDeclaredField("chunks")
  chunksField.isAccessible = true
  val chunks = chunksField.get(queue) as ArrayDeque<Any>
  val buffers = ArrayList<ByteArray>()
  for (segment in chunks) {
    val dataField = segment.javaClass.getDeclaredField("data")
    dataField.isAccessible = true
    buffers.add(dataField.get(segment) as ByteArray)
  }
  return buffers
}

private fun bytesOf(text: String): ByteArray = text.toByteArray(Charsets.UTF_8)

private fun checkCopiesInputAndDeliversOwnedBuffers() {
  val scheduled = ArrayDeque<() -> Unit>()
  val deliveredArrays = ArrayList<ByteArray>()
  val delivered = ByteArrayOutputStream()
  val queue =
    BoundedOutputQueue(
      maxPendingBytes = 1024 * 1024,
      maxDrainBytes = 64 * 1024,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count ->
        deliveredArrays.add(bytes)
        delivered.write(bytes, offset, count)
      },
      deliverClosed = { _, _ -> },
    )
  val source = ByteArray(8) { (it + 1).toByte() }
  val expected = source.copyOf()
  queue.enqueue(source)
  source.fill(0)
  val owned = ownedBuffers(queue)
  expect(owned.isNotEmpty(), "enqueue must allocate owned buffers")
  drainAll(scheduled)
  expect(delivered.toByteArray().contentEquals(expected), "enqueue must copy caller input")
  expect(deliveredArrays.isNotEmpty(), "drain must deliver data")
  for (array in deliveredArrays) {
    expect(owned.any { it === array }, "drain must deliver queue-owned buffers without copying")
  }
}

private fun checkFragmentedBurstCoalescingAndWorkCount() {
  val scheduled = ArrayDeque<() -> Unit>()
  val deliveredArrays = ArrayList<ByteArray>()
  val delivered = ByteArrayOutputStream()
  var callbackCount = 0
  val queue =
    BoundedOutputQueue(
      maxPendingBytes = 1024 * 1024,
      maxDrainBytes = 64 * 1024,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count ->
        callbackCount++
        deliveredArrays.add(bytes)
        delivered.write(bytes, offset, count)
      },
      deliverClosed = { _, _ -> },
    )
  val chunks = 500
  val chunkSize = 10
  val expected = ByteArrayOutputStream()
  for (i in 0 until chunks) {
    val chunk = ByteArray(chunkSize) { j -> ((i * 11 + j * 3) and 0xFF).toByte() }
    expected.write(chunk)
    queue.enqueue(chunk)
  }
  expect(scheduled.size == 1, "fragmented burst must coalesce into one scheduled drain")
  expect(queue.currentPendingBytes() == chunks * chunkSize, "pending byte count must match burst size")
  val owned = ownedBuffers(queue)
  expect(owned.size <= 8, "fragmented burst must coalesce into bounded segments, got ${owned.size}")
  drainAll(scheduled)
  expect(callbackCount <= owned.size, "drain callbacks must stay bounded by owned segments")
  expect(delivered.toByteArray().contentEquals(expected.toByteArray()), "fragmented burst bytes must be preserved")
  for (array in deliveredArrays) {
    expect(owned.any { it === array }, "fragmented drain must deliver enqueue-owned buffers")
  }
}

private fun checkBurstCapDroppedBytesAndTail() {
  val scheduled = ArrayDeque<() -> Unit>()
  val delivered = ByteArrayOutputStream()
  val queue =
    BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { _, _ -> },
    )
  val allInput = ByteArrayOutputStream()
  for (i in 0 until 200) {
    val chunk = ByteArray(10) { j -> ((i * 10 + j) and 0xFF).toByte() }
    allInput.write(chunk)
    queue.enqueue(chunk)
    expect(queue.currentPendingBytes() <= 128, "pending bytes must never exceed the cap")
  }
  expect(scheduled.size == 1, "burst must coalesce to one scheduled drain")
  expect(queue.droppedBytes == 2000L - 128L, "droppedBytes must track overflow exactly")
  drainAll(scheduled)
  val expected = allInput.toByteArray().copyOfRange(2000 - 128, 2000)
  expect(delivered.toByteArray().contentEquals(expected), "tail bytes must survive cap drops")
}

private fun checkOversizedTailAndCloseOrdering() {
  val scheduled = ArrayDeque<() -> Unit>()
  val delivered = ByteArrayOutputStream()
  val closeEvents = ArrayList<Pair<Int?, String?>>()
  val queue =
    BoundedOutputQueue(
      maxPendingBytes = 32,
      maxDrainBytes = 32,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { status, error -> closeEvents.add(status to error) },
    )
  val huge = ByteArray(100) { it.toByte() }
  queue.enqueue(huge)
  expect(queue.currentPendingBytes() == 32, "oversized input must retain maxPendingBytes")
  expect(queue.droppedBytes == 68L, "oversized input must account for dropped prefix")
  queue.enqueueClose(0, null)
  drainAll(scheduled)
  expect(delivered.toByteArray().contentEquals(huge.copyOfRange(68, 100)), "oversized input must keep its tail")
  expect(closeEvents == listOf(0 to null), "close must follow tail data")
}

private fun checkLogicalDrainContinuationUsesSingleBudget() {
  val scheduled = ArrayDeque<() -> Unit>()
  val deliveries = ArrayList<Pair<Boolean, Int>>()
  val delivered = ByteArrayOutputStream()
  val queue =
    BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count ->
        deliveries.add(false to count)
        delivered.write(bytes, offset, count)
      },
      deliverClosed = { _, _ -> },
      deliverContinuation = { bytes, offset, count ->
        deliveries.add(true to count)
        delivered.write(bytes, offset, count)
      },
    )
  queue.enqueue(ByteArray(64) { 1 })
  queue.enqueue(ByteArray(64) { 2 })
  queue.enqueue(byteArrayOf(3))
  val expected = ByteArray(128) { offset ->
    when {
      offset < 63 -> 1
      offset < 127 -> 2
      else -> 3
    }
  }
  drainAll(scheduled)
  expect(delivered.toByteArray().contentEquals(expected), "continuation drains must preserve bytes")
  expect(deliveries == listOf(false to 63, true to 1, false to 63, true to 1), "logical drains must use one primary and one continuation callback")
}

private fun checkFragmentedDrainUsesSingleCallback() {
  val scheduled = ArrayDeque<() -> Unit>()
  val deliveries = ArrayList<Pair<Boolean, Int>>()
  val delivered = ByteArrayOutputStream()
  val queue =
    BoundedOutputQueue(
      maxPendingBytes = 1024 * 1024,
      maxDrainBytes = 64 * 1024,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count ->
        deliveries.add(false to count)
        delivered.write(bytes, offset, count)
      },
      deliverClosed = { _, _ -> },
      deliverContinuation = { bytes, offset, count ->
        deliveries.add(true to count)
        delivered.write(bytes, offset, count)
      },
    )
  val chunkSize = 4096
  val expected = ByteArrayOutputStream()
  for (i in 0 until 16) {
    val chunk = ByteArray(chunkSize) { j -> ((i + j) and 0xFF).toByte() }
    expected.write(chunk)
    queue.enqueue(chunk)
  }
  expect(scheduled.size == 1, "fragmented burst must schedule one drain")
  scheduled.removeFirst().invoke()
  expect(scheduled.isEmpty(), "one drain slice must finish the fragmented burst")
  expect(deliveries.size == 16, "each owned segment must be delivered once")
  expect(deliveries.first().first.not(), "first segment must use the primary callback")
  expect(deliveries.drop(1).all { it.first }, "later segments must use continuation callbacks")
  expect(
    delivered.toByteArray().contentEquals(expected.toByteArray()),
    "fragmented drain must preserve all bytes",
  )
}

private fun checkDrainCompleteNotifiesOncePerDrain() {
  val scheduled = ArrayDeque<() -> Unit>()
  val deliveries = ArrayList<Boolean>()
  var completions = 0
  val queue =
    BoundedOutputQueue(
      maxPendingBytes = 1024 * 1024,
      maxDrainBytes = 64 * 1024,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { _, _, _ -> deliveries.add(false) },
      deliverClosed = { _, _ -> },
      deliverContinuation = { _, _, _ -> deliveries.add(true) },
      deliverDrainComplete = { completions++ },
    )
  for (i in 0 until 16) {
    queue.enqueue(ByteArray(4096) { (i + it).toByte() })
  }
  scheduled.removeFirst().invoke()
  expect(deliveries.size == 16, "all segments must be delivered in one drain")
  expect(deliveries.first().not(), "first segment must use primary callback")
  expect(deliveries.drop(1).all { it }, "later segments must use continuation callback")
  expect(completions == 1, "segments in one drain must complete once")
  expect(scheduled.isEmpty(), "single drain must not reschedule")
}

private fun checkDrainCompleteNotifiesAfterCloseWithData() {
  val scheduled = ArrayDeque<() -> Unit>()
  var completions = 0
  val queue =
    BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { _, _, _ -> },
      deliverClosed = { _, _ -> },
      deliverDrainComplete = { completions++ },
    )
  queue.enqueue(bytesOf("first"))
  queue.enqueueClose(0, null)
  scheduled.removeFirst().invoke()
  expect(completions == 1, "drain complete must fire when a close is delivered with data")
  queue.enqueue(bytesOf("second"))
  queue.enqueueClose(0, null)
  scheduled.removeFirst().invoke()
  expect(completions == 2, "drain complete must still fire after a duplicate close")
  expect(scheduled.isEmpty(), "duplicate close drain must not reschedule")
}

private fun checkResetDropsSecondSegment() {
  val scheduled = ArrayDeque<() -> Unit>()
  val delivered = ArrayList<Pair<Boolean, Int>>()
  val closeEvents = ArrayList<Pair<Int?, String?>>()
  lateinit var queue: BoundedOutputQueue
  queue =
    BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { _, _, count ->
        delivered.add(false to count)
        if (delivered.size == 1) queue.reset()
      },
      deliverClosed = { status, error -> closeEvents.add(status to error) },
      deliverContinuation = { _, _, count -> delivered.add(true to count) },
    )
  queue.enqueue(ByteArray(64) { 1 })
  queue.enqueue(ByteArray(64) { 2 })
  queue.enqueue(byteArrayOf(3))
  scheduled.removeFirst().invoke()
  drainAll(scheduled)
  expect(delivered == listOf(false to 63), "reset during delivery must drop the second segment")
  expect(closeEvents.isEmpty(), "reset during delivery must drop pending close")
  expect(queue.currentPendingBytes() == 0, "reset must clear pending bytes")
}

private fun checkResetDropsClose() {
  val scheduled = ArrayDeque<() -> Unit>()
  val closeEvents = ArrayList<Pair<Int?, String?>>()
  lateinit var queue: BoundedOutputQueue
  queue =
    BoundedOutputQueue(
      maxPendingBytes = 64,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { _, _, _ -> queue.reset() },
      deliverClosed = { status, error -> closeEvents.add(status to error) },
    )
  queue.enqueue(bytesOf("abcd"))
  queue.enqueueClose(0, null)
  scheduled.removeFirst().invoke()
  drainAll(scheduled)
  expect(closeEvents.isEmpty(), "reset during final delivery must drop pending close")
}

private fun checkResetGenerationAndReentrancy() {
  val scheduled = ArrayDeque<() -> Unit>()
  val delivered = ByteArrayOutputStream()
  val closeEvents = ArrayList<Pair<Int?, String?>>()
  lateinit var queue: BoundedOutputQueue
  var resetDuringDelivery = false
  queue =
    BoundedOutputQueue(
      maxPendingBytes = 64,
      maxDrainBytes = 4,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count ->
        delivered.write(bytes, offset, count)
        if (!resetDuringDelivery) {
          resetDuringDelivery = true
          queue.reset()
        }
      },
      deliverClosed = { status, error -> closeEvents.add(status to error) },
    )
  val resolved = queue
  resolved.enqueue(bytesOf("abcdefgh"))
  resolved.enqueueClose(0, null)
  expect(scheduled.size == 1, "delivery must schedule one drain")
  scheduled.removeFirst().invoke()
  drainAll(scheduled)
  expect(String(delivered.toByteArray()) == "abcd", "reset during delivery must drop remaining output")
  expect(closeEvents.isEmpty(), "reset during delivery must drop pending close")
  expect(resolved.currentPendingBytes() == 0, "reset must clear pending bytes")
  resolved.enqueue(bytesOf("ijkl"))
  drainAll(scheduled)
  expect(String(delivered.toByteArray()) == "abcdijkl", "fresh bytes after reset must drain")

  val generationQueue =
    BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { status, error -> closeEvents.add(status to error) },
    )
  delivered.reset()
  closeEvents.clear()
  val oldGeneration = generationQueue.reset()
  val newGeneration = generationQueue.reset()
  generationQueue.enqueue(bytesOf("stale"), oldGeneration)
  generationQueue.enqueueClose(1, "stale", oldGeneration)
  generationQueue.enqueue(bytesOf("fresh"), newGeneration)
  generationQueue.enqueueClose(0, null, newGeneration)
  drainAll(scheduled)
  expect(String(delivered.toByteArray()) == "fresh", "stale generation bytes must be rejected")
  expect(closeEvents == listOf(0 to null), "stale generation close must be rejected")
}

fun main() {
  checkCopiesInputAndDeliversOwnedBuffers()
  checkFragmentedBurstCoalescingAndWorkCount()
  checkBurstCapDroppedBytesAndTail()
  checkOversizedTailAndCloseOrdering()
  checkLogicalDrainContinuationUsesSingleBudget()
  checkFragmentedDrainUsesSingleCallback()
  checkDrainCompleteNotifiesOncePerDrain()
  checkDrainCompleteNotifiesAfterCloseWithData()
  checkResetDropsSecondSegment()
  checkResetDropsClose()
  checkResetGenerationAndReentrancy()
  println("BoundedOutputQueue checks: all checks passed")
}
