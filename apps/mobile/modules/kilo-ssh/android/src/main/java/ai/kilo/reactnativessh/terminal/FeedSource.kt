package ai.kilo.reactnativessh.terminal

import android.os.Bundle
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.sharedobjects.SharedObject
import java.util.UUID

/**
 * A [TerminalByteSource] whose bytes travel to and from JavaScript, for terminals whose backend is a
 * JavaScript transport such as a WebSocket.
 *
 * [feed] and [close] may be called from any thread; the bound [TerminalSink] marshals delivery
 * onto the main thread through its bounded output queue.
 */
class FeedSource(appContext: AppContext) : SharedObject(appContext), TerminalByteSource {

  val id: String = UUID.randomUUID().toString()

  private val sinkLock = Any()
  private var sink: TerminalSink? = null

  init {
    TerminalSourceRegistry.register(id, this)
  }

  override fun write(bytes: ByteArray) {
    emit("onInput", bytes)
  }

  override fun resize(cols: Int, rows: Int) {
    emit("onResize", Bundle().apply {
      putInt("cols", cols)
      putInt("rows", rows)
    })
  }

  override fun setSink(sink: TerminalSink?) {
    synchronized(sinkLock) {
      this.sink = sink
    }
  }

  fun feed(bytes: ByteArray) {
    synchronized(sinkLock) { sink }?.onData(bytes)
  }

  fun close(exitStatus: Int?, error: String?) {
    synchronized(sinkLock) { sink }?.onClosed(exitStatus, error)
  }

  override fun sharedObjectDidRelease() {
    TerminalSourceRegistry.unregister(id)
    super.sharedObjectDidRelease()
  }
}
