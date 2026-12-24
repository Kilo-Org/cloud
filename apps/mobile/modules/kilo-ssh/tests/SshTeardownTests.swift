import Dispatch
import Foundation

final class SshShellSource {
  let sessionId: String

  init(sessionId: String = "shell-1") {
    self.sessionId = sessionId
  }
}

final class CancelToken {}

/// A stall that ignores Swift task cancellation, like a foreign async call
/// whose Rust future does not poll a cancellation flag. It resumes only when
/// the test releases it.
final class StallGate: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Void, Never>?
  private var released = false

  func wait() async {
    await withCheckedContinuation { continuation in
      lock.lock()
      if released {
        lock.unlock()
        continuation.resume()
        return
      }
      self.continuation = continuation
      lock.unlock()
    }
  }

  func release() {
    lock.lock()
    released = true
    let waiting = continuation
    continuation = nil
    lock.unlock()
    waiting?.resume()
  }
}

final class SshSession: @unchecked Sendable {
  private let onDisconnect: () async throws -> Void
  private let onAbort: () -> Void

  init(
    onDisconnect: @escaping () async throws -> Void = {},
    onAbort: @escaping () -> Void = {}
  ) {
    self.onDisconnect = onDisconnect
    self.onAbort = onAbort
  }

  func disconnect() async throws {
    try await onDisconnect()
  }

  func abort() {
    onAbort()
  }
}

final class SftpClient: @unchecked Sendable {
  private let onShutdown: () async throws -> Void

  init(_ onShutdown: @escaping () async throws -> Void = {}) {
    self.onShutdown = onShutdown
  }

  func shutdown() async throws {
    try await onShutdown()
  }
}

final class ForwardHandle: @unchecked Sendable {
  private let onStop: () async throws -> Void

  init(_ onStop: @escaping () async throws -> Void = {}) {
    self.onStop = onStop
  }

  func stop() async throws {
    try await onStop()
  }
}

struct SessionInfoRecord {
  var sessionId = ""
  var appSessionId = ""
  var viaSessionId: String?
  var host = ""
  var port = 0
  var username = ""
  var shellIds: [String] = []
  var sftpIds: [String] = []
  var forwardIds: [String] = []
}

struct ForwardInfoRecord {
  var forwardId = ""
  var sessionId = ""
  var direction = ""
  var bindHost = ""
  var bindPort = 0
  var port = 0
}

final class Locked<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Value

  init(_ value: Value) {
    self.value = value
  }

  func update(_ body: (inout Value) -> Void) {
    lock.lock()
    body(&value)
    lock.unlock()
  }

  var current: Value {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}

struct SampleTeardownError: Error {}

func forwardEntry(
  _ handle: ForwardHandle,
  id: String = "session-1",
  direction: String = "local"
) -> ForwardEntry {
  return ForwardEntry(
    sessionId: id,
    direction: direction,
    bindHost: "127.0.0.1",
    bindPort: 0,
    port: 40000,
    handle: handle
  )
}

