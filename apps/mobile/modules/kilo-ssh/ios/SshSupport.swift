import Foundation

/// Process-local identifiers for sessions, shells and prompt requests.
final class IdSequence: @unchecked Sendable {
  private let lock = NSLock()
  private let prefix: String
  private var value: UInt64 = 0

  init(prefix: String) {
    self.prefix = prefix
  }

  func next() -> String {
    lock.lock()
    defer { lock.unlock() }
    value += 1
    return "\(prefix)\(value)"
  }
}

/// Upper bounds for native teardown calls. Teardown must settle even when a
/// remote server or forward channel never answers.
enum SshTeardown {
  static let timeoutNanoseconds: UInt64 = 5_000_000_000
}

/// The answers a keyboard-interactive round can end with.
enum PromptReply: Sendable {
  case answers([String])
  case cancelled
}

/// A one-shot gate that resumes its waiter at most once. It is safe to resolve
/// from whichever detached task finishes first, including a timeout task that
/// races an underlying call ignoring Swift task cancellation.
final class OnceGate<Value>: @unchecked Sendable {
  private enum State {
    case idle
    case waiting(CheckedContinuation<Value, Never>)
    case resolved(Value)
  }

  private let lock = NSLock()
  private var state: State = .idle

  func wait() async -> Value {
    await withCheckedContinuation { continuation in
      lock.lock()
      switch state {
      case .resolved(let value):
        lock.unlock()
        continuation.resume(returning: value)
      case .idle:
        state = .waiting(continuation)
        lock.unlock()
      case .waiting:
        lock.unlock()
      }
    }
  }

  func resolve(_ value: Value) {
    lock.lock()
    switch state {
    case .idle:
      state = .resolved(value)
      lock.unlock()
    case .waiting(let continuation):
      state = .resolved(value)
      lock.unlock()
      continuation.resume(returning: value)
    case .resolved:
      lock.unlock()
    }
  }
}

/// Counts finished detached operations and resolves once when the last one ends.
final class OnceCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var remaining: Int
  private let onZero: @Sendable () -> Void

  init(count: Int, onZero: @escaping @Sendable () -> Void) {
    remaining = count
    self.onZero = onZero
  }

  func decrement() {
    lock.lock()
    remaining -= 1
    let reachedZero = remaining == 0
    lock.unlock()

    if reachedZero {
      onZero()
    }
  }
}

/// Wraps a non-Sendable operation so detached teardown tasks can capture it.
final class AsyncOperation<Value>: @unchecked Sendable {
  private let operation: () async throws -> Value

  init(_ operation: @escaping () async throws -> Value) {
    self.operation = operation
  }

  func run() async throws -> Value {
    try await operation()
  }
}

enum BoundedResult<Value> {
  case completed(Value)
  case failed(Error)
  case timedOut
}

extension BoundedResult: @unchecked Sendable {}

/// Runs `operation` in an unstructured task and resumes as soon as it settles
/// or `timeoutNanoseconds` elapses, whichever happens first. Cooperative task
/// cancellation is not required from callers that may ignore it.
func runBounded<Value: Sendable>(
  timeoutNanoseconds: UInt64,
  _ operation: @escaping () async throws -> Value
) async -> BoundedResult<Value> {
  let work = AsyncOperation(operation)
  let gate = OnceGate<BoundedResult<Value>>()
  let timer = Task.detached {
    try? await Task<Never, Never>.sleep(nanoseconds: timeoutNanoseconds)
    gate.resolve(.timedOut)
  }
  Task.detached {
    do {
      gate.resolve(.completed(try await work.run()))
    } catch {
      gate.resolve(.failed(error))
    }
    timer.cancel()
  }

  return await gate.wait()
}

/// Runs a teardown call behind the shared deadline. A timeout is reported as
/// settled so callers can move on, while a failure raised before the deadline
/// is rethrown for the caller to translate.
func boundedTeardown(
  timeoutNanoseconds: UInt64 = SshTeardown.timeoutNanoseconds,
  _ operation: @escaping () async throws -> Void
) async throws {
  switch await runBounded(timeoutNanoseconds: timeoutNanoseconds, operation) {
  case .completed(_), .timedOut:
    return
  case .failed(let error):
    throw error
  }
}

/// Starts a teardown call whose caller must not wait for the native handle to
/// settle, for example cleanup after a disconnect race.
func detachTeardown(_ operation: @escaping () async -> Void) {
  let work = AsyncOperation<Void> {
    await operation()
  }
  Task.detached {
    _ = try? await work.run()
  }
}

/// One decision awaited across threads. The answer may arrive before the
/// waiter, so both orders resolve exactly once.
final class PendingRequest<Value>: @unchecked Sendable {
  private enum State {
    case idle
    case waiting(CheckedContinuation<Value, Never>)
    case resolved(Value)
  }

  private let lock = NSLock()
  private var state: State = .idle

  func wait() async -> Value {
    await withCheckedContinuation { continuation in
      lock.lock()
      switch state {
      case .resolved(let value):
        state = .idle
        lock.unlock()
        continuation.resume(returning: value)
      case .idle, .waiting:
        state = .waiting(continuation)
        lock.unlock()
      }
    }
  }

  /// Returns whether a waiter was pending.
  func resolve(_ value: Value) -> Bool {
    lock.lock()
    switch state {
    case .waiting(let continuation):
      state = .idle
      lock.unlock()
      continuation.resume(returning: value)
      return true
    case .idle, .resolved:
      state = .resolved(value)
      lock.unlock()
      return false
    }
  }
}
