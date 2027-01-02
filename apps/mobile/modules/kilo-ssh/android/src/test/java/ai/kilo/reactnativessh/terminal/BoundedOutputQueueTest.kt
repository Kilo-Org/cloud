package ai.kilo.reactnativessh.terminal

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.util.ArrayDeque

class BoundedOutputQueueTest {

  @Test
  fun notifiesDrainCompleteOnceForFragmentedSegments() {
    val scheduled = ArrayDeque<() -> Unit>()
    val deliveries = mutableListOf<Boolean>()
    var completions = 0

    val queue = BoundedOutputQueue(
      maxPendingBytes = 1024 * 1024,
      maxDrainBytes = 64 * 1024,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { _, _, _ -> deliveries.add(false) },
      deliverClosed = { _, _ -> },
      deliverContinuation = { _, _, _ -> deliveries.add(true) },
      deliverDrainComplete = { completions++ },
    )

    repeat(16) { i ->
      queue.enqueue(ByteArray(4096) { (i + it).toByte() })
    }
    assertEquals(1, scheduled.size)
    scheduled.removeFirst().invoke()

    assertEquals(16, deliveries.size)
    assertFalse(deliveries.first())
    assertTrue(deliveries.drop(1).all { it })
    assertEquals(1, completions)
    assertTrue(scheduled.isEmpty())
  }

  @Test
  fun notifiesDrainCompleteWhenDuplicateCloseFollowsDeliveredBytes() {
    val scheduled = ArrayDeque<() -> Unit>()
    val delivered = ByteArrayOutputStream()
    var completions = 0

    val queue = BoundedOutputQueue(
      maxPendingBytes = 1024,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { _, _ -> },
      deliverDrainComplete = { completions++ },
    )

    queue.enqueue("first".toByteArray())
    queue.enqueueClose(0, null)
    scheduled.removeFirst().invoke()
    assertEquals(1, completions)

    // A bound source can still feed bytes and report another close after the
    // first close was delivered; the second drain must still notify the screen.
    queue.enqueue("second".toByteArray())
    queue.enqueueClose(0, null)
    scheduled.removeFirst().invoke()
    assertEquals(2, completions)
    assertEquals("firstsecond", String(delivered.toByteArray()))
    assertTrue(scheduled.isEmpty())
  }

  @Test
  fun coalescesBurstIntoSingleScheduledDrainAndCapsPendingBytes() {
    val scheduled = ArrayDeque<() -> Unit>()
    val delivered = ByteArrayOutputStream()
    var closedCalled = false

    val queue = BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { _, _ -> closedCalled = true },
    )

    val allInput = ByteArrayOutputStream()
    for (i in 0 until 200) {
      val chunk = ByteArray(10) { ((i * 10 + it) and 0xFF).toByte() }
      allInput.write(chunk)
      queue.enqueue(chunk)
      assertTrue(
        "pending bytes must never exceed maxPendingBytes",
        queue.currentPendingBytes() <= 128,
      )
    }

    // All 200 bursts must coalesce into a single scheduled main-thread runnable.
    assertEquals(1, scheduled.size)
    assertEquals(128, queue.currentPendingBytes())
    assertEquals(2000L - 128L, queue.droppedBytes)

    // First drain delivers one bounded slice (64 bytes) and schedules the next slice.
    scheduled.removeFirst().invoke()
    assertEquals(64, delivered.size())
    assertEquals(1, scheduled.size)

    // Second drain delivers the remaining 64 bytes and does not reschedule.
    scheduled.removeFirst().invoke()
    assertEquals(128, delivered.size())
    assertTrue(scheduled.isEmpty())
    assertFalse(closedCalled)

