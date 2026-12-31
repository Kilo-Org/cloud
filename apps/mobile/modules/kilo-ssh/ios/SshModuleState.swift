import Foundation

/// What a session was opened against, kept so a later runtime can name it.
struct SessionTarget: Sendable {
  let host: String
  let port: Int
  let username: String
  /// The JavaScript session this connection belongs to, so a reload adopts its row.
  let appSessionId: String
  let viaSessionId: String?
}

/// A live session stored together with the connection it was opened against.
private struct SessionEntry: @unchecked Sendable {
  let session: SshSession
  let target: SessionTarget
}

/// An SFTP client stored together with the session it belongs to.
private struct SftpEntry: @unchecked Sendable {
  let sessionId: String
  let client: SftpClient
}

/// A forward together with what it was asked to do, so it can be described later.
struct ForwardEntry: @unchecked Sendable {
  let sessionId: String
  let direction: String
  let bindHost: String
  let bindPort: Int
  let port: Int
  let handle: ForwardHandle
}

/**
 * What a session held, handed back when the session ends.
 *
 * The shells close on the caller's thread because the terminal view reads them.
 * Remote clients and listeners need the socket, so each is torn down in its own
 * task and never blocks the caller; local listeners close without touching the
 * remote peer because a stalled server cannot answer their stop request.
 */
struct ReleasedSession: @unchecked Sendable {
  let session: SshSession
  let shells: [(id: String, source: SshShellSource)]
  let sftps: [SftpClient]
  let forwards: [ForwardEntry]

  func shutDownRemoteResources() {
    for client in sftps {
      Task { _ = try? await client.shutdown() }
    }

    for entry in forwards where entry.direction != "local" {
      Task { _ = try? await entry.handle.stop() }
    }
  }

  func stopLocalForwards() async {
    let local = forwards.filter { $0.direction == "local" }
    await withTaskGroup(of: Void.self) { group in
      for entry in local {
        group.addTask { _ = try? await entry.handle.stop() }
      }
    }
  }
}

/**
 * Every live SSH resource, shared by the JavaScript thread and the Rust callback
 * threads.
 *
 * The state is a process-wide singleton: a reload builds a new module instance
 * while the sockets it opened are still live, so the next runtime has to find
 * the sessions it never opened. The identifiers live here too, so a fresh
 * runtime cannot reissue an id a live session still holds.
 */
final class SshModuleState: @unchecked Sendable {
  static let shared = SshModuleState()

  let sessionIds = IdSequence(prefix: "session-")
  let shellIds = IdSequence(prefix: "shell-")
  let sftpIds = IdSequence(prefix: "sftp-")
  let forwardIds = IdSequence(prefix: "forward-")
  let requestIds = IdSequence(prefix: "request-")

  private let lock = NSLock()
  private var sessions: [String: SessionEntry] = [:]
  private var shells: [String: SshShellSource] = [:]
  private var sftps: [String: SftpEntry] = [:]
  private var forwards: [String: ForwardEntry] = [:]
  private var cancels: [String: CancelToken] = [:]
  private var hostKeyRequests: [String: PendingRequest<Bool>] = [:]
  private var promptRequests: [String: PendingRequest<PromptReply>] = [:]

  private init() {
    TerminalSourceRegistry.shared.installShellLookup { [weak self] sourceId in
      self?.shell(sourceId)
    }
  }

  func store(session: SshSession, id: String, target: SessionTarget) {
    lock.lock()
    sessions[id] = SessionEntry(session: session, target: target)
    lock.unlock()
  }

  func session(_ id: String) -> SshSession? {
    lock.lock()
    defer { lock.unlock() }
    return sessions[id]?.session
  }

  func releaseSession(_ id: String) -> ReleasedSession? {
    lock.lock()

    guard let entry = sessions.removeValue(forKey: id) else {
      lock.unlock()

      return nil
    }

    let session = entry.session
    let ownedShells = shells.filter { $0.value.sessionId == id }.map { (id: $0.key, source: $0.value) }
    ownedShells.forEach { shells.removeValue(forKey: $0.id) }
    let ownedSftpIds = sftps.filter { $0.value.sessionId == id }.map(\.key)
    let ownedSftps = ownedSftpIds.compactMap { sftpId -> SftpClient? in
      sftps.removeValue(forKey: sftpId)?.client
    }
    let ownedForwardIds = forwards.filter { $0.value.sessionId == id }.map(\.key)
    let ownedForwards = ownedForwardIds.compactMap { forwards.removeValue(forKey: $0) }

    lock.unlock()

    if !ownedShells.isEmpty {
      TerminalSourceRegistry.shared.shellsChanged()
    }

    return ReleasedSession(
      session: session,
      shells: ownedShells,
      sftps: ownedSftps,
      forwards: ownedForwards
    )
  }

