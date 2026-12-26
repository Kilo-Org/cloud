package ai.kilo.reactnativessh.background

import ai.kilo.reactnativessh.ShellActivity
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.atomic.AtomicLong

private val mainHandler = Handler(Looper.getMainLooper())

/**
 * Watches shell output so a command that finishes while the app is off screen
 * raises a notification. A watch is one-shot: it fires after `quietMs` without
 * output, and drops itself without firing when the app is on screen.
 */
internal object IdleNotifications {
  private val lock = Any()
  private val watches = HashMap<String, Watch>()

  fun watch(
    context: Context,
    shellId: String,
    quietMs: Long,
    activity: ShellActivity,
    title: String,
    body: String?,
    onFinished: () -> Unit,
  ) {
    val watch = Watch(context, shellId, quietMs, activity, title, body, onFinished, ::finish)

    synchronized(lock) {
      watches.remove(shellId)?.stop()
      watches[shellId] = watch
      watch.start()
    }
  }

  fun cancel(shellId: String): Boolean {
    return synchronized(lock) {
      val watch = watches.remove(shellId)
      if (watch == null) {
        false
      } else {
        watch.stop()
        true
      }
    }
  }

  fun isArmed(shellId: String): Boolean = synchronized(lock) { watches.containsKey(shellId) }

  fun release(shellId: String) {
    cancel(shellId)
  }

  private fun finish(watch: Watch) {
    synchronized(lock) {
      if (watches[watch.shellId] !== watch) {
        return
      }

      watches.remove(watch.shellId)
      watch.stop()
    }

    if (isAppForeground()) {
      return
    }

    SessionNotifications.postIdle(watch.context, watch.shellId, watch.title, watch.body)
    watch.onFinished()
  }
}

/**
 * Coalesces terminal output into one armed quiet timer. Chunks that arrive
 * while the timer is armed only advance the trailing deadline, so a burst of
 * output costs a handler post per quiet window instead of one per chunk.
 */
internal class IdleWatch(
  private val quietMs: Long,
  private val activity: ShellActivity,
  private val nowMs: () -> Long,
  private val post: (Runnable, Long) -> Unit,
  private val cancel: (Runnable) -> Unit,
  private val onQuiet: () -> Unit,
) {
  private val lock = Any()
  @Volatile private var stopped = false
  private val lastOutputAtMs = AtomicLong(0L)
  private var timerArmed = false
  private val quiet = Runnable { onTimer() }
  private val onOutput: () -> Unit = { recordOutput() }

  fun start() {
    activity.addListener(onOutput)
  }

  fun recordOutput() {
    val at = nowMs()
    synchronized(lock) {
      if (stopped) {
        return
      }
      if (at > lastOutputAtMs.get()) {
        lastOutputAtMs.set(at)
      }
      if (timerArmed) {
        return
      }
      timerArmed = true
      post(quiet, quietMs)
    }
  }

  private fun onTimer() {
    synchronized(lock) {
      if (stopped || !timerArmed) {
        return
      }
      val elapsed = maxOf(0L, nowMs() - lastOutputAtMs.get())
      val remaining = quietMs - elapsed
      if (remaining > 0L) {
        post(quiet, remaining)
        return
      }
      stopped = true
      timerArmed = false
    }
    activity.removeListener(onOutput)
    onQuiet()
  }

  fun stop() {
    synchronized(lock) {
      if (stopped) {
        return
      }
      stopped = true
      if (timerArmed) {
        timerArmed = false
        cancel(quiet)
      }
    }
    activity.removeListener(onOutput)
  }
}

private class Watch(
  val context: Context,
  val shellId: String,
  quietMs: Long,
  activity: ShellActivity,
  val title: String,
  val body: String?,
  val onFinished: () -> Unit,
  onQuiet: (Watch) -> Unit,
) {
  private val idle = IdleWatch(
    quietMs = quietMs,
    activity = activity,
    nowMs = SystemClock::uptimeMillis,
    post = { runnable, delay -> mainHandler.postDelayed(runnable, delay) },
    cancel = { runnable -> mainHandler.removeCallbacks(runnable) },
    onQuiet = { onQuiet(this) },
  )

  fun start() {
    idle.start()
  }

  fun stop() {
    idle.stop()
  }
}
