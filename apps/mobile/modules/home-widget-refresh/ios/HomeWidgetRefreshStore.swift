import Foundation
import Security
import WidgetKit
import SwiftUI
import Darwin

// Compiled into both the app pod and widget target. JWT/context never enter UserDefaults.
enum HomeWidgetRefreshStore {
  static let widgetName = HomeWidgetContract.widgetName
  static let service = "com.kilocode.home-widget-refresh"
  static let dpopNoncesKey = "homeWidgetUtsDpopNonces"
  static let group = Bundle.main.object(forInfoDictionaryKey: "ExpoWidgetsAppGroupIdentifier") as? String
  /// Nil when the app group is unusable; `locked` then skips the work instead of trapping.
  static let defaults = group.flatMap { UserDefaults(suiteName: $0) }
  static let lockURL = group.flatMap {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0)
  }?.appendingPathComponent("home-widget-refresh.lock")
  static let accessGroup = Bundle.main.object(forInfoDictionaryKey: HomeWidgetContract.keychainAccessGroupInfoPlistKey) as? String
  static let session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 15
    config.timeoutIntervalForResource = 20
    return URLSession(configuration: config, delegate: HomeWidgetNetworkDelegate(), delegateQueue: nil)
  }()
  /// The app language's direction. patches/expo-widgets (`appLayoutDirection` in
  /// WidgetLiveActivity.swift) derives the Live Activity's from the same key the same way.
  static var layoutDirection: LayoutDirection {
    let locale = defaults?.string(forKey: "homeWidgetLocale") ?? Locale.current.identifier
    let language = locale.replacingOccurrences(of: "_", with: "-").split(separator: "-").first.map(String.init) ?? "en"
    return Locale.characterDirection(forLanguage: language) == .rightToLeft ? .rightToLeft : .leftToRight
  }
  static var keyQuery: [String: Any] {
    var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: "context"]
    if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
    return query
  }

  static func saveJSON(_ defaults: UserDefaults, _ value: Any?, key: String) {
    guard let value, let data = try? JSONSerialization.data(withJSONObject: value) else { return }
    defaults.set(data, forKey: key)
  }
  static func readJSON(_ defaults: UserDefaults, _ key: String) -> [String: Any]? {
    guard let bytes = defaults.data(forKey: key) else { return nil }
    return (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any]
  }
  static func propertyList(_ value: Any) -> Any {
    if let dictionary = value as? [String: Any] {
      return dictionary.filter { !($0.value is NSNull) }.mapValues { propertyList($0) }
    }
    if let array = value as? [Any] { return array.filter { !($0 is NSNull) }.map { propertyList($0) } }
    return value
  }

  /// Runs `body` under the cross-process lock, or returns nil without running it when the
  /// app group's defaults, container or lock file are unavailable (a misprovisioned build).
  @discardableResult
  static func locked<T>(_ body: (UserDefaults) throws -> T) rethrows -> T? {
    guard let defaults, let lockURL else { return nil }
    let fd = open(lockURL.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    guard flock(fd, LOCK_EX) == 0 else { return nil }
    defer { flock(fd, LOCK_UN) }
    // UserDefaults caches across processes; refresh under the cross-process lock.
    defaults.synchronize()
    return try body(defaults)
  }

  private static var revocationQuery: [String: Any] {
    keyQuery.merging([kSecAttrAccount as String: "retired-grants"]) { _, value in value }
  }

  private static func protectedJSON(_ key: [String: Any]) throws -> [String: Any]? {
    var query = key
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess else { throw KeychainError(status: status) }
    guard let data = item as? Data else { return nil }
    return try JSONSerialization.jsonObject(with: data) as? [String: Any]
  }

  /// Mutable widget state lives only in the App Group defaults; the Keychain
  /// config holds credentials and configuration so a background refresh can
  /// never leave a stale duplicate behind.
  private static let mutableConfigKeys = ["data", "home", "presentationTimeline", "redrawTimeline", "refreshAt", "refreshDelay", "locale"]
  private static func sanitizedConfig(_ config: [String: Any]) -> [String: Any] {
    var sanitized = config
    for key in mutableConfigKeys { sanitized.removeValue(forKey: key) }
    return sanitized
  }

  private static func readContext() throws -> [String: Any]? {
    try protectedJSON(keyQuery).map(sanitizedConfig)
  }

  static func context() -> [String: Any]? { try? readContext() }

  private static func writeContext(_ config: [String: Any]) throws {
    try writeProtected(keyQuery, sanitizedConfig(config))
  }

  private static func writeProtected(_ key: [String: Any], _ value: [String: Any]) throws {
    let attributes: [String: Any] = [
      kSecValueData as String: try JSONSerialization.data(withJSONObject: value),
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(key as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      status = SecItemAdd(key.merging(attributes) { _, attribute in attribute } as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw KeychainError(status: status) }
  }

  /// Bound on how long a cleared grant's revocation waits for its push-token
  /// unregister, so a process death mid-sign-out cannot strand the revocation.
  static let unregisterHoldTTL: Double = 30_000

  private static func queueRevocationLocked(_ grant: [String: Any]?, holdUnregister: Bool = false) throws {
    guard let grant, let id = grant["grantId"] as? String,
          let key = grant["key"] as? String, let token = grant["refreshToken"] as? String else { return }
    var queue = try protectedJSON(revocationQuery) ?? [:]
    var entry: [String: Any] = ["key": key, "refreshToken": token]
    if holdUnregister { entry["heldUntil"] = HomeWidgetUts.now + unregisterHoldTTL }
    queue[id] = entry
    try writeProtected(revocationQuery, queue)
  }

  /// Releases the hold that keeps a cleared grant from being revoked before its
  /// push-token unregister has completed.
  static func releaseRevocationHold(_ config: [String: Any]?) {
    guard let id = HomeWidgetUts.grant(config)?["grantId"] as? String else { return }
    try? locked { _ in
      guard var queue = try protectedJSON(revocationQuery),
            var entry = queue[id] as? [String: Any],
            entry["heldUntil"] != nil else { return }
      entry.removeValue(forKey: "heldUntil")
      queue[id] = entry
      try writeProtected(revocationQuery, queue)
    }
  }

  static let revocationConcurrency = 4
  /// Separate from the state lock: held across the network requests so the app
  /// and widget never claim the same queued grant, without blocking snapshot
  /// reads while a request is in flight.
  static let revocationLockURL = group.flatMap {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0)
  }?.appendingPathComponent("home-widget-revocation.lock")

  private static func claimRevocations(now: Double, limit: Int) -> [HomeWidgetRevocationDrain.Claimed]? {
    var available = false
    let batch: [HomeWidgetRevocationDrain.Claimed] = (try? locked { _ -> [HomeWidgetRevocationDrain.Claimed] in
      available = true
      guard var queue = try protectedJSON(revocationQuery) as? HomeWidgetRevocationDrain.Queue else { return [] }
      let claimed = HomeWidgetRevocationDrain.claim(&queue, now: now, limit: limit)
      if !claimed.isEmpty { try writeProtected(revocationQuery, queue) }
      return claimed
    }) ?? []
    return available ? batch : nil
  }

  private static func reconcileRevocations(_ revoked: [(id: String, token: String)]) {
    _ = try? locked { _ in
      guard var remaining = try protectedJSON(revocationQuery) as? HomeWidgetRevocationDrain.Queue,
            HomeWidgetRevocationDrain.reconcile(&remaining, revoked: revoked) else { return }
      if remaining.isEmpty { SecItemDelete(revocationQuery as CFDictionary) }
      else { try writeProtected(revocationQuery, remaining) }
    }
  }

  static func revokeRetired(limit: Int = Int.max) async {
    let ownership = HomeWidgetAdvisoryLock(path: revocationLockURL?.path)
    await HomeWidgetRevocationDrain.run(
      limit: limit,
      dependencies: HomeWidgetRevocationDrain.Dependencies(
        claim: { now, limit in claimRevocations(now: now, limit: limit) },
        reconcile: { revoked in reconcileRevocations(revoked) },
        acquireOwnership: { ownership.acquire() },
        releaseOwnership: { ownership.release() },
        revoke: { grant in await HomeWidgetUts.revoke(grant) },
        now: { HomeWidgetUts.now },
        concurrency: revocationConcurrency
      )
    )
  }

  static func prepareUtsGrant(_ id: String, _ scope: String) throws -> String {
    guard let target = HomeWidgetUts.Target(key: id) else { throw HomeWidgetUts.Failure.unavailable }
    _ = try target.privateKey()
    var changed = false
    defer { if changed { WidgetCenter.shared.reloadTimelines(ofKind: widgetName) } }
    guard let result = try locked({ defaults -> String in
      let refused = readJSON(defaults, "homeWidgetUtsRefusal")
      var stored: String? = nil
      var storedGrantId: String? = nil
      if let previous = try readContext() {
        if HomeWidgetUts.grant(previous) == nil {
          // A stored legacy bearer is never sent again: detach it without unregistering.
          clearLocked(defaults)
          changed = true
        } else if let grant = HomeWidgetUts.grant(previous), grant["key"] as? String == id,
           previous["scopeKey"] as? String == scope {
          stored = HomeWidgetUts.status(grant)
          storedGrantId = grant["grantId"] as? String
        } else {
          try retireLocked(defaults, previous)
          changed = true
        }
      }
      let result = HomeWidgetUtsPolicy.prepare(
        refusedKey: refused?["key"] as? String,
        refusedScope: refused?["scopeKey"] as? String,
        refusedGrantId: refused?["grantId"] as? String,
        key: id,
        scope: scope,
        storedGrantId: storedGrantId,
        stored: stored
      )
      if result == "exchange" {
        saveJSON(defaults, ["key": id, "scopeKey": scope, "at": HomeWidgetUts.now], key: "homeWidgetUtsPending")
      }
      return result
    }) else { throw HomeWidgetUts.Failure.unavailable }
    return result
  }

  static func retireUtsKey(_ id: String) throws {
    let retired = try locked { defaults -> Bool in
      let prior = try readContext()
      guard HomeWidgetUts.grant(prior)?["key"] as? String == id else { return false }
      try retireLocked(defaults, prior)
      return true
    }
    if retired == true { WidgetCenter.shared.reloadTimelines(ofKind: widgetName) }
    try HomeWidgetUts.deleteKey(id)
  }
  struct KeychainError: Error {
    let status: OSStatus

    var isUnavailable: Bool {
      status == errSecInteractionNotAllowed || status == errSecNotAvailable
    }
  }

  static func configure(_ config: [String: Any]) throws {
    var reloadTimeline = false
    defer { if reloadTimeline { WidgetCenter.shared.reloadTimelines(ofKind: widgetName) } }
    let stored: Void? = try locked { defaults in
      var config = config
      let previous: [String: Any]?
      do { previous = try readContext() }
      catch {
        reloadTimeline = defaults.object(forKey: timelineKey) != nil
        clearWidgetDataLocked(defaults)
        throw error
      }
      guard let requested = HomeWidgetUts.grant(config) else {
        // The widget's only credential is a UTS child. A legacy bearer payload
        // is rejected, never stored or sent.
        throw HomeWidgetUts.Failure.refused
      }
      // A payload mixing a UTS child with a legacy bearer is refused too.
      guard config["token"] == nil else { throw HomeWidgetUts.Failure.refused }
      guard let id = requested["key"] as? String, let target = HomeWidgetUts.Target(key: id),
            config["endpoint"] as? String == target.web + "/api/mobile/widgets" else { throw HomeWidgetUts.Failure.unavailable }
      // A refusal that landed while the exchange was in flight wins, unless it
      // names the predecessor the issuer replaced with the grant being
      // configured.
      let refused = readJSON(defaults, "homeWidgetUtsRefusal")
      if HomeWidgetUtsPolicy.refused(
        refusedKey: refused?["key"] as? String,
        refusedScope: refused?["scopeKey"] as? String,
        refusedGrantId: refused?["grantId"] as? String,
        key: id,
        scope: config["scopeKey"] as? String,
        grantId: requested["grantId"] as? String ?? HomeWidgetUts.grant(previous)?["grantId"] as? String
      ) { throw HomeWidgetUts.Failure.refused }
      _ = try target.privateKey()
      if requested["refreshToken"] == nil {
        guard let stored = HomeWidgetUts.grant(previous), stored["key"] as? String == id,
              previous?["scopeKey"] as? String == config["scopeKey"] as? String,
              defaults.string(forKey: "homeWidgetGeneration") != nil else { throw HomeWidgetUts.Failure.refused }
        config["uts"] = stored
      }
      let previousRegistration = HomeWidgetPushRegistration.Basis(config: previous)
      let nextRegistration = HomeWidgetPushRegistration.Basis(config: config)
      if previous?["scopeKey"] as? String != config["scopeKey"] as? String ||
         previous?["accountEpoch"] as? Int != config["accountEpoch"] as? Int {
        reloadTimeline = defaults.object(forKey: timelineKey) != nil ||
          defaults.string(forKey: "homeWidgetGeneration") != nil
        clearWidgetDataLocked(defaults)
      }
      if previousRegistration == nil || nextRegistration == nil ||
         previousRegistration != nextRegistration {
        defaults.removeObject(forKey: HomeWidgetPushRegistration.recordKey)
      }
      let oldGrant = HomeWidgetUts.grant(previous)
      if oldGrant?["grantId"] as? String != HomeWidgetUts.grant(config)?["grantId"] as? String {
        try queueRevocationLocked(oldGrant)
      }
      try writeContext(config)
      defaults.removeObject(forKey: "homeWidgetUtsRefusal")
      defaults.removeObject(forKey: "homeWidgetUtsPending")
      reloadTimeline = true
      defaults.set(UUID().uuidString, forKey: "homeWidgetGeneration")
      saveJSON(defaults, config["data"], key: "homeWidgetData")
      saveJSON(defaults, config["home"], key: "homeWidgetPresentation")
      defaults.set(config["refreshAt"], forKey: "homeWidgetRefreshAt")
      defaults.set(config["locale"], forKey: "homeWidgetLocale")
      defaults.set(max(900, (config["refreshAt"] as? Double ?? 0) / 1000 - Date().timeIntervalSince1970), forKey: "homeWidgetRefreshDelay")
      defaults.synchronize()
    }
    guard stored != nil else {
      throw NSError(domain: service, code: 3, userInfo: [NSLocalizedDescriptionKey: "Widget storage unavailable"])
    }
  }


  static func retireLocked(_ defaults: UserDefaults, _ config: [String: Any]?, holdUnregister: Bool = false) throws {
    clearWidgetDataLocked(defaults)
    try queueRevocationLocked(HomeWidgetUts.grant(config), holdUnregister: holdUnregister)
    let status = SecItemDelete(keyQuery as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound { throw KeychainError(status: status) }
  }
  static func clearLocked(_ defaults: UserDefaults) {
    SecItemDelete(keyQuery as CFDictionary)
    clearWidgetDataLocked(defaults)
  }

  private static func clearWidgetDataLocked(_ defaults: UserDefaults) {
    defaults.removeObject(forKey: HomeWidgetPushRegistration.recordKey)
    defaults.removeObject(forKey: "homeWidgetGeneration")
    for key in ["homeWidgetData", "homeWidgetPresentation", "homeWidgetRefreshAt", "homeWidgetRefreshDelay", timelineKey, timelineGenerationKey] {
      defaults.removeObject(forKey: key)
    }
    HomeWidgetUts.clearServerNoncesLocked(defaults)
    defaults.synchronize()
  }
  /// Drops the credential and stops background refresh while keeping the
  /// frame the sink already rendered on screen.
  static func disableBackground() {
    let done: Void? = locked { defaults in
      defaults.removeObject(forKey: HomeWidgetPushRegistration.recordKey)
      SecItemDelete(keyQuery as CFDictionary)
      defaults.removeObject(forKey: "homeWidgetRefreshAt")
      defaults.removeObject(forKey: "homeWidgetRefreshDelay")
      defaults.removeObject(forKey: "homeWidgetGeneration")
      defaults.removeObject(forKey: timelineGenerationKey)
      defaults.removeObject(forKey: "homeWidgetUtsPending")
      HomeWidgetUts.clearServerNoncesLocked(defaults)
      defaults.synchronize()
    }
    if done == nil { SecItemDelete(keyQuery as CFDictionary) }
  }

  /// Releases the refusal recorded for this key and scope after an authoritative
  /// organization reconfirmation; unrelated refusals stay.
  static func clearUtsRefusal(_ id: String, _ scope: String) {
    let done: Void? = locked { defaults in
      let refused = readJSON(defaults, "homeWidgetUtsRefusal")
      if refused?["key"] as? String == id && refused?["scopeKey"] as? String == scope {
        defaults.removeObject(forKey: "homeWidgetUtsRefusal")
        defaults.synchronize()
      }
    }
    _ = done
  }

  static func clear() {
    let cleared: Void? = locked { defaults in
      clearWidgetDataLocked(defaults)
      if let config = context(), HomeWidgetUts.grant(config) != nil {
        try? retireLocked(defaults, config)
      } else { SecItemDelete(keyQuery as CFDictionary) }
    }
    if cleared == nil { SecItemDelete(keyQuery as CFDictionary) }
    WidgetCenter.shared.reloadTimelines(ofKind: widgetName)
  }
  static func fixture(_ enabled: Bool) {
    locked { defaults in
      defaults.removeObject(forKey: HomeWidgetPushRegistration.recordKey)
      defaults.set(enabled, forKey: "homeWidgetFixture")
      if defaults.string(forKey: "homeWidgetGeneration") != nil {
        defaults.set(UUID().uuidString, forKey: "homeWidgetGeneration")
      }
      defaults.synchronize()
    }
  }
  /// Fixture capture only: the fixture path never runs `configure`, so the app
  /// mirrors its active language into the same key the widget chrome reads for
  /// its layout direction. Without this the extension would draw a localized
  /// surface inside stale chrome.
  static func fixtureLocale(_ locale: String) {
    locked { defaults in
      defaults.set(locale, forKey: "homeWidgetLocale")
      defaults.synchronize()
    }
  }
  static func current(_ defaults: UserDefaults, _ config: [String: Any], _ generation: String) -> Bool {
    guard !defaults.bool(forKey: "homeWidgetFixture"),
          defaults.string(forKey: "homeWidgetGeneration") == generation,
          let latest = context() else { return false }
    return latest["scopeKey"] as? String == config["scopeKey"] as? String &&
      latest["accountEpoch"] as? Int == config["accountEpoch"] as? Int
  }
  static func request(_ config: [String: Any], token: String, input: [String: Any]? = nil) -> URLRequest? {
    guard let endpoint = config["endpoint"] as? String,
          var components = URLComponents(string: endpoint),
          components.scheme == "https" || components.host == "localhost" || components.host == "127.0.0.1" else { return nil }
    if let grant = HomeWidgetUts.grant(config) {
      guard let id = grant["key"] as? String, let target = HomeWidgetUts.Target(key: id),
            endpoint == target.web + "/api/mobile/widgets" else { return nil }
    }
    if input != nil {
      components.path = "/api/mobile/widgets/push-token"
      components.query = nil
    }
    guard let url = components.url else { return nil }
    var request = URLRequest(url: url, timeoutInterval: 15)
    request.httpMethod = input == nil ? "GET" : "POST"
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if input == nil { request.setValue(TimeZone.current.identifier, forHTTPHeaderField: "X-Timezone") }
    if let input { request.httpBody = try? JSONSerialization.data(withJSONObject: input) }
    return request
  }


  enum TimelinePolicy {
    case never
    case after(Date)
  }

  /// Decides the WidgetKit reload policy from one cross-process locked snapshot of
  /// defaults and Keychain so a timeline evaluation opens the lock and reads the
  /// credential at most once.
  static func timelinePolicy(now: Date = Date()) -> TimelinePolicy {
    var retiredStagingKey: String? = nil
    let policy = locked { defaults -> TimelinePolicy in
      // Pending revocations are drained by the app's configure/clear/key-retirement
      // flows, not by the widget extension; waking the timeline for them would spin
      // every 15 minutes without draining anything.
      guard let config = context() else { return .never }
      guard let grant = HomeWidgetUts.grant(config) else {
        // A pre-UTS config carries no child grant this build can renew: drop the credential and
        // the refresh keys so the timeline stops waking for it, keeping the frame already rendered.
        SecItemDelete(keyQuery as CFDictionary)
        defaults.removeObject(forKey: "homeWidgetRefreshAt")
        defaults.removeObject(forKey: "homeWidgetRefreshDelay")
        defaults.removeObject(forKey: "homeWidgetGeneration")
        defaults.removeObject(forKey: "homeWidgetUtsPending")
        HomeWidgetUts.clearServerNoncesLocked(defaults)
        defaults.synchronize()
        return .never
      }
      if let key = grant["key"] as? String, HomeWidgetUts.isRetiredStagingKey(key) {
        // Retired staging grants cannot dial the removed staging issuer: detach the config and
        // delete the retired device key once the lock is released.
        SecItemDelete(keyQuery as CFDictionary)
        defaults.removeObject(forKey: "homeWidgetRefreshAt")
        defaults.removeObject(forKey: "homeWidgetRefreshDelay")
        defaults.removeObject(forKey: "homeWidgetGeneration")
        defaults.removeObject(forKey: "homeWidgetUtsPending")
        HomeWidgetUts.clearServerNoncesLocked(defaults)
        defaults.synchronize()
        retiredStagingKey = key
        return .never
      }
      guard HomeWidgetUtsPolicy.canRefresh(
        accessExpiresAt: grant["accessExpiresAt"] as? Double ?? 0,
        refreshExpiresAt: grant["refreshExpiresAt"] as? Double ?? 0,
        now: HomeWidgetUts.now,
        renewalMargin: HomeWidgetUts.renewalMargin
      ), !defaults.bool(forKey: "homeWidgetFixture") else { return .never }
      let next = defaults.double(forKey: "homeWidgetRefreshAt")
      let retryDelay = defaults.double(forKey: "homeWidgetRefreshDelay")
      let timestamp = now.timeIntervalSince1970
      let wake = Date(timeIntervalSince1970: next / 1000 > timestamp ? max(timestamp + 900, next / 1000) : timestamp + max(900, retryDelay))
      return .after(wake)
    }
    if let retiredStagingKey { try? HomeWidgetUts.deleteKey(retiredStagingKey) }
    return policy ?? .never
  }

  static func widgetToken(_ config: [String: Any], _ generation: String) async throws -> String? {
    // The widget's only credential is a UTS child.
    guard let grant = HomeWidgetUts.grant(config) else { return nil }
    guard let id = grant["key"] as? String, let target = HomeWidgetUts.Target(key: id),
          config["endpoint"] as? String == target.web + "/api/mobile/widgets" else { return nil }
    if let expiry = grant["accessExpiresAt"] as? Double, expiry > HomeWidgetUts.now + HomeWidgetUts.renewalMargin {
      return grant["token"] as? String
    }
    let renewed = try await HomeWidgetUts.renew(grant, config: config)
    return try locked { defaults -> String? in
      // Validate and persist from one context snapshot read under the lock.
      guard !defaults.bool(forKey: "homeWidgetFixture"),
            defaults.string(forKey: "homeWidgetGeneration") == generation,
            var latest = context(),
            latest["scopeKey"] as? String == config["scopeKey"] as? String,
            latest["accountEpoch"] as? Int == config["accountEpoch"] as? Int else { return nil }
      latest["uts"] = renewed
      try writeContext(latest)
      return renewed["token"] as? String
    } ?? nil
  }

  static func terminal(_ config: [String: Any], _ generation: String) async {
    locked { defaults in
      guard current(defaults, config, generation) else { return }
      if let grant = HomeWidgetUts.grant(config) {
        let pending = readJSON(defaults, "homeWidgetUtsPending")
        if HomeWidgetUtsPolicy.replacementPending(
          pendingKey: pending?["key"] as? String, pendingScope: pending?["scopeKey"] as? String,
          key: grant["key"] as? String ?? "", scope: config["scopeKey"] as? String ?? "",
          pendingAt: pending?["at"] as? Double, now: HomeWidgetUts.now, ttl: 5 * 60 * 1000
        ) {
          // The app started an exchange whose response may still be lost: keep
          // the snapshot and latch nothing, so the next sync can replace it.
          return
        }
        try? retireLocked(defaults, config)
        saveJSON(defaults, [
          "key": grant["key"], "scopeKey": config["scopeKey"], "grantId": grant["grantId"],
        ].compactMapValues { $0 }, key: "homeWidgetUtsRefusal")
      } else { clearLocked(defaults) }
      let copy = config["copy"] as? [String: String] ?? [:]
      let status = copy["privacy"].flatMap { $0.isEmpty ? nil : $0 } ?? copy["signed_out"] ?? ""
      var props: [String: Any] = ["statusLine": status, "countLines": [], "primaryCount": 0,
        "actions": ["approve": false, "newAgent": false]]
      props["accessibilityLabel"] = homeWidgetAccessibilityLabel(["statusLine": status, "listJoiner": copy["listJoiner"] as Any])
      defaults.set([["timestamp": Int(HomeWidgetUts.now), "props": props]], forKey: timelineKey)
      defaults.synchronize()
    }
  }

  static var timelineKey: String { "__expo_widgets_\(widgetName)_timeline" }
  static var timelineGenerationKey: String { "homeWidgetTimelineGeneration" }

  /// The press marker the stored timeline still carries, if any.
  ///
  /// Only a real press can put one there: the App Intent merges the button's
  /// press patch — `pendingAction`/`pendingApprovalKey` and the `pendingActionAt`
  /// it was pressed at — into the pressed entry's props. This reads the stored
  /// timeline, never the server presentation, so a refresh can never manufacture
  /// a press. A marker carrying no press time (an older patch) falls back to now.
  static func storedPress(_ entries: [[String: Any]]?) -> [String: Any]? {
    for entry in entries ?? [] {
      guard let props = entry["props"] as? [String: Any],
            let action = props[HomeWidgetContract.pendingActionKey] as? String,
            action == HomeWidgetContract.approveAction || action == HomeWidgetContract.newAgentAction else { continue }
      var press: [String: Any] = ["action": action]
      if let approvalKey = props[HomeWidgetContract.pendingApprovalKey] as? String { press["approvalKey"] = approvalKey }
      press["at"] = (props[HomeWidgetContract.pendingActionAtKey] as? Double) ?? Date().timeIntervalSince1970 * 1000
      return press
    }
    return nil
  }

  /// The marker to re-attach to the rebuilt timeline's first entry, or nil when
  /// nothing waits or the recorded press is older than the TTL.
  static func carriedPress(_ entries: [[String: Any]]?) -> [String: Any]? {
    guard let press = storedPress(entries), let at = press["at"] as? Double,
          Date().timeIntervalSince1970 * 1000 - at <= HomeWidgetContract.pendingActionTTL else { return nil }
    return press
  }

  static func refresh() async {
    // Drain one bounded revocation batch off the snapshot path and await it before
    // finishing, so WidgetKit cannot suspend the extension mid-revocation.
    async let revocations: Void = revokeRetired(limit: 2)
    await refreshSnapshot()
    await revocations
  }

  /// Fetches and stores one snapshot for the active configuration, if any.
  private static func refreshSnapshot() async {
    var retiredStagingKey: String? = nil
    let captured = locked { defaults -> ([String: Any], String)? in
      guard !defaults.bool(forKey: "homeWidgetFixture"), let config = context(),
            let generation = defaults.string(forKey: "homeWidgetGeneration") else { return nil }
      if let grant = HomeWidgetUts.grant(config),
         let key = grant["key"] as? String,
         HomeWidgetUts.isRetiredStagingKey(key) {
        SecItemDelete(keyQuery as CFDictionary)
        defaults.removeObject(forKey: "homeWidgetRefreshAt")
        defaults.removeObject(forKey: "homeWidgetRefreshDelay")
        defaults.removeObject(forKey: "homeWidgetGeneration")
        defaults.removeObject(forKey: "homeWidgetUtsPending")
        HomeWidgetUts.clearServerNoncesLocked(defaults)
        defaults.synchronize()
        retiredStagingKey = key
        return nil
      }
      if readJSON(defaults, "homeWidgetData")?["snapshot"] is [String: Any],
         defaults.double(forKey: "homeWidgetRefreshAt") > HomeWidgetUts.now,
         defaults.string(forKey: timelineGenerationKey) == generation,
         defaults.array(forKey: timelineKey) as? [[String: Any]] != nil {
        return nil
      }
      return (config, generation)
    } ?? nil
    if let retiredStagingKey {
      try? HomeWidgetUts.deleteKey(retiredStagingKey)
      return
    }
    guard let (config, generation) = captured else { return }
    do {
      // The captured config and generation are reused for the request; the final
      // timeline write below revalidates them under the lock that stores it.
      guard let token = try await widgetToken(config, generation),
            let request = request(config, token: token) else { return }
      let (bytes, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse else { return }
      if http.statusCode == 401 || (HomeWidgetUts.grant(config) != nil && http.statusCode == 403) {
        await terminal(config, generation)
        return
      }
      guard http.statusCode == 200, bytes.count <= 262_144,
            let payload = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
            let snapshot = payload["snapshot"] as? [String: Any],
            snapshot["scopeKey"] as? String == config["scopeKey"] as? String,
            let details = payload["details"] as? [String: Any],
            let home = payload["home"] as? [String: Any],
            let refreshAt = payload["refreshAt"] as? Double else { return }
      locked { defaults in
        guard current(defaults, config, generation) else { return }
        let oldSnapshot = readJSON(defaults, "homeWidgetData")?["snapshot"] as? [String: Any]
        if let oldAt = oldSnapshot?["updatedAt"] as? String, let newAt = snapshot["updatedAt"] as? String, newAt < oldAt { return }
        saveJSON(defaults, ["snapshot": snapshot, "details": details], key: "homeWidgetData")
        saveJSON(defaults, home, key: "homeWidgetPresentation")
        defaults.set(refreshAt, forKey: "homeWidgetRefreshAt")
        defaults.set(max(900, refreshAt / 1000 - Date().timeIntervalSince1970), forKey: "homeWidgetRefreshDelay")
        let copy = config["copy"] as? [String: String] ?? [:]
        let redraw = payload["redrawTimeline"] as? [[String: Any]]
        var phases = redraw ?? payload["presentationTimeline"] as? [[String: Any]] ?? [["at": Date().timeIntervalSince1970 * 1000, "home": home]]
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let expires = (snapshot["expiresAt"] as? String).flatMap { formatter.date(from: $0) }.map { $0.timeIntervalSince1970 * 1000 }
        let snapshotStatus = snapshot["status"] as? String
        // Match the shared redraw-boundary policy: only happy/stale snapshots
        // expire offline; empty/waiting frames never expire, even at midnight.
        // Append the expiry frame whenever it is missing, including from a
        // redraw timeline that carries other boundaries but no expiry.
        phases = HomeWidgetTimelinePolicy.addingExpiryFrame(
          phases, home: home, status: snapshotStatus, expires: expires,
          now: Date().timeIntervalSince1970 * 1000
        )
        // Read the marker before the rebuild: the entries below are built from
        // the server presentation and the stored base props, and the marker is
        // re-attached from this carried press alone while it is still fresh.
        let stored = defaults.array(forKey: timelineKey) as? [[String: Any]]
        let carried = carriedPress(stored)
        let baseProps = (stored?.first?["props"] as? [String: Any]) ?? [:]
        var entries = phases.compactMap { phase -> [String: Any]? in
          guard let at = phase["at"] as? Double, let presentation = phase["home"] as? [String: Any] else { return nil }
          var props = baseProps
          props["home"] = presentation
          var counts = presentation["secondaryCounts"] as? [[String: Any]] ?? []
          if let kind = presentation["primaryKind"] as? String, let count = presentation["primaryCount"] as? Int, count > 0 {
            counts.insert(["kind": kind, "count": count], at: 0)
          }
          props["countLines"] = counts.map { count -> [String: Any] in
            var line = count
            line["label"] = copy[count["kind"] as? String ?? ""] ?? ""
            return line
          }
          props["primaryKind"] = presentation["primaryKind"]
          props["primaryCount"] = presentation["primaryCount"]
          props["primaryLabel"] = copy[presentation["primaryKind"] as? String ?? ""]
          let status = presentation["status"] as? String ?? "waiting"
          props["statusLine"] = status == "content" ? nil : copy[status]
          var expired = false
          if HomeWidgetTimelinePolicy.isExpired(at: at, status: snapshotStatus, expires: expires) {
            expired = true
            props["countLines"] = []
            props["primaryKind"] = nil
            props["primaryCount"] = 0
            props["primaryLabel"] = nil
            props["statusLine"] = copy["expired"]
          }
          props["actions"] = ["approve": presentation["canApprove"] as? Bool ?? false, "newAgent": presentation["canCreate"] as? Bool ?? false]
          props["needsInputSince"] = snapshot["needsInputSince"]
          props["scheduledAt"] = presentation["scheduledAt"]
          props["newestTitle"] = nil
          props["actionFeedback"] = nil
          // Built from the final props: the expiry branch above may have cleared the counts.
          var labelInput: [String: Any] = [:]
          if !expired, status == "content", presentation["stale"] as? Bool == true {
            // Content cards draw no visual status line, but VoiceOver still
            // hears the stale warning the foreground builder includes.
            if let stale = copy["stale"] {
              labelInput["statusLine"] = stale
            } else {
              labelInput["statusLine"] = props["statusLine"]
            }
          } else {
            labelInput["statusLine"] = props["statusLine"]
          }
          labelInput["countLines"] = props["countLines"]
          labelInput["openAgents"] = copy["openAgents"]
          labelInput["listJoiner"] = copy["listJoiner"]
          labelInput["digits"] = copy["digits"]
          labelInput["group"] = copy["group"]
          props["accessibilityLabel"] = homeWidgetAccessibilityLabel(labelInput)
          // The rebuild owns the marker: strip every copy so only the carried
          // press below can put one back on the first entry while it is fresh.
          props.removeValue(forKey: HomeWidgetContract.pendingActionKey)
          props.removeValue(forKey: HomeWidgetContract.pendingApprovalKey)
          props.removeValue(forKey: HomeWidgetContract.pendingActionAtKey)
          // JSON nulls aren't valid property-list values; expo-widgets omits them too.
          return ["timestamp": Int(at), "props": propertyList(props)]
        }
        if !entries.isEmpty {
          if let carried, var props = entries[0]["props"] as? [String: Any] {
            props[HomeWidgetContract.pendingActionKey] = carried["action"]
            if let approvalKey = carried["approvalKey"] { props[HomeWidgetContract.pendingApprovalKey] = approvalKey }
            props[HomeWidgetContract.pendingActionAtKey] = carried["at"]
            entries[0]["props"] = props
          }
          defaults.set(entries, forKey: timelineKey)
          defaults.set(generation, forKey: timelineGenerationKey)
        }
        defaults.synchronize()
      }
    } catch HomeWidgetUts.Failure.refused {
      await terminal(config, generation)
    } catch {
      // Keep the confirmed cache and its checkedAt on every transport/parse failure.
    }
  }

  static func registerStoredPushToken() async {
    await makePushRegistrationCoordinator().registerStoredPushToken()
  }

  static func pushToken(_ token: Data, widgets: [WidgetInfo]) async {
    let hex = token.map { String(format: "%02x", $0) }.joined()
    let enabled = widgets.contains(where: { $0.kind == widgetName })
    await makePushRegistrationCoordinator().pushToken(hex, enabled: enabled)
  }

  private static func makePushRegistrationCoordinator() -> HomeWidgetPushRegistrationCoordinator {
    HomeWidgetPushRegistrationCoordinator(
      locked: { body in
        locked { defaults in
          body(HomeWidgetPushRegistrationStoreTransaction(defaults))
        } != nil
      },
      now: { HomeWidgetUts.now },
      queryEnabled: {
        let widgets: [WidgetInfo]? = await withCheckedContinuation { continuation in
          WidgetCenter.shared.getCurrentConfigurations { result in
            continuation.resume(returning: try? result.get())
          }
        }
        guard let widgets else { return nil }
        return widgets.contains(where: { $0.kind == widgetName })
      },
      upload: { snapshot, sequence in
        let config = snapshot.config
        let identity = snapshot.identity
        do {
          guard let access = try await widgetToken(config, snapshot.generation),
                let request = request(config, token: access, input: [
                  "token": identity.token, "enabled": identity.enabled, "sequence": sequence,
                ]) else { return .failure }
          let (_, response) = try await session.data(for: request)
          guard let http = response as? HTTPURLResponse else { return .failure }
          if HomeWidgetUts.grant(config) != nil, [401, 403].contains(http.statusCode) {
            await terminal(config, snapshot.generation)
            return .terminal
          }
          return (200...299).contains(http.statusCode) ? .success : .failure
        } catch HomeWidgetUts.Failure.refused {
          await terminal(config, snapshot.generation)
          return .terminal
        } catch {
          return .failure
        }
      }
    )
  }

  /// The next per-installation push operation counter, allocated under the shared lock when the
  /// event is admitted (before any credential await). Callers decline to send without one.
  static func nextPushSequence() -> Int? {
    locked { defaults in nextPushSequenceLocked(defaults) } ?? nil
  }

  /// The counter increment for a caller already under the shared lock.
  @discardableResult
  static func nextPushSequenceLocked(_ defaults: UserDefaults) -> Int {
    let next = defaults.integer(forKey: "homeWidgetPushSequence") + 1
    defaults.set(next, forKey: "homeWidgetPushSequence")
    defaults.synchronize()
    return next
  }

  /// Best-effort unregister before explicit clear. Bounded so sign-out isolation is never held hostage by the network.
  /// Generation-bound: it never sends an expired access token or a legacy bearer.
  static func unregisterPushToken(_ token: String, config: [String: Any], sequence: Int) async {
    guard let grant = HomeWidgetUts.grant(config),
          let access = grant["token"] as? String,
          (grant["accessExpiresAt"] as? Double ?? 0) > HomeWidgetUts.now,
          let request = request(config, token: access, input: ["token": token, "enabled": false, "sequence": sequence]) else { return }
    await withTaskGroup(of: Void.self) { group in
      group.addTask { _ = try? await session.data(for: request) }
      group.addTask { try? await Task.sleep(nanoseconds: 3_000_000_000) }
      await group.next()
      group.cancelAll()
    }
  }
}

private final class HomeWidgetPushRegistrationStoreTransaction: HomeWidgetPushRegistrationTransaction {
  private let defaults: UserDefaults

  init(_ defaults: UserDefaults) {
    self.defaults = defaults
  }

  func snapshot(token: String?, enabled: Bool) -> HomeWidgetPushRegistration.Snapshot? {
    guard !defaults.bool(forKey: "homeWidgetFixture"),
          let generation = defaults.string(forKey: "homeWidgetGeneration"),
          let pushToken = token ?? defaults.string(forKey: "homeWidgetPushToken"),
          let config = HomeWidgetRefreshStore.context(),
          let identity = HomeWidgetPushRegistration.Identity(
            config: config, token: pushToken, enabled: enabled
          ) else { return nil }
    return HomeWidgetPushRegistration.Snapshot(
      config: config, generation: generation, token: pushToken, identity: identity
    )
  }

  func record() -> HomeWidgetPushRegistration.Record? {
    guard let data = defaults.data(forKey: HomeWidgetPushRegistration.recordKey),
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return HomeWidgetPushRegistration.Record(dictionary: json)
  }

  func setRecord(_ record: HomeWidgetPushRegistration.Record?) {
    guard let record,
          let data = try? JSONSerialization.data(withJSONObject: record.dictionary) else {
      defaults.removeObject(forKey: HomeWidgetPushRegistration.recordKey)
      defaults.synchronize()
      return
    }
    defaults.set(data, forKey: HomeWidgetPushRegistration.recordKey)
    defaults.synchronize()
  }

  func sequence() -> Int {
    defaults.integer(forKey: "homeWidgetPushSequence")
  }

  func allocateSequence() -> Int {
    HomeWidgetRefreshStore.nextPushSequenceLocked(defaults)
  }

  func storedToken() -> String? {
    defaults.string(forKey: "homeWidgetPushToken")
  }

  func setStoredToken(_ token: String) {
    defaults.set(token, forKey: "homeWidgetPushToken")
    defaults.synchronize()
  }
}

private final class HomeWidgetNetworkDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    // Credentials are scoped to the configured origin; redirects aren't an authentication recovery path.
    completionHandler(nil)
  }
}
