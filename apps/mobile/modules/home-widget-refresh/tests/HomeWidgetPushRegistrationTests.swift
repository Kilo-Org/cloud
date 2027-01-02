// Compiles and runs with the compiler alone:
// swiftc -parse-as-library ios/HomeWidgetPushRegistration.swift tests/HomeWidgetPushRegistrationTests.swift
import Foundation

private final class FakeRegistrationState: @unchecked Sendable {
  var config: [String: Any]?
  var generation: String? = "gen-1"
  var fixture = false
  var token: String? = "push-token-a"
  var recordDictionary: [String: Any]?
  var sequence = 0
  var now: Double = 1_000
  var sequenceAllocations = 0
  var widgetQueries = 0
  var posts = 0
  var uploadedSequences: [Int] = []
  var uploadedEnabled: [Bool] = []

  init(config: [String: Any]? = makeConfig()) {
    self.config = config
  }
}

private final class FakeRegistrationTransaction: HomeWidgetPushRegistrationTransaction {
  private let state: FakeRegistrationState

  init(_ state: FakeRegistrationState) {
    self.state = state
  }

  func snapshot(token: String?, enabled: Bool) -> HomeWidgetPushRegistration.Snapshot? {
    guard !state.fixture,
          let generation = state.generation,
          let pushToken = token ?? state.token,
          let config = state.config,
          let identity = HomeWidgetPushRegistration.Identity(
            config: config, token: pushToken, enabled: enabled
          ) else { return nil }
    return HomeWidgetPushRegistration.Snapshot(
      config: config, generation: generation, token: pushToken, identity: identity
    )
  }

  func record() -> HomeWidgetPushRegistration.Record? {
    guard let dictionary = state.recordDictionary else { return nil }
    return HomeWidgetPushRegistration.Record(dictionary: dictionary)
  }

  func setRecord(_ record: HomeWidgetPushRegistration.Record?) {
    state.recordDictionary = record?.dictionary
  }

  func sequence() -> Int {
    state.sequence
  }

  func allocateSequence() -> Int {
    state.sequence += 1
    state.sequenceAllocations += 1
    return state.sequence
  }

  func storedToken() -> String? {
    state.token
  }

  func setStoredToken(_ token: String) {
    state.token = token
  }
}

private func makeConfig(
  endpoint: String = "https://app.kilo.ai/api/mobile/widgets",
  scope: String = "scope-1",
  accountEpoch: Int = 1,
  grantKey: String = "native:production:00000000-0000-4000-8000-000000000001",
  grantId: String = "grant-1"
) -> [String: Any] {
  [
    "endpoint": endpoint,
    "scopeKey": scope,
    "accountEpoch": accountEpoch,
    "uts": [
      "key": grantKey,
      "grantId": grantId,
      "token": "access-token-secret",
      "refreshToken": "refresh-token-secret",
    ],
    "data": ["snapshot": ["updatedAt": "1"]],
    "locale": "en",
    "operationEpoch": 1,
  ]
}

private func makeCoordinator(
  _ state: FakeRegistrationState,
  queryEnabled: (() async -> Bool?)? = nil,
  upload: ((HomeWidgetPushRegistration.Snapshot, Int) async -> HomeWidgetPushRegistration.UploadResult)? = nil
) -> HomeWidgetPushRegistrationCoordinator {
  HomeWidgetPushRegistrationCoordinator(
    locked: { body in
      body(FakeRegistrationTransaction(state))
      return true
    },
    now: { state.now },
    queryEnabled: queryEnabled ?? {
      state.widgetQueries += 1
      return true
    },
    upload: upload ?? { snapshot, sequence in
      state.posts += 1
      state.uploadedSequences.append(sequence)
      state.uploadedEnabled.append(snapshot.identity.enabled)
      return .success
    }
  )
}

private func waitUntil(_ condition: @escaping () -> Bool) async {
  for _ in 0..<10_000 {
    if condition() { return }
    await Task.yield()
  }
  preconditionFailure("condition did not become true")
}

private final class UploadGate: @unchecked Sendable {
  private var pending: [Int: CheckedContinuation<HomeWidgetPushRegistration.UploadResult, Never>] = [:]

  func wait(sequence: Int) async -> HomeWidgetPushRegistration.UploadResult {
    await withCheckedContinuation { continuation in
      pending[sequence] = continuation
    }
  }

  func isWaiting(_ sequence: Int) -> Bool {
    pending[sequence] != nil
  }

  func release(_ sequence: Int, _ result: HomeWidgetPushRegistration.UploadResult = .success) {
    pending.removeValue(forKey: sequence)?.resume(returning: result)
  }
}

