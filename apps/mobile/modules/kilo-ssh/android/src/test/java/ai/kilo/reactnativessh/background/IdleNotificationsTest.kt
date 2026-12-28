package ai.kilo.reactnativessh.background

import ai.kilo.reactnativessh.EVENT_COMMAND_FINISHED
import ai.kilo.reactnativessh.IdleNotify
import ai.kilo.reactnativessh.SshEventChannel
import ai.kilo.reactnativessh.SshEventSink
import ai.kilo.reactnativessh.ShellActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class IdleNotificationsTest {
  private class FakeClock(var nowMs: Long = 0L)

  private class FakeTimer {
    private data class Entry(val runnable: Runnable, val dueMs: Long)

    private val entries = ArrayList<Entry>()

    fun post(runnable: Runnable, delayMs: Long, nowMs: Long) {
      entries.removeAll { it.runnable === runnable }
      entries.add(Entry(runnable, nowMs + delayMs))
    }

    fun cancel(runnable: Runnable) {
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

  private class Harness {
    val clock = FakeClock()
    val timer = FakeTimer()
    val activity = ShellActivity()
    var foreground = false
    val notifications = mutableListOf<Triple<String, String, String?>>()
    val registry = IdleNotificationRegistry<String>(
      appForeground = { foreground },
      nowMs = { clock.nowMs },
      post = { runnable, delay -> timer.post(runnable, delay, clock.nowMs) },
      cancel = { runnable -> timer.cancel(runnable) },
      postIdle = { _, shellId, title, body -> notifications.add(Triple(shellId, title, body)) },
    )
  }

  @Test
  fun onScreenQuietCompletionKeepsWatchArmedForLaterBackgroundNotification() {
    val harness = Harness()
    harness.foreground = true
    var finished = 0

    harness.registry.watch(
      context = "context",
      shellId = "shell-1",
      quietMs = 100,
      activity = harness.activity,
      title = "Command finished",
      body = "session body",
      onFinished = { finished += 1 },
    )

    harness.clock.nowMs = 0
    harness.activity.markOutput()
    harness.timer.advance(harness.clock, 100)

    assertEquals(0, harness.notifications.size)
    assertEquals(0, finished)
    assertTrue(harness.registry.isArmed("shell-1"))

    harness.foreground = false
    harness.clock.nowMs = 200
    harness.activity.markOutput()
    harness.timer.advance(harness.clock, 300)

    assertEquals(
      listOf(Triple("shell-1", "Command finished", "session body")),
      harness.notifications,
    )
    assertEquals(1, finished)
    assertFalse(harness.registry.isArmed("shell-1"))
  }

  @Test
  fun restoredWatchDeliversCompletionToCurrentlyAttachedModule() {
    val harness = Harness()
    val events = SshEventChannel()
    val first = mutableListOf<Pair<String, Map<String, Any?>>>()
    val second = mutableListOf<Pair<String, Map<String, Any?>>>()
    val firstSink = SshEventSink { name, payload -> first.add(name to payload) }
    val secondSink = SshEventSink { name, payload -> second.add(name to payload) }
    events.attach(firstSink)

    val notify = IdleNotify(events, harness.registry)
    notify.watch(
      context = "context",
      shellId = "shell-1",
      quietMs = 100,
      activity = harness.activity,
      title = "Command finished",
      body = null,
    )
    harness.clock.nowMs = 0
    harness.activity.markOutput()

    events.detach(firstSink)
    events.attach(secondSink)
    harness.timer.advance(harness.clock, 100)

    assertTrue(first.isEmpty())
    assertEquals(1, second.size)
    assertEquals(EVENT_COMMAND_FINISHED, second[0].first)
    assertEquals(mapOf("shellId" to "shell-1"), second[0].second)
  }

  @Test
  fun detachingPreviousModuleDoesNotClearNewerSink() {
    val events = SshEventChannel()
    val first = mutableListOf<Pair<String, Map<String, Any?>>>()
    val second = mutableListOf<Pair<String, Map<String, Any?>>>()
    val firstSink = SshEventSink { name, payload -> first.add(name to payload) }
    val secondSink = SshEventSink { name, payload -> second.add(name to payload) }

    events.attach(firstSink)
    events.attach(secondSink)
    events.detach(firstSink)
    events.emitCommandFinished("shell-1")

    assertTrue(first.isEmpty())
    assertEquals(1, second.size)
    assertEquals(EVENT_COMMAND_FINISHED, second[0].first)
    assertEquals(mapOf("shellId" to "shell-1"), second[0].second)
  }
}
