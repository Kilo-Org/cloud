package com.kilocode.homewidgetrefresh

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.bridge.WritableMap
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.jstasks.HeadlessJsTaskEventListener
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** WorkManager performs networking before booting JS; JS is only the widget renderer. */
class HomeWidgetRefreshWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  /** The worker has released its React registration. */
  @Volatile private var released = false
  @Volatile private var contextReady: CountDownLatch? = null
  private val finished = CountDownLatch(1)
  private var listener: ReactInstanceEventListener? = null
  private var taskContext: HeadlessJsTaskContext? = null
  private var taskListener: HeadlessJsTaskEventListener? = null
  private var taskId = -1

  override fun doWork(): Result {
    try {
      val payload = try { HomeWidgetStore.fetch(applicationContext) } catch (_: Exception) { null }
      if (payload != null && !isStopped) render(payload)
      return Result.success()
    } finally {
      cleanup()
      if (!isStopped) HomeWidgetStore.schedule(applicationContext)
    }
  }

  private fun render(payload: JSONObject) {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(60)
    val host = (applicationContext as? ReactApplication)?.reactHost ?: return
    val readyContext = AtomicReference<ReactContext?>(null)
    val ready = CountDownLatch(1)
    contextReady = ready
    val pending = object : ReactInstanceEventListener {
      override fun onReactContextInitialized(context: ReactContext) {
        if (readyContext.compareAndSet(null, context)) ready.countDown()
      }
    }
    UiThreadUtil.runOnUiThread {
      if (released) {
        ready.countDown()
        return@runOnUiThread
      }
      val current = host.currentReactContext
      if (current != null) {
        readyContext.set(current)
        ready.countDown()
      } else {
        listener = pending
        host.addReactInstanceEventListener(pending)
        val initialized = host.currentReactContext
        if (initialized != null) {
          host.removeReactInstanceEventListener(pending)
          listener = null
          readyContext.set(initialized)
          ready.countDown()
        } else host.start()
      }
    }
    val readyRemaining = deadline - System.nanoTime()
    if (readyRemaining <= 0 || !ready.await(readyRemaining, TimeUnit.NANOSECONDS) || released) return
    val context = readyContext.get() ?: return
    val map = writableMap(payload)
    val current = HomeWidgetStore.current(applicationContext, payload.getString("scopeKey"), payload.getLong("accountEpoch"), payload.getString("generation"))
    if (released || !current) {
      finished.countDown()
      return
    }
    val tasks = HeadlessJsTaskContext.getInstance(context)
    val events = object : HeadlessJsTaskEventListener {
      override fun onHeadlessJsTaskStart(id: Int) = Unit
      override fun onHeadlessJsTaskFinish(id: Int) { if (id == taskId) finished.countDown() }
    }
    UiThreadUtil.runOnUiThread {
      if (released) {
        finished.countDown()
        return@runOnUiThread
      }
      listener?.let { host.removeReactInstanceEventListener(it) }
      listener = null
      startTask(tasks, events, map)
    }
    val taskRemaining = deadline - System.nanoTime()
    if (taskRemaining > 0) finished.await(taskRemaining, TimeUnit.NANOSECONDS)
  }

  private fun startTask(tasks: HeadlessJsTaskContext, events: HeadlessJsTaskEventListener, payload: WritableMap) {
    taskContext = tasks
    taskListener = events
    tasks.addTaskEventListener(events)
    taskId = tasks.startTask(HeadlessJsTaskConfig(BuildConfig.HOME_WIDGET_REFRESH_TASK_KEY, payload, 45_000, true))
  }

  private fun cleanup() {
    released = true
    contextReady?.countDown()
    UiThreadUtil.runOnUiThread {
      val host = (applicationContext as? ReactApplication)?.reactHost
      listener?.let { host?.removeReactInstanceEventListener(it) }
      listener = null
      taskListener?.let { taskContext?.removeTaskEventListener(it) }
      taskListener = null
      taskContext = null
      taskId = -1
    }
  }
  override fun onStopped() { super.onStopped(); cleanup(); finished.countDown() }
}

class HomeWidgetRevocationWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  override fun doWork(): Result =
    if (runCatching { HomeWidgetStore.revokeRetired(applicationContext) }.getOrDefault(false)) Result.success()
    else Result.retry()
}