func elapsedMilliseconds(since start: UInt64) -> UInt64 {
  return (DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
}

@main struct SshTeardownTests {
  static func main() async {
    // 1. A stalled SFTP shutdown and a stalled remote forward ahead of a
    // healthy local forward must not delay or skip the local stop, and
    // shutDown must settle at the deadline without releasing either stall.
    do {
      let start = DispatchTime.now().uptimeNanoseconds
      let events = Locked<[String]>([])
      let sftpGate = StallGate()
      let remoteGate = StallGate()
      let stallingClient = SftpClient {
        events.update { $0.append("sftp-started") }
        await sftpGate.wait()
      }
      let remoteForward = ForwardHandle {
        events.update { $0.append("remote-started") }
        await remoteGate.wait()
      }
      let localForward = ForwardHandle {
        events.update { $0.append("local-stopped") }
      }
      let release = ReleasedSession(
        session: SshSession(),
        shells: [],
        sftps: [stallingClient],
        forwards: [
          forwardEntry(remoteForward, direction: "remote"),
          forwardEntry(localForward, direction: "local"),
        ]
      )

      await release.shutDown(timeoutNanoseconds: 150_000_000)
      let total = elapsedMilliseconds(since: start)
      let recorded = Set(events.current)
      precondition(
        recorded.contains("remote-started"),
        "the stalled remote forward must be attempted"
      )
      precondition(
        recorded.contains("local-stopped"),
        "a stalled remote forward must not block the local forward stop"
      )
      precondition(
        total >= 100,
        "shutDown must give responsive operations the deadline budget"
      )
      precondition(
        total < 500,
        "shutDown must resume at the deadline instead of waiting for the stalled calls"
      )

      sftpGate.release()
      remoteGate.release()
    }

    // 2. Responsive teardown calls still complete before the deadline, and a
    // failure in one does not skip the others.
    do {
      let start = DispatchTime.now().uptimeNanoseconds
      let events = Locked<[String]>([])
      let failingClient = SftpClient {
        events.update { $0.append("failed") }
        throw SampleTeardownError()
      }
      let quickClient = SftpClient {
        events.update { $0.append("sftp-finished") }
      }
      let forward = ForwardHandle {
        events.update { $0.append("forward-finished") }
      }
      let release = ReleasedSession(
        session: SshSession(),
        shells: [],
        sftps: [failingClient, quickClient],
        forwards: [forwardEntry(forward)]
      )

      await release.shutDown(timeoutNanoseconds: 1_000_000_000)
      let elapsed = elapsedMilliseconds(since: start)
      let recorded = Set(events.current)
      precondition(
        recorded == Set(["failed", "sftp-finished", "forward-finished"]),
        "every teardown operation runs even when another fails"
      )
      precondition(
        elapsed < 500,
        "responsive teardown returns once operations finish before the deadline"
      )
    }

    // 3. runBounded enforces the deadline without relying on cooperative
    // cancellation, reports completion, and surfaces errors raised in time.
    do {
      let completed = await runBounded(timeoutNanoseconds: 1_000_000_000) { () -> Int in
        7
      }
      if case .completed(let value) = completed {
        precondition(value == 7, "runBounded returns the completed value")
      } else {
        preconditionFailure("runBounded must report a completed operation")
      }

      let start = DispatchTime.now().uptimeNanoseconds
      let stall = StallGate()
      let timedOut = await runBounded(timeoutNanoseconds: 100_000_000) { () -> String in
        await stall.wait()
        return "late"
      }
      let elapsed = elapsedMilliseconds(since: start)
      if case .timedOut = timedOut {
        precondition(
          elapsed >= 80,
          "runBounded must wait for the deadline before timing out"
        )
        precondition(elapsed < 500, "runBounded must resume at the deadline")
      } else {
        preconditionFailure("runBounded must report a timeout")
      }
      stall.release()

      let failed = await runBounded(timeoutNanoseconds: 1_000_000_000) { () throws -> Int in
        throw SampleTeardownError()
      }
      guard case .failed(_) = failed else {
        preconditionFailure("runBounded must surface errors raised before the deadline")
      }
    }

    // 4. The production disconnect sequence bounds a cancellation-insensitive
    // native disconnect and still closes the transport through abort before it
    // returns. Errors raised before the deadline still propagate.
    do {
      let start = DispatchTime.now().uptimeNanoseconds
      let stall = StallGate()
      let disconnectStarted = Locked<Bool>(false)
      let aborted = Locked<Bool>(false)
      let session = SshSession(
        onDisconnect: {
          disconnectStarted.update { $0 = true }
          await stall.wait()
        },
        onAbort: {
          aborted.update { $0 = true }
        }
      )
      let release = ReleasedSession(session: session, shells: [], sftps: [], forwards: [])

      try await release.tearDown(timeoutNanoseconds: 150_000_000)
      let elapsed = elapsedMilliseconds(since: start)
      precondition(
        disconnectStarted.current,
        "graceful disconnect must be attempted before the deadline"
      )
      precondition(
        aborted.current,
        "tearDown must abort the transport even when graceful disconnect stalls"
      )
      precondition(
        elapsed >= 100,
        "tearDown must leave the graceful disconnect its full deadline"
      )
      precondition(
        elapsed < 500,
        "tearDown must settle at the deadline while the disconnect is stalled"
      )
      stall.release()

      let failedAbort = Locked<Bool>(false)
      let failingSession = SshSession(
        onDisconnect: {
          throw SampleTeardownError()
        },
        onAbort: {
          failedAbort.update { $0 = true }
        }
      )
      let failingRelease = ReleasedSession(
        session: failingSession,
        shells: [],
        sftps: [],
        forwards: []
      )
      do {
        try await failingRelease.tearDown(timeoutNanoseconds: 1_000_000_000)
        preconditionFailure("tearDown must propagate an error raised before the deadline")
      } catch is SampleTeardownError {
        precondition(
          failedAbort.current,
          "tearDown must abort the transport when graceful disconnect fails"
        )
      } catch {
        preconditionFailure("tearDown must preserve the thrown error")
      }
    }

    // 5. A responsive session still completes graceful teardown before the
    // deadline, including all SFTP and forward cleanup and the disconnect.
    do {
      let start = DispatchTime.now().uptimeNanoseconds
      let events = Locked<[String]>([])
      let session = SshSession(
        onDisconnect: { events.update { $0.append("disconnect") } },
        onAbort: { events.update { $0.append("abort") } }
      )
      let client = SftpClient {
        events.update { $0.append("sftp") }
      }
      let forward = ForwardHandle {
        events.update { $0.append("forward") }
      }
      let release = ReleasedSession(
        session: session,
        shells: [],
        sftps: [client],
        forwards: [forwardEntry(forward)]
      )

      try await release.tearDown(timeoutNanoseconds: 1_000_000_000)
      let elapsed = elapsedMilliseconds(since: start)
      let recorded = Set(events.current)
      precondition(
        recorded == Set(["sftp", "forward", "disconnect", "abort"]),
        "responsive teardown must run every cleanup step"
      )
      precondition(
        elapsed < 500,
        "responsive teardown returns once operations finish before the deadline"
      )
    }

    print("SshTeardown: all checks passed")
  }
}
