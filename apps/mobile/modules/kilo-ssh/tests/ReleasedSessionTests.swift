import Foundation

final class SshSession {}

final class SshShellSource: TerminalByteSource, @unchecked Sendable {
  let sessionId: String

  init(sessionId: String) {
    self.sessionId = sessionId
  }

  func write(_ bytes: Data) {}

  func resize(cols: Int, rows: Int) {}

  func setSink(_ sink: TerminalSink?) {}
}

final class SftpClient: @unchecked Sendable {
  private let onShutdown: @Sendable () -> Void

  init(onShutdown: @escaping @Sendable () -> Void = {}) {
    self.onShutdown = onShutdown
  }

  func shutdown() async throws {
    onShutdown()
    try await Task.sleep(nanoseconds: 60_000_000_000)
  }
}

final class ForwardHandle: @unchecked Sendable {
  private let onStop: @Sendable () async -> Void

  init(onStop: @escaping @Sendable () async -> Void = {}) {
    self.onStop = onStop
  }

  func stop() async throws {
    await onStop()
  }
}

final class IdSequence: @unchecked Sendable {
  private let prefix: String
  private var value = 0

  init(prefix: String) {
    self.prefix = prefix
  }

  func next() -> String {
    value += 1
    return "\(prefix)\(value)"
  }
}

enum PromptReply: Sendable {
  case answers([String])
  case cancelled
}

final class PendingRequest<Value>: @unchecked Sendable {}

final class CancelToken {}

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

final class EventLog: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []

  func record(_ item: String) {
    lock.lock()
    defer { lock.unlock() }
    items.append(item)
  }

  var snapshot: [String] {
    lock.lock()
    defer { lock.unlock() }
    return items
  }
}

actor AsyncGate {
  private var isOpen = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func wait() async {
    if isOpen {
      return
    }
    await withCheckedContinuation { continuation in
      waiters.append(continuation)
    }
  }

  func open() {
    isOpen = true
    for waiter in waiters {
      waiter.resume()
    }
    waiters.removeAll()
  }
}

