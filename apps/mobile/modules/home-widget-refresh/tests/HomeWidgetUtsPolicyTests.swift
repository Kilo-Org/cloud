// Compiles and runs with the compiler alone:
// swiftc -parse-as-library ios/HomeWidgetUtsPolicy.swift tests/HomeWidgetUtsPolicyTests.swift
@main struct HomeWidgetUtsPolicyTests {
  static func main() {
    let now = 1_000.0
    let day = 86_400.0
    let replacementMargin = 7 * day

    // A locally expired grant asks for a replacement; only a record without an
    // expiry is a refusal.
    precondition(HomeWidgetUtsPolicy.status(
      refreshExpiresAt: now - 1, refreshLimited: false, now: now, replacementMargin: replacementMargin
    ) == "exchange")
    precondition(HomeWidgetUtsPolicy.status(
      refreshExpiresAt: now + 8 * day, refreshLimited: false, now: now, replacementMargin: replacementMargin
    ) == "reuse")
    precondition(HomeWidgetUtsPolicy.status(
      refreshExpiresAt: now + day, refreshLimited: false, now: now, replacementMargin: replacementMargin
    ) == "exchange")
    precondition(HomeWidgetUtsPolicy.status(
      refreshExpiresAt: now + 8 * day, refreshLimited: true, now: now, replacementMargin: replacementMargin
    ) == "reuse")
    precondition(HomeWidgetUtsPolicy.status(
      refreshExpiresAt: nil, refreshLimited: false, now: now, replacementMargin: replacementMargin
    ) == "refused")

    // Renewal marks the persisted grant limited only when the remaining refresh
    // lifetime falls strictly inside the replacement margin; the exact boundary
    // is not limited.
    precondition(HomeWidgetUtsPolicy.refreshLimited(
      refreshExpiresAt: now + replacementMargin - 1, now: now, replacementMargin: replacementMargin
    ))
    precondition(!HomeWidgetUtsPolicy.refreshLimited(
      refreshExpiresAt: now + replacementMargin, now: now, replacementMargin: replacementMargin
    ))
    precondition(!HomeWidgetUtsPolicy.refreshLimited(
      refreshExpiresAt: now + replacementMargin + 1, now: now, replacementMargin: replacementMargin
    ))

    // Only the UTS child is a credential this client stores or sends.
    precondition(HomeWidgetUtsPolicy.payloadKind(hasUts: true) == "uts")
    precondition(HomeWidgetUtsPolicy.payloadKind(hasUts: false) == "invalid")

    // A replacement in flight keeps a predecessor's refusal from latching.
    precondition(HomeWidgetUtsPolicy.replacementPending(
      pendingKey: "k", pendingScope: "s", key: "k", scope: "s", pendingAt: now - 1_000, now: now, ttl: 300_000
    ))
    precondition(!HomeWidgetUtsPolicy.replacementPending(
      pendingKey: "k", pendingScope: "s", key: "k", scope: "s", pendingAt: now - 301_000, now: now, ttl: 300_000
    ))
    precondition(!HomeWidgetUtsPolicy.replacementPending(
      pendingKey: "k", pendingScope: "s", key: "k", scope: "other", pendingAt: now, now: now, ttl: 300_000
    ))
    precondition(!HomeWidgetUtsPolicy.replacementPending(
      pendingKey: nil, pendingScope: nil, key: "k", scope: "s", pendingAt: nil, now: now, ttl: 300_000
    ))

    let key = "native:development:key"
    let scope = "scope"

    // A matching key-and-scope refusal wins over an expired grant of the same
    // child that would otherwise be replaced.
    precondition(HomeWidgetUtsPolicy.prepare(
      refusedKey: key, refusedScope: scope, refusedGrantId: "child-a",
      key: key, scope: scope, storedGrantId: "child-a", stored: "exchange"
    ) == "refused")
    precondition(HomeWidgetUtsPolicy.prepare(
      refusedKey: "native:development:other", refusedScope: scope, refusedGrantId: "child-a",
      key: key, scope: scope, storedGrantId: "child-a", stored: "exchange"
    ) == "exchange")
    precondition(HomeWidgetUtsPolicy.prepare(
      refusedKey: key, refusedScope: "other-scope", refusedGrantId: "child-a",
      key: key, scope: scope, storedGrantId: "child-a", stored: "exchange"
    ) == "exchange")
    precondition(HomeWidgetUtsPolicy.prepare(
      refusedKey: nil, refusedScope: nil, refusedGrantId: nil,
      key: key, scope: scope, storedGrantId: nil, stored: nil
    ) == "exchange")
    precondition(HomeWidgetUtsPolicy.prepare(
      refusedKey: nil, refusedScope: nil, refusedGrantId: nil,
      key: key, scope: scope, storedGrantId: "child-a", stored: "reuse"
    ) == "reuse")

    // A refusal that named the predecessor the issuer revoked as `replaced`
    // does not refuse the grant that replaced it.
    precondition(HomeWidgetUtsPolicy.prepare(
      refusedKey: key, refusedScope: scope, refusedGrantId: "child-a",
      key: key, scope: scope, storedGrantId: "child-b", stored: "reuse"
    ) == "reuse")
    precondition(HomeWidgetUtsPolicy.prepare(
      refusedKey: key, refusedScope: scope, refusedGrantId: "child-a",
      key: key, scope: scope, storedGrantId: "child-b", stored: "exchange"
    ) == "exchange")

    // The configure recheck names the grant it refuses.
    precondition(HomeWidgetUtsPolicy.refused(
      refusedKey: key, refusedScope: scope, refusedGrantId: "child-a",
      key: key, scope: scope, grantId: "child-a"
    ))
    precondition(!HomeWidgetUtsPolicy.refused(
      refusedKey: key, refusedScope: scope, refusedGrantId: "child-a",
      key: key, scope: scope, grantId: "child-b"
    ))
    precondition(!HomeWidgetUtsPolicy.refused(
      refusedKey: key, refusedScope: scope, refusedGrantId: "child-a",
      key: key, scope: "replaced", grantId: "child-a"
    ))
    precondition(!HomeWidgetUtsPolicy.refused(
      refusedKey: nil, refusedScope: nil, refusedGrantId: nil,
      key: key, scope: scope, grantId: "child-a"
    ))
    precondition(!HomeWidgetUtsPolicy.refused(
      refusedKey: key, refusedScope: scope, refusedGrantId: "child-a",
      key: nil, scope: scope, grantId: "child-a"
    ))
    // A record written before refusals named their grant still refuses.
    precondition(HomeWidgetUtsPolicy.refused(
      refusedKey: key, refusedScope: scope, refusedGrantId: nil,
      key: key, scope: scope, grantId: "child-b"
    ))

    // Recurring wakes stop only when the access token and the refresh token are
    // both unusable.
    precondition(!HomeWidgetUtsPolicy.canRefresh(
      accessExpiresAt: now - 1, refreshExpiresAt: now - 1, now: now, renewalMargin: 30_000
    ))
    precondition(HomeWidgetUtsPolicy.canRefresh(
      accessExpiresAt: now + 60_000, refreshExpiresAt: now - 1, now: now, renewalMargin: 30_000
    ))
    precondition(HomeWidgetUtsPolicy.canRefresh(
      accessExpiresAt: now - 1, refreshExpiresAt: now + 1, now: now, renewalMargin: 30_000
    ))
    precondition(!HomeWidgetUtsPolicy.canRefresh(
      accessExpiresAt: 0, refreshExpiresAt: 0, now: now, renewalMargin: 30_000
    ))

    // RFC 9449 section 8: a 400 `use_dpop_nonce` refusal that names a nonce is
    // answered with that nonce.
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 400, error: "use_dpop_nonce", nonceHeader: "nonce-1", retried: false
    ) == "nonce-1")
    // A refusal without a nonce to prove with is final.
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 400, error: "use_dpop_nonce", nonceHeader: nil, retried: false
    ) == nil)
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 400, error: "use_dpop_nonce", nonceHeader: "", retried: false
    ) == nil)
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 400, error: "use_dpop_nonce", nonceHeader: "  ", retried: false
    ) == nil)
    // Another status or another error keeps its own handling.
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 401, error: "use_dpop_nonce", nonceHeader: "nonce-1", retried: false
    ) == nil)
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 200, error: nil, nonceHeader: "nonce-1", retried: false
    ) == nil)
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 400, error: "invalid_grant", nonceHeader: "nonce-1", retried: false
    ) == nil)
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 400, error: nil, nonceHeader: "nonce-1", retried: false
    ) == nil)
    // A second `use_dpop_nonce` refusal is final.
    precondition(HomeWidgetUtsPolicy.nonceRetry(
      status: 400, error: "use_dpop_nonce", nonceHeader: "nonce-2", retried: true
    ) == nil)

    // A response header names a nonce only when it is not blank.
    precondition(HomeWidgetUtsPolicy.dpopNonce("nonce-1") == "nonce-1")
    precondition(HomeWidgetUtsPolicy.dpopNonce(nil) == nil)
    precondition(HomeWidgetUtsPolicy.dpopNonce("") == nil)
    precondition(HomeWidgetUtsPolicy.dpopNonce(" \t") == nil)

    // A proof names the server nonce only when the issuer gave one.
    let htu = "https://uts.kiloapps.io/token"
    let proved = HomeWidgetUtsPolicy.proofClaims(htu: htu, iat: 1_700, jti: "jti-1", nonce: "nonce-1")
    precondition(proved["nonce"] as? String == "nonce-1")
    precondition(proved["htm"] as? String == "POST")
    precondition(proved["htu"] as? String == htu)
    precondition(proved["iat"] as? Int == 1_700)
    precondition(proved["jti"] as? String == "jti-1")
    precondition(proved.count == 5)
    for absent in [nil, "", " "] as [String?] {
      let plain = HomeWidgetUtsPolicy.proofClaims(htu: htu, iat: 1_700, jti: "jti-2", nonce: absent)
      precondition(plain["nonce"] == nil)
      precondition(plain.count == 4)
    }

    // Persisted DPoP nonces are bounded and only accepted for validated UTS issuers.
    let production = "https://uts.kiloapps.io"
    let staging = "https://staging.example.test"
    let allowed: Set<String> = [staging]
    let nonceNow = 1_000_000.0
    precondition(HomeWidgetUtsPolicy.dpopNonceTTL == 10 * 60 * 1000)
    precondition(HomeWidgetUtsPolicy.maxDpopNonceIssuers > 0)
    precondition(HomeWidgetUtsPolicy.maxDpopNonceLength > 0)
    precondition(HomeWidgetUtsPolicy.isValidDpopIssuer(production))
    precondition(HomeWidgetUtsPolicy.isValidDpopIssuer(staging, allowed: allowed))
    precondition(!HomeWidgetUtsPolicy.isValidDpopIssuer(staging))
    precondition(!HomeWidgetUtsPolicy.isValidDpopIssuer("https://evil.example", allowed: allowed))
    precondition(!HomeWidgetUtsPolicy.isValidDpopIssuer("https://uts.kiloapps.io/"))
    precondition(HomeWidgetUtsPolicy.validDpopNonce("nonce-1") == "nonce-1")
    precondition(HomeWidgetUtsPolicy.validDpopNonce(nil) == nil)
    precondition(HomeWidgetUtsPolicy.validDpopNonce("") == nil)
    precondition(HomeWidgetUtsPolicy.validDpopNonce(" \t") == nil)
    precondition(HomeWidgetUtsPolicy.validDpopNonce(String(repeating: "a", count: HomeWidgetUtsPolicy.maxDpopNonceLength + 1)) == nil)

    let fresh: [String: Any] = [production: ["nonce": "nonce-1", "at": nonceNow - 1_000] as [String: Any]]
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(fresh, issuer: production, now: nonceNow) == "nonce-1")
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(
      fresh, issuer: staging, now: nonceNow
    ) == nil)
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(
      [staging: ["nonce": "stage-1", "at": nonceNow] as [String: Any]],
      issuer: staging, now: nonceNow, allowed: allowed
    ) == "stage-1")
    // Another issuer cannot be read even if a map carries it.
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(
      ["https://evil.example": ["nonce": "nonce-1", "at": nonceNow] as [String: Any]],
      issuer: "https://evil.example", now: nonceNow
    ) == nil)
    // A nonce at the TTL boundary is still usable; past it or from the future it is not.
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(
      [production: ["nonce": "nonce-1", "at": nonceNow - HomeWidgetUtsPolicy.dpopNonceTTL] as [String: Any]],
      issuer: production, now: nonceNow
    ) == "nonce-1")
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(
      [production: ["nonce": "nonce-1", "at": nonceNow - HomeWidgetUtsPolicy.dpopNonceTTL - 1] as [String: Any]],
      issuer: production, now: nonceNow
    ) == nil)
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(
      [production: ["nonce": "nonce-1", "at": nonceNow + 1] as [String: Any]],
      issuer: production, now: nonceNow
    ) == nil)
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(
      [production: ["nonce": " ", "at": nonceNow] as [String: Any]],
      issuer: production, now: nonceNow
    ) == nil)
    precondition(HomeWidgetUtsPolicy.cachedDpopNonce(
      [production: ["nonce": String(repeating: "a", count: HomeWidgetUtsPolicy.maxDpopNonceLength + 1), "at": nonceNow] as [String: Any]],
      issuer: production, now: nonceNow
    ) == nil)

    // Writes prune expired, future and unknown issuers, and remove on invalidation.
    let mixed: [String: Any] = [
      production: ["nonce": "prod", "at": nonceNow - 1_000] as [String: Any],
      staging: ["nonce": "stage", "at": nonceNow - 2_000] as [String: Any],
      "https://evil.example": ["nonce": "evil", "at": nonceNow] as [String: Any],
      "https://stale.example": ["nonce": "stale", "at": nonceNow - HomeWidgetUtsPolicy.dpopNonceTTL - 1] as [String: Any],
      "https://future.example": ["nonce": "future", "at": nonceNow + 1] as [String: Any],
    ]
    let pruned = HomeWidgetUtsPolicy.prunedDpopNonces(mixed, now: nonceNow, allowed: allowed)
    precondition(pruned.count == 2)
    precondition((pruned[production] as? [String: Any])?["nonce"] as? String == "prod")
    precondition((pruned[staging] as? [String: Any])?["nonce"] as? String == "stage")

    let updated = HomeWidgetUtsPolicy.updatedDpopNonces(
      mixed, issuer: production, nonce: "prod-2", now: nonceNow, allowed: allowed)
    precondition(updated.count <= HomeWidgetUtsPolicy.maxDpopNonceIssuers)
    precondition((updated[production] as? [String: Any])?["nonce"] as? String == "prod-2")
    precondition((updated[production] as? [String: Any])?["at"] as? Double == nonceNow)
    precondition(updated["https://evil.example"] == nil)

    let cleared = HomeWidgetUtsPolicy.updatedDpopNonces(
      updated, issuer: production, nonce: nil, now: nonceNow, allowed: allowed)
    precondition(cleared[production] == nil)
    precondition((cleared[staging] as? [String: Any])?["nonce"] as? String == "stage")

    let rejected = HomeWidgetUtsPolicy.updatedDpopNonces(
      updated, issuer: "https://evil.example", nonce: "evil", now: nonceNow, allowed: allowed)
    precondition(rejected["https://evil.example"] == nil)
    precondition(rejected.count <= HomeWidgetUtsPolicy.maxDpopNonceIssuers)

    let overflowed = HomeWidgetUtsPolicy.updatedDpopNonces(
      [production: ["nonce": "prod", "at": nonceNow - 2_000] as [String: Any],
       staging: ["nonce": "stage", "at": nonceNow - 1_000] as [String: Any]],
      issuer: production, nonce: "prod-2", now: nonceNow, allowed: allowed
    )
    precondition(overflowed.count == HomeWidgetUtsPolicy.maxDpopNonceIssuers)
    precondition((overflowed[production] as? [String: Any])?["nonce"] as? String == "prod-2")

    print("HomeWidgetUtsPolicy: all checks passed")
  }
}
