// Compiles and runs with the builder alone:
// swiftc -parse-as-library ios/HomeWidgetRevocationDrain.swift tests/HomeWidgetRevocationDrainTests.swift
import Foundation

final class TestRevocationQueue {
  private let lock = NSLock()
  private var queue: [String: [String: Any]]

  init(_ queue: [String: [String: Any]]) {
    self.queue = queue
  }

  func claim(now: Double, limit: Int) -> [HomeWidgetRevocationDrain.Claimed]? {
    lock.lock()
    defer { lock.unlock() }
    return HomeWidgetRevocationDrain.claim(&queue, now: now, limit: limit)
  }

  func reconcile(_ revoked: [(id: String, token: String)]) {
    lock.lock()
    defer { lock.unlock() }
    _ = HomeWidgetRevocationDrain.reconcile(&queue, revoked: revoked)
  }

  func snapshot() -> [String: [String: Any]] {
    lock.lock()
    defer { lock.unlock() }
    return queue
  }

  func replaceToken(id: String, token: String) {
    lock.lock()
    defer { lock.unlock() }
    guard var entry = queue[id] else { return }
    entry["refreshToken"] = token
    queue[id] = entry
  }
}

func makeEntry(_ token: String, heldUntil: Double? = nil) -> [String: Any] {
  var entry: [String: Any] = [
    "key": "native:production:\(token)",
    "refreshToken": token,
  ]
  if let heldUntil { entry["heldUntil"] = heldUntil }
  return entry
}

func queueOf(_ tokens: [String]) -> TestRevocationQueue {
  var queue: [String: [String: Any]] = [:]
  for token in tokens { queue[token] = makeEntry(token) }
  return TestRevocationQueue(queue)
}

actor RecordingTransport {
  private(set) var requests: [(id: String, token: String)] = []
  private(set) var active = 0
  private(set) var maxActive = 0
  private let failingToken: String?
  private let failsAll: Bool

  init(failingToken: String? = nil, failsAll: Bool = false) {
    self.failingToken = failingToken
    self.failsAll = failsAll
  }

  func revoke(_ grant: [String: Any]) async -> Bool {
    let id = grant["key"] as? String ?? ""
    let token = grant["refreshToken"] as? String ?? ""
    requests.append((id, token))
    active += 1
    if active > maxActive { maxActive = active }
    await Task.yield()
    active -= 1
    return !failsAll && token != failingToken
  }

  func snapshot() -> (requests: [(id: String, token: String)], maxActive: Int) {
    (requests, maxActive)
  }
}

actor GatedTransport {
  private(set) var requests: [(id: String, token: String)] = []
  private var entered = false
  private var released = false
  private var gateUsed = false
  private var enteredContinuation: CheckedContinuation<Void, Never>?
  private var releaseContinuation: CheckedContinuation<Void, Never>?
  private let succeeds: Bool

  init(succeeds: Bool = true) {
    self.succeeds = succeeds
  }

  func revoke(_ grant: [String: Any]) async -> Bool {
    requests.append((
      grant["key"] as? String ?? "",
      grant["refreshToken"] as? String ?? ""
    ))
    if !gateUsed {
      gateUsed = true
      entered = true
      enteredContinuation?.resume()
      enteredContinuation = nil
      if !released {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
          if released { continuation.resume() }
          else { releaseContinuation = continuation }
        }
      }
    }
    return succeeds
  }

  func waitEntered() async {
    if entered { return }
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      if entered { continuation.resume() }
      else { enteredContinuation = continuation }
    }
  }

  func releaseAll() {
    released = true
    releaseContinuation?.resume()
    releaseContinuation = nil
  }

  func requestCount() -> Int {
    requests.count
  }

  func snapshot() -> (requests: [(id: String, token: String)], maxActive: Int) {
    (requests, 1)
  }
}

func makeDrain(
  queue: TestRevocationQueue,
  lockPath: String,
  transport: @escaping ([String: Any]) async -> Bool,
  now: @escaping () -> Double = { 100 },
  concurrency: Int = 4,
  ownership: HomeWidgetAdvisoryLock? = nil
) -> HomeWidgetRevocationDrain.Dependencies {
  let lock = ownership ?? HomeWidgetAdvisoryLock(path: lockPath)
  return HomeWidgetRevocationDrain.Dependencies(
    claim: { value, limit in queue.claim(now: value, limit: limit) },
    reconcile: { revoked in queue.reconcile(revoked) },
    acquireOwnership: { lock.acquire() },
    releaseOwnership: { lock.release() },
    revoke: transport,
    now: now,
    concurrency: concurrency
  )
}

