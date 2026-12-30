package expo.modules.kiloandroidmodel

import java.util.ArrayDeque

private fun expect(condition: Boolean, message: String) {
  if (!condition) throw IllegalStateException(message)
}

private class FakeScheduler {
  class Entry(val delayMs: Long, val action: () -> Unit) {
    var cancelled = false
  }

  val entries = ArrayDeque<Entry>()
  var scheduleCount = 0
  var cancelCount = 0

  fun schedule(delayMs: Long, action: () -> Unit): () -> Unit {
    scheduleCount += 1
    val entry = Entry(delayMs, action)
    entries.addLast(entry)
    return {
      if (!entry.cancelled) {
        entry.cancelled = true
        cancelCount += 1
      }
    }
  }

  fun fireOldest() {
    check(entries.isNotEmpty(), "expected a scheduled flush")
    val entry = entries.removeFirst()
    if (!entry.cancelled) entry.action.invoke()
  }

  fun liveEntries(): Int {
    var count = 0
    for (entry in entries) {
      if (!entry.cancelled) count += 1
    }
    return count
  }
}

private class FakeSink {
  val sends = ArrayList<String>()
  val events = ArrayList<String>()

  val emit: (String) -> Unit = { text ->
    sends.add(text)
    events.add("delta:$text")
  }
}

private fun createCoalescer(
  sink: FakeSink,
  scheduler: FakeScheduler,
  maxPending: Int = 8192
): DeltaCoalescer = DeltaCoalescer(
  emit = sink.emit,
  schedule = { delayMs, action -> scheduler.schedule(delayMs, action) },
  maxPending = maxPending
)

private fun isWellFormed(text: String): Boolean {
  var index = 0
  while (index < text.length) {
    val code = text[index].code
    if (code in 0xD800..0xDBFF) {
      if (index + 1 >= text.length) return false
      val next = text[index + 1].code
      if (next !in 0xDC00..0xDFFF) return false
      index += 2
    } else if (code in 0xDC00..0xDFFF) {
      return false
    } else {
      index += 1
    }
  }
  return true
}

private fun checkBurstCoalescingAndWorkCount() {
  val sink = FakeSink()
  val scheduler = FakeScheduler()
  val coalescer = createCoalescer(sink, scheduler)
  val expected = StringBuilder()
  for (i in 0 until 500) {
    val chunk = "chunk-$i;"
    expected.append(chunk)
    coalescer.append(chunk)
  }
  expect(sink.sends.isEmpty(), "burst must not cross the bridge per chunk")
  expect(sink.events.isEmpty(), "burst must not emit bridge events per chunk")
  expect(scheduler.scheduleCount == 1, "burst must schedule at most one flush")
  expect(scheduler.entries.first().delayMs == 30L, "flush cadence must be 30 ms")
  scheduler.fireOldest()
  expect(sink.sends.size == 1, "burst must emit exactly one bridge event")
  expect(sink.events.size == 1, "burst must emit one delta event")
  expect(sink.sends[0] == expected.toString(), "coalesced text must preserve order")
  expect(scheduler.liveEntries() == 0, "flush must leave no live timer")
}

private fun checkCadenceAndQuietStream() {
  val sink = FakeSink()
  val scheduler = FakeScheduler()
  val coalescer = createCoalescer(sink, scheduler)
  coalescer.append("quiet")
  for (i in 0 until 20) coalescer.append("!")
  expect(scheduler.scheduleCount == 1, "cadence timer must not reset per chunk")
  expect(scheduler.entries.first().delayMs == 30L, "cadence must stay at 30 ms")
  scheduler.fireOldest()
  expect(sink.sends == listOf("quiet" + "!".repeat(20)), "quiet stream must flush")
  coalescer.append("next")
  expect(scheduler.scheduleCount == 2, "later text must schedule a new flush")
  expect(scheduler.liveEntries() == 1, "later text must leave one live timer")
  expect(scheduler.entries.last().delayMs == 30L, "later timer must keep the cadence")
  scheduler.fireOldest()
  expect(sink.sends.size == 2, "second flush must emit")
}

private fun checkUnicodeAndEmptyChunks() {
  val sink = FakeSink()
  val scheduler = FakeScheduler()
  val coalescer = createCoalescer(sink, scheduler)
  val pieces = listOf("", "A", "\uD83D", "\uDE00", "B", "", "\u00E9", "\uD83D\uDE00", "C")
  for (piece in pieces) coalescer.append(piece)
  expect(scheduler.scheduleCount == 1, "empty chunks must not schedule extra flushes")
  scheduler.fireOldest()
  expect(sink.sends == listOf("A\uD83D\uDE00B\u00E9\uD83D\uDE00C"), "Unicode text must survive")

  val emptySink = FakeSink()
  val emptyScheduler = FakeScheduler()
  val emptyCoalescer = createCoalescer(emptySink, emptyScheduler)
  emptyCoalescer.append("")
  expect(emptySink.sends.isEmpty(), "empty input must not emit")
  expect(emptyScheduler.scheduleCount == 0, "empty input must not schedule")
}

