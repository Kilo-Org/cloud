import Foundation

/// Platform-independent push-token registration decisions shared by the app pod
/// and the widget extension. Only non-credential identity state is persisted.
enum HomeWidgetPushRegistration {
  /// How long a confirmed registration may suppress unchanged work.
  static let confirmationTTL: Double = 24 * 60 * 60 * 1000
  static let recordKey = "homeWidgetPushRegistration"

  enum UploadResult {
    case success
    case failure
    case terminal
  }

  /// The configuration and grant fields that identify a registration. Snapshot
  /// data, locale, operation epoch and widget generation are deliberately absent.
  struct Basis: Equatable {
    let endpoint: String
    let scopeKey: String
    let accountEpoch: Int
    let grantKey: String
    let grantId: String

    init(endpoint: String, scopeKey: String, accountEpoch: Int, grantKey: String, grantId: String) {
      self.endpoint = endpoint
      self.scopeKey = scopeKey
      self.accountEpoch = accountEpoch
      self.grantKey = grantKey
      self.grantId = grantId
    }

    init?(config: [String: Any]?) {
      guard let config,
            let endpoint = config["endpoint"] as? String, !endpoint.isEmpty,
            let scopeKey = config["scopeKey"] as? String, !scopeKey.isEmpty,
            let accountEpoch = config["accountEpoch"] as? Int,
            let grant = config["uts"] as? [String: Any],
            let grantKey = grant["key"] as? String, !grantKey.isEmpty,
            let grantId = grant["grantId"] as? String, !grantId.isEmpty
      else { return nil }
      self.init(
        endpoint: endpoint,
        scopeKey: scopeKey,
        accountEpoch: accountEpoch,
        grantKey: grantKey,
        grantId: grantId
      )
    }
  }

  struct Identity: Equatable {
    let token: String
    let enabled: Bool
    let basis: Basis

    init(token: String, enabled: Bool, basis: Basis) {
      self.token = token
      self.enabled = enabled
      self.basis = basis
    }

    init?(config: [String: Any]?, token: String, enabled: Bool) {
      guard !token.isEmpty, let basis = Basis(config: config) else { return nil }
      self.init(token: token, enabled: enabled, basis: basis)
    }
  }

  struct Snapshot {
    let config: [String: Any]
    let generation: String
    let token: String
    let identity: Identity
  }

  struct Record: Equatable {
    let identity: Identity
    let sequence: Int
    let confirmedAt: Double
    let expiresAt: Double

    init(identity: Identity, sequence: Int, confirmedAt: Double, expiresAt: Double) {
      self.identity = identity
      self.sequence = sequence
      self.confirmedAt = confirmedAt
      self.expiresAt = expiresAt
    }

    init?(dictionary: [String: Any]) {
      guard let token = dictionary["token"] as? String, !token.isEmpty,
            let enabled = dictionary["enabled"] as? Bool,
            let endpoint = dictionary["endpoint"] as? String, !endpoint.isEmpty,
            let scopeKey = dictionary["scopeKey"] as? String, !scopeKey.isEmpty,
            let accountEpoch = HomeWidgetPushRegistration.intValue(dictionary["accountEpoch"]),
            let grantKey = dictionary["grantKey"] as? String, !grantKey.isEmpty,
            let grantId = dictionary["grantId"] as? String, !grantId.isEmpty,
            let sequence = HomeWidgetPushRegistration.intValue(dictionary["sequence"]), sequence > 0,
            let confirmedAt = HomeWidgetPushRegistration.doubleValue(dictionary["confirmedAt"]),
            let expiresAt = HomeWidgetPushRegistration.doubleValue(dictionary["expiresAt"]),
            confirmedAt.isFinite, expiresAt.isFinite,
            expiresAt > confirmedAt,
            expiresAt - confirmedAt <= confirmationTTL
      else { return nil }
      let basis = Basis(
        endpoint: endpoint,
        scopeKey: scopeKey,
        accountEpoch: accountEpoch,
        grantKey: grantKey,
        grantId: grantId
      )
      self.init(
        identity: Identity(token: token, enabled: enabled, basis: basis),
        sequence: sequence,
        confirmedAt: confirmedAt,
        expiresAt: expiresAt
      )
    }

