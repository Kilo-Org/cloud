package expo.modules.kiloandroidmodel

/**
 * What [DeltaCoalescer.append] requires the caller to emit now, in order:
 * [flushed] holds whole earlier chunks drained to make room, and [immediate]
 * holds an oversized chunk that bypassed retention. [scheduleFlush] is true
 * when text remains buffered and no timer is armed for the current batch.
 */
internal class DeltaAppend(
  val flushed: String?,
  val immediate: String?,
  val scheduleFlush: Boolean
) {
  companion object {
    val NONE = DeltaAppend(null, null, false)
  }
}

/**
 * Bounded buffer for streamed model deltas. A single reused [StringBuilder]
 * accumulates chunks until the coalescing interval elapses, a terminal
 * boundary arrives, or the buffer fills, so steady streaming produces no
 * intermediate string copies, map allocations, or bridge crossings.
 *
 * The pending text always stays below [maxBufferedChars] after an append, and
 * chunks are never split across a flush boundary (preserving UTF-16 surrogate
 * pairs). An exact-cap batch flushes immediately; a chunk at least
 * [maxBufferedChars] long flushes earlier text first and is emitted on its own
 * without retention.
 */
internal class DeltaCoalescer(
  private val maxBufferedChars: Int = MAX_BUFFERED_CHARS
) {
  private val pending = StringBuilder()
  private var flushScheduled = false

  var receivedChunks: Int = 0
    private set
  var emittedBatches: Int = 0
    private set

  val pendingLength: Int get() = pending.length
  val hasPending: Boolean get() = pending.isNotEmpty()
  val isFlushScheduled: Boolean get() = flushScheduled

  fun append(text: String): DeltaAppend {
    if (text.isEmpty()) return DeltaAppend.NONE
    receivedChunks++
    val length = text.length
    if (length >= maxBufferedChars) {
      val flushed = takePending()
      emittedBatches++
      return DeltaAppend(flushed, text, false)
    }
    val room = maxBufferedChars - pending.length
    if (length == room) {
      pending.append(text)
      return DeltaAppend(takePending(), null, false)
    }
    if (length > room) {
      val flushed = takePending()
      pending.append(text)
      return DeltaAppend(flushed, null, markScheduled())
    }
    pending.append(text)
    return DeltaAppend(null, null, markScheduled())
  }

  /** Emits all pending text, if any, and clears the scheduled-flush flag. */
  fun flush(): String? = takePending()

  /** Discards pending text and the scheduled-flush flag without emitting. */
  fun cancel() {
    flushScheduled = false
    pending.setLength(0)
  }

  private fun markScheduled(): Boolean {
    if (flushScheduled) return false
    flushScheduled = true
    return true
  }

  private fun takePending(): String? {
    flushScheduled = false
    if (pending.isEmpty()) return null
    val text = pending.toString()
    pending.setLength(0)
    emittedBatches++
    return text
  }

  companion object {
    /** Matches the sibling iOS module's delta flush cadence. */
    const val COALESCE_INTERVAL_MS = 30L
    const val MAX_BUFFERED_CHARS = 4096
  }
}
