import ExpoModulesCore
import Foundation

public final class FeedSource: SharedObject, TerminalByteSource {
  let id = UUID().uuidString

  private let sinkLock = NSLock()
  private weak var sink: TerminalSink?

  public override init() {
    super.init()
    TerminalSourceRegistry.shared.register(id, self)
  }

  public func write(_ bytes: Data) {
    emit(event: "onInput", payload: bytes)
  }

  public func resize(cols: Int, rows: Int) {
    emit(event: "onResize", payload: ["cols": cols, "rows": rows])
  }

  public func setSink(_ sink: TerminalSink?) {
    sinkLock.lock()
    self.sink = sink
    sinkLock.unlock()
  }

  public func feed(_ bytes: Data) {
    sinkLock.lock()
    let target = sink
    sinkLock.unlock()
    target?.onData(bytes)
  }

  public func close(exitStatus: Int?, error: String?) {
    sinkLock.lock()
    let target = sink
    sinkLock.unlock()
    target?.onClosed(exitStatus: exitStatus, error: error)
  }

  public override func sharedObjectDidRelease() {
    TerminalSourceRegistry.shared.unregister(id)
    super.sharedObjectDidRelease()
  }
}