@main
struct HomeWidgetPushRegistrationTests {
  static func main() async {
    await unchangedRegistrationSkipsAllWork()
    await identityAndEnabledChangesForceRegistration()
    await confirmationExpiryAndClockBoundaries()
    await failuresAndInterruptionsRemainRetryable()
    await restartAndExternalInvalidation()
    await staleCompletionsCannotOverwriteConfirmedState()
    await changedConfigurationDuringUploadRecovers()
    print("all checks passed")
  }

  private static func unchangedRegistrationSkipsAllWork() async {
    let state = FakeRegistrationState()
    let coordinator = makeCoordinator(state)

    await coordinator.registerStoredPushToken()
    precondition(state.sequence == 1)
    precondition(state.sequenceAllocations == 1)
    precondition(state.widgetQueries == 1)
    precondition(state.posts == 1)
    precondition(state.uploadedSequences == [1])
    precondition(state.uploadedEnabled == [true])
    precondition(state.recordDictionary != nil)

    // Persisted record stores identity and timing only, never credentials.
    let stored = state.recordDictionary ?? [:]
    precondition(stored["token"] as? String == "push-token-a")
    precondition(stored["grantId"] as? String == "grant-1")
    let serialized = String(describing: stored)
    precondition(!serialized.contains("access-token-secret"))
    precondition(!serialized.contains("refresh-token-secret"))

    // Unchanged configure, even with new snapshot data, locale, operation epoch
    // and a routinely regenerated widget generation, must not allocate or POST.
    var changedConfig = state.config ?? [:]
    changedConfig["data"] = ["snapshot": ["updatedAt": "2"]]
    changedConfig["locale"] = "fr"
    changedConfig["operationEpoch"] = 9
    state.config = changedConfig
    state.generation = "gen-2"
    for _ in 0..<5 {
      await coordinator.registerStoredPushToken()
    }
    precondition(state.sequence == 1)
    precondition(state.sequenceAllocations == 1)
    precondition(state.widgetQueries == 1)
    precondition(state.posts == 1)

    // An unchanged widget push callback also skips duplicate work.
    await coordinator.pushToken("push-token-a", enabled: true)
    precondition(state.sequence == 1)
    precondition(state.sequenceAllocations == 1)
    precondition(state.widgetQueries == 1)
    precondition(state.posts == 1)
  }

  private static func identityAndEnabledChangesForceRegistration() async {
    let state = FakeRegistrationState()
    let coordinator = makeCoordinator(state)
    await coordinator.registerStoredPushToken()
    precondition(state.posts == 1)

    // Token and enabled changes arrive through the push callback.
    await coordinator.pushToken("push-token-b", enabled: true)
    precondition(state.sequence == 2)
    precondition(state.posts == 2)
    await coordinator.pushToken("push-token-b", enabled: false)
    precondition(state.sequence == 3)
    precondition(state.posts == 3)
    precondition(state.uploadedEnabled == [true, true, false])

    // Unchanged configure after a callback still skips.
    await coordinator.registerStoredPushToken()
    precondition(state.sequence == 3)
    precondition(state.posts == 3)

    let changedConfigs: [[String: Any]] = [
      makeConfig(endpoint: "https://app.kilo.ai/api/other"),
      makeConfig(scope: "scope-2"),
      makeConfig(accountEpoch: 2),
      makeConfig(grantKey: "native:production:00000000-0000-4000-8000-000000000002"),
      makeConfig(grantId: "grant-2"),
    ]
    var expected = 3
    for (index, changed) in changedConfigs.enumerated() {
      state.config = changed
      state.generation = "gen-change-\(index)"
      await coordinator.registerStoredPushToken()
      expected += 1
      precondition(state.sequence == expected)
      precondition(state.posts == expected)
      // Restore the confirmed identity by registering it once more before the next case.
      state.config = makeConfig()
      await coordinator.registerStoredPushToken()
      expected += 1
      precondition(state.sequence == expected)
      precondition(state.posts == expected)
    }
  }

