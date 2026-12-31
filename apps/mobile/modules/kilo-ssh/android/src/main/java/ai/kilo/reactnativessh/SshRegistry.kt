package ai.kilo.reactnativessh

import ai.kilo.reactnativessh.background.BackgroundSessions
import ai.kilo.reactnativessh.background.IdleNotificationRegistry
import ai.kilo.reactnativessh.background.IdleNotifications
import ai.kilo.reactnativessh.terminal.TerminalSourceRegistry
import ai.kilo.reactnativessh.uniffi.CancelToken
import ai.kilo.reactnativessh.uniffi.ForwardHandle
import ai.kilo.reactnativessh.uniffi.SftpClient
import ai.kilo.reactnativessh.uniffi.SshSession
import android.content.Context
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.Job

/** What a session was opened against, kept so a later runtime can name it. */
internal data class SessionTarget(
  val host: String,
  val port: Int,
  val username: String,
  /** The JavaScript session this connection belongs to, so a reload adopts its row. */
  val appSessionId: String,
  val viaSessionId: String?,
)

/** A live session stored together with the connection it was opened against. */
private class SessionEntry(val session: SshSession, val target: SessionTarget)

/** A forward together with what it was asked to do, so it can be described later. */
internal class ForwardEntry(
  val sessionId: String,
  val direction: String,
  val bindHost: String,
  val bindPort: Int,
  val port: Int,
  val handle: ForwardHandle,
)

internal class SftpEntry(val sessionId: String, val client: SftpClient)

/** The event channel of whichever module instance is attached, if any. */
internal fun interface SshEventSink {
  fun emit(name: String, payload: Map<String, Any?>)
}

/** Routes events to whichever module instance is currently attached. */
internal class SshEventChannel {
  @Volatile private var sink: SshEventSink? = null

  fun attach(next: SshEventSink) {
    sink = next
  }

  fun detach(old: SshEventSink) {
    if (sink === old) {
      sink = null
    }
  }

  fun emit(name: String, payload: Map<String, Any?>) {
    val current = sink
    if (current != null) {
      current.emit(name, payload)
    }
  }

  fun emitCommandFinished(shellId: String) {
    emit(EVENT_COMMAND_FINISHED, mapOf("shellId" to shellId))
  }
}

/**
 * Arms an idle watch whose completion belongs to the process rather than to
 * the module that created it, so a reload still delivers it to the next sink.
 */
internal class IdleNotify<C>(
  private val events: SshEventChannel,
  private val watches: IdleNotificationRegistry<C>,
) {
  fun watch(
    context: C,
    shellId: String,
    quietMs: Long,
    activity: ShellActivity,
    title: String,
    body: String?,
  ) {
    watches.watch(
      context = context,
      shellId = shellId,
      quietMs = quietMs,
      activity = activity,
      title = title,
      body = body,
      onFinished = { events.emitCommandFinished(shellId) },
    )
  }
}

/**
 * Every live SSH resource, owned by the process rather than by a module.
 *
 * Android destroys the module — and with it the JavaScript runtime — on a
 * reload, while the foreground service keeps the process and its sockets
 * alive. A new runtime therefore has to find sessions it never opened, so the
 * resources live here: the notification counts what this object holds and
 * `listSessions`/`listForwards` describe it. Nothing here outlives the process,
 * which is exactly the lifetime of the sockets.
 */
internal object SshRegistry {
  val sessionIds = IdSequence("session-")
  val shellIds = IdSequence("shell-")
  // One sequence for every session: the pending host-key and prompt maps are
  // keyed by request id alone, so a per-session counter would collide.
  val requestIds = IdSequence("request-")
  val sftpIds = IdSequence("sftp-")
  val forwardIds = IdSequence("forward-")

  private val connecting = ConcurrentHashMap<String, Job>()

  private val sessions = ConcurrentHashMap<String, SessionEntry>()
  private val shells = ConcurrentHashMap<String, SshShellSource>()
  private val sftps = ConcurrentHashMap<String, SftpEntry>()
  private val forwards = ConcurrentHashMap<String, ForwardEntry>()
  private val cancels = ConcurrentHashMap<String, CancelToken>()
  private val hostKeyRequests = ConcurrentHashMap<String, CompletableDeferred<Boolean>>()
  private val promptRequests = ConcurrentHashMap<String, CompletableDeferred<List<String>?>>()

  @Volatile private var appContext: Context? = null

