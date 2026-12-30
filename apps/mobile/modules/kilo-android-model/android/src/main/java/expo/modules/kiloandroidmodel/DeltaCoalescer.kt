package expo.modules.kiloandroidmodel

/**
 * Batches ordered provider text deltas before they cross the Expo bridge.
 * All calls are expected on the Main-serialized operation path.
 */
internal class DeltaCoalescer(
  private val emit: (String) -> Unit,
  private val schedule: (delayMs: Long, action: () -> Unit) -> () -> Unit,
  private val maxPending: Int = MAX_PENDING_CODE_UNITS,
  private val flushDelayMs: Long = FLUSH_DELAY_MS
) {
  private val pending = StringBuilder()
  private var cancelTimer: (() -> Unit)? = null
  private var timerGeneration = 0L
  private var closed = false

  init {
    require(maxPending >= 2) { "maxPending must fit a surrogate pair" }
  }

  fun append(text: String) {
    if (closed || text.length == 0) return
    var offset = 0
    while (offset < text.length) {
      if (pending.length >= maxPending) flushPending()
      var take = minOf(maxPending - pending.length, text.length - offset)
      val endIndex = offset + take
      if (endIndex < text.length) {
        val last = text[endIndex - 1]
        val next = text[endIndex]
        if (Character.isHighSurrogate(last) && Character.isLowSurrogate(next)) {
          if (take == 1) {
            flushPending()
            continue
          }
          take -= 1
        }
      }
      pending.append(text, offset, offset + take)
      offset += take
      if (pending.length >= maxPending) flushPending()
    }
    scheduleFlush()
  }

  fun finish() {
    if (closed) return
    closed = true
    cancelPendingTimer()
    flushPending()
  }

  fun cancel() {
    if (closed) return
    closed = true
    cancelPendingTimer()
    pending.setLength(0)
  }

  private fun scheduleFlush() {
    if (closed || pending.length == 0 || cancelTimer != null) return
    timerGeneration += 1
    val token = timerGeneration
    cancelTimer = schedule(flushDelayMs) { onTimer(token) }
  }

  private fun onTimer(token: Long) {
    if (closed || token != timerGeneration || cancelTimer == null) return
    cancelTimer = null
    flushPending()
  }

  private fun flushPending() {
    cancelPendingTimer()
    if (pending.length == 0) return
    val text = pending.toString()
    pending.setLength(0)
    emit(text)
  }

  private fun cancelPendingTimer() {
    val cancel = cancelTimer
    if (cancel != null) {
      cancelTimer = null
      timerGeneration += 1
      cancel()
    }
  }

  companion object {
    const val MAX_PENDING_CODE_UNITS = 8192
    const val FLUSH_DELAY_MS = 30L
  }
}