    val expectedTail = allInput.toByteArray().copyOfRange(2000 - 128, 2000)
    assertArrayEquals(expectedTail, delivered.toByteArray())
  }

  @Test
  fun singleOversizedChunkRetainsOnlyTrailingMaxPendingBytes() {
    val scheduled = ArrayDeque<() -> Unit>()
    val delivered = ByteArrayOutputStream()

    val queue = BoundedOutputQueue(
      maxPendingBytes = 32,
      maxDrainBytes = 32,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { _, _ -> },
    )

    val huge = ByteArray(100) { it.toByte() }
    queue.enqueue(huge)
    assertEquals(32, queue.currentPendingBytes())
    assertEquals(68L, queue.droppedBytes)

    scheduled.removeFirst().invoke()
    assertArrayEquals(huge.copyOfRange(68, 100), delivered.toByteArray())
  }

  @Test
  fun closeRunsOnlyAfterQueuedBytesFinishDraining() {
    val scheduled = ArrayDeque<() -> Unit>()
    val events = mutableListOf<String>()

    val queue = BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 4,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count ->
        events.add("data:${String(bytes, offset, count)}")
      },
      deliverClosed = { exitStatus, error ->
        events.add("closed:$exitStatus:$error")
      },
    )

    queue.enqueue("abcdefgh".toByteArray())
    queue.enqueueClose(0, null)
    assertEquals(1, scheduled.size)

    scheduled.removeFirst().invoke()
    assertEquals(listOf("data:abcd"), events)
    assertEquals(1, scheduled.size)

    scheduled.removeFirst().invoke()
    assertEquals(listOf("data:abcd", "data:efgh", "closed:0:null"), events)
    assertTrue(scheduled.isEmpty())
  }

  @Test
  fun resetDropsQueuedOutputAndIgnoresStaleScheduledDrains() {
    val scheduled = ArrayDeque<() -> Unit>()
    val delivered = ByteArrayOutputStream()
    var closedCalled = false

    val queue = BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { _, _ -> closedCalled = true },
    )

    queue.enqueue("stale".toByteArray())
    queue.enqueueClose(1, "old")
    queue.reset()

    while (scheduled.isNotEmpty()) {
      scheduled.removeFirst().invoke()
    }
    assertEquals(0, delivered.size())
    assertFalse(closedCalled)
    assertEquals(0, queue.currentPendingBytes())
  }

  @Test
  fun largeBurstFollowedByCloseFinishesDrainingWhenSourceUnregistersWithoutReset() {
    val scheduled = ArrayDeque<() -> Unit>()
    val delivered = ByteArrayOutputStream()
    val closeEvents = mutableListOf<Pair<Int?, String?>>()

    val queue = BoundedOutputQueue(
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { exitStatus, error -> closeEvents.add(exitStatus to error) },
    )

    // Exceed default 64 KiB drain slice (160 KiB = 3 slices), then close as a
    // finished shell does right before unregistering (`next == null`).
    val payload = ByteArray(160 * 1024) { (it and 0xFF).toByte() }
    queue.enqueue(payload)
    queue.enqueueClose(0, null)

    var drains = 0
    while (scheduled.isNotEmpty()) {
      scheduled.removeFirst().invoke()
      drains++
      if (drains < 3) {
        assertTrue("close must not fire before final tail slice drains", closeEvents.isEmpty())
      }
    }

    assertEquals(3, drains)
    assertArrayEquals(payload, delivered.toByteArray())
    assertEquals(listOf(0 to null), closeEvents)
  }

  @Test
  fun staleGenerationBytesAndCloseAreRejectedAfterRebindReset() {
    val scheduled = ArrayDeque<() -> Unit>()
    val delivered = ByteArrayOutputStream()
    val closeEvents = mutableListOf<Pair<Int?, String?>>()

    val queue = BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { exitStatus, error -> closeEvents.add(exitStatus to error) },
    )

    val oldGen = queue.reset()
    val newGen = queue.reset()

    // A racing thread still holding the previous source's bound sink cannot
    // inject bytes or close into the newly bound session.
    queue.enqueue("old-bytes".toByteArray(), expectedGeneration = oldGen)
    queue.enqueueClose(1, "stale-close", expectedGeneration = oldGen)

    queue.enqueue("new-bytes".toByteArray(), expectedGeneration = newGen)
    queue.enqueueClose(0, null, expectedGeneration = newGen)

    while (scheduled.isNotEmpty()) {
      scheduled.removeFirst().invoke()
    }

    assertEquals("new-bytes", String(delivered.toByteArray()))
    assertEquals(listOf(0 to null), closeEvents)
  }

  @Test
  fun containsDeliveryExceptionsAndReleasesDrainSchedule() {
    val scheduled = ArrayDeque<() -> Unit>()
    val errors = mutableListOf<Exception>()
    val delivered = ByteArrayOutputStream()
    val closeEvents = mutableListOf<Pair<Int?, String?>>()
    var failData = true

    val queue = BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count ->
        if (failData) throw IllegalStateException("emulator failure")
        delivered.write(bytes, offset, count)
      },
      deliverClosed = { exitStatus, error -> closeEvents.add(exitStatus to error) },
      onDeliveryError = { errors.add(it) },
    )

    queue.enqueue("hello".toByteArray())
    queue.enqueueClose(0, null)
    scheduled.removeFirst().invoke()

    assertEquals(1, errors.size)
    assertEquals(listOf(0 to null), closeEvents)
    assertTrue(scheduled.isEmpty())
    assertEquals(0, queue.currentPendingBytes())

    failData = false
    queue.enqueue("after".toByteArray())
    assertEquals(1, scheduled.size)
    scheduled.removeFirst().invoke()
    assertEquals("after", String(delivered.toByteArray()))
  }

  @Test
  fun containsFirstDeliveryExceptionsAndNotifiesCompletionWithQueuedBytesRemaining() {
    val scheduled = ArrayDeque<() -> Unit>()
    val errors = mutableListOf<Exception>()
    var completions = 0
    var failData = true

    val queue = BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { _, _, _ ->
        if (failData) throw IllegalStateException("data failure")
      },
      deliverClosed = { _, _ -> },
      deliverDrainComplete = { completions++ },
      onDeliveryError = { errors.add(it) },
    )

    queue.enqueue(ByteArray(64) { 1 })
    queue.enqueue(ByteArray(64) { 1 })
    queue.enqueue(byteArrayOf(2))
    scheduled.removeFirst().invoke()

    assertEquals(1, errors.size)
    assertEquals(65, queue.currentPendingBytes())
    assertEquals(1, scheduled.size)
    assertEquals(1, completions)

    failData = false
    while (scheduled.isNotEmpty()) {
      scheduled.removeFirst().invoke()
    }
    assertEquals(0, queue.currentPendingBytes())
  }

  @Test
  fun containsContinuationExceptionsAndReschedulesRemainingBytes() {
    val scheduled = ArrayDeque<() -> Unit>()
    val errors = mutableListOf<Exception>()
    val delivered = ByteArrayOutputStream()
    var failContinuation = true

    val queue = BoundedOutputQueue(
      maxPendingBytes = 128,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count -> delivered.write(bytes, offset, count) },
      deliverClosed = { _, _ -> },
      deliverContinuation = { bytes, offset, count ->
        if (failContinuation) throw IllegalStateException("continuation failure")
        delivered.write(bytes, offset, count)
      },
      onDeliveryError = { errors.add(it) },
    )

    queue.enqueue(ByteArray(64) { 1 })
    queue.enqueue(ByteArray(64) { 1 })
    queue.enqueue(byteArrayOf(2))
    scheduled.removeFirst().invoke()

    assertEquals(1, errors.size)
    assertEquals(64, queue.currentPendingBytes())
    assertEquals(1, scheduled.size)

    failContinuation = false
    while (scheduled.isNotEmpty()) {
      scheduled.removeFirst().invoke()
    }
    assertEquals(127, delivered.size())
    assertEquals(0, queue.currentPendingBytes())
  }

  @Test
  fun containsCloseAndCompletionExceptionsAndGuardsErrorReporter() {
    val scheduled = ArrayDeque<() -> Unit>()
    val errors = mutableListOf<String>()
    var closes = 0
    var completions = 0

    val queue = BoundedOutputQueue(
      maxPendingBytes = 64,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { _, _, _ -> },
      deliverClosed = { _, _ ->
        closes++
        throw IllegalStateException("close failure")
      },
      deliverDrainComplete = {
        completions++
        throw IllegalStateException("complete failure")
      },
      onDeliveryError = { error ->
        errors.add(error.message ?: "")
        throw IllegalStateException("reporter failure")
      },
    )

    queue.enqueue("abcd".toByteArray())
    queue.enqueueClose(0, null)
    scheduled.removeFirst().invoke()

    assertEquals(listOf("close failure", "complete failure"), errors)
    assertEquals(1, closes)
    assertEquals(1, completions)
    assertTrue(scheduled.isEmpty())
  }

  @Test
  fun resetThenThrowingDeliveryLeavesReplacementGenerationScheduled() {
    val scheduled = ArrayDeque<() -> Unit>()
    val delivered = ByteArrayOutputStream()
    val errors = mutableListOf<String>()
    var acted = false

    lateinit var queue: BoundedOutputQueue
    queue = BoundedOutputQueue(
      maxPendingBytes = 64,
      maxDrainBytes = 64,
      scheduleDrain = { scheduled.addLast(it) },
      deliverData = { bytes, offset, count ->
        if (!acted) {
          acted = true
          queue.reset()
          queue.enqueue("new".toByteArray())
          throw IllegalStateException("late data failure")
        }
        delivered.write(bytes, offset, count)
      },
      deliverClosed = { _, _ -> },
      onDeliveryError = { error -> errors.add(error.message ?: "") },
    )

    queue.enqueue("old".toByteArray())
    assertEquals(1, scheduled.size)
    scheduled.removeFirst().invoke()

    assertEquals(listOf("late data failure"), errors)
    assertEquals(1, scheduled.size)
    while (scheduled.isNotEmpty()) {
      scheduled.removeFirst().invoke()
    }
    assertEquals("new", String(delivered.toByteArray()))
  }
}
