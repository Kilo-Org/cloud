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
) {
  init {
    require(maxPendingBytes > 0) { "maxPendingBytes must be positive" }
    require(maxDrainBytes > 0) { "maxDrainBytes must be positive" }
  }

  private val lock = Any()
  private val chunks = ArrayDeque<ByteArray>()
  private var headOffset = 0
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
      val copy = if (bytes.size > maxPendingBytes) {
        droppedBytes += (bytes.size - maxPendingBytes).toLong()
        bytes.copyOfRange(bytes.size - maxPendingBytes, bytes.size)
      } else {
        bytes.copyOf()
      }
      val overflow = pendingBytes + copy.size - maxPendingBytes
      if (overflow > 0) {
        dropOldestLocked(overflow)
      }
      chunks.addLast(copy)
      pendingBytes += copy.size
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
    headOffset = 0
    pendingBytes = 0
    pendingClose = null
    drainScheduled = false
    generation
  }

  internal fun currentPendingBytes(): Int = synchronized(lock) { pendingBytes }

  private fun drain(token: Long) {
    val batch: ByteArray?
    val closeToDeliver: CloseSignal?
    val reschedule: Boolean
    synchronized(lock) {
      if (token != generation) {
        return
      }
      if (pendingBytes > 0) {
        val toRead = minOf(pendingBytes, maxDrainBytes)
        val out = ByteArray(toRead)
        var written = 0
        while (written < toRead) {
          val head = chunks.peekFirst() ?: break
          val available = head.size - headOffset
          val take = minOf(available, toRead - written)
          System.arraycopy(head, headOffset, out, written, take)
          written += take
          headOffset += take
          if (headOffset >= head.size) {
            chunks.removeFirst()
            headOffset = 0
          }
        }
        pendingBytes -= written
        batch = out
      } else {
        batch = null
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

    if (batch != null) {
      deliverData(batch, 0, batch.size)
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
      val available = head.size - headOffset
      if (available <= remaining) {
        chunks.removeFirst()
        headOffset = 0
        pendingBytes -= available
        droppedBytes += available.toLong()
        remaining -= available
      } else {
        headOffset += remaining
        pendingBytes -= remaining
        droppedBytes += remaining.toLong()
        remaining = 0
      }
    }
  }

  private class CloseSignal(val exitStatus: Int?, val error: String?)

  internal companion object {
    const val DEFAULT_MAX_PENDING_BYTES = 1024 * 1024
    const val DEFAULT_MAX_DRAIN_BYTES = 64 * 1024
  }
}
