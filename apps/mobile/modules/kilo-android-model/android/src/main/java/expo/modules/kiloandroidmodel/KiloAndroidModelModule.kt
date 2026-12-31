package expo.modules.kiloandroidmodel

import android.os.Build
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class KiloAndroidModelModule : Module() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  // All operation state, events, and promise settlement are serialized on Main.
  private var foreground = false
  private var active: Operation? = null

  override fun definition() = ModuleDefinition {
    Name("KiloAndroidModel")
    Events("onModelEvent", "onModelDownload")

    OnCreate {
      // Only ever raise the flag here: the resume event may already have run.
      // React replays onHostResume to a listener added while resumed.
      scope.launch {
        if (appContext.currentActivity?.hasWindowFocus() == true) foreground = true
      }
    }
    OnActivityEntersForeground {
      scope.launch { foreground = true }
    }
    OnActivityEntersBackground {
      scope.launch {
        foreground = false
        // Inference is foreground-only. The system-managed download is not
        // inference, so leaving the app does not abort it.
        if (active?.isDownload == false) {
          stopActive(NativeModelContract.Reasons.BACKGROUND_USE_BLOCKED)
        }
      }
    }
    OnActivityDestroys {
      scope.launch {
        foreground = false
        stopActive(NativeModelContract.Reasons.RELEASED)
      }
    }
    OnDestroy {
      scope.launch {
        stopActive(NativeModelContract.Reasons.RELEASED)
        scope.cancel()
      }
    }

    // A status check never takes the inference slot: checking while a reply
    // streams must neither read as busy nor stop the reply.
    AsyncFunction("availability") { promise: Promise ->
      enqueue(promise) { promise.resolve(availability()) }
    }

    // Only this explicit JS entry point initiates the system-managed download.
    AsyncFunction("download") { promise: Promise ->
      startOperation(promise, isDownload = true) { operation ->
        val backend = createBackend(operation)
        backend.download { event ->
          if (!operation.terminal) sendEvent("onModelDownload", event)
        }
        null
      }
    }

    AsyncFunction("countTokens") { request: Map<String, Any?>, promise: Promise ->
      startOperation(promise) { operation ->
        createBackend(operation).countTokens(ModelRequest.parse(request))
      }
    }

    AsyncFunction("generate") { request: Map<String, Any?>, promise: Promise ->
      val id = request["id"] as? String ?: ""
      startOperation(
        promise,
        id = id,
        complete = { completion ->
          sendEvent("onModelEvent", completion + mapOf("id" to id, "kind" to "done"))
          promise.resolve(null)
        }
      ) { operation ->
        if (id.isEmpty()) throw ModelFailure(NativeModelContract.Reasons.INVALID_REQUEST)
        createBackend(operation).generate(ModelRequest.parse(request)) { text ->
          appendDelta(operation, text)
        }
      }
    }

    AsyncFunction("cancel") { id: String, promise: Promise ->
      enqueue(promise) {
        val matched = active?.id == id
        if (matched) stopActive(NativeModelContract.Reasons.CANCELLED)
        promise.resolve(matched)
      }
    }

    AsyncFunction("release") { promise: Promise ->
      enqueue(promise) {
        stopActive(NativeModelContract.Reasons.RELEASED)
        promise.resolve(null)
      }
    }
  }

  /**
   * Runs [body] in the one inference slot and settles [promise] through
   * [complete]. The body's result type reaches [complete], so an id-carrying
   * operation hands its event payload over as the map it already is.
   */
  private fun <T> startOperation(
    promise: Promise,
    id: String? = null,
    isDownload: Boolean = false,
    complete: (T) -> Unit = { promise.resolve(it) },
    body: suspend (Operation) -> T
  ) {
    enqueue(promise) {
      // Reject rather than queue or overwrite a live inference. The rejected
      // promise is the busy result; don't send an error under a reused live id.
      if (active != null) {
        promise.reject(
          NativeModelContract.Reasons.BUSY,
          NativeModelContract.Reasons.BUSY,
          null
        )
        return@enqueue
      }
      val operation = Operation(promise, id, isDownload, currentCoroutineContext()[Job]!!)
      active = operation
      try {
        if (!foreground) throw ModelFailure(NativeModelContract.Reasons.BACKGROUND_USE_BLOCKED)
        val result = body(operation)
        currentCoroutineContext().ensureActive()
        if (!operation.terminal) {
          operation.terminal = true
          flushPendingDelta(operation)
          complete(result)
        }
      } catch (error: CancellationException) {
        fail(operation, NativeModelContract.Reasons.CANCELLED)
      } catch (error: Exception) {
        fail(
          operation,
          (error as? ModelFailure)?.reason
            ?: operation.backend?.classify(error) ?: NativeModelContract.Reasons.PROVIDER_ERROR,
          flushPending = true
        )
      } finally {
        cancelPendingDelta(operation)
        close(operation)
        if (active === operation) active = null
      }
    }
  }

  private suspend fun availability(): Map<String, Any> {
    if (Build.VERSION.SDK_INT < 26) {
      return unavailableAvailability(NativeModelContract.Reasons.UNSUPPORTED_OS)
    }
    // Like createBackend: the kept ML Kit class loads only after the SDK guard.
    val backend = try {
      MlKitPromptBackend()
    } catch (error: Exception) {
      return unavailableAvailability(NativeModelContract.Reasons.PROVIDER_ERROR)
    }
    return try {
      backend.availability()
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      unavailableAvailability(backend.classify(error))
    } finally {
      closeQuietly(backend)
    }
  }

  private fun createBackend(operation: Operation): PromptBackend {
    if (Build.VERSION.SDK_INT < 26) {
      throw ModelFailure(NativeModelContract.Reasons.UNSUPPORTED_OS)
    }
    // The kept implementation class is first loaded here, AFTER the SDK guard.
    // Neither this module's fields nor PromptBackend reference any ML Kit type.
    return MlKitPromptBackend().also { operation.backend = it }
  }

  private fun enqueue(promise: Promise, action: suspend () -> Unit) {
    if (!scope.isActive) {
      promise.reject(
        NativeModelContract.Reasons.RELEASED,
        NativeModelContract.Reasons.RELEASED,
        null
      )
      return
    }
    scope.launch { action() }
  }

  private fun stopActive(reason: String) {
    val operation = active ?: return
    // Settle before cancel/close so even late native callbacks cannot emit done.
    fail(operation, reason)
    operation.job.cancel()
    close(operation)
    active = null
  }

  private fun fail(operation: Operation, reason: String, flushPending: Boolean = false) {
    if (operation.terminal) return
    operation.terminal = true
    if (flushPending) flushPendingDelta(operation) else cancelPendingDelta(operation)
    operation.id?.let { id ->
      sendEvent(
        "onModelEvent",
        mapOf(
          "id" to id,
          "kind" to "error",
          NativeModelContract.Keys.REASON to reason
        )
      )
    }
    if (operation.isDownload) {
      sendEvent(
        "onModelDownload",
        mapOf(NativeModelContract.Keys.STATUS to "error", NativeModelContract.Keys.REASON to reason)
      )
    }
    // Never attach provider exceptions: their messages may contain prompt data.
    operation.promise.reject(reason, reason, null)
  }

  private fun appendDelta(operation: Operation, text: String) {
    if (operation.terminal || text.isEmpty()) return
    val outcome = operation.deltaCoalescer.append(text)
    if (outcome.flushed != null || outcome.immediate != null) cancelDeltaTimer(operation)
    outcome.flushed?.let { batch -> sendDeltaEvent(operation, batch) }
    outcome.immediate?.let { chunk -> sendDeltaEvent(operation, chunk) }
    if (outcome.scheduleFlush) scheduleDeltaFlush(operation)
  }

  private fun sendDeltaEvent(operation: Operation, text: String) {
    operation.id?.let { id ->
      sendEvent("onModelEvent", mapOf("id" to id, "kind" to "delta", "text" to text))
    }
  }

  private fun scheduleDeltaFlush(operation: Operation) {
    if (operation.terminal) return
    val generation = operation.deltaFlushGeneration
    operation.deltaFlushJob?.cancel()
    operation.deltaFlushJob = scope.launch {
      delay(DeltaCoalescer.COALESCE_INTERVAL_MS)
      if (operation.terminal || generation != operation.deltaFlushGeneration) return@launch
      operation.deltaFlushJob = null
      flushPendingDelta(operation)
    }
  }

  private fun flushPendingDelta(operation: Operation) {
    cancelDeltaTimer(operation)
    val text = operation.deltaCoalescer.flush() ?: return
    sendDeltaEvent(operation, text)
  }

  private fun cancelDeltaTimer(operation: Operation) {
    operation.deltaFlushGeneration++
    operation.deltaFlushJob?.cancel()
    operation.deltaFlushJob = null
  }

  private fun cancelPendingDelta(operation: Operation) {
    operation.deltaCoalescer.cancel()
    operation.deltaFlushGeneration++
    operation.deltaFlushJob?.cancel()
    operation.deltaFlushJob = null
  }

  private fun close(operation: Operation) {
    val backend = operation.backend ?: return
    operation.backend = null
    closeQuietly(backend)
  }

  private fun closeQuietly(backend: PromptBackend) {
    // Cleanup errors must not replace the one terminal event or leak SDK text.
    try {
      backend.close()
    } catch (_: Exception) {
      Unit
    }
  }

  private class Operation(
    val promise: Promise,
    val id: String?,
    val isDownload: Boolean,
    val job: Job,
    var backend: PromptBackend? = null,
    var terminal: Boolean = false,
    val deltaCoalescer: DeltaCoalescer = DeltaCoalescer(),
    var deltaFlushJob: Job? = null,
    var deltaFlushGeneration: Long = 0L
  )
}
