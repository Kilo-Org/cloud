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

    // A stored payload is a UTS child, a legacy bearer, or neither.
    precondition(HomeWidgetUtsPolicy.payloadKind(hasUts: true, hasToken: false) == "uts")
    precondition(HomeWidgetUtsPolicy.payloadKind(hasUts: true, hasToken: true) == "uts")
    precondition(HomeWidgetUtsPolicy.payloadKind(hasUts: false, hasToken: true) == "legacy")
    precondition(HomeWidgetUtsPolicy.payloadKind(hasUts: false, hasToken: false) == "invalid")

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
    print("HomeWidgetUtsPolicy: all checks passed")
  }
}