private fun checkCapacityAndOversizedChunks() {
  val sink = FakeSink()
  val scheduler = FakeScheduler()
  val coalescer = createCoalescer(sink, scheduler, maxPending = 4)
  val input = "A\uD83D\uDE00BC\uD83D\uDE00DEFG\uD83D\uDE00HIJKLMNOP"
  coalescer.append(input)
  expect(sink.sends.size >= 2, "oversized chunks must flush at capacity")
  for (emitted in sink.sends) {
    expect(emitted.length <= 4, "flush must be bounded by capacity")
    expect(isWellFormed(emitted), "capacity flush must not split a surrogate pair")
  }
  scheduler.fireOldest()
  for (emitted in sink.sends) {
    expect(isWellFormed(emitted), "timer flush must not split a surrogate pair")
  }
  expect(sink.sends.joinToString("") == input, "oversized chunks must not lose text")
  expect(scheduler.liveEntries() == 0, "oversized stream must clear its timer")
}

private fun checkTerminalOrdering() {
  for (terminal in listOf("done", "error")) {
    val sink = FakeSink()
    val scheduler = FakeScheduler()
    val coalescer = createCoalescer(sink, scheduler)
    coalescer.append("partial")
    coalescer.finish()
    sink.events.add(terminal)
    expect(
      sink.events == listOf("delta:partial", terminal),
      "pending text must flush before $terminal"
    )
    expect(scheduler.liveEntries() == 0, "finish must cancel the timer")
    expect(scheduler.cancelCount == 1, "finish must cancel exactly one timer")
    coalescer.finish()
    coalescer.append("ignored")
    expect(sink.events == listOf("delta:partial", terminal), "finish must settle once")
    expect(scheduler.scheduleCount == 1, "append after finish must not schedule")
  }
}

private fun checkCancellationAndStaleCallbacks() {
  val sink = FakeSink()
  val scheduler = FakeScheduler()
  val coalescer = createCoalescer(sink, scheduler)
  coalescer.append("pending")
  val stale = scheduler.entries.first().action
  coalescer.cancel()
  expect(sink.sends.isEmpty(), "cancel must drop buffered text")
  expect(scheduler.liveEntries() == 0, "cancel must leave no live timer")
  expect(scheduler.cancelCount == 1, "cancel must cancel the timer")
  stale.invoke()
  coalescer.append("after-cancel")
  expect(sink.sends.isEmpty(), "stale callback and append after cancel must not emit")
  expect(scheduler.scheduleCount == 1, "append after cancel must not schedule")
}

private fun checkStaleTimerGeneration() {
  val sink = FakeSink()
  val scheduler = FakeScheduler()
  val coalescer = createCoalescer(sink, scheduler)
  coalescer.append("first")
  val firstAction = scheduler.entries.first().action
  scheduler.fireOldest()
  expect(sink.sends == listOf("first"), "first timer must flush first text")
  coalescer.append("second")
  firstAction.invoke()
  expect(
    sink.sends == listOf("first"),
    "stale timer callback must not flush a later batch"
  )
  expect(scheduler.liveEntries() == 1, "later batch must keep its live timer")
  scheduler.fireOldest()
  expect(sink.sends == listOf("first", "second"), "successor timer must flush its batch")
}

private fun checkSuccessiveOperations() {
  val sends = ArrayList<String>()
  val schedulerA = FakeScheduler()
  val schedulerB = FakeScheduler()
  val first = DeltaCoalescer(
    emit = { text -> sends.add("one:$text") },
    schedule = { delayMs, action -> schedulerA.schedule(delayMs, action) }
  )
  val second = DeltaCoalescer(
    emit = { text -> sends.add("two:$text") },
    schedule = { delayMs, action -> schedulerB.schedule(delayMs, action) }
  )
  first.append("old")
  val staleOld = schedulerA.entries.first().action
  first.finish()
  second.append("new")
  staleOld.invoke()
  schedulerB.fireOldest()
  expect(sends == listOf("one:old", "two:new"), "operations must not cross-contaminate")
  expect(schedulerA.liveEntries() == 0, "first operation must leave no timer")
  expect(schedulerB.liveEntries() == 0, "second operation must leave no timer")
}

fun main() {
  checkBurstCoalescingAndWorkCount()
  checkCadenceAndQuietStream()
  checkUnicodeAndEmptyChunks()
  checkCapacityAndOversizedChunks()
  checkTerminalOrdering()
  checkCancellationAndStaleCallbacks()
  checkStaleTimerGeneration()
  checkSuccessiveOperations()
  println("DeltaCoalescer checks: all checks passed")
}
