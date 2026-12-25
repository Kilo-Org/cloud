import Foundation

final class SshSession {}

final class SshShellSource {
  let sessionId: String

  init(sessionId: String) {
    self.sessionId = sessionId
  }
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
    // starting: both stops are launched together.
    let localStart = EventLog()
    let first = ForwardEntry(
      sessionId: "session-2",
      direction: "local",
      bindHost: "127.0.0.1",
      bindPort: 9001,
      port: 9001,
      handle: ForwardHandle {
        localStart.record("first")
        try? await Task.sleep(nanoseconds: 1_500_000_000)
      }
    )
    let second = ForwardEntry(
      sessionId: "session-2",
      direction: "local",
      bindHost: "127.0.0.1",
      bindPort: 9002,
      port: 9002,
      handle: ForwardHandle {
        localStart.record("second")
      }
    )
    let localRelease = ReleasedSession(
      session: SshSession(),
      shells: [],
      sftps: [],
      forwards: [first, second]
    )
    let teardown = Task { await localRelease.stopLocalForwards() }
    for _ in 0..<20 where !localStart.snapshot.contains("second") {
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    precondition(
      localStart.snapshot.contains("second"),
      "a stalled local forward does not prevent the other local forward from stopping"
    )
    teardown.cancel()
    await teardown.value

    print("ReleasedSession: all checks passed")
  }
}
