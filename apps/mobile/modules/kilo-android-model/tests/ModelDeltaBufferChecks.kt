package expo.modules.kiloandroidmodel

private class FakeScheduler {
  private class Task(val id: Int, val delayMs: Long, val action: () -> Unit) {
    var cancelled = false
  }

  private var nextId = 0
  private val tasks = mutableListOf<Task>()
  var scheduledCount = 0
  var cancelledCount = 0

  val schedule: (Long, () -> Unit) -> () -> Unit = { delayMs, action ->
    scheduledCount++
    val task = Task(nextId++, delayMs, action)
    tasks.add(task)
    val cancel: () -> Unit = {
      if (!task.cancelled) {
        task.cancelled = true
        cancelledCount++
        tasks.remove(task)
      }
    }
    cancel
  }

  fun pendingCount(): Int = tasks.count { !it.cancelled }

  fun runNext() {
    val task = tasks.firstOrNull { !it.cancelled } ?: error("no scheduled task")
    tasks.remove(task)
    task.action()
  }

  fun runAll() {
    while (true) {
      val task = tasks.firstOrNull { !it.cancelled } ?: break
      tasks.remove(task)
      task.action()
    }
  }

  /** Removes the next task without cancelling it, so the test can call a stale callback. */
  fun takeNextAction(): (() -> Unit)? {
    val task = tasks.firstOrNull { !it.cancelled } ?: return null
    tasks.remove(task)
    return task.action
  }
}

private class CapturedSink {
  val events = mutableListOf<String>()
  var terminalReason: String? = null

  fun emit(text: String) {
    events.add(text)
  }

  fun terminal(reason: String) {
    terminalReason = reason
  }

  fun text(): String = events.joinToString("")
}

private fun check(condition: Boolean, message: String) {
  if (!condition) throw AssertionError(message)
}

private fun checkText(sink: CapturedSink, expected: String, label: String) {
  check(sink.text() == expected, "$label: expected [$expected] but got [${sink.text()}]")
}

private fun newBuffer(
  scheduler: FakeScheduler,
  sink: CapturedSink,
  maxPendingChars: Int = ModelDeltaBuffer.MAX_PENDING_CHARS
): ModelDeltaBuffer = ModelDeltaBuffer(
  maxPendingChars = maxPendingChars,
  scheduleFlush = scheduler.schedule,
  emit = sink::emit
)

private fun checkTerminalOrdering(reason: String) {
  val scheduler = FakeScheduler()
  val sink = CapturedSink()
  val buffer = newBuffer(scheduler, sink)

  buffer.append("Hello")
  buffer.append(" wor")
  buffer.append("ld")
  check(sink.events.size == 1 && sink.events[0] == "Hello", "first chunk must emit promptly")
  val stale = scheduler.takeNextAction() ?: error("$reason: expected a scheduled flush")

  // The module flushes pending text before publishing its terminal event.
  buffer.finish()
  sink.terminal(reason)

  checkText(sink, "Hello world", reason)
  check(sink.terminalReason == reason, "$reason: terminal event must be recorded")
  val eventsAtTerminal = sink.events.size
  stale()
  buffer.append("after terminal")
  check(sink.events.size == eventsAtTerminal, "$reason: stale callback or late append emitted")
  check(buffer.pendingLength == 0, "$reason: pending text must be empty after finish")
  check(buffer.isTerminal, "$reason: buffer must be terminal after finish")
}