func temporaryLockPath(_ label: String) -> String {
  FileManager.default.temporaryDirectory
    .appendingPathComponent("home-widget-revocation-\(label)-\(UUID().uuidString).lock").path
}

@main
struct HomeWidgetRevocationDrainTests {
  static func main() async {
    await overlappingDrainsDoNotDuplicateRequests()
    await largeQueueHonorsConcurrencyBound()
    await failedEntriesStayQueuedAndRetryRotationReachesLaterEntries()
    await unregisterHoldsSkipUntilExpiry()
    await replacementDuringFlightSurvivesReconciliation()
    await failedOrInterruptedClaimantReleasesOwnershipForRecovery()
    await unavailableStorageLeavesQueueIntact()
    print("HomeWidgetRevocationDrain: all checks passed")
  }

  static func overlappingDrainsDoNotDuplicateRequests() async {
    let path = temporaryLockPath("overlap")
    defer { try? FileManager.default.removeItem(atPath: path) }
    let queue = TestRevocationQueue(["g1": makeEntry("t1")])
    let transport = GatedTransport()
    let first = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) },
      ownership: HomeWidgetAdvisoryLock(path: path)
    )
    let second = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) },
      ownership: HomeWidgetAdvisoryLock(path: path)
    )
    let task = Task { await HomeWidgetRevocationDrain.run(limit: 10, dependencies: first) }
    await transport.waitEntered()
    // The claimant holds the separate drain lock across its request; a
    // competing drain skips rather than claiming and posting the same grant.
    await HomeWidgetRevocationDrain.run(limit: 10, dependencies: second)
    let during = await transport.requestCount()
    precondition(during == 1, "competing drain duplicated a revocation request")
    await transport.releaseAll()
    await task.value
    let after = await transport.requestCount()
    precondition(after == 1, "overlapping drains posted the grant more than once")
    precondition(queue.snapshot().isEmpty, "successful drain did not retire the grant")
  }

  static func largeQueueHonorsConcurrencyBound() async {
    let path = temporaryLockPath("large")
    defer { try? FileManager.default.removeItem(atPath: path) }
    let tokens = (0..<40).map { "t\($0)" }
    let queue = queueOf(tokens)
    let transport = RecordingTransport()
    let dependencies = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) },
      concurrency: 4
    )
    await HomeWidgetRevocationDrain.run(limit: Int.max, dependencies: dependencies)
    let result = await transport.snapshot()
    precondition(result.requests.count == tokens.count, "large queue dropped grants")
    precondition(result.maxActive <= 4, "drain exceeded the concurrency bound")
    precondition(queue.snapshot().isEmpty, "successful large queue left entries behind")
  }

  static func failedEntriesStayQueuedAndRetryRotationReachesLaterEntries() async {
    let path = temporaryLockPath("rotation")
    defer { try? FileManager.default.removeItem(atPath: path) }
    let queue = queueOf(["a", "b", "c", "d", "e"])
    let transport = RecordingTransport(failingToken: "b")
    // A fixed clock proves retry ordering is persisted rather than inferred
    // from wall-clock progress or dictionary iteration order.
    let dependencies = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) },
      now: { 100 },
      concurrency: 4
    )
    for _ in 0..<3 {
      await HomeWidgetRevocationDrain.run(limit: 2, dependencies: dependencies)
    }
    let result = await transport.snapshot()
    let attempted = Set(result.requests.map { $0.token })
    precondition(
      attempted == Set(["a", "b", "c", "d", "e"]),
      "repeatedly failing bounded batches starved later queued entries"
    )
    let remaining = queue.snapshot()
    precondition(remaining["b"] != nil, "failed grant was dropped from the queue")
    precondition(remaining["a"] == nil, "successful grant remained queued")
    let attempts = remaining["b"]?["attemptCount"] as? Int ?? 0
    precondition(attempts >= 1, "failed attempt order was not persisted")
  }

  static func unregisterHoldsSkipUntilExpiry() async {
    let path = temporaryLockPath("holds")
    defer { try? FileManager.default.removeItem(atPath: path) }
    let queue = TestRevocationQueue([
      "held": makeEntry("held", heldUntil: 200),
      "expired": makeEntry("expired", heldUntil: 50),
    ])
    let transport = RecordingTransport()
    let first = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) },
      now: { 100 }
    )
    await HomeWidgetRevocationDrain.run(limit: 10, dependencies: first)
    let firstResult = await transport.snapshot()
    let firstRequests = Set(firstResult.requests.map { $0.token })
    precondition(firstRequests == Set(["expired"]), "active unregister hold was revoked early")
    precondition(queue.snapshot()["held"] != nil, "held grant disappeared")
    let second = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) },
      now: { 201 }
    )
    await HomeWidgetRevocationDrain.run(limit: 10, dependencies: second)
    let secondResult = await transport.snapshot()
    let allRequests = Set(secondResult.requests.map { $0.token })
    precondition(allRequests == Set(["expired", "held"]), "expired hold was not drained")
    precondition(queue.snapshot().isEmpty, "expired hold remained queued")
  }

  static func replacementDuringFlightSurvivesReconciliation() async {
    let path = temporaryLockPath("replacement")
    defer { try? FileManager.default.removeItem(atPath: path) }
    let queue = TestRevocationQueue(["g1": makeEntry("old-token")])
    let transport = GatedTransport()
    let dependencies = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) }
    )
    let task = Task { await HomeWidgetRevocationDrain.run(limit: 10, dependencies: dependencies) }
    await transport.waitEntered()
    queue.replaceToken(id: "g1", token: "new-token")
    await transport.releaseAll()
    await task.value
    let stored = queue.snapshot()["g1"]
    precondition(
      stored?["refreshToken"] as? String == "new-token",
      "reconciliation overwrote a concurrently replaced refresh token"
    )
    let retry = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) }
    )
    await HomeWidgetRevocationDrain.run(limit: 10, dependencies: retry)
    precondition(queue.snapshot().isEmpty, "replacement grant was not drained later")
    let replacementResult = await transport.snapshot()
    let tokens = replacementResult.requests.map { $0.token }
    precondition(tokens == ["old-token", "new-token"], "unexpected revocation sequence")
  }

  static func failedOrInterruptedClaimantReleasesOwnershipForRecovery() async {
    let path = temporaryLockPath("recovery")
    defer { try? FileManager.default.removeItem(atPath: path) }
    let queue = queueOf(["r1", "r2"])
    // A claimant that exits without reconciling (process death releases the
    // advisory lock) leaves the queue intact for the next drain.
    let crashed = HomeWidgetAdvisoryLock(path: path)
    precondition(crashed.acquire(), "claimant could not acquire its lock")
    crashed.release()
    let failedTransport = RecordingTransport(failsAll: true)
    let failing = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await failedTransport.revoke(grant) }
    )
    await HomeWidgetRevocationDrain.run(limit: 10, dependencies: failing)
    precondition(queue.snapshot().count == 2, "failed requests removed queued grants")
    let succeedingTransport = RecordingTransport()
    let succeeding = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await succeedingTransport.revoke(grant) }
    )
    await HomeWidgetRevocationDrain.run(limit: 10, dependencies: succeeding)
    let requests = await succeedingTransport.snapshot()
    precondition(requests.requests.count == 2, "recovery drain did not revoke remaining grants")
    precondition(queue.snapshot().isEmpty, "recovery drain left grants queued")
    precondition(FileManager.default.fileExists(atPath: path), "advisory lock file was unlinked")
  }

  static func unavailableStorageLeavesQueueIntact() async {
    let path = temporaryLockPath("unavailable")
    defer { try? FileManager.default.removeItem(atPath: path) }
    let queue = TestRevocationQueue(["q1": makeEntry("queued")])
    let transport = RecordingTransport()
    let unavailable = HomeWidgetRevocationDrain.Dependencies(
      claim: { _, _ in nil },
      reconcile: { queue.reconcile($0) },
      acquireOwnership: { true },
      releaseOwnership: {},
      revoke: { grant in await transport.revoke(grant) },
      now: { 100 },
      concurrency: 4
    )
    await HomeWidgetRevocationDrain.run(limit: 10, dependencies: unavailable)
    precondition(queue.snapshot()["q1"] != nil, "unavailable queue was treated as empty")
    let requests = await transport.snapshot()
    precondition(requests.requests.isEmpty, "unavailable queue sent requests")
    let later = makeDrain(
      queue: queue,
      lockPath: path,
      transport: { grant in await transport.revoke(grant) }
    )
    await HomeWidgetRevocationDrain.run(limit: 10, dependencies: later)
    precondition(queue.snapshot().isEmpty, "queued grant was not drained later")
  }
}
