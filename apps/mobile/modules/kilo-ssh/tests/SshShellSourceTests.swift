import Foundation

protocol ByteSink: AnyObject {
  func onData(bytes: Data)
  func onClosed(exitStatus: UInt32?, error: String?)
}

struct SshError: Error {
  let detail: String
}

struct ShellSize {
  let cols: UInt32
  let rows: UInt32
}

final class ValidationCalls: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0

  func record() {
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

let validationCalls = ValidationCalls()

func validateShellSize(cols: Int64, rows: Int64) throws -> ShellSize {
  validationCalls.record()
  guard cols > 0, rows > 0, cols <= Int64(UInt32.max), rows <= Int64(UInt32.max) else {
    throw SshError(detail: "cols and rows must be positive integers")
  }
  return ShellSize(cols: UInt32(cols), rows: UInt32(rows))
}

final class ShellChannel {
  var writeError: Error?
  var resizeError: Error?
  var shutdownError: Error?
  var writeCalls = 0
  var resizeCalls = 0

  func write(bytes: Data) throws {
    writeCalls += 1
    if let writeError {
      throw writeError
    }
  }

  func resize(cols: UInt32, rows: UInt32) throws {
    resizeCalls += 1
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

final class Timeline: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []

  func record(_ event: String) {
    lock.lock()
    defer { lock.unlock() }
    items.append(event)
  }

  var events: [String] {
    lock.lock()
    defer { lock.unlock() }
    return items
  }
}

final class RecordingSink: TerminalSink {
  private let timeline: Timeline

  init(timeline: Timeline = Timeline()) {
    self.timeline = timeline
  }

  var events: [String] {
    timeline.events
  }

  func onData(_ bytes: Data) {
    timeline.record("data:\(String(decoding: bytes, as: UTF8.self))")
  }

  func onClosed(exitStatus: Int?, error: String?) {
    let status = exitStatus.map(String.init) ?? "nil"
    let reason = error ?? "nil"
    timeline.record("close:\(status):\(reason)")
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
      let timeline = Timeline()
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: {
        timeline.record("terminated")
        terminations.increment()
      })
      let source = SshShellSource(sessionId: "shell-1", channel: channel, delivery: delivery)
      let sink = RecordingSink(timeline: timeline)

      source.setSink(sink)
      delivery.onClosed(exitStatus: 17, error: nil)
      source.write(Data([0x61]))
      source.resize(cols: 80, rows: 24)

      precondition(
        channel.writeCalls == 1 && channel.resizeCalls == 1,
        "write and resize both reached the channel before the racing errors were ignored"
      )
      precondition(
        sink.events == ["close:17:nil", "terminated"],
        "racing channel errors keep the first close and terminate after it"
      )
      precondition(source.terminated, "a delivered close terminates the shell")
      precondition(terminations.count == 1, "termination runs once after the bound sink sees close")
    }

    // An unbound shell that ends first stays attachable: buffered bytes flush
    // before the close, then termination marks it done exactly once.
    do {
      let timeline = Timeline()
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: {
        timeline.record("terminated")
        terminations.increment()
      })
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

      let sink = RecordingSink(timeline: timeline)
      source.setSink(sink)
      precondition(
        sink.events == ["data:ok", "data:\n", "close:9:nil", "terminated"],
        "the first bind flushes buffered bytes in order before the close, then terminates"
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
      let timeline = Timeline()
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: {
        timeline.record("terminated")
        terminations.increment()
      })
      let first = RecordingSink(timeline: timeline)
      delivery.bind(first)
      precondition(!delivery.terminated, "an open bound shell is not terminated yet")
      delivery.onClosed(exitStatus: 3, error: nil)
      for _ in 0..<2 {
        delivery.onClosed(exitStatus: nil, error: "duplicate close")
      }
      precondition(
        first.events == ["close:3:nil", "terminated"],
        "duplicate closes are ignored and termination follows the close"
      )
      precondition(delivery.terminated, "delivering the close terminates the shell")
      precondition(terminations.count == 1, "duplicate closes do not re-terminate")

      delivery.bind(nil)
      let second = RecordingSink()
      delivery.bind(second)
      precondition(second.events.isEmpty, "a rebound sink does not receive the old close")
      precondition(delivery.terminated, "the shell remains terminated after rebinding")
      precondition(terminations.count == 1, "a rebound sink does not re-terminate")
    }

    // Channel failures on an open shell report the Swift error text once and
    // terminate after the sink receives the close.
    do {
      let channel = ShellChannel()
      channel.writeError = SshError(detail: "write failed")
      let timeline = Timeline()
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: {
        timeline.record("terminated")
        terminations.increment()
      })
      let source = SshShellSource(sessionId: "shell-3", channel: channel, delivery: delivery)
      let sink = RecordingSink(timeline: timeline)

      source.setSink(sink)
      source.write(Data([0x61]))
      precondition(
        sink.events == ["close:nil:write failed", "terminated"],
        "a write failure reports its message and terminates after the close"
      )
      precondition(source.terminated, "a write failure terminates the shell")
      precondition(terminations.count == 1, "a write failure terminates once")
    }

    do {
      let channel = ShellChannel()
      channel.resizeError = SshError(detail: "resize failed")
      let timeline = Timeline()
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: {
        timeline.record("terminated")
        terminations.increment()
      })
      let source = SshShellSource(sessionId: "shell-4", channel: channel, delivery: delivery)
      let sink = RecordingSink(timeline: timeline)

      source.setSink(sink)
      source.resize(cols: 80, rows: 24)
      precondition(
        sink.events == ["close:nil:resize failed", "terminated"],
        "a resize failure reports its message and terminates after the close"
      )
      precondition(source.terminated, "a resize failure terminates the shell")
      precondition(terminations.count == 1, "a resize failure terminates once")
    }

    // Data arriving after a sink is bound goes straight to that sink.
    do {
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: { terminations.increment() })
      let sink = RecordingSink()
      delivery.bind(sink)
      delivery.onData(bytes: Data([0x6c, 0x69, 0x76, 0x65]))
      precondition(sink.events == ["data:live"], "a bound sink receives live data")
      precondition(!delivery.terminated, "live data does not terminate the shell")
      precondition(terminations.count == 0, "live data does not terminate")

      delivery.bind(nil)
      let rebound = RecordingSink()
      delivery.bind(rebound)
      precondition(rebound.events.isEmpty, "live data delivered to a bound sink is not buffered")
    }

    // Invalid resize dimensions are ignored before they reach the channel.
    do {
      let channel = ShellChannel()
      let terminations = CountedTerminations()
      let delivery = SinkDelivery(onTerminated: { terminations.increment() })
      let source = SshShellSource(sessionId: "shell-5", channel: channel, delivery: delivery)
      let callsBefore = validationCalls.count

      source.resize(cols: 0, rows: 24)
      source.resize(cols: 80, rows: 0)
      source.resize(cols: -1, rows: 24)
      source.resize(cols: 80, rows: -1)
      precondition(channel.resizeCalls == 0, "invalid resize dimensions are ignored")
      precondition(
        validationCalls.count - callsBefore == 4,
        "invalid resize dimensions are rejected by the shared validator"
      )
      precondition(!source.terminated, "an ignored resize does not terminate the shell")
      precondition(terminations.count == 0, "an ignored resize does not terminate")
    }

    print("SshShellSource: all checks passed")
  }
}