  private static func confirmationExpiryAndClockBoundaries() async {
    let state = FakeRegistrationState()
    state.now = 1_000
    let coordinator = makeCoordinator(state)
    await coordinator.registerStoredPushToken()
    let expiresAt = 1_000 + HomeWidgetPushRegistration.confirmationTTL
    precondition(doubleField(state.recordDictionary, "expiresAt") == expiresAt)

    // A future-dated record is rejected.
    state.now = 999
    await coordinator.registerStoredPushToken()
    precondition(state.posts == 2)
    precondition(doubleField(state.recordDictionary, "confirmedAt") == 999)

    // The last instant before expiry still reuses the confirmation.
    let confirmedAt = 999.0
    state.now = confirmedAt + HomeWidgetPushRegistration.confirmationTTL - 1
    await coordinator.registerStoredPushToken()
    precondition(state.posts == 2)
    precondition(state.sequenceAllocations == 2)

    // The exact expiry boundary requires a fresh registration.
    state.now = confirmedAt + HomeWidgetPushRegistration.confirmationTTL
    await coordinator.registerStoredPushToken()
    precondition(state.posts == 3)
    precondition(state.sequenceAllocations == 3)
    precondition(doubleField(state.recordDictionary, "confirmedAt") == state.now)

    // Persisted records with an overlong TTL or non-positive span are invalid.
    precondition(
      HomeWidgetPushRegistration.Identity(config: state.config, token: "push-token-a", enabled: true) != nil
    )
    let overlong: [String: Any] = [
      "token": "push-token-a", "enabled": true, "endpoint": "https://app.kilo.ai/api/mobile/widgets",
      "scopeKey": "scope-1", "accountEpoch": 1,
      "grantKey": "native:production:00000000-0000-4000-8000-000000000001", "grantId": "grant-1",
      "sequence": 3, "confirmedAt": state.now,
      "expiresAt": state.now + HomeWidgetPushRegistration.confirmationTTL + 1,
    ]
    precondition(HomeWidgetPushRegistration.Record(dictionary: overlong) == nil)
    let past: [String: Any] = [
      "token": "push-token-a", "enabled": true, "endpoint": "https://app.kilo.ai/api/mobile/widgets",
      "scopeKey": "scope-1", "accountEpoch": 1,
      "grantKey": "native:production:00000000-0000-4000-8000-000000000001", "grantId": "grant-1",
      "sequence": 3, "confirmedAt": state.now, "expiresAt": state.now,
    ]
    precondition(HomeWidgetPushRegistration.Record(dictionary: past) == nil)
    state.recordDictionary = overlong
    await coordinator.registerStoredPushToken()
    precondition(state.posts == 4)
  }

  private static func failuresAndInterruptionsRemainRetryable() async {
    let state = FakeRegistrationState()
    var failQuery = true
    var failUpload = true
    let coordinator = makeCoordinator(
      state,
      queryEnabled: {
        state.widgetQueries += 1
        return failQuery ? nil : true
      },
      upload: { snapshot, sequence in
        state.posts += 1
        state.uploadedSequences.append(sequence)
        state.uploadedEnabled.append(snapshot.identity.enabled)
        return failUpload ? .failure : .success
      }
    )

    await coordinator.registerStoredPushToken()
    precondition(state.sequenceAllocations == 1)
    precondition(state.widgetQueries == 1)
    precondition(state.posts == 0)
    precondition(state.recordDictionary == nil)

    failQuery = false
    await coordinator.registerStoredPushToken()
    precondition(state.sequenceAllocations == 2)
    precondition(state.widgetQueries == 2)
    precondition(state.posts == 1)
    precondition(state.recordDictionary == nil)

    failUpload = false
    await coordinator.registerStoredPushToken()
    precondition(state.sequenceAllocations == 3)
    precondition(state.posts == 2)
    precondition(state.recordDictionary != nil)

    // Terminal refusal clears any confirmation.
    let terminalState = FakeRegistrationState()
    let terminalCoordinator = makeCoordinator(
      terminalState,
      upload: { _, _ in .terminal }
    )
    await terminalCoordinator.registerStoredPushToken()
    precondition(terminalState.recordDictionary == nil)
    await terminalCoordinator.registerStoredPushToken()
    precondition(terminalState.sequenceAllocations == 2)
  }

  private static func restartAndExternalInvalidation() async {
    let state = FakeRegistrationState()
    let firstProcess = makeCoordinator(state)
    await firstProcess.registerStoredPushToken()
    precondition(state.posts == 1)
    precondition(state.sequence == 1)

    // A fresh coordinator (process restart) reuses the persisted confirmation.
    let secondProcess = makeCoordinator(state)
    await secondProcess.registerStoredPushToken()
    precondition(state.sequence == 1)
    precondition(state.sequenceAllocations == 1)
    precondition(state.widgetQueries == 1)
    precondition(state.posts == 1)

    // Clear removes the credential, context and confirmation; a later configure retries.
    state.config = nil
    state.generation = nil
    state.token = nil
    state.recordDictionary = nil
    state.sequenceAllocations = 0
    state.widgetQueries = 0
    state.posts = 0
    await secondProcess.registerStoredPushToken()
    precondition(state.sequenceAllocations == 0)
    precondition(state.posts == 0)

    state.config = makeConfig()
    state.generation = "gen-clear"
    state.token = "push-token-a"
    await secondProcess.registerStoredPushToken()
    precondition(state.sequenceAllocations == 1)
    precondition(state.posts == 1)
    precondition(state.sequence == 2)

    // Fixture mode invalidates and never registers.
    state.fixture = true
    state.recordDictionary = nil
    await secondProcess.registerStoredPushToken()
    precondition(state.posts == 1)
  }