@main struct ReleasedSessionTests {
  static func main() async throws {
    let log = EventLog()
    let session = SshSession()

    let sftp = SftpClient { log.record("sftp") }
    let remoteForward = ForwardEntry(
      sessionId: "session-1",
      direction: "remote",
      bindHost: "127.0.0.1",
      bindPort: 8080,
      port: 8080,
      handle: ForwardHandle {
        log.record("remote-forward")
        try? await Task.sleep(nanoseconds: 60_000_000_000)
      }
    )
    let localForward = ForwardEntry(
      sessionId: "session-1",
      direction: "local",
      bindHost: "127.0.0.1",
      bindPort: 9000,
      port: 9000,
      handle: ForwardHandle {
        log.record("local-forward")
      }
    )
    let release = ReleasedSession(
      session: session,
      shells: [],
      sftps: [sftp],
      forwards: [remoteForward, localForward]
    )

    let start = Date()
    release.shutDownRemoteResources()
    precondition(
      Date().timeIntervalSince(start) < 0.5,
      "remote resource teardown does not wait for the peer"
    )
    await release.stopLocalForwards()
    precondition(
      log.snapshot.contains("local-forward"),
      "local forwards stop while remote resources are still pending"
    )

    for _ in 0..<100 where !log.snapshot.contains("sftp") || !log.snapshot.contains("remote-forward") {
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    let events = log.snapshot
    precondition(events.contains("sftp"), "SFTP shutdown starts in the background")
    precondition(events.contains("remote-forward"), "remote forward stop starts in the background")
    precondition(events.contains("local-forward"), "local forward stop completes")

    // A stalled local forward must not prevent the other local forward from
    // starting, and teardown must not finish until both stops have returned.
    let localStart = EventLog()
    let firstGate = AsyncGate()
    let secondGate = AsyncGate()
    let first = ForwardEntry(
      sessionId: "session-2",
      direction: "local",
      bindHost: "127.0.0.1",
      bindPort: 9001,
      port: 9001,
      handle: ForwardHandle {
        localStart.record("first-started")
        await firstGate.wait()
        localStart.record("first-finished")
      }
    )
    let second = ForwardEntry(
      sessionId: "session-2",
      direction: "local",
      bindHost: "127.0.0.1",
      bindPort: 9002,
      port: 9002,
      handle: ForwardHandle {
        localStart.record("second-started")
        await secondGate.wait()
        localStart.record("second-finished")
      }
    )
    let localRelease = ReleasedSession(
      session: SshSession(),
      shells: [],
      sftps: [],
      forwards: [first, second]
    )
    let teardownDone = EventLog()
    let teardown = Task {
      await localRelease.stopLocalForwards()
      teardownDone.record("done")
    }
    for _ in 0..<200 {
      let started = localStart.snapshot
      if started.contains("first-started") && started.contains("second-started") {
        break
      }
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    let started = localStart.snapshot
    precondition(started.contains("first-started"), "the stalled local forward starts")
    precondition(started.contains("second-started"), "the other local forward starts")
    precondition(
      !teardownDone.snapshot.contains("done"),
      "teardown waits while both local forwards are stalled"
    )

    await secondGate.open()
    for _ in 0..<100 {
      if localStart.snapshot.contains("second-finished") {
        break
      }
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    precondition(localStart.snapshot.contains("second-finished"), "the released local forward finishes")
    precondition(
      !localStart.snapshot.contains("first-finished"),
      "the stalled local forward stays pending until its gate opens"
    )
    precondition(
      !teardownDone.snapshot.contains("done"),
      "teardown still waits for the stalled local forward"
    )

    await firstGate.open()
    await teardown.value
    let finished = localStart.snapshot
    precondition(finished.contains("first-finished"), "the stalled local forward finishes after release")
    precondition(finished.contains("second-finished"), "the other local forward finished")
    precondition(teardownDone.snapshot.contains("done"), "teardown completes after both forwards stop")

    // Shell sources have one owner: the session state. The terminal source
    // registry only resolves shell ids through it, so a shell for a missing or
    // released session is never published.
    let state = SshModuleState.shared
    let liveSessionId = "session-shell-state"
    state.store(
      session: SshSession(),
      id: liveSessionId,
      target: SessionTarget(
        host: "example.test",
        port: 22,
        username: "user",
        appSessionId: "app-session",
        viaSessionId: nil
      )
    )
    let liveShell = SshShellSource(sessionId: liveSessionId)
    precondition(
      state.store(shell: liveShell, id: "shell-live", sessionId: liveSessionId),
      "stores a shell for a live session"
    )
    precondition(
      TerminalSourceRegistry.shared.find("shell-live") === liveShell,
      "the terminal registry resolves a stored shell"
    )

    let orphan = SshShellSource(sessionId: "session-missing")
    precondition(
      !state.store(shell: orphan, id: "shell-orphan", sessionId: "session-missing"),
      "rejects a shell whose session does not exist"
    )
    precondition(
      TerminalSourceRegistry.shared.find("shell-orphan") == nil,
      "a rejected shell is not published to terminal views"
    )

    let released = state.releaseSession(liveSessionId)
    precondition(
      released?.shells.contains { $0.id == "shell-live" } == true,
      "releasing a session returns its owned shells"
    )
    precondition(
      TerminalSourceRegistry.shared.find("shell-live") == nil,
      "a released shell is no longer resolvable"
    )
    precondition(
      !state.store(
        shell: SshShellSource(sessionId: liveSessionId),
        id: "shell-after-release",
        sessionId: liveSessionId
      ),
      "releasing a session prevents later shells from being stored"
    )
    precondition(
      TerminalSourceRegistry.shared.find("shell-after-release") == nil,
      "a shell for a released session is not resolvable"
    )

    let removableSessionId = "session-shell-remove"
    state.store(
      session: SshSession(),
      id: removableSessionId,
      target: SessionTarget(
        host: "example.test",
        port: 22,
        username: "user",
        appSessionId: "app-session-remove",
        viaSessionId: nil
      )
    )
    let removable = SshShellSource(sessionId: removableSessionId)
    precondition(
      state.store(shell: removable, id: "shell-remove", sessionId: removableSessionId),
      "stores a shell before explicit removal"
    )
    precondition(state.removeShell("shell-remove") === removable, "removes a shell explicitly")
    precondition(
      TerminalSourceRegistry.shared.find("shell-remove") == nil,
      "an explicitly removed shell is no longer resolvable"
    )
    precondition(state.releaseSession(removableSessionId) != nil, "releases the remaining session")

    print("ReleasedSession: all checks passed")
  }
}