  func sessionRecords() -> [SessionInfoRecord] {
    lock.lock()
    defer { lock.unlock() }
    return sessions.map { sessionId, entry in
      let target = entry.target
      var record = SessionInfoRecord()
      record.sessionId = sessionId
      record.appSessionId = target.appSessionId
      record.viaSessionId = target.viaSessionId
      record.host = target.host
      record.port = target.port
      record.username = target.username
      record.shellIds = shells.filter { $0.value.sessionId == sessionId }.map(\.key)
      record.sftpIds = sftps.filter { $0.value.sessionId == sessionId }.map(\.key)
      record.forwardIds = forwards.filter { $0.value.sessionId == sessionId }.map(\.key)
      return record
    }
  }

  func shell(_ id: String) -> SshShellSource? {
    lock.lock()
    defer { lock.unlock() }
    return shells[id]
  }

  @discardableResult
  func store(shell: SshShellSource, id: String, sessionId: String) -> Bool {
    lock.lock()
    guard sessions[sessionId] != nil else {
      lock.unlock()

      return false
    }
    shells[id] = shell
    lock.unlock()
    TerminalSourceRegistry.shared.shellsChanged()

    return true
  }

  func removeShell(_ id: String) -> SshShellSource? {
    lock.lock()
    let source = shells.removeValue(forKey: id)
    lock.unlock()

    if source != nil {
      TerminalSourceRegistry.shared.shellsChanged()
    }

    return source
  }

  func store(sftp: SftpClient, id: String, sessionId: String) {
    lock.lock()
    sftps[id] = SftpEntry(sessionId: sessionId, client: sftp)
    lock.unlock()
  }

  func sftp(_ id: String) -> SftpClient? {
    lock.lock()
    defer { lock.unlock() }
    return sftps[id]?.client
  }

  func removeSftp(_ id: String) -> SftpClient? {
    lock.lock()
    defer { lock.unlock() }
    return sftps.removeValue(forKey: id)?.client
  }

  func store(forward: ForwardEntry, id: String) {
    lock.lock()
    forwards[id] = forward
    lock.unlock()
  }

  func removeForward(_ id: String) -> ForwardEntry? {
    lock.lock()
    defer { lock.unlock() }
    return forwards.removeValue(forKey: id)
  }

  func forwardRecords() -> [ForwardInfoRecord] {
    lock.lock()
    defer { lock.unlock() }
    return forwards.map { forwardId, entry in
      var record = ForwardInfoRecord()
      record.forwardId = forwardId
      record.sessionId = entry.sessionId
      record.direction = entry.direction
      record.bindHost = entry.bindHost
      record.bindPort = entry.bindPort
      record.port = entry.port
      return record
    }
  }

  func store(cancel: CancelToken, id: String) {
    lock.lock()
    cancels[id] = cancel
    lock.unlock()
  }

  func cancel(_ id: String) -> CancelToken? {
    lock.lock()
    defer { lock.unlock() }
    return cancels[id]
  }

  func removeCancel(_ id: String) -> CancelToken? {
    lock.lock()
    defer { lock.unlock() }
    return cancels.removeValue(forKey: id)
  }

  func store(hostKeyRequest: PendingRequest<Bool>, id: String) {
    lock.lock()
    hostKeyRequests[id] = hostKeyRequest
    lock.unlock()
  }

  func takeHostKeyRequest(_ id: String) -> PendingRequest<Bool>? {
    lock.lock()
    defer { lock.unlock() }
    return hostKeyRequests.removeValue(forKey: id)
  }

  func store(promptRequest: PendingRequest<PromptReply>, id: String) {
    lock.lock()
    promptRequests[id] = promptRequest
    lock.unlock()
  }

  func takePromptRequest(_ id: String) -> PendingRequest<PromptReply>? {
    lock.lock()
    defer { lock.unlock() }
    return promptRequests.removeValue(forKey: id)
  }
}