  private static func staleCompletionsCannotOverwriteConfirmedState() async {
    let state = FakeRegistrationState()
    let gate = UploadGate()
    let coordinator = makeCoordinator(
      state,
      upload: { snapshot, sequence in
        state.posts += 1
        state.uploadedSequences.append(sequence)
        state.uploadedEnabled.append(snapshot.identity.enabled)
        return await gate.wait(sequence: sequence)
      }
    )

    let first = Task { await coordinator.registerStoredPushToken() }
    await waitUntil { gate.isWaiting(1) }

    state.config = makeConfig(scope: "scope-2")
    state.generation = "gen-2"
    let second = Task { await coordinator.registerStoredPushToken() }
    await waitUntil { gate.isWaiting(2) }

    gate.release(2, .success)
    await second.value
    let recordedAfterSecond = state.recordDictionary
    precondition(intField(recordedAfterSecond, "sequence") == 2)
    precondition(recordedAfterSecond?["scopeKey"] as? String == "scope-2")

    gate.release(1, .success)
    await first.value
    precondition(intField(state.recordDictionary, "sequence") == 2)
    precondition(state.recordDictionary?["scopeKey"] as? String == "scope-2")

    // The newer completion is confirmed, so a later configure skips.
    let postsBefore = state.posts
    await coordinator.registerStoredPushToken()
    precondition(state.posts == postsBefore)

    // If the newer operation fails and the older succeeds later, nothing stale is recorded.
    let stale = FakeRegistrationState()
    let staleGate = UploadGate()
    let staleCoordinator = makeCoordinator(
      stale,
      upload: { snapshot, sequence in
        stale.posts += 1
        stale.uploadedSequences.append(sequence)
        stale.uploadedEnabled.append(snapshot.identity.enabled)
        return await staleGate.wait(sequence: sequence)
      }
    )
    let old = Task { await staleCoordinator.registerStoredPushToken() }
    await waitUntil { staleGate.isWaiting(1) }
    stale.config = makeConfig(scope: "scope-2")
    stale.generation = "gen-2"
    let newer = Task { await staleCoordinator.registerStoredPushToken() }
    await waitUntil { staleGate.isWaiting(2) }
    staleGate.release(2, .failure)
    await newer.value
    staleGate.release(1, .success)
    await old.value
    precondition(stale.recordDictionary == nil)
    await staleCoordinator.registerStoredPushToken()
    precondition(stale.sequenceAllocations == 3)
    precondition(stale.recordDictionary?["scopeKey"] as? String == "scope-2")
    precondition(intField(stale.recordDictionary, "sequence") == 3)
  }

  private static func changedConfigurationDuringUploadRecovers() async {
    let state = FakeRegistrationState()
    var releaseFirst: CheckedContinuation<HomeWidgetPushRegistration.UploadResult, Never>?
    var call = 0
    let coordinator = makeCoordinator(
      state,
      upload: { snapshot, sequence in
        state.posts += 1
        state.uploadedSequences.append(sequence)
        state.uploadedEnabled.append(snapshot.identity.enabled)
        call += 1
        if call == 1 {
          return await withCheckedContinuation { continuation in
            releaseFirst = continuation
          }
        }
        return .success
      }
    )

    let task = Task { await coordinator.registerStoredPushToken() }
    await waitUntil { releaseFirst != nil }
    state.config = makeConfig(grantId: "grant-2")
    state.generation = "gen-2"
    releaseFirst?.resume(returning: .success)
    releaseFirst = nil
    await task.value

    // The completed upload for the old grant cannot be recorded for the new one.
    precondition(state.sequenceAllocations == 2)
    precondition(state.posts == 2)
    precondition(state.recordDictionary?["grantId"] as? String == "grant-2")
    precondition(intField(state.recordDictionary, "sequence") == 2)
  }
}

private func intField(_ dictionary: [String: Any]?, _ key: String) -> Int? {
  guard let dictionary else { return nil }
  return dictionary[key] as? Int
}

private func doubleField(_ dictionary: [String: Any]?, _ key: String) -> Double? {
  guard let dictionary else { return nil }
  return dictionary[key] as? Double
}
