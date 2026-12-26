package ai.kilo.reactnativessh.background

import ai.kilo.reactnativessh.ShellActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class IdleWatchTest {
  private class FakeClock(var nowMs: Long = 0L)

  private class FakeTimer {
    private data class Entry(val runnable: Runnable, val dueMs: Long)

    var posts = 0
    var cancels = 0
    private val entries = ArrayList<Entry>()

    fun post(runnable: Runnable, delayMs: Long, nowMs: Long) {
      posts += 1
      entries.removeAll { it.runnable === runnable }
      entries.add(Entry(runnable, nowMs + delayMs))
    }

    fun cancel(runnable: Runnable) {
      cancels += 1
      entries.removeAll { it.runnable === runnable }
    }

    fun advance(clock: FakeClock, toMs: Long) {
      while (true) {
        val next = entries.filter { it.dueMs <= toMs }.minByOrNull { it.dueMs } ?: return
        entries.remove(next)
        clock.nowMs = next.dueMs
        next.runnable.run()
      }
    }
  }

  private class Harness(quietMs: Long) {
    val clock = FakeClock()
    val timer = FakeTimer()
    val activity = ShellActivity()
    var quietCount = 0
    val watch = IdleWatch(
      quietMs = quietMs,
      activity = activity,
      nowMs = { clock.nowMs },
      post = { runnable, delay -> timer.post(runnable, delay, clock.nowMs) },
      cancel = { runnable -> timer.cancel(runnable) },
      onQuiet = { quietCount += 1 },
    )
  }

  @Test
  fun burstCoalescesTimerUpdatesAndFiresAtTrailingDeadline() {
    val harness = Harness(100)
    harness.watch.start()

    harness.clock.nowMs = 1_000
    harness.activity.markOutput()
    harness.clock.nowMs = 1_020
    harness.activity.markOutput()
    harness.clock.nowMs = 1_090
    harness.activity.markOutput()

    assertEquals(1, harness.timer.posts)
    assertEquals(0, harness.timer.cancels)

    harness.timer.advance(harness.clock, 1_099)
    assertEquals(0, harness.quietCount)

    harness.timer.advance(harness.clock, 1_190)
    assertEquals(1, harness.quietCount)
    assertEquals(1_190, harness.clock.nowMs)
  }

  @Test
  fun sustainedOutputReducesHandlerOperationsToQuietWindows() {
    val harness = Harness(100)
    harness.watch.start()

    for (chunk in 0 until 1_000) {
      harness.clock.nowMs = chunk.toLong()
      harness.activity.markOutput()
      harness.timer.advance(harness.clock, harness.clock.nowMs)
    }

    assertTrue(harness.timer.posts < 20)
    assertEquals(0, harness.timer.cancels)
    assertEquals(0, harness.quietCount)

    harness.clock.nowMs = 1_100
    harness.timer.advance(harness.clock, 1_100)
    assertEquals(1_099, harness.clock.nowMs)
    assertEquals(1, harness.quietCount)
  }

  @Test
  fun intermittentOutputReschedulesForTheRemainingQuietWindow() {
    val harness = Harness(100)
    harness.watch.start()

    harness.clock.nowMs = 0
    harness.activity.markOutput()
    harness.clock.nowMs = 60
    harness.activity.markOutput()
    harness.timer.advance(harness.clock, 100)
    assertEquals(0, harness.quietCount)
    assertEquals(2, harness.timer.posts)

    harness.clock.nowMs = 130
    harness.activity.markOutput()
    harness.timer.advance(harness.clock, 200)
    assertEquals(0, harness.quietCount)

    harness.timer.advance(harness.clock, 230)
    assertEquals(230, harness.clock.nowMs)
    assertEquals(1, harness.quietCount)
  }

  @Test
  fun zeroQuietMsFiresOnFirstExpiry() {
    val harness = Harness(0)
    harness.watch.start()
    harness.clock.nowMs = 50
    harness.activity.markOutput()
    harness.timer.advance(harness.clock, 50)
    assertEquals(1, harness.quietCount)
  }

  @Test
  fun silentWatchSchedulesNothingAndNeverFires() {
    val harness = Harness(100)
    harness.watch.start()
    harness.timer.advance(harness.clock, 10_000)
    assertEquals(0, harness.timer.posts)
    assertEquals(0, harness.quietCount)
  }

  @Test
  fun stopCancelsTimerAndIgnoresLateOutput() {
    val harness = Harness(100)
    harness.watch.start()
    harness.clock.nowMs = 10
    harness.activity.markOutput()
    assertEquals(1, harness.timer.posts)

    harness.watch.stop()
    assertEquals(1, harness.timer.cancels)
    assertFalse(harness.timer.posts > 1)

    harness.clock.nowMs = 20
    harness.activity.markOutput()
    harness.timer.advance(harness.clock, 10_000)
    assertEquals(1, harness.timer.posts)
    assertEquals(0, harness.quietCount)
  }

  @Test
  fun restartReattachesAfterAQuietCompletion() {
    val harness = Harness(100)
    harness.watch.start()
    harness.activity.markOutput()
    harness.timer.advance(harness.clock, 100)
    assertEquals(1, harness.quietCount)

    harness.watch.restart()
    harness.clock.nowMs = 200
    harness.activity.markOutput()
    harness.timer.advance(harness.clock, 300)
    assertEquals(2, harness.quietCount)
  }
}
