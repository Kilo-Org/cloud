import CryptoKit
import Foundation
import Security

// The extension holds a child grant and can use the OS key. The app refresh grant stays in
// SecureStore's app-only access group. No method exports the key or signs caller-supplied bytes.
enum HomeWidgetUts {
  static let scope = "kilo-api:home-widget.use"
  static let renewalMargin: Double = 30_000
  static let replacementMargin: Double = 7 * 86_400_000
  static var now: Double { Date().timeIntervalSince1970 * 1000 }
  enum Failure: Error { case unavailable, invalidResponse, refused, expired }

  struct Target {
    let environment: String
    let issuer: String
    let web: String
    let key: String

    init?(key: String) {
      let parts = key.split(separator: ":")
      guard parts.count == 3, parts[0] == "native", let id = UUID(uuidString: String(parts[2])),
            id.uuidString.lowercased() == parts[2] else { return nil }
      environment = String(parts[1])
      switch environment {
      case "production": (issuer, web) = ("https://uts.kiloapps.io", "https://app.kilo.ai")
      case "development": (issuer, web) = ("http://localhost:8800", "http://localhost:3000")
      default: return nil
      }
      self.key = key
    }

    var keyQuery: [String: Any] {
      [kSecClass as String: kSecClassKey, kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
       kSecAttrKeyClass as String: kSecAttrKeyClassPrivate, kSecAttrApplicationTag as String: Data(key.utf8),
       kSecAttrAccessGroup as String: HomeWidgetRefreshStore.accessGroup ?? ""]
    }

    func privateKey() throws -> SecKey {
      var item: CFTypeRef?
      let query = keyQuery.merging([kSecReturnRef as String: true]) { _, value in value }
      let status = SecItemCopyMatching(query as CFDictionary, &item)
      guard status == errSecSuccess, let item else { throw HomeWidgetRefreshStore.KeychainError(status: status) }
      // kSecClassKey and kSecReturnRef return a SecKey reference, never key bytes.
      return item as! SecKey
    }
  }

