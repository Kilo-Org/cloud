package expo.modules.kiloandroidmodel

/**
 * Coalesces streamed model text before it crosses the Expo bridge.
 *
 * The first nonempty chunk is emitted immediately so first-token feedback stays
 * prompt. Later chunks accumulate until the flush cadence or the pending-size
 * bound is reached. All calls are serialized on Main by the owning operation.
 */
internal class ModelDeltaBuffer(
  private val maxPendingChars: Int = MAX_PENDING_CHARS,
  private val flushIntervalMs: Long = FLUSH_INTERVAL_MS,
  private val scheduleFlush: (Long, () -> Unit) -> () -> Unit,
  private val emit: (String) -> Unit
) {
  private val pending = StringBuilder()
  private var cancelScheduled: (() -> Unit)? = null
  private var scheduleToken = 0L
  private var emittedFirst = false
  private var terminal = false

  val pendingLength: Int
    get() = pending.length

  val isTerminal: Boolean
    get() = terminal

  fun append(text: String) {
    if (terminal || text.isEmpty()) return
    // The first nonempty chunk goes out immediately for prompt first-token feedback.
    if (!emittedFirst) {
      emittedFirst = true
      emit(text)
      return
    }
    // A single oversized provider chunk is sent whole: never truncated or split.
    if (text.length > maxPendingChars) {
      flushNow()
      emit(text)
      return
    }
    // Flush before appending would push pending text past the bound.
    if (pending.length + text.length > maxPendingChars) {
      flushNow()
    }
    pending.append(text)
    if (pending.length >= maxPendingChars) {
      flushNow()
      return
    }
    schedule()
  }

  /**
   * Flushes pending text and prevents any later callback from emitting. The
   * owner calls this before publishing its terminal event so deltas stay ordered.
   */
  fun finish() {
    if (terminal) return
    flushNow()
    terminal = true
    cancelTimer()
    pending.setLength(0)
  }

  private fun schedule() {
    if (terminal || cancelScheduled != null) return
    val token = ++scheduleToken
    val cancel = scheduleFlush(flushIntervalMs) {
      if (token != scheduleToken || terminal) return@scheduleFlush
      cancelScheduled = null
      flushNow()
    }
    // A synchronous scheduler may already have run the callback; do not retain its handle.
    if (token == scheduleToken && !terminal && pending.isNotEmpty()) {
      cancelScheduled = cancel
    } else {
      cancel()
    }
  }

  private fun flushNow() {
    cancelTimer()
    if (pending.isEmpty()) return
    val text = pending.toString()
    pending.setLength(0)
    emit(text)
  }

  private fun cancelTimer() {
    scheduleToken++
    val cancel = cancelScheduled
    cancelScheduled = null
    cancel?.invoke()
  }

  companion object {
    const val FLUSH_INTERVAL_MS = 32L
    const val MAX_PENDING_CHARS = 4096
  }
}
