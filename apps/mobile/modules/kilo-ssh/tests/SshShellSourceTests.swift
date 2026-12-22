import Foundation

protocol ByteSink: AnyObject {
  func onData(bytes: Data)
  func onClosed(exitStatus: UInt32?, error: String?)
}

struct SshError: Error {
  let detail: String
}

final class ShellChannel {
  var writeError: Error?
  var resizeError: Error?
  var shutdownError: Error?

  func write(bytes: Data) throws {
    if let writeError {
      throw writeError
    }
  }

  func resize(cols: UInt32, rows: UInt32) throws {
    if let resizeError {
      throw resizeError
    }
  }

  func shutdown() throws {
    if let shutdownError {
      throw shutdownError
    }
  }
}

final class SshSession {
  func openShell(
    term: String,
    cols: UInt32,
    rows: UInt32,
    sink: ByteSink
  ) async throws -> ShellChannel {
    ShellChannel()
  }
}

final class CountedTerminations: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0

  func increment() {
    lock.lock()
    defer { lock.unlock() }
    value += 1
  }

  var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}

final class RecordingSink: TerminalSink {
  private(set) var events: [String] = []

  func onData(_ bytes: Data) {
    events.append("data:\(String(decoding: bytes, as: UTF8.self))")
  }

  func onClosed(exitStatus: Int?, error: String?) {
    let status = exitStatus.map(String.init) ?? "nil"
    let reason = error ?? "nil"
    events.append("close:\(status):\(reason)")
  }
}

@main struct SshShellSourceTests {
  static func main() {
    // A racing write/resize failure after the real exit must keep the exit
    // status and deliver exactly one close event and one termination callback.
    do {
      let channel = ShellChannel()
      channel.writeError = SshError(detail: "write on closed channel")
      channel.resizeError = SshError(detail: "resize on closed channel")
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: { terminations.increment() })
      let source = SshShellSource(sessionId: "shell-1", channel: channel, delivery: delivery)
      let sink = RecordingSink()

      source.setSink(sink)
      delivery.onClosed(exitStatus: 17, error: nil)
      source.write(Data([0x61]))
      source.resize(cols: 80, rows: 24)

      precondition(sink.events == ["close:17:nil"], "racing channel errors keep the first close")
      precondition(source.terminated, "a delivered close terminates the shell")
      precondition(terminations.count == 1, "termination runs once after the bound sink sees close")
    }

    // An unbound shell that ends first stays attachable: buffered bytes flush
    // before the close, then termination marks it done exactly once.
    do {
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: { terminations.increment() })
      let source = SshShellSource(
        sessionId: "shell-2",
        channel: ShellChannel(),
        delivery: delivery
      )

      delivery.onData(bytes: Data([0x6f, 0x6b]))
      delivery.onData(bytes: Data([0x0a]))
      delivery.onClosed(exitStatus: 9, error: nil)
      delivery.onClosed(exitStatus: nil, error: "racing close")
      precondition(!source.terminated, "an unbound shell stays attachable after close")
      precondition(terminations.count == 0, "an unbound shell defers termination until bind")

      let sink = RecordingSink()
      source.setSink(sink)
      precondition(
        sink.events == ["data:ok", "data:\n", "close:9:nil"],
        "the first bind flushes buffered bytes in order before the close"
      )
      precondition(source.terminated, "delivering the deferred close terminates the shell")
      precondition(terminations.count == 1, "termination runs once when the close is delivered")

      // Rebinding after the close was delivered must not replay the close or
      // terminate the shell a second time.
      source.setSink(nil)
      let rebound = RecordingSink()
      source.setSink(rebound)
      precondition(rebound.events.isEmpty, "rebinding a closed shell emits nothing")
      precondition(source.terminated, "the shell remains terminated after rebinding")
      precondition(terminations.count == 1, "rebinding does not terminate the shell again")
    }

    // A sink replaced after a bound close must likewise receive no replay.
    do {
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: { terminations.increment() })
      let first = RecordingSink()
      delivery.bind(first)
      delivery.onClosed(exitStatus: 3, error: nil)
      for _ in 0..<2 {
        delivery.onClosed(exitStatus: nil, error: "duplicate close")
      }
      precondition(first.events == ["close:3:nil"], "duplicate closes are ignored")
      precondition(terminations.count == 1, "duplicate closes do not re-terminate")

      delivery.bind(nil)
      let second = RecordingSink()
      delivery.bind(second)
      precondition(second.events.isEmpty, "a rebound sink does not receive the old close")
      precondition(terminations.count == 1, "a rebound sink does not re-terminate")
    }

    print("SshShellSource: all checks passed")
  }
}
