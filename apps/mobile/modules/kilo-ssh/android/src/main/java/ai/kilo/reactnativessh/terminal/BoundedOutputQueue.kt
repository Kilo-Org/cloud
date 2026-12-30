package ai.kilo.reactnativessh.terminal

import java.util.ArrayDeque

/**
 * Coalesces and bounds remote terminal output before posting work onto the
 * Android main thread.
 *
 * At most one drain callback is scheduled on the target thread at a time, and
 * total queued bytes never exceed [maxPendingBytes]. When a burst exceeds the
 * cap, the oldest unrendered bytes are discarded so the latest output (such as
 * the shell prompt) stays visible and the main looper queue stays bounded.
 */
internal class BoundedOutputQueue(
  private val maxPendingBytes: Int = DEFAULT_MAX_PENDING_BYTES,
  private val maxDrainBytes: Int = DEFAULT_MAX_DRAIN_BYTES,
  private val scheduleDrain: (() -> Unit) -> Unit,
  private val deliverData: (ByteArray, Int, Int) -> Unit,
  private val deliverClosed: (Int?, String?) -> Unit,
  private val deliverContinuation: ((ByteArray, Int, Int) -> Unit)? = null,
) {
  init {
    require(maxPendingBytes > 0) { "maxPendingBytes must be positive" }
    require(maxDrainBytes > 0) { "maxDrainBytes must be positive" }
  }

  private val lock = Any()
  private val segmentCapacity = minOf(maxDrainBytes, maxPendingBytes)
  private val chunks = ArrayDeque<Segment>()
  private var pendingBytes = 0
  private var drainScheduled = false
  private var pendingClose: CloseSignal? = null
  private var generation = 0L

  internal var droppedBytes: Long = 0
    private set

  fun enqueue(bytes: ByteArray, expectedGeneration: Long? = null) {
    if (bytes.isEmpty()) return
    val shouldSchedule: Boolean
    val token: Long
    synchronized(lock) {
      if (expectedGeneration != null && expectedGeneration != generation) {
        return
      }
      val start: Int
      val length: Int
      if (bytes.size > maxPendingBytes) {
        droppedBytes += (bytes.size - maxPendingBytes).toLong()
        start = bytes.size - maxPendingBytes
        length = maxPendingBytes
      } else {
        start = 0
        length = bytes.size
      }
      val overflow = pendingBytes + length - maxPendingBytes
      if (overflow > 0) {
        dropOldestLocked(overflow)
      }
      appendOwnedLocked(bytes, start, length)
      pendingBytes += length
      shouldSchedule = !drainScheduled
      if (shouldSchedule) drainScheduled = true
      token = generation
    }
    if (shouldSchedule) {
      scheduleDrain { drain(token) }
    }
  }

  fun enqueueClose(exitStatus: Int?, error: String?, expectedGeneration: Long? = null) {
    val shouldSchedule: Boolean
    val token: Long
    synchronized(lock) {
      if (expectedGeneration != null && expectedGeneration != generation) {
        return
      }
      if (pendingClose != null) return
      pendingClose = CloseSignal(exitStatus, error)
      shouldSchedule = !drainScheduled
      if (shouldSchedule) drainScheduled = true
      token = generation
    }
    if (shouldSchedule) {
      scheduleDrain { drain(token) }
    }
  }

  /** Drops queued output, invalidates in-flight drains, and returns the new binding generation. */
  fun reset(): Long = synchronized(lock) {
    generation++
    chunks.clear()
    pendingBytes = 0
    pendingClose = null
    drainScheduled = false
    generation
  }

  internal fun currentPendingBytes(): Int = synchronized(lock) { pendingBytes }

  private fun appendOwnedLocked(bytes: ByteArray, start: Int, length: Int) {
    var sourceOffset = start
    var remaining = length
    while (remaining > 0) {
      val tail = chunks.peekLast()
      if (tail != null && tail.length < tail.data.size) {
        val room = tail.data.size - tail.length
        val take = minOf(room, remaining)
        System.arraycopy(bytes, sourceOffset, tail.data, tail.length, take)
        tail.length += take
        sourceOffset += take
        remaining -= take
      } else {
        val capacity = minOf(segmentCapacity, maxOf(INITIAL_SEGMENT_BYTES, remaining))
        val data = ByteArray(capacity)
        val take = minOf(capacity, remaining)
        System.arraycopy(bytes, sourceOffset, data, 0, take)
        chunks.addLast(Segment(data, 0, take))
        sourceOffset += take
        remaining -= take
      }
    }
  }

  private fun drain(token: Long) {
    var first: Segment? = null
    var firstOffset = 0
    var firstCount = 0
    var second: Segment? = null
    var secondOffset = 0
    var secondCount = 0
    val closeToDeliver: CloseSignal?
    val reschedule: Boolean
    synchronized(lock) {
      if (token != generation) {
        return
      }
      var remaining = minOf(pendingBytes, maxDrainBytes)
      if (remaining > 0) {
        val head = chunks.peekFirst()
        if (head != null) {
          val available = head.length - head.offset
          val take = minOf(available, remaining)
          first = head
          firstOffset = head.offset
          firstCount = take
          if (take == available) {
            chunks.removeFirst()
          } else {
            head.offset += take
          }
          pendingBytes -= take
          remaining -= take
        }
      }
      if (remaining > 0) {
        val next = chunks.peekFirst()
        if (next != null) {
          val available = next.length - next.offset
          val take = minOf(available, remaining)
          second = next
          secondOffset = next.offset
          secondCount = take
          if (take == available) {
            chunks.removeFirst()
          } else {
            next.offset += take
          }
          pendingBytes -= take
          remaining -= take
        }
      }
      if (pendingBytes > 0) {
        closeToDeliver = null
        reschedule = true
      } else {
        closeToDeliver = pendingClose
        pendingClose = null
        drainScheduled = false
        reschedule = false
      }
    }

    val firstToDeliver = first
    val secondToDeliver = second
    if (firstToDeliver != null) {
      deliverData(firstToDeliver.data, firstOffset, firstCount)
    }
    if (secondToDeliver != null) {
      val continuation = deliverContinuation
      if (continuation != null) {
        // A logical drain can span two owned segments; continuation keeps
        // per-drain state (such as the REP emission budget) shared.
        continuation(secondToDeliver.data, secondOffset, secondCount)
      } else {
        deliverData(secondToDeliver.data, secondOffset, secondCount)
      }
    }
    if (closeToDeliver != null) {
      deliverClosed(closeToDeliver.exitStatus, closeToDeliver.error)
    }
    if (reschedule) {
      scheduleDrain { drain(token) }
    }
  }

  private fun dropOldestLocked(bytesToDrop: Int) {
    var remaining = bytesToDrop
    while (remaining > 0) {
      val head = chunks.peekFirst() ?: break
      val available = head.length - head.offset
      if (available <= remaining) {
        chunks.removeFirst()
        pendingBytes -= available
        droppedBytes += available.toLong()
        remaining -= available
      } else {
        head.offset += remaining
        pendingBytes -= remaining
        droppedBytes += remaining.toLong()
        remaining = 0
      }
    }
  }

  private class Segment(val data: ByteArray, var offset: Int, var length: Int)

  private class CloseSignal(val exitStatus: Int?, val error: String?)

  internal companion object {
    const val DEFAULT_MAX_PENDING_BYTES = 1024 * 1024
    const val DEFAULT_MAX_DRAIN_BYTES = 64 * 1024
    const val INITIAL_SEGMENT_BYTES = 4096
  }
}
