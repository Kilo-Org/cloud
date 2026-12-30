import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

/// Bounded, cross-process revocation drain shared by the app and widget.
/// Queued credentials remain only in protected storage; this file holds no
/// credential state of its own.
enum HomeWidgetRevocationDrain {
  typealias Queue = [String: [String: Any]]

  struct Claimed {
    let id: String
    let grant: [String: Any]
  }

  /// Selects at most `limit` eligible entries and records their attempt order
  /// before the caller releases the shared state lock. Entries held for an
  /// in-flight push-token unregister are skipped until their hold expires.
  static func claim(_ queue: inout Queue, now: Double, limit: Int) -> [Claimed] {
    guard limit > 0 else { return [] }
    let eligible = queue.compactMap { id, grant -> (id: String, grant: [String: Any], attempts: Int, attemptedAt: Double)? in
      if let heldUntil = grant["heldUntil"] as? Double, heldUntil > now { return nil }
      return (
        id,
        grant,
        grant["attemptCount"] as? Int ?? 0,
        grant["attemptedAt"] as? Double ?? -Double.infinity
      )
    }.sorted { lhs, rhs in
      if lhs.attempts != rhs.attempts { return lhs.attempts < rhs.attempts }
      if lhs.attemptedAt != rhs.attemptedAt { return lhs.attemptedAt < rhs.attemptedAt }
      return lhs.id < rhs.id
    }
    let count = min(limit, eligible.count)
    guard count > 0 else { return [] }
    var claimed: [Claimed] = []
    claimed.reserveCapacity(count)
    for item in eligible.prefix(count) {
      var entry = item.grant
      entry["attemptCount"] = item.attempts + 1
      entry["attemptedAt"] = now
      queue[item.id] = entry
      claimed.append(Claimed(id: item.id, grant: item.grant))
    }
    return claimed
  }

  /// Removes only the entry whose stored refresh token still matches the one
  /// that was attempted, leaving concurrent replacements and additions intact.
  @discardableResult
  static func reconcile(_ queue: inout Queue, revoked: [(id: String, token: String)]) -> Bool {
    var changed = false
    for (id, token) in revoked {
      guard let stored = queue[id],
            stored["refreshToken"] as? String == token else { continue }
      queue.removeValue(forKey: id)
      changed = true
    }
    return changed
  }

  struct Dependencies {
    let claim: (_ now: Double, _ limit: Int) -> [Claimed]?
    let reconcile: (_ revoked: [(id: String, token: String)]) -> Void
    let acquireOwnership: () -> Bool
    let releaseOwnership: () -> Void
    let revoke: (_ grant: [String: Any]) async -> Bool
    let now: () -> Double
    let concurrency: Int
  }

  /// Claims one batch under exclusive ownership, runs the bounded request pool
  /// without holding the shared state lock, then reconciles the completed
  /// grants. A competing drain skips immediately; an unavailable lock or queue
  /// leaves the queued entries untouched.
  static func run(limit: Int = Int.max, dependencies: Dependencies) async {
    guard limit > 0, dependencies.acquireOwnership() else { return }
    defer { dependencies.releaseOwnership() }
    guard let batch = dependencies.claim(dependencies.now(), limit), !batch.isEmpty else { return }
    let concurrency = max(1, dependencies.concurrency)
    let revoked: [(id: String, token: String)] = await withTaskGroup(of: (id: String, token: String)?.self) { group in
      var next = 0
      var active = 0
      var results: [(id: String, token: String)] = []
      while next < batch.count || active > 0 {
        while active < concurrency && next < batch.count {
          let claimed = batch[next]
          next += 1
          active += 1
          group.addTask {
            guard await dependencies.revoke(claimed.grant) else { return nil }
            return (id: claimed.id, token: claimed.grant["refreshToken"] as? String ?? "")
          }
        }
        if let result = await group.next() {
          active -= 1
          if let result { results.append(result) }
        }
      }
      return results
    }
    guard !revoked.isEmpty else { return }
    dependencies.reconcile(revoked)
  }
}

/// Nonblocking exclusive advisory lock held for the whole drain. Closing the
/// descriptor releases ownership on normal exit or process death; the file is
/// never unlinked because another claimant may already have it open.
final class HomeWidgetAdvisoryLock {
  private let path: String
  private var descriptor: Int32 = -1

  init(path: String?) {
    self.path = path ?? ""
  }

  deinit {
    release()
  }

  func acquire() -> Bool {
    guard descriptor < 0, !path.isEmpty else { return false }
    let fd = open(path, O_CREAT | O_RDWR, mode_t(S_IRUSR | S_IWUSR))
    guard fd >= 0 else { return false }
    if flock(fd, LOCK_EX | LOCK_NB) != 0 {
      close(fd)
      return false
    }
    descriptor = fd
    return true
  }

  func release() {
    guard descriptor >= 0 else { return }
    _ = flock(descriptor, LOCK_UN)
    _ = close(descriptor)
    descriptor = -1
  }
}