  static func createKey(_ environment: String) throws -> [String: String] {
    let id = "native:\(environment):\(UUID().uuidString.lowercased())"
    guard let target = Target(key: id), let group = HomeWidgetRefreshStore.accessGroup,
          let control = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil),
          let key = SecKeyCreateRandomKey([
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
              kSecAttrIsPermanent as String: true,
              kSecAttrApplicationTag as String: Data(id.utf8),
              kSecAttrAccessGroup as String: group,
              kSecAttrAccessControl as String: control,
            ],
          ] as CFDictionary, nil) else { throw Failure.unavailable }
    do {
      let jwk = try publicJwk(key)
      let canonical = try JSONSerialization.data(withJSONObject: jwk, options: .sortedKeys)
      return ["key": id, "thumbprint": base64url(Data(SHA256.hash(data: canonical)))]
    } catch {
      SecItemDelete(target.keyQuery as CFDictionary)
      throw error
    }
  }

  /// Whether this device can create the widget's device-bound key. The probe is
  /// the real key creation, so a simulator or a device without the Secure
  /// Enclave reports unsupported instead of failing a sign-in later.
  static func supportsKeyCreation(_ environment: String) -> Bool {
    guard let created = try? createKey(environment), let id = created["key"] else { return false }
    try? deleteKey(id)
    return true
  }

  static func isRetiredStagingKey(_ key: String) -> Bool {
    let parts = key.split(separator: ":")
    guard parts.count == 3, parts[0] == "native", parts[1] == "staging",
          let id = UUID(uuidString: String(parts[2])),
          id.uuidString.lowercased() == parts[2] else { return false }
    return true
  }

  static func deleteKey(_ id: String) throws {
    let query: [String: Any]
    if let target = Target(key: id) {
      query = target.keyQuery
    } else if isRetiredStagingKey(id) {
      query = [
        kSecClass as String: kSecClassKey,
        kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
        kSecAttrApplicationTag as String: Data(id.utf8),
        kSecAttrAccessGroup as String: HomeWidgetRefreshStore.accessGroup ?? "",
      ]
    } else {
      throw Failure.unavailable
    }
    let status = SecItemDelete(query as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound {
      throw HomeWidgetRefreshStore.KeychainError(status: status)
    }
  }

  private static func base64url(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }

  private static func publicJwk(_ key: SecKey) throws -> [String: String] {
    guard let publicKey = SecKeyCopyPublicKey(key),
          let point = SecKeyCopyExternalRepresentation(publicKey, nil) as Data?,
          point.count == 65, point.first == 4 else { throw Failure.unavailable }
    return ["crv": "P-256", "kty": "EC", "x": base64url(point[1..<33]), "y": base64url(point[33..<65])]
  }

  /// RFC 9449 section 8: the latest `DPoP-Nonce` each issuer's token endpoint
  /// answered with, so the next refresh proves with it without a refusal round trip.
  /// The bounded map is persisted in the App Group so a cold widget launch can
  /// hydrate it; no tokens or credentials ever enter the store.
  private final class ServerNonces: @unchecked Sendable {
    private let lock = NSLock()
    private var nonces: [String: Any] = [:]

    private static func read(_ defaults: UserDefaults) -> [String: Any] {
      guard let data = defaults.data(forKey: HomeWidgetRefreshStore.dpopNoncesKey),
            let stored = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
      return stored
    }

    subscript(issuer: String) -> String? {
      get {
        let now = HomeWidgetUts.now
        if let loaded = HomeWidgetRefreshStore.locked({ defaults -> String? in
          let stored = HomeWidgetUtsPolicy.prunedDpopNonces(
            Self.read(defaults), now: now, allowed: HomeWidgetUts.validatedIssuers)
          lock.lock()
          nonces = stored
          let cached = HomeWidgetUtsPolicy.cachedDpopNonce(
            stored, issuer: issuer, now: now, allowed: HomeWidgetUts.validatedIssuers)
          lock.unlock()
          return cached
        }) {
          return loaded
        }
        lock.lock()
        defer { lock.unlock() }
        return HomeWidgetUtsPolicy.cachedDpopNonce(
          nonces, issuer: issuer, now: now, allowed: HomeWidgetUts.validatedIssuers)
      }
      set {
        let now = HomeWidgetUts.now
        let persisted: Void? = HomeWidgetRefreshStore.locked { defaults in
          let updated = HomeWidgetUtsPolicy.updatedDpopNonces(
            Self.read(defaults), issuer: issuer, nonce: newValue, now: now,
            allowed: HomeWidgetUts.validatedIssuers)
          if let data = try? JSONSerialization.data(withJSONObject: updated) {
            defaults.set(data, forKey: HomeWidgetRefreshStore.dpopNoncesKey)
            defaults.synchronize()
          }
          lock.lock()
          nonces = updated
          lock.unlock()
        }
        if persisted == nil {
          lock.lock()
          nonces = HomeWidgetUtsPolicy.updatedDpopNonces(
            nonces, issuer: issuer, nonce: newValue, now: now,
            allowed: HomeWidgetUts.validatedIssuers)
          lock.unlock()
        }
      }
    }

    func clear() {
      lock.lock()
      nonces = [:]
      lock.unlock()
    }
  }

  /// Issuers accepted by `Target` for the widget's supported environments.
  private static let validatedIssuers: Set<String> = {
    let id = UUID().uuidString.lowercased()
    return Set(["production", "development"].compactMap { environment in
      Target(key: "native:\(environment):\(id)")?.issuer
    })
  }()

  private static let serverNonces = ServerNonces()

  /// Invalidates the cached DPoP nonces under the store lock: only the widget's
  /// bounded nonce map, never a credential, lives in the App Group.
  static func clearServerNoncesLocked(_ defaults: UserDefaults) {
    serverNonces.clear()
    defaults.removeObject(forKey: HomeWidgetRefreshStore.dpopNoncesKey)
  }

  static func tokenProof(_ target: Target, nonce: String? = nil) throws -> String {
    try proof(target, path: "/token", nonce: nonce)
  }

  /// The app's one-time ticket request (`POST /tickets`) with the same device-bound key.
  static func ticketProof(_ target: Target, nonce: String? = nil) throws -> String {
    try proof(target, path: "/tickets", nonce: nonce)
  }

  private static func proof(_ target: Target, path: String, nonce: String?) throws -> String {
    let key = try target.privateKey()
    let header = try JSONSerialization.data(withJSONObject: ["typ": "dpop+jwt", "alg": "ES256", "jwk": publicJwk(key)])
    let claims = try JSONSerialization.data(withJSONObject: HomeWidgetUtsPolicy.proofClaims(
      htu: target.issuer + path, iat: Int(now / 1000), jti: UUID().uuidString.lowercased(), nonce: nonce))
    let message = base64url(header) + "." + base64url(claims)
    guard let der = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, Data(message.utf8) as CFData, nil) as Data? else {
      throw Failure.unavailable
    }
    let signature = try P256.Signing.ECDSASignature(derRepresentation: der)
    return message + "." + base64url(signature.rawRepresentation)
  }

  static func grant(_ config: [String: Any]?) -> [String: Any]? {
    config?["uts"] as? [String: Any]
  }

  static func status(_ current: [String: Any]) -> String {
    HomeWidgetUtsPolicy.status(
      refreshExpiresAt: current["refreshExpiresAt"] as? Double,
      refreshLimited: current["refreshLimited"] as? Bool == true,
      now: now,
      replacementMargin: replacementMargin
    )
  }

  private static func post(_ target: Target, path: String, fields: [URLQueryItem]) -> URLRequest? {
    guard let url = URL(string: target.issuer + path) else { return nil }
    var form = URLComponents()
    form.queryItems = [URLQueryItem(name: "client_id", value: "kilo-mobile")] + fields
    var request = URLRequest(url: url, timeoutInterval: 15)
    request.httpMethod = "POST"
    request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    request.httpBody = form.percentEncodedQuery.map { Data($0.utf8) }
    return request
  }

  static func revoke(_ grant: [String: Any]) async -> Bool {
    guard let id = grant["key"] as? String else { return false }
    // Retired staging keys cannot dial the removed issuer; discard them locally without retrying.
    if isRetiredStagingKey(id) { return true }
    guard let target = Target(key: id),
          let token = grant["refreshToken"] as? String,
          var request = post(target, path: "/revoke", fields: [
            URLQueryItem(name: "token", value: token), URLQueryItem(name: "token_type_hint", value: "refresh_token"),
          ]) else { return false }
    request.timeoutInterval = 3
    guard let (_, response) = try? await HomeWidgetRefreshStore.session.data(for: request) else { return false }
    return (response as? HTTPURLResponse)?.statusCode == 200
  }

  private struct Reply {
    let status: Int
    let body: [String: Any]
    let nonce: String?
  }

  /// One token request with a proof of its own. A `DPoP-Nonce` the response
  /// names becomes the issuer's latest, whatever the status.
  private static func send(_ request: URLRequest, target: Target, nonce: String?) async throws -> Reply {
    var request = request
    request.setValue(try tokenProof(target, nonce: nonce), forHTTPHeaderField: "DPoP")
    let (bytes, response) = try await HomeWidgetRefreshStore.session.data(for: request)
    let http = response as? HTTPURLResponse
    let fresh = HomeWidgetUtsPolicy.dpopNonce(http?.value(forHTTPHeaderField: "DPoP-Nonce"))
    if let fresh { serverNonces[target.issuer] = fresh }
    guard bytes.count <= 32_768, let status = http?.statusCode,
          let body = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else { throw Failure.invalidResponse }
    // A `use_dpop_nonce` refusal that names no replacement clears the stale
    // nonce so a later wake does not keep proving with it.
    if fresh == nil, status == 400, body["error"] as? String == "use_dpop_nonce" {
      serverNonces[target.issuer] = nil
    }
    return Reply(status: status, body: body, nonce: fresh)
  }

  static func renew(_ grant: [String: Any], config: [String: Any]) async throws -> [String: Any] {
    guard let id = grant["key"] as? String, let target = Target(key: id),
          let token = grant["refreshToken"] as? String,
          let expiry = grant["refreshExpiresAt"] as? Double else { throw Failure.refused }
    // Local expiry means the app must exchange a replacement, not that the
    // session was refused. The caller keeps the cached snapshot for it.
    guard expiry > now else { throw Failure.expired }
    guard let request = post(target, path: "/token", fields: [
      URLQueryItem(name: "grant_type", value: "refresh_token"),
      URLQueryItem(name: "refresh_token", value: token),
      URLQueryItem(name: "scope", value: scope),
      URLQueryItem(name: "resource", value: "urn:kilo:service:kilo-api"),
    ]) else { throw Failure.unavailable }
    var reply = try await send(request, target: target, nonce: serverNonces[target.issuer])
    var retried = false
    // A `use_dpop_nonce` refusal is answered once, with a fresh proof naming its nonce.
    while let nonce = HomeWidgetUtsPolicy.nonceRetry(
      status: reply.status, error: reply.body["error"] as? String, nonceHeader: reply.nonce, retried: retried
    ) {
      retried = true
      reply = try await send(request, target: target, nonce: nonce)
    }
    let (status, body) = (reply.status, reply.body)
    if status == 400, let error = body["error"] as? String,
       ["invalid_grant", "invalid_scope"].contains(error) {
      // A local deadline already passed is ordinary expiry; otherwise the issuer revoked it.
      if let deadline = grant["refreshExpiresAt"] as? Double, deadline <= now { throw Failure.expired }
      throw Failure.refused
    }
    guard status == 200, body["refresh_token"] == nil, body["refresh_token_expires_in"] == nil,
          let token = body["access_token"] as? String, body["scope"] as? String == scope,
          body["token_type"] as? String == "Bearer",
          let issued = body["issued_tokens"] as? [[String: Any]], issued.count == 1,
          issued[0]["access_token"] as? String == token, issued[0]["audience"] as? String == "kilo-api",
          issued[0]["scope"] as? String == scope, issued[0]["token_type"] as? String == "Bearer",
          let ttl = body["expires_in"] as? Double, ttl > 0, ttl <= 600,
          let claims = claimsOf(token), claims["iss"] as? String == target.issuer,
          claims["env"] as? String == target.environment, claims["aud"] as? String == "kilo-api",
          claims["scope"] as? String == scope, claims["client_id"] as? String == "kilo-mobile",
          claims["sid"] as? String == grant["grantId"] as? String,
          claims["sub"] as? String == grant["userId"] as? String,
          claims["org"] as? String == config["organizationId"] as? String,
          claims["act"] == nil, claims["req"] == nil, claims["bot_user"] == nil,
          let grantExp = (claims["grant_exp"] as? NSNumber)?.doubleValue, grantExp * 1000 > now,
          let grantRev = (claims["grant_rev"] as? NSNumber)?.doubleValue, grantRev > 0,
          let exp = claims["exp"] as? Double, exp * 1000 > now else { throw Failure.invalidResponse }
    let refreshExpiresAt = min(grant["refreshExpiresAt"] as? Double ?? grantExp * 1000, grantExp * 1000)
    return grant.merging([
      "token": token, "accessExpiresAt": min(now + ttl * 1000, exp * 1000),
      "refreshExpiresAt": refreshExpiresAt,
      "refreshLimited": HomeWidgetUtsPolicy.refreshLimited(
        refreshExpiresAt: refreshExpiresAt, now: now, replacementMargin: replacementMargin
      ),
    ]) { _, value in value }
  }

  private static func claimsOf(_ token: String) -> [String: Any]? {
    let parts = token.split(separator: ".")
    guard parts.count == 3 else { return nil }
    var segment = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    segment += String(repeating: "=", count: (4 - segment.count % 4) % 4)
    guard let data = Data(base64Encoded: segment) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  }
}