  /** Shutdowns the transport's own disconnect callback cannot wait on. */
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  private val events = SshEventChannel()
  private val idleNotify by lazy { IdleNotify(events, IdleNotifications.registry) }

  fun attach(context: Context, sink: SshEventSink) {
    appContext = context.applicationContext
    events.attach(sink)
    TerminalSourceRegistry.installShellLookup { shellId -> shell(shellId) }
  }

  /** Drops a module that is going away, keeping every session it opened. */
  fun detach(sink: SshEventSink) {
    events.detach(sink)
  }

  fun emit(name: String, payload: Map<String, Any?>) {
    events.emit(name, payload)
  }

  fun sessionCount(): Int = sessions.size

  fun session(sessionId: String): SshSession? = sessions[sessionId]?.session

  @Synchronized
  fun beginConnect(sessionId: String, job: Job) {
    connecting[sessionId] = job
  }

  @Synchronized
  fun finishConnect(sessionId: String, session: SshSession, target: SessionTarget): Boolean {
    val job = connecting.remove(sessionId) ?: return false
    if (!job.isActive) return false
    sessions[sessionId] = SessionEntry(session, target)
    return true
  }

  @Synchronized
  fun abandonConnect(sessionId: String) {
    connecting.remove(sessionId)
  }

  fun removeSession(sessionId: String): SshSession? = synchronized(this) {
    sessions.remove(sessionId)?.session
  }

  fun shell(shellId: String): SshShellSource? = shells[shellId]

  fun putShell(sessionId: String, shellId: String, source: SshShellSource): Boolean {
    val stored = synchronized(this) {
      if (!sessions.containsKey(sessionId)) {
        false
      } else {
        shells[shellId] = source
        true
      }
    }
    if (stored) {
      TerminalSourceRegistry.notifyChanged()
    }

    return stored
  }

  fun removeShell(shellId: String): SshShellSource? {
    val removed = synchronized(this) { shells.remove(shellId) }
    if (removed != null) {
      TerminalSourceRegistry.notifyChanged()
    }

    return removed
  }

  fun notifyWhenIdle(
    context: Context,
    shellId: String,
    quietMs: Long,
    title: String,
    body: String?,
  ): Boolean {
    val source = shell(shellId)
    if (source == null || source.terminated) {
      return false
    }

    idleNotify.watch(context, shellId, quietMs, source.activity, title, body)
    return true
  }

  fun shellIdsOf(sessionId: String): List<String> =
    shells.filterValues { it.sessionId == sessionId }.keys.toList()

  fun putSftp(sftpId: String, sessionId: String, client: SftpClient) {
    sftps[sftpId] = SftpEntry(sessionId, client)
  }

  fun sftp(sftpId: String): SftpClient? = sftps[sftpId]?.client

  fun removeSftp(sftpId: String): SftpClient? = sftps.remove(sftpId)?.client

  fun sftpIdsOf(sessionId: String): List<String> =
    sftps.filterValues { it.sessionId == sessionId }.keys.toList()

  fun putForward(forwardId: String, entry: ForwardEntry) {
    forwards[forwardId] = entry
  }

  fun removeForward(forwardId: String): ForwardEntry? = forwards.remove(forwardId)

  fun forwardIdsOf(sessionId: String): List<String> =
    forwards.filterValues { it.sessionId == sessionId }.keys.toList()

  fun putCancel(transferId: String, token: CancelToken) {
    cancels[transferId] = token
  }

  fun cancel(transferId: String): CancelToken? = cancels[transferId]

  fun removeCancel(transferId: String): CancelToken? = cancels.remove(transferId)

  @Synchronized
  fun putHostKeyRequest(sessionId: String, requestId: String, decision: CompletableDeferred<Boolean>): Boolean {
    if (!connecting.containsKey(sessionId) && !sessions.containsKey(sessionId)) return false
    hostKeyRequests[requestId] = decision
    return true
  }

  fun hostKeyRequest(requestId: String): CompletableDeferred<Boolean>? = hostKeyRequests[requestId]

  fun removeHostKeyRequest(requestId: String) {
    hostKeyRequests.remove(requestId)
  }

  @Synchronized
  fun putPromptRequest(sessionId: String, requestId: String, answers: CompletableDeferred<List<String>?>): Boolean {
    if (!connecting.containsKey(sessionId) && !sessions.containsKey(sessionId)) return false
    promptRequests[requestId] = answers
    return true
  }

