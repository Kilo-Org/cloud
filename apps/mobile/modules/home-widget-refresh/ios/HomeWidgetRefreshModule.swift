import ExpoModulesCore
import WidgetKit
import Foundation

public class HomeWidgetRefreshModule: Module {
  private let operationLock = NSRecursiveLock()
  private var operationEpoch = 0
  private var destroyed = false
  private var backgroundTask: Task<Void, Never>?

  private func performOperation(
    _ epoch: Int,
    _ body: () throws -> Void,
    schedule: (Task<Void, Never>?) -> Task<Void, Never>
  ) rethrows -> Bool {
    operationLock.lock()
    defer { operationLock.unlock() }
    guard !destroyed, epoch > operationEpoch else { return false }
    operationEpoch = epoch
    try body()
    // Chain best-effort network work behind every previously admitted operation.
    backgroundTask = schedule(backgroundTask)
    return true
  }

  private func currentOperationEpoch() -> Int {
    operationLock.lock()
    defer { operationLock.unlock() }
    return operationEpoch
  }

  /// Admits a clear, captures the still-stored credential for unregister, and completes all
  /// local credential and widget-data removal atomically while holding the operation lock.
  private func admitClear(_ epoch: Int) -> (config: [String: Any]?, token: String?, detached: Bool, sequence: Int)? {
    operationLock.lock()
    defer { operationLock.unlock() }
    guard !destroyed, epoch > operationEpoch else { return nil }
    operationEpoch = epoch
    let captured = HomeWidgetRefreshStore.locked { defaults -> ([String: Any]?, String?, Bool, Int) in
      let config = HomeWidgetRefreshStore.context()
      let token = defaults.string(forKey: "homeWidgetPushToken")
      let detached = HomeWidgetUts.grant(config) != nil
      if detached {
        try? HomeWidgetRefreshStore.retireLocked(defaults, config)
      } else {
        HomeWidgetRefreshStore.clearLocked(defaults)
      }
      return (config, token, detached, HomeWidgetRefreshStore.nextPushSequenceLocked(defaults))
    }
    guard let captured else {
      HomeWidgetRefreshStore.clear()
      return (nil, nil, false, 0)
    }
    return (captured.0, captured.1, captured.2, captured.3)
  }

  private func prepareUtsGrant(_ id: String, _ scope: String, _ epoch: Int) throws -> String {
    operationLock.lock()
    defer { operationLock.unlock() }
    guard !destroyed, epoch > operationEpoch else { return "superseded" }
    return try HomeWidgetRefreshStore.prepareUtsGrant(id, scope)
  }

  public func definition() -> ModuleDefinition {
    Name("HomeWidgetRefresh")
    Function("getOperationEpoch") { self.currentOperationEpoch() }
    AsyncFunction("createUtsWidgetKey") { (environment: String) in try HomeWidgetUts.createKey(environment) }
    AsyncFunction("utsWidgetKeySupport") { (environment: String) in HomeWidgetUts.supportsKeyCreation(environment) }
    AsyncFunction("appUtsTokenProof") { (id: String, nonce: String?) in
      guard let target = HomeWidgetUts.Target(key: id) else { throw HomeWidgetUts.Failure.unavailable }
      return try HomeWidgetUts.tokenProof(target, nonce: nonce)
    }
    AsyncFunction("appUtsTicketProof") { (id: String, nonce: String?) in
      guard let target = HomeWidgetUts.Target(key: id) else { throw HomeWidgetUts.Failure.unavailable }
      return try HomeWidgetUts.ticketProof(target, nonce: nonce)
    }
    AsyncFunction("deleteUtsWidgetKey") { (id: String) in
      try HomeWidgetRefreshStore.retireUtsKey(id)
      await HomeWidgetRefreshStore.revokeRetired()
    }
    AsyncFunction("prepareUtsWidgetGrant") { (id: String, scope: String, epoch: Int) in
      try self.prepareUtsGrant(id, scope, epoch)
    }
    AsyncFunction("configure") { (payload: String) async throws -> Bool in
      // The payload crosses the bridge as JSON text: a null field (a Personal
      // scope's `organizationId`, a row without an approval key) makes Expo's
      // Swift argument conversion fail before this body runs.
      guard let config = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any] else {
        throw NSError(domain: HomeWidgetRefreshStore.service, code: 2, userInfo: [NSLocalizedDescriptionKey: "Widget configuration is not JSON"])
      }
      guard let epoch = config["operationEpoch"] as? Int else {
        throw NSError(domain: HomeWidgetRefreshStore.service, code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing widget operation epoch"])
      }
      do {
        return try self.performOperation(epoch, {
          try HomeWidgetRefreshStore.configure(config)
        }, schedule: { previous in
          Task.detached(priority: .utility) {
            await previous?.value
            await HomeWidgetRefreshStore.registerStoredPushToken()
            await HomeWidgetRefreshStore.revokeRetired()
          }
        })
      } catch let error as HomeWidgetRefreshStore.KeychainError {
        throw Exception(
          name: "HomeWidgetKeychainException",
          description: "Cannot protect widget authentication (\(error.status))",
          code: error.isUnavailable ? "ERR_HOME_WIDGET_KEYCHAIN_UNAVAILABLE" : "ERR_HOME_WIDGET_KEYCHAIN"
        )
      }
    }
    AsyncFunction("clear") { (epoch: Int) in
      self.operationLock.lock()
      defer { self.operationLock.unlock() }
      guard let captured = self.admitClear(epoch) else { return }
      WidgetCenter.shared.reloadTimelines(ofKind: HomeWidgetRefreshStore.widgetName)
      if captured.detached {
        let config = captured.config
        let token = captured.token
        let sequence = captured.sequence
        let previous = self.backgroundTask
        let task = Task.detached(priority: .utility) {
          await previous?.value
          if let config = config, let token = token, sequence > 0 {
            await HomeWidgetRefreshStore.unregisterPushToken(token, config: config, sequence: sequence)
          }
          await HomeWidgetRefreshStore.revokeRetired()
        }
        self.backgroundTask = task
      }
    }
    AsyncFunction("setFixtureMode") { (enabled: Bool) in HomeWidgetRefreshStore.fixture(enabled) }
    AsyncFunction("disableBackground") { HomeWidgetRefreshStore.disableBackground() }
    AsyncFunction("clearUtsRefusal") { (id: String, scope: String) in
      HomeWidgetRefreshStore.clearUtsRefusal(id, scope)
    }
    AsyncFunction("setFixtureLocale") { (locale: String) in HomeWidgetRefreshStore.fixtureLocale(locale) }
    AsyncFunction("getData") { () -> [String: Any]? in
      HomeWidgetRefreshStore.locked { HomeWidgetRefreshStore.readJSON($0, "homeWidgetData") } ?? nil
    }
    AsyncFunction("getWidgetPushToken") { () -> String? in
      HomeWidgetRefreshStore.defaults?.string(forKey: "homeWidgetPushToken")
    }
    AsyncFunction("isCurrent") { (scope: String, epoch: Int, generation: String) -> Bool in
      HomeWidgetRefreshStore.locked {
        HomeWidgetRefreshStore.current($0, ["scopeKey": scope, "accountEpoch": epoch], generation)
      } ?? false
    }
    AsyncFunction("widgetsChanged") { WidgetCenter.shared.reloadTimelines(ofKind: HomeWidgetRefreshStore.widgetName) }
    OnDestroy {
      self.operationLock.lock()
      self.destroyed = true
      self.operationEpoch += 1
      self.operationLock.unlock()
    }
  }
}
