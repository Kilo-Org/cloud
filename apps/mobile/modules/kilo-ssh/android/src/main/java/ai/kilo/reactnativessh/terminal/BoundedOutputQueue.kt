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
  private val deliverDrainComplete: (() -> Unit)? = null,
  private val onDeliveryError: ((Exception) -> Unit)? = null,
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
    var budget = maxDrainBytes
    var deliveredAny = false
    var failed = false
    while (true) {
      var segment: Segment? = null
      var offset = 0
      var count = 0
      var stale = false
      var drained = false
      synchronized(lock) {
        if (token != generation) {
          stale = true
        } else if (pendingBytes <= 0) {
          drained = true
        } else {
          val head = chunks.peekFirst()
          if (head == null) {
            drained = true
          } else {
            val available = head.length - head.offset
            val take = minOf(available, budget)
            segment = head
            offset = head.offset
            count = take
            if (take == available) {
              chunks.removeFirst()
            } else {
              head.offset += take
            }
            pendingBytes -= take
            budget -= take
            drained = pendingBytes <= 0
          }
        }
      }
      if (stale) {
        if (deliveredAny) notifyDrainComplete()
        return
      }
      val toDeliver = segment
      if (toDeliver != null) {
        try {
          if (deliveredAny) {
            val continuation = deliverContinuation
            if (continuation != null) {
              // Additional owned segments in the same logical drain keep
              // per-drain state (such as the REP emission budget) shared.
              continuation(toDeliver.data, offset, count)
            } else {
              deliverData(toDeliver.data, offset, count)
            }
          } else {
            // Mark the attempt before delivery so a partial first-delivery
            // failure still notifies completion for bytes already applied.
            deliveredAny = true
            deliverData(toDeliver.data, offset, count)
          }
        } catch (error: Exception) {
          failed = true
          reportDeliveryError(error)
        }
      }
      if (failed || drained || budget <= 0) {
        val close = finishDrain(token)
        if (close != null) {
          try {
            deliverClosed(close.exitStatus, close.error)
          } catch (error: Exception) {
            reportDeliveryError(error)
          }
        }
        if (deliveredAny) {
          notifyDrainComplete()
        }
        return
      }
    }
  }

  private fun notifyDrainComplete() {
    val complete = deliverDrainComplete
    if (complete != null) {
      try {
        complete()
      } catch (error: Exception) {
        reportDeliveryError(error)
      }
    }
  }

  private fun reportDeliveryError(error: Exception) {
    val handler = onDeliveryError ?: return
    try {
      handler(error)
    } catch (_: Exception) {
      // Error reporting must not escape the drain loop either.
    }
  }

  private fun finishDrain(token: Long): CloseSignal? {
    var closeToDeliver: CloseSignal? = null
    var reschedule = false
    synchronized(lock) {
      if (token == generation) {
        if (pendingBytes > 0) {
          reschedule = true
        } else {
          closeToDeliver = pendingClose
          pendingClose = null
          drainScheduled = false
        }
      }
    }
    if (reschedule) {
      scheduleDrain { drain(token) }
    }
    return closeToDeliver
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