  fun promptRequest(requestId: String): CompletableDeferred<List<String>?>? = promptRequests[requestId]

  fun removePromptRequest(requestId: String) {
    promptRequests.remove(requestId)
  }

  /** Everything a fresh runtime needs to rebuild its view of the sessions. */
  fun sessionRecords(): List<SessionInfoRecord> = synchronized(this) {
    sessions.map { (sessionId, entry) ->
      val target = entry.target

      SessionInfoRecord(
        sessionId = sessionId,
        appSessionId = target.appSessionId,
        viaSessionId = target.viaSessionId,
        host = target.host,
        port = target.port,
        username = target.username,
        shellIds = shellIdsOf(sessionId),
        sftpIds = sftpIdsOf(sessionId),
        forwardIds = forwardIdsOf(sessionId),
      )
    }
  }

  /** Every listener still running, with the connection it runs on. */
  fun forwardRecords(): List<ForwardInfoRecord> =
    forwards.map { (forwardId, entry) ->
      ForwardInfoRecord(
        forwardId = forwardId,
        sessionId = entry.sessionId,
        direction = entry.direction,
        bindHost = entry.bindHost,
        bindPort = entry.bindPort,
        port = entry.port,
      )
    }

  /**
   * Drops a session and everything it owns, whichever way it ends: JavaScript
   * asked, the transport died, or the notification's disconnect-all fired.
   *
   * The shells close here, on the calling thread, because the terminal view
   * reads them; the SFTP clients and forwards are shut down on this object's
   * scope, because the transport's disconnect callback cannot wait on them.
   */
  fun releaseSession(sessionId: String): SshSession? {
    val ownedShells = mutableListOf<Pair<String, SshShellSource>>()
    val ownedSftps = mutableListOf<SftpClient>()
    val ownedForwards = mutableListOf<ForwardEntry>()
    val session = synchronized(this) {
      val active = sessions.remove(sessionId)?.session ?: return null
      shells.filterValues { it.sessionId == sessionId }.keys.toList().forEach { shellId ->
        shells.remove(shellId)?.let { source -> ownedShells.add(shellId to source) }
      }
      sftps.filterValues { it.sessionId == sessionId }.keys.toList().forEach { sftpId ->
        sftps.remove(sftpId)?.let { entry -> ownedSftps.add(entry.client) }
      }
      forwards.filterValues { it.sessionId == sessionId }.keys.toList().forEach { forwardId ->
        forwards.remove(forwardId)?.let { entry -> ownedForwards.add(entry) }
      }
      active
    }

    ownedShells.forEach { (shellId, source) ->
      IdleNotifications.release(shellId)
      source.close()
    }
    if (ownedShells.isNotEmpty()) {
      TerminalSourceRegistry.notifyChanged()
    }
    ownedSftps.forEach { client -> scope.launch { runCatching { client.shutdown() } } }
    ownedForwards.forEach { entry -> scope.launch { runCatching { entry.handle.stop() } } }

    return session
  }

  /** Drops a shell and its channel, whether it ended or the user closed it. */
  fun closeShell(shellId: String) {
    IdleNotifications.release(shellId)

    removeShell(shellId)?.close()
  }

  /** Drops a session the transport ended, on the callback thread that saw it. */
  fun releaseDisconnected(sessionId: String) {
    if (releaseSession(sessionId) == null) {
      return
    }

    sync()
  }

  /**
   * Ends every session from the notification action. The teardown runs here
   * rather than in the module so it still works when no JavaScript runtime is
   * attached, which is the state a reload leaves behind.
   */
  @Synchronized
  fun disconnectAll() {
    val pending = connecting.values.toList()
    connecting.clear()
    pending.forEach { it.cancel() }
    hostKeyRequests.values.forEach { it.complete(false) }
    promptRequests.values.forEach { it.complete(null) }
    hostKeyRequests.clear()
    promptRequests.clear()
    sessions.keys.toList().forEach { sessionId ->
      releaseSession(sessionId)?.let { session -> scope.launch { runCatching { session.disconnect() } } }
    }

    sync()
    emit(EVENT_DISCONNECT_ALL, emptyMap())
  }

  /** Repoints the notification and the service at what is actually open. */
  fun sync() {
    val context = appContext ?: return

    BackgroundSessions.sync(context)
    emit(EVENT_SESSIONS_CHANGED, mapOf("count" to sessionCount()))
  }
}