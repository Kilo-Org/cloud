import ExpoModulesCore
import WidgetKit
import Foundation

public class HomeWidgetRefreshModule: Module {
  private let operationLock = NSLock()
  private var operationEpoch = 0
  private var destroyed = false
  private var pendingClearEpoch: Int?

  private func performOperation(_ epoch: Int, _ body: () throws -> Void) rethrows -> Bool {
    operationLock.lock()
    defer { operationLock.unlock() }
    guard !destroyed, epoch > operationEpoch else { return false }
    operationEpoch = epoch
    try body()
    // Only a successful configure replaces the scope an admitted clear retires.
    pendingClearEpoch = nil
    return true
  }

  private func currentOperationEpoch() -> Int {
    operationLock.lock()
    defer { operationLock.unlock() }
    return operationEpoch
  }

  /// Admits a clear and captures the still-stored credential for unregister before it is removed.
  private func admitClear(_ epoch: Int) -> (config: [String: Any]?, token: String?, detached: Bool, sequence: Int)? {
    operationLock.lock()
    defer { operationLock.unlock() }
    guard !destroyed, epoch > operationEpoch else { return nil }
    operationEpoch = epoch
    pendingClearEpoch = epoch
    return HomeWidgetRefreshStore.locked { defaults in
      let config = HomeWidgetRefreshStore.context()
      let detached = HomeWidgetUts.grant(config) != nil
      if detached {
        try? HomeWidgetRefreshStore.retireLocked(defaults, config, holdUnregister: true)
        pendingClearEpoch = nil
      }
      return (config, defaults.string(forKey: "homeWidgetPushToken"), detached,
              HomeWidgetRefreshStore.nextPushSequenceLocked(defaults))
    } ?? (nil, nil, false, 0)
  }

  private func prepareUtsGrant(_ id: String, _ scope: String, _ epoch: Int) throws -> String {
    operationLock.lock()
    defer { operationLock.unlock() }
    guard !destroyed, epoch > operationEpoch else { return "superseded" }
    return try HomeWidgetRefreshStore.prepareUtsGrant(id, scope)
  }

  private func finishClear(_ epoch: Int) {
    operationLock.lock()
    defer { operationLock.unlock() }
    guard pendingClearEpoch == epoch else { return }
    pendingClearEpoch = nil
    HomeWidgetRefreshStore.clear()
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
      Task.detached {
        await HomeWidgetRefreshStore.revokeRetired()
      }
    }
    AsyncFunction("prepareUtsWidgetGrant") { (id: String, scope: String, epoch: Int) in
      let result = try self.prepareUtsGrant(id, scope, epoch)
      if result == "refused" {
        // A widget refusal retires the grant and latches the refusal so configure
        // is skipped; drain its queued revocation on this app-side path instead.
        Task.detached {
          await HomeWidgetRefreshStore.revokeRetired()
        }
      }
      return result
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
        let applied = try self.performOperation(epoch) { try HomeWidgetRefreshStore.configure(config) }
        if applied {
          Task.detached {
            await HomeWidgetRefreshStore.registerStoredPushToken()
            await HomeWidgetRefreshStore.revokeRetired()
          }
        }
        return applied
      } catch let error as HomeWidgetRefreshStore.KeychainError {
        throw Exception(
          name: "HomeWidgetKeychainException",
          description: "Cannot protect widget authentication (\(error.status))",
          code: error.isUnavailable ? "ERR_HOME_WIDGET_KEYCHAIN_UNAVAILABLE" : "ERR_HOME_WIDGET_KEYCHAIN"
        )
      }
    }
    AsyncFunction("clear") { (epoch: Int) in
      guard let captured = self.admitClear(epoch) else { return }
      if captured.detached { WidgetCenter.shared.reloadTimelines(ofKind: HomeWidgetRefreshStore.widgetName) }
      self.finishClear(epoch)
      Task.detached { [captured] in
        if let config = captured.config, let token = captured.token, captured.sequence > 0 {
          await HomeWidgetRefreshStore.unregisterPushToken(token, config: config, sequence: captured.sequence)
        }
        if captured.detached {
          HomeWidgetRefreshStore.releaseRevocationHold(captured.config)
        }
        // A refusal terminal cleared the stored context (detached == false) but
        // still queued its grant, so clear always drains the revocation queue.
        await HomeWidgetRefreshStore.revokeRetired()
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
      let clearPending = self.pendingClearEpoch != nil
      self.pendingClearEpoch = nil
      self.operationLock.unlock()
      // An admitted sign-out clear must still complete when its unregister is interrupted by teardown.
      if clearPending { HomeWidgetRefreshStore.clear() }
    }
  }
}
