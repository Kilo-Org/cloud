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
 * raises a notification. A watch is one-shot while backgrounded: it fires
 * after `quietMs` without output. Quiet periods on screen leave it armed
 * without posting or notifying.
 */
internal object IdleNotifications {
  val registry: IdleNotificationRegistry<Context> = IdleNotificationRegistry(
    appForeground = { isAppForeground() },
    nowMs = { SystemClock.uptimeMillis() },
    post = { runnable, delay -> mainHandler.postDelayed(runnable, delay) },
    cancel = { runnable -> mainHandler.removeCallbacks(runnable) },
    postIdle = { context, shellId, title, body ->
      SessionNotifications.postIdle(context, shellId, title, body)
    },
  )

  fun cancel(shellId: String): Boolean = registry.cancel(shellId)

  fun isArmed(shellId: String): Boolean = registry.isArmed(shellId)

  fun release(shellId: String) {
    registry.release(shellId)
  }
}

/**
 * Owns the process-global watches and decides what a quiet period means. A
 * quiet period on screen re-arms the same watch instead of consuming it, so a
 * later background completion still notifies and signals its creator.
 */
internal class IdleNotificationRegistry<C>(
  private val appForeground: () -> Boolean,
  private val nowMs: () -> Long,
  private val post: (Runnable, Long) -> Unit,
  private val cancel: (Runnable) -> Unit,
  private val postIdle: (C, String, String, String?) -> Unit,
) {
  private val lock = Any()
  private val watches: HashMap<String, Watch<C>> = HashMap()

  fun watch(
    context: C,
    shellId: String,
    quietMs: Long,
    activity: ShellActivity,
    title: String,
    body: String?,
    onFinished: () -> Unit,
  ) {
    val entry = Watch(
      context = context,
      shellId = shellId,
      quietMs = quietMs,
      activity = activity,
      title = title,
      body = body,
      onFinished = onFinished,
      nowMs = nowMs,
      post = post,
      cancel = cancel,
      onQuiet = { armedWatch -> finish(armedWatch) },
    )

    synchronized(lock) {
      val existing = watches.remove(shellId)
      if (existing != null) {
        existing.stop()
      }
      watches.put(shellId, entry)
      entry.start()
    }
  }

  fun cancel(shellId: String): Boolean {
    return synchronized(lock) {
      val existing = watches.remove(shellId)
      if (existing == null) {
        false
      } else {
        existing.stop()
        true
      }
    }
  }

  fun isArmed(shellId: String): Boolean {
    return synchronized(lock) {
      watches.containsKey(shellId)
    }
  }

  fun release(shellId: String) {
    cancel(shellId)
  }

  private fun finish(entry: Watch<C>) {
    if (appForeground()) {
      synchronized(lock) {
        if (watches.get(entry.shellId) === entry) {
          entry.restart()
        }
      }
      return
    }

    synchronized(lock) {
      if (watches.get(entry.shellId) !== entry) {
        return
      }

      watches.remove(entry.shellId)
      entry.stop()
    }

    postIdle(entry.context, entry.shellId, entry.title, entry.body)
    entry.onFinished()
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

  /** Reattaches after a quiet completion that kept the watch armed on screen. */
  fun restart() {
    synchronized(lock) {
      if (!stopped) {
        return
      }
      stopped = false
      timerArmed = false
    }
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

internal class Watch<C>(
  val context: C,
  val shellId: String,
  quietMs: Long,
  activity: ShellActivity,
  val title: String,
  val body: String?,
  val onFinished: () -> Unit,
  nowMs: () -> Long,
  post: (Runnable, Long) -> Unit,
  cancel: (Runnable) -> Unit,
  onQuiet: (Watch<C>) -> Unit,
) {
  private val idle = IdleWatch(
    quietMs = quietMs,
    activity = activity,
    nowMs = nowMs,
    post = post,
    cancel = cancel,
    onQuiet = { onQuiet(this) },
  )

  fun start() {
    idle.start()
  }

  fun restart() {
    idle.restart()
  }

  fun stop() {
    idle.stop()
  }
}
