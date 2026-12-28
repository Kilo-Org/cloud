package ai.kilo.reactnativessh.background

import ai.kilo.reactnativessh.SshRegistry
import android.content.Context
import android.os.Handler
import android.os.Looper

/**
 * Where a localized body puts the session count. JavaScript renders the
 * translated sentence once with this token in place of the number, and the
 * native side substitutes the registry's own count, so the text never depends
 * on a number the destroyed runtime once reported.
 */
internal const val COUNT_TOKEN = "{count}"

internal data class SessionTexts(
  val channelName: String,
  val title: String,
  val bodyTemplate: String,
  val disconnectAllLabel: String,
)

/**
 * One lock-protected lifecycle for the SSH foreground service.
 *
 * `phase` and `attempt` are the single source of truth: every new attempt gets
 * a fresh token, and every queued start/stop or foreground retry is fenced by
 * the token it was created for. Returning to idle invalidates the attempt, so
 * callbacks from a closed session cannot suppress or start a later one.
 */
internal class BackgroundSessionMachine(
  private val sessionCount: () -> Int,
  private val appForeground: () -> Boolean,
  private val startService: (Context) -> Boolean,
  private val stopService: (Context) -> Unit,
  private val post: (() -> Unit) -> Unit,
  private val whenForeground: (() -> Unit) -> Unit,
  private val refreshNotification: (Context) -> Unit,
) {
  private val lock = Any()
  private val idle = 0
  private val starting = 1
  private val running = 2
  private val deferred = 3
  private var phase = 0
  private var attempt = 0L

  // Set once startService succeeds and cleared once stopService runs, so an
  // idle transition still stops a service left behind by an earlier attempt
  // that a reopen raced past before the queued stop executed. It is
  // deliberately kept across new attempts: the earlier service is still alive
  // until a stop actually runs.
  private var serviceRunning = false

  fun sync(context: Context) {
    synchronized(lock) {
      val count = sessionCount()
      if (count == 0) {
        if (phase != idle) {
          val hasService = serviceRunning || phase == running
          phase = idle
          attempt += 1
          if (hasService) {
            val token = attempt
            post { stopIfCurrent(token, context) }
          }
        }
      } else if (phase == idle) {
        phase = starting
        attempt += 1
        val token = attempt
        post { start(token, context) }
      } else if (phase == running) {
        refresh(context)
      }
    }
  }

  fun refresh(context: Context) {
    post {
      synchronized(lock) {
        if (phase == running) {
          refreshNotification(context)
        }
      }
    }
  }

  private fun start(token: Long, context: Context) {
    var launchNow = false
    var deferNow = false
    synchronized(lock) {
      if (token == attempt && phase == starting && sessionCount() > 0) {
        if (appForeground()) {
          launchNow = true
        } else {
          phase = deferred
          deferNow = true
        }
      }
    }
    if (launchNow) {
      launch(token, context)
    } else if (deferNow) {
      whenForeground { retry(token, context) }
    }
  }

  private fun retry(token: Long, context: Context) {
    var launchNow = false
    var reschedule = false
    synchronized(lock) {
      if (token == attempt && phase == deferred && sessionCount() > 0) {
        if (appForeground()) {
          phase = starting
          launchNow = true
        } else {
          reschedule = true
        }
      }
    }
    if (launchNow) {
      launch(token, context)
    } else if (reschedule) {
      whenForeground { retry(token, context) }
    }
  }

  private fun launch(token: Long, context: Context) {
    var current = false
    synchronized(lock) {
      if (token == attempt && phase == starting && sessionCount() > 0) {
        current = true
      }
    }
    if (current) {
      val started = startService(context)
      var runningNow = false
      var deferNow = false
      var compensate = false
      synchronized(lock) {
        if (token == attempt && phase == starting) {
          if (started) {
            serviceRunning = true
            phase = running
            runningNow = true
          } else {
            phase = deferred
            deferNow = true
          }
        } else if (started) {
          compensate = true
        }
      }
      if (compensate) {
        stopService(context)
        synchronized(lock) {
          serviceRunning = false
        }
      } else if (runningNow) {
        refresh(context)
      } else if (deferNow) {
        whenForeground { retry(token, context) }
      }
    }
  }

  private fun stopIfCurrent(token: Long, context: Context) {
    var stopNow = false
    synchronized(lock) {
      if (token == attempt && phase == idle) {
        serviceRunning = false
        stopNow = true
      }
    }
    if (stopNow) {
      stopService(context)
    }
  }
}

/**
 * The background notification and the service lifecycle, driven by the native
 * registry rather than by a count JavaScript reports.
 *
 * The registry is the only owner of the open sessions, so the number in the
 * notification is read from it on every sync: a JavaScript reload can neither
 * inflate nor zero the count, a session that dies while no runtime is attached
 * still drops out of the text, and the foreground service stops exactly when
 * the last native session goes away.
 *
 * `sync` arrives from the module's coroutines and from the core's disconnect
 * callback, so the count, the transition it implies and the queued action all
 * fall under the state machine's one lock: two interleaved transitions would
 * otherwise post a stop for a start that had not been posted yet.
 */
internal object BackgroundSessions {
  private val mainHandler = Handler(Looper.getMainLooper())

  @Volatile var texts = SessionTexts("SSH sessions", "SSH session active", "", "Disconnect all")
    private set

  private val machine = BackgroundSessionMachine(
    sessionCount = { SshRegistry.sessionCount() },
    appForeground = { isAppForeground() },
    startService = { context -> SshSessionService.start(context) },
    stopService = { context -> SshSessionService.stop(context) },
    post = { action -> mainHandler.post(action) },
    whenForeground = { action -> runWhenForeground(action) },
    refreshNotification = { context -> SessionNotifications.postOngoing(context) },
  )

  /** Invoked from the notification action; set once the registry is up. */
  var disconnectAll: (() -> Unit)? = null

  /** The localized body with the live session count in it. */
  fun body(): String = texts.bodyTemplate.replace(COUNT_TOKEN, SshRegistry.sessionCount().toString())

  fun configure(
    context: Context,
    channelName: String,
    title: String,
    disconnectAllLabel: String,
  ): Int {
    texts = texts.copy(
      channelName = channelName,
      title = title,
      disconnectAllLabel = disconnectAllLabel,
    )
    sync(context)

    return SshRegistry.sessionCount()
  }

  fun setBody(context: Context, template: String) {
    texts = texts.copy(bodyTemplate = template)
    machine.refresh(context)
  }

  fun sync(context: Context) {
    machine.sync(context)
  }
}