    func isFresh(at now: Double) -> Bool {
      guard confirmedAt.isFinite, expiresAt.isFinite, now.isFinite,
            expiresAt > confirmedAt,
            expiresAt - confirmedAt <= HomeWidgetPushRegistration.confirmationTTL,
            now >= confirmedAt, now < expiresAt else { return false }
      return true
    }

    var dictionary: [String: Any] {
      [
        "token": identity.token,
        "enabled": identity.enabled,
        "endpoint": identity.basis.endpoint,
        "scopeKey": identity.basis.scopeKey,
        "accountEpoch": identity.basis.accountEpoch,
        "grantKey": identity.basis.grantKey,
        "grantId": identity.basis.grantId,
        "sequence": sequence,
        "confirmedAt": confirmedAt,
        "expiresAt": expiresAt,
      ]
    }
  }

  private static func intValue(_ value: Any?) -> Int? {
    if let value = value as? Int { return value }
    if let value = value as? NSNumber { return value.intValue }
    return nil
  }

  private static func doubleValue(_ value: Any?) -> Double? {
    if let value = value as? Double { return value }
    if let value = value as? NSNumber { return value.doubleValue }
    return nil
  }
}

protocol HomeWidgetPushRegistrationTransaction {
  func snapshot(token: String?, enabled: Bool) -> HomeWidgetPushRegistration.Snapshot?
  func record() -> HomeWidgetPushRegistration.Record?
  func setRecord(_ record: HomeWidgetPushRegistration.Record?)
  func sequence() -> Int
  func allocateSequence() -> Int
  func storedToken() -> String?
  func setStoredToken(_ token: String)
}

final class HomeWidgetPushRegistrationCoordinator: @unchecked Sendable {
  typealias Transaction = HomeWidgetPushRegistrationTransaction

  private let locked: ((Transaction) -> Void) -> Bool
  private let now: () -> Double
  private let queryEnabled: () async -> Bool?
  private let upload: (HomeWidgetPushRegistration.Snapshot, Int) async -> HomeWidgetPushRegistration.UploadResult

  init(
    locked: @escaping ((Transaction) -> Void) -> Bool,
    now: @escaping () -> Double,
    queryEnabled: @escaping () async -> Bool?,
    upload: @escaping (HomeWidgetPushRegistration.Snapshot, Int) async -> HomeWidgetPushRegistration.UploadResult
  ) {
    self.locked = locked
    self.now = now
    self.queryEnabled = queryEnabled
    self.upload = upload
  }