fun main() {
  // Empty stream: no events and no scheduled work.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink)
    buffer.append("")
    buffer.finish()
    check(sink.events.isEmpty(), "empty stream must emit nothing")
    check(scheduler.scheduledCount == 0, "empty stream must not schedule a flush")
    check(sink.terminalReason == null, "sink has no terminal yet")
  }

  // Single nonempty chunk: emitted promptly with no timer.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink)
    buffer.append("only")
    check(sink.events == listOf("only"), "single chunk must emit immediately")
    check(scheduler.scheduledCount == 0, "single chunk must not schedule a flush")
    buffer.finish()
    checkText(sink, "only", "single chunk")
    check(sink.events.size == 1, "finish must not re-emit empty pending text")
  }

  // Burst coalescing: one scheduled flush emits all later chunks in order.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink)
    buffer.append("A")
    buffer.append("B")
    buffer.append("C")
    buffer.append("D")
    check(sink.events == listOf("A"), "first chunk must emit before later chunks")
    check(scheduler.scheduledCount == 1, "burst must coalesce to one scheduled flush")
    check(scheduler.pendingCount() == 1, "one flush must remain pending")
    check(buffer.pendingLength == 3, "pending text must hold the remaining chunks")
    scheduler.runNext()
    check(sink.events == listOf("A", "BCD"), "scheduled flush must emit pending text in order")
    check(buffer.pendingLength == 0, "flush must clear pending text")
    buffer.finish()
    checkText(sink, "ABCD", "burst")
  }

  // Paused stream: pending text stays until the cadence callback, then finish flushes it.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink)
    buffer.append("first")
    buffer.append(" pa")
    buffer.append("used")
    check(sink.events == listOf("first"), "paused provider must not emit every chunk")
    check(scheduler.scheduledCount == 1, "paused provider must schedule one cadence flush")
    buffer.append(" later")
    check(sink.events == listOf("first"), "pending text must wait for flush or terminal")
    buffer.finish()
    checkText(sink, "first paused later", "paused stream")
    check(scheduler.pendingCount() == 0, "finish must cancel the scheduled flush")
    scheduler.runAll()
    checkText(sink, "first paused later", "paused stream after stale timer")
  }

  // Bound overflow: pending text never exceeds the bound and output stays exact.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink, maxPendingChars = 8)
    buffer.append("0")
    val parts = listOf("1234", "5678", "abcd", "efgh", "ijkl")
    for (part in parts) {
      buffer.append(part)
      check(buffer.pendingLength <= 8, "pending text must stay within the bound")
    }
    buffer.finish()
    checkText(sink, "0" + parts.joinToString(""), "size overflow")
    check(sink.events.size < parts.size + 1, "size overflow should still batch events")
  }

  // Oversized individual chunks, including Unicode surrogate pairs, are sent whole.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink, maxPendingChars = 8)
    val emoji = "😀"
    check(emoji.length == 2, "emoji is two UTF-16 code units")
    val oversized = emoji.repeat(5)
    check(oversized.length == 10, "oversized chunk must exceed the bound")
    buffer.append("a")
    buffer.append("b")
    buffer.append(oversized)
    check(sink.events == listOf("a", "b", oversized), "oversized chunk must emit directly after flush")
    check(buffer.pendingLength == 0, "oversized chunk must not sit in pending text")
    checkText(sink, "ab$oversized", "oversized Unicode chunk")
    buffer.finish()
    check(sink.events.size == 3, "oversized chunk must not be split or re-emitted")
  }

  // An oversized first chunk is also emitted whole without splitting.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink, maxPendingChars = 4)
    val oversized = "😀😀😀"
    buffer.append(oversized)
    check(sink.events == listOf(oversized), "oversized first chunk must emit whole")
    check(scheduler.scheduledCount == 0, "oversized first chunk must not schedule")
    buffer.finish()
    checkText(sink, oversized, "oversized first Unicode chunk")
  }

  // Chunks that split a surrogate pair still concatenate to the original text.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink, maxPendingChars = 2)
    buffer.append("\uD83D")
    buffer.append("\uDE00")
    buffer.finish()
    checkText(sink, "😀", "split surrogate pair")
  }

  // Every terminal reason flushes pending text before the terminal event.
  checkTerminalOrdering("failed")
  checkTerminalOrdering("cancelled")
  checkTerminalOrdering("released")
  checkTerminalOrdering("background_use_blocked")

  // A stale callback from one operation cannot publish after terminal or in a later operation.
  run {
    val scheduler = FakeScheduler()
    val firstSink = CapturedSink()
    val first = newBuffer(scheduler, firstSink)
    first.append("old")
    first.append(" text")
    val stale = scheduler.takeNextAction() ?: error("expected old scheduled flush")
    first.finish()
    val firstEvents = firstSink.events.toList()

    val secondSink = CapturedSink()
    val second = newBuffer(scheduler, secondSink)
    second.append("new")
    stale()
    check(firstSink.events == firstEvents, "stale callback must not publish into old operation")
    check(secondSink.events == listOf("new"), "stale callback must not publish into new operation")
    second.append(" text")
    second.finish()
    checkText(secondSink, "new text", "subsequent operation")
  }

  // Bounded scheduled work and event count across a long stream without wall-clock waits.
  run {
    val scheduler = FakeScheduler()
    val sink = CapturedSink()
    val buffer = newBuffer(scheduler, sink)
    val chunks = mutableListOf<String>()
    buffer.append("start")
    chunks.add("start")
    for (index in 0 until 500) {
      val chunk = "ab"
      buffer.append(chunk)
      chunks.add(chunk)
      if (index % 32 == 31) scheduler.runAll()
    }
    buffer.finish()
    checkText(sink, chunks.joinToString(""), "long stream")
    check(scheduler.scheduledCount <= 20, "scheduled work must stay bounded")
    check(sink.events.size <= 20, "emitted events must stay bounded")
    check(scheduler.pendingCount() == 0, "no timer may remain after finish")
  }

  print("ModelDeltaBuffer: all checks passed")
}