  /// Registers the stored push token for the current configuration. An unchanged
  /// fresh confirmation skips sequence allocation, the WidgetKit query and HTTP.
  func registerStoredPushToken() async {
    enum Preflight {
      case skip
      case unavailable
      case proceed(HomeWidgetPushRegistration.Snapshot, Int)
    }

    for _ in 0..<4 {
      var decision = Preflight.unavailable
      let acquired = locked { tx in
        let currentNow = now()
        if let record = tx.record(), record.isFresh(at: currentNow),
           let snapshot = tx.snapshot(token: nil, enabled: record.identity.enabled),
           snapshot.identity == record.identity,
           tx.sequence() == record.sequence {
          decision = .skip
          return
        }
        guard let base = tx.snapshot(token: nil, enabled: false) else {
          tx.setRecord(nil)
          return
        }
        tx.setRecord(nil)
        let sequence = tx.allocateSequence()
        decision = .proceed(base, sequence)
      }
      guard acquired else { return }

      switch decision {
      case .skip, .unavailable:
        return
      case .proceed(let base, let sequence):
        guard let enabled = await queryEnabled() else { return }
        guard let identity = HomeWidgetPushRegistration.Identity(
          config: base.config, token: base.token, enabled: enabled
        ) else { return }
        let snapshot = HomeWidgetPushRegistration.Snapshot(
          config: base.config,
          generation: base.generation,
          token: base.token,
          identity: identity
        )

        var proceed = false
        var retry = false
        let checked = locked { tx in
          guard let current = tx.snapshot(token: nil, enabled: enabled),
                current.identity == identity,
                current.token == identity.token,
                tx.sequence() == sequence else {
            if let current = tx.snapshot(token: nil, enabled: enabled),
               tx.sequence() == sequence,
               current.token == identity.token,
               current.identity != identity {
              tx.setRecord(nil)
              retry = true
            }
            return
          }
          proceed = true
        }
        guard checked else { return }
        if retry { continue }
        guard proceed else { return }

        let outcome = await upload(snapshot, sequence)
        switch outcome {
        case .failure:
          return
        case .terminal:
          locked { tx in tx.setRecord(nil) }
          return
        case .success:
          var retryAfterSuccess = false
          let completed = locked { tx in
            guard let current = tx.snapshot(token: nil, enabled: enabled),
                  tx.sequence() == sequence,
                  current.token == identity.token,
                  current.identity == identity else {
              if let current = tx.snapshot(token: nil, enabled: enabled),
                 tx.sequence() == sequence,
                 current.token == identity.token,
                 current.identity != identity {
                tx.setRecord(nil)
                retryAfterSuccess = true
              }
              return
            }
            let at = now()
            tx.setRecord(HomeWidgetPushRegistration.Record(
              identity: identity,
              sequence: sequence,
              confirmedAt: at,
              expiresAt: at + HomeWidgetPushRegistration.confirmationTTL
            ))
          }
          guard completed else { return }
          if retryAfterSuccess { continue }
          return
        }
      }
    }
  }

  /// WidgetKit push callback path: persist the delivered token and detected
  /// enabled state, invalidating any conflicting confirmation first.
  func pushToken(_ token: String, enabled: Bool) async {
    enum Admission {
      case unavailable
      case skip
      case proceed(HomeWidgetPushRegistration.Snapshot, Int)
    }

    var admission = Admission.unavailable
    let acquired = locked { tx in
      let currentNow = now()
      if let record = tx.record(), record.isFresh(at: currentNow),
         let snapshot = tx.snapshot(token: token, enabled: enabled),
         snapshot.identity == record.identity,
         tx.sequence() == record.sequence,
         tx.storedToken() == token {
        admission = .skip
        return
      }
      tx.setRecord(nil)
      tx.setStoredToken(token)
      let sequence = tx.allocateSequence()
      guard let snapshot = tx.snapshot(token: token, enabled: enabled) else { return }
      admission = .proceed(snapshot, sequence)
    }
    guard acquired else { return }

    switch admission {
    case .unavailable, .skip:
      return
    case .proceed(let snapshot, let sequence):
      let identity = snapshot.identity
      var proceed = false
      let checked = locked { tx in
        guard let current = tx.snapshot(token: token, enabled: enabled),
              current.identity == identity,
              tx.sequence() == sequence else { return }
        proceed = true
      }
      guard checked, proceed else { return }

      let outcome = await upload(snapshot, sequence)
      switch outcome {
      case .failure:
        return
      case .terminal:
        locked { tx in tx.setRecord(nil) }
        return
      case .success:
        var retry = false
        let completed = locked { tx in
          guard let current = tx.snapshot(token: token, enabled: enabled),
                tx.sequence() == sequence,
                current.identity == identity else {
            if let current = tx.snapshot(token: token, enabled: enabled),
               tx.sequence() == sequence,
               current.identity != identity {
              tx.setRecord(nil)
              retry = true
            }
            return
          }
          let at = now()
          tx.setRecord(HomeWidgetPushRegistration.Record(
            identity: identity,
            sequence: sequence,
            confirmedAt: at,
            expiresAt: at + HomeWidgetPushRegistration.confirmationTTL
          ))
        }
        guard completed else { return }
        if retry { await registerStoredPushToken() }
      }
    }
  }
}
