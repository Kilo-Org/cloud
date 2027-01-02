import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it, vi } from 'vitest';
import { sha256Base64Url } from '../../src/crypto/hash';
import {
  CLOUDFLARE_DEPLOY_PINS,
  CLOUDFLARE_MINTING_TOKEN_SECRET,
  DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS,
  DEPLOY_TOKEN_DELETES_PER_ALARM,
  DEPLOY_TOKEN_DELETE_RETRY_MS,
  DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS,
  DEPLOY_TOKEN_PRUNE_INTERVAL_MS,
  DEPLOY_TOKEN_REVOKE_CHECK_MS,
  DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX,
  DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK,
  DEPLOY_TOKEN_ROW_RETENTION_MS,
  DEPLOY_TOKEN_SWEEP_INTERVAL_MS,
  DEPLOY_TOKEN_SWEEP_PAGE_SIZE,
  DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK,
  DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK,
  DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS,
  DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS,
  MINTING_FOLDER,
  type CloudflareDeployPins,
} from '../../src/constants';
import type { CloudflareTokenPolicy } from '../../src/cloudflare/client';
import {
  DEPLOY_GRANT_FIELD_ROLE,
  deployGrantCoverageSource,
  deployGrantCoverageTail,
  deployGrantSnapshotKey,
  normalizeDeployGrantCoverage,
} from '../../src/deploy-tokens/grant-coverage';
import * as schema from '../../src/db/deploy-token-schema';
import {
  DeployTokenDO,
  type DeployTokenDatabase,
  accountLimitQuery,
  activeDeployTokensQuery,
  activeWorkloadTokensQuery,
  coalescedRowPruneAt,
  deployGrantFingerprintSource,
  deployTokenPolicies,
  dueWindowCheckQuery,
  expireDeployTokensQuery,
  interruptedCreationsQuery,
  nextExpiryQuery,
  nextRowPruneQuery,
  nextWindowCheckQuery,
  owedDeletionsQuery,
  pendingCreationsQuery,
  pruneEndedDeployTokensQuery,
  returnedGrantProblem,
} from '../../src/dos/DeployTokenDO';
import { getDeployTokenStub } from '../../src/dos/stubs';
import { InfisicalClient } from '../../src/infisical/client';
import { signManagerAssertion } from '../../src/infisical/sign-manager-assertion';
import { loadPolicies, type PolicyIndex } from '../../src/policy/load';
import { CloudflareDeployGrantSchema, type CloudflareDeployGrant } from '../../src/policy/schema';
import { config, env, fixtureIdentityDigest } from './test-env';
import {
  ACCOUNT_ID,
  CALLER,
  CONTAINERS_GROUP,
  D1_GROUP,
  DEPLOY_WORKFLOW,
  GROUP_NAMES,
  MORE_ZONES,
  MINTING_CREDENTIAL,
  PER_WORKER_GROUP,
  PER_WORKER_NAME,
  QUEUES_GROUP,
  ROUTES_GROUP,
  SCRIPTED_WORKFLOW,
  SCRIPTS_GROUP,
  SCRIPT_TAG,
  OTHER_SCRIPT_TAG,
  TEST_PINS,
  ZONE_ID,
  advanceClock,
  alarmNow,
  authority,
  bouncerGrant,
  cloudflareIso,
  credentialHold,
  currentAlarm,
  deployPolicy,
  deployTokenEvents,
  github,
  grantIndex,
  identityNarrowedIndex,
  installFakes,
  issued,
  mint,
  revoke,
  routeEvidenceCursor,
  scriptedClaims,
  sqlInObject,
  sweepRetries,
  sweepState,
  tokenEvents,
  windowCheckOf,
} from './helpers/deploy-token';

describe('reaper', () => {
  it('deletes a token past its expiry and audits it as reaped', async () => {
    const cloudflare = installFakes(github);
    const token = issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.deletes().map(call => call.path)).toEqual([
      `/accounts/${ACCOUNT_ID}/tokens/${token.tokenId}`,
    ]);
    const reaped = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.reaped'
    );
    expect(reaped.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        source: 'ledger',
        tokenId: token.tokenId,
        workload: 'ci-deploy-bouncer',
        result: 'deleted',
        runId: '9001',
      }),
    ]);
    // The reaped token no longer counts against maxActive.
    issued((await mint()).result);
    issued((await mint()).result);
  });

  it('deletes an outstanding token on the next alarm when its grant is narrowed', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    DeployTokenDO.policyIndexOverride = grantIndex({
      ...bouncerGrant(),
      permissionSet: 'narrowed-set',
    });
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
  });

  it('deletes an outstanding token when privileges narrow under the same permission-set name', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    // The unchanged grant revokes nothing.
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    // A row minted before the SQLite column reads its fingerprint from the legacy KV sidecar.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ slot: number; grant_fingerprint: string | null }>(
          `SELECT slot, grant_fingerprint FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET grant_fingerprint = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_grant_fingerprint:${row.slot}`, row.grant_fingerprint);
    });
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    // Same permission-set name, narrower compiled coverage: no zones left.
    DeployTokenDO.policyIndexOverride = grantIndex({ ...bouncerGrant(), zones: [] });
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
  });

  it('deletes an outstanding token on the next alarm when policy identity is narrowed', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    DeployTokenDO.policyIndexOverride = identityNarrowedIndex();
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
  });

  it('hashes a shared grant fingerprint once per sweep, not once per active token', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grant: CloudflareDeployGrant = {
      ...bouncerGrant(),
      maxActive: 4,
      maxPerHour: 16,
    };
    const stub = getDeployTokenStub(env, config);
    DeployTokenDO.policyIndexOverride = grantIndex(grant);
    let fingerprintSources: unknown[] = [];
    try {
      for (let index = 0; index < 4; index += 1) {
        const minted = await stub.mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant,
          requestedAt: Date.now(),
        });
        if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      }
      const stringify = vi.spyOn(JSON, 'stringify');
      try {
        await runDurableObjectAlarm(stub);
        fingerprintSources = stringify.mock.calls.filter(
          ([value]) =>
            Array.isArray(value) &&
            value.length === 4 &&
            value[1] === ACCOUNT_ID &&
            Array.isArray(value[3])
        );
      } finally {
        stringify.mockRestore();
      }
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    // The four active rows share one grant and one selection: one fingerprint source.
    expect(fingerprintSources).toHaveLength(1);
    expect(cloudflare.tokens.size).toBe(4);
  });

  it('revokes a token whose legacy identity-digest sidecar is unusable instead of grandfathering it', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ slot: number }>(`SELECT slot FROM deploy_token WHERE token_id = '${token.tokenId}'`)
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_identity_digest:${row.slot}`, '');
    });
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    const row = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ policy_identity_digest: string | null }>(
          `SELECT policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one()
    );
    expect(row.policy_identity_digest).not.toBeNull();
  });

  it('reads the legacy KV identity digest when the SQLite column is null', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ slot: number; policy_identity_digest: string | null }>(
          `SELECT slot, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_identity_digest:${row.slot}`, row.policy_identity_digest);
    });
    DeployTokenDO.policyIndexOverride = identityNarrowedIndex();
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
  });

  it('grandfathers a token fingerprinted in the pre-fix resource-key order', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const multiZone: CloudflareDeployGrant = {
      ...bouncerGrant(),
      zones: [ZONE_ID, MORE_ZONES[0]],
    };
    DeployTokenDO.policyIndexOverride = grantIndex(multiZone);
    try {
      const minted = await getDeployTokenStub(env, config).mint({
        environment: 'development',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          CALLER.workload
        ),
        caller: CALLER,
        grant: multiZone,
        requestedAt: Date.now(),
      });
      if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      const legacyFingerprint = await sha256Base64Url(
        deployGrantFingerprintSource(multiZone, ACCOUNT_ID, TEST_PINS, undefined, undefined, {
          legacyResourceKeyOrder: true,
        })
      );
      const canonicalFingerprint = await sha256Base64Url(
        deployGrantFingerprintSource(multiZone, ACCOUNT_ID, TEST_PINS, undefined)
      );
      expect(legacyFingerprint).not.toBe(canonicalFingerprint);
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
        const row = state.storage.sql
          .exec<{ slot: number; grant_fingerprint: string | null }>(
            `SELECT slot, grant_fingerprint FROM deploy_token WHERE token_id = '${minted.tokenId}'`
          )
          .one();
        // Mint stores only the canonical hash in SQLite and writes no legacy KV sidecar.
        expect(row.grant_fingerprint).toBe(canonicalFingerprint);
        expect(state.storage.kv.get(`slot_grant_fingerprint:${row.slot}`)).toBeUndefined();
        // A row minted before the resource-key sort fix holds the legacy-order hash in SQLite;
        // a stale sidecar must not overwrite that canonical column with the current hash.
        state.storage.sql.exec(
          `UPDATE deploy_token SET grant_fingerprint = '${legacyFingerprint}' WHERE token_id = '${minted.tokenId}'`
        );
        state.storage.kv.put(`slot_grant_fingerprint:${row.slot}`, canonicalFingerprint);
      });
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
      expect(cloudflare.tokens.has(minted.tokenId)).toBe(true);
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
        const row = state.storage.sql
          .exec<{ slot: number; grant_fingerprint: string | null }>(
            `SELECT slot, grant_fingerprint FROM deploy_token WHERE token_id = '${minted.tokenId}'`
          )
          .one();
        expect(row.grant_fingerprint).toBe(legacyFingerprint);
        expect(state.storage.kv.get(`slot_grant_fingerprint:${row.slot}`)).toBeUndefined();
      });
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('grandfathers a scoped script token when its unused account-wide Workers Scripts Write group is dropped', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint(scriptedClaims(), '{"script":"bouncer"}')).result);
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    const scripted = authority.policies.get('development', 'ci-deploy-scripted');
    if (scripted === null) throw new Error('no scripted policy');
    const grant = scripted.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const dropped: CloudflareDeployGrant = {
      ...grant,
      permissionGroups: grant.permissionGroups.filter(group => group.id !== SCRIPTS_GROUP),
    };
    const indexFor = (replacement: CloudflareDeployGrant): PolicyIndex => ({
      ...authority.policies,
      get: (environment, workload) =>
        workload === 'ci-deploy-scripted' && environment === 'development'
          ? { ...scripted, dynamic: [replacement] }
          : authority.policies.get(environment, workload),
    });
    DeployTokenDO.policyIndexOverride = indexFor(dropped);
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
      // The account-wide group was never on the scoped token's Cloudflare policies, so dropping
      // the unused declaration grandfathers its stored fingerprint across rollout.
      expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
      expect(
        (await tokenEvents()).filter(event => event.type === 'ai.kilo.sts.deploy_token.revoked')
      ).toEqual([]);
      // A real narrowing alongside it still withdraws the token on the next alarm.
      const narrowed: CloudflareDeployGrant = {
        ...dropped,
        permissionGroups: dropped.permissionGroups.filter(group => group.id !== CONTAINERS_GROUP),
      };
      DeployTokenDO.policyIndexOverride = indexFor(narrowed);
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
      expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
      const revoked = (await tokenEvents()).filter(
        event => event.type === 'ai.kilo.sts.deploy_token.revoked'
      );
      expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('grandfathers a token with no stored identity digest when policy identity narrows', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    // Simulate a row minted before identity digests were stored: no SQLite column and no
    // legacy KV sidecar written by the old version.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ slot: number }>(`SELECT slot FROM deploy_token WHERE token_id = '${token.tokenId}'`)
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.delete(`slot_identity_digest:${row.slot}`);
    });
    DeployTokenDO.policyIndexOverride = identityNarrowedIndex();
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked).toEqual([]);
  });

  it('schedules a periodic revocation-check alarm while active tokens exist and not after', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = issued((await mint()).result);
    await alarmNow();
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
    const whileActive = await currentAlarm();
    expect(whileActive).not.toBeNull();
    expect(whileActive as number).toBeLessThanOrEqual(Date.now() + DEPLOY_TOKEN_REVOKE_CHECK_MS);
    DeployTokenDO.policyIndexOverride = identityNarrowedIndex();
    try {
      await alarmNow();
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
    // The revocation wrote an audit event, whose relay legitimately re-arms the alarm at
    // RELAY_DELAY_MS; run one more alarm to relay it, then no periodic revocation check
    // remains scheduled within DEPLOY_TOKEN_REVOKE_CHECK_MS.
    await alarmNow();
    const afterGone = await currentAlarm();
    expect(afterGone === null || afterGone > Date.now() + DEPLOY_TOKEN_REVOKE_CHECK_MS).toBe(true);
  });

  it('serializes one byte-stable coverage tail shared by token and policy fingerprints', () => {
    const tag = 'a'.repeat(32);
    const grant: CloudflareDeployGrant = {
      ...bouncerGrant(),
      scriptTags: { web: tag },
      allowAllScripts: true,
      intendedRoutesByScript: { web: ['example.com/*'] },
      permissionGroupsByScript: { web: [D1_GROUP] },
      zonesByScript: { web: [ZONE_ID] },
    };
    const coverage = normalizeDeployGrantCoverage(grant);
    const tail = deployGrantCoverageTail(coverage);
    expect(tail).toBe(
      `:tags:[["web","${tag}"]]:allScripts:routesByScript:[["web",["example.com/*"]]]:groupsByScript:[["web",["${D1_GROUP}"]]]:zonesByScript:[["web",["${ZONE_ID}"]]]`
    );
    expect(deployGrantCoverageSource(grant)).toBe(
      `${JSON.stringify(coverage.permissionGroups)}:${JSON.stringify(coverage.zones)}:${JSON.stringify(coverage.intendedScripts)}:${JSON.stringify(coverage.intendedRoutes)}${tail}`
    );
  });

  it('derives policy snapshot keys from the shared coverage serializer and keeps them byte-stable', () => {
    const tag = 'a'.repeat(32);
    const base: CloudflareDeployGrant = {
      grant: 'cloudflare-deploy',
      permissionSet: 'x-deploy',
      permissionGroups: [
        { id: ROUTES_GROUP, scope: 'zone', name: 'Routes Write' },
        { id: D1_GROUP, scope: 'account', name: 'D1 Write' },
      ],
      zones: [MORE_ZONES[0], ZONE_ID],
      intendedScripts: ['web', 'o11y'],
      intendedRoutes: ['example.org/*', 'example.com/*'],
      ttlSeconds: 3600,
      maxActive: 1,
      maxPerHour: 2,
    };
    const expectedBase = `cloudflare-deploy:x-deploy:3600:1:2:[["${D1_GROUP}","account","D1 Write"],["${ROUTES_GROUP}","zone","Routes Write"]]:${MORE_ZONES[0]}+${ZONE_ID}:["o11y","web"]:["example.com/*","example.org/*"]`;
    const full: CloudflareDeployGrant = {
      ...base,
      maxPerRun: 7,
      scriptTags: { web: tag },
      allowAllScripts: true,
      intendedRoutesByScript: { web: ['example.com/*'] },
      permissionGroupsByScript: { web: [D1_GROUP] },
      zonesByScript: { web: [ZONE_ID] },
    };
    const expectedTail = `:tags:[["web","${tag}"]]:allScripts:routesByScript:[["web",["example.com/*"]]]:groupsByScript:[["web",["${D1_GROUP}"]]]:zonesByScript:[["web",["${ZONE_ID}"]]]`;
    expect(deployGrantSnapshotKey(base)).toBe(expectedBase);
    expect(deployGrantSnapshotKey(full)).toBe(`${expectedBase}:run7${expectedTail}`);

    const source = deployGrantCoverageSource(base);
    const snapshotKey = deployGrantSnapshotKey(base);
    const privilegeVariants: CloudflareDeployGrant[] = [
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, id: 'f'.repeat(32) } : group
        ),
      },
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, scope: group.scope === 'account' ? 'zone' : 'account' } : group
        ),
      },
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, name: `${group.name} (narrowed)` } : group
        ),
      },
      { ...base, zones: [ZONE_ID] },
      { ...base, intendedScripts: [...base.intendedScripts, 'extra-worker'] },
      { ...base, intendedRoutes: [...base.intendedRoutes, 'example.net/*'] },
      { ...base, scriptTags: { web: tag } },
      { ...base, allowAllScripts: true },
      { ...base, intendedRoutesByScript: { web: ['example.com/*'] } },
      { ...base, permissionGroupsByScript: { web: [D1_GROUP] } },
      { ...base, zonesByScript: { web: [ZONE_ID] } },
    ];
    for (const variant of privilegeVariants) {
      expect(deployGrantCoverageSource(variant)).not.toBe(source);
      expect(deployGrantSnapshotKey(variant)).not.toBe(snapshotKey);
    }
    // Limits, lifetime and the permission-set name carry no privilege a minted token holds, so
    // they leave the coverage fingerprint fixed while moving the policy snapshot key.
    const fullKey = deployGrantSnapshotKey(full);
    const nonPrivilegeVariants: CloudflareDeployGrant[] = [
      { ...full, permissionSet: 'renamed-set' },
      { ...full, ttlSeconds: full.ttlSeconds + 60 },
      { ...full, maxActive: full.maxActive + 1 },
      { ...full, maxPerHour: full.maxPerHour + 1 },
      { ...full, maxPerRun: 8 },
    ];
    for (const variant of nonPrivilegeVariants) {
      expect(deployGrantCoverageSource(variant)).toBe(deployGrantCoverageSource(full));
      expect(deployGrantSnapshotKey(variant)).not.toBe(fullKey);
    }
    // Declaration order of lists and maps changes neither canonical key.
    const reordered: CloudflareDeployGrant = {
      ...base,
      permissionGroups: [...base.permissionGroups].reverse(),
      zones: [...base.zones].reverse(),
      intendedScripts: [...base.intendedScripts].reverse(),
      intendedRoutes: [...base.intendedRoutes].reverse(),
    };
    expect(deployGrantCoverageSource(reordered)).toBe(source);
    expect(deployGrantSnapshotKey(reordered)).toBe(snapshotKey);
    const mapped: CloudflareDeployGrant = {
      ...base,
      scriptTags: { web: tag, o11y: OTHER_SCRIPT_TAG },
      intendedRoutesByScript: { web: ['example.com/*'], o11y: ['example.org/*'] },
      permissionGroupsByScript: { web: [D1_GROUP], o11y: [ROUTES_GROUP] },
      zonesByScript: { web: [ZONE_ID], o11y: [MORE_ZONES[0]] },
    };
    const mappedReordered: CloudflareDeployGrant = {
      ...mapped,
      scriptTags: { o11y: OTHER_SCRIPT_TAG, web: tag },
      intendedRoutesByScript: { o11y: ['example.org/*'], web: ['example.com/*'] },
      permissionGroupsByScript: { o11y: [ROUTES_GROUP], web: [D1_GROUP] },
      zonesByScript: { o11y: [MORE_ZONES[0]], web: [ZONE_ID] },
    };
    expect(deployGrantCoverageSource(mappedReordered)).toBe(deployGrantCoverageSource(mapped));
    expect(deployGrantSnapshotKey(mappedReordered)).toBe(deployGrantSnapshotKey(mapped));
  });

  it('classifies every deploy-grant schema field and moves the hashes by its declared role', () => {
    const tag = 'a'.repeat(32);
    const base: CloudflareDeployGrant = {
      grant: 'cloudflare-deploy',
      permissionSet: 'x-deploy',
      permissionGroups: [
        { id: ROUTES_GROUP, scope: 'zone', name: 'Routes Write' },
        { id: D1_GROUP, scope: 'account', name: 'D1 Write' },
      ],
      zones: [MORE_ZONES[0], ZONE_ID],
      intendedScripts: ['web', 'o11y'],
      intendedRoutes: ['example.org/*', 'example.com/*'],
      scriptTags: { web: tag, o11y: OTHER_SCRIPT_TAG },
      intendedRoutesByScript: { web: ['example.com/*'], o11y: ['example.org/*'] },
      permissionGroupsByScript: { web: [D1_GROUP], o11y: [ROUTES_GROUP] },
      zonesByScript: { web: [ZONE_ID], o11y: [MORE_ZONES[0]] },
      ttlSeconds: 3600,
      maxActive: 1,
      maxPerHour: 2,
      maxPerRun: 7,
    };
    const mutators: Record<
      Exclude<keyof CloudflareDeployGrant, 'grant'>,
      (grant: CloudflareDeployGrant) => CloudflareDeployGrant
    > = {
      permissionSet: grant => ({ ...grant, permissionSet: 'renamed-set' }),
      permissionGroups: grant => ({
        ...grant,
        permissionGroups: grant.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, id: 'f'.repeat(32) } : group
        ),
      }),
      zones: grant => ({ ...grant, zones: [ZONE_ID] }),
      intendedScripts: grant => ({
        ...grant,
        intendedScripts: [...grant.intendedScripts, 'extra'],
      }),
      intendedRoutes: grant => ({
        ...grant,
        intendedRoutes: [...grant.intendedRoutes, 'example.net/*'],
      }),
      scriptTags: grant => ({
        ...grant,
        scriptTags: { ...(grant.scriptTags ?? {}), web: 'b'.repeat(32) },
      }),
      allowAllScripts: grant => ({ ...grant, allowAllScripts: true }),
      intendedRoutesByScript: grant => ({
        ...grant,
        intendedRoutesByScript: {
          ...(grant.intendedRoutesByScript ?? {}),
          web: ['example.net/*'],
        },
      }),
      permissionGroupsByScript: grant => ({
        ...grant,
        permissionGroupsByScript: {
          ...(grant.permissionGroupsByScript ?? {}),
          web: [ROUTES_GROUP],
        },
      }),
      zonesByScript: grant => ({
        ...grant,
        zonesByScript: { ...(grant.zonesByScript ?? {}), web: [MORE_ZONES[0]] },
      }),
      ttlSeconds: grant => ({ ...grant, ttlSeconds: grant.ttlSeconds + 60 }),
      maxActive: grant => ({ ...grant, maxActive: grant.maxActive + 1 }),
      maxPerHour: grant => ({ ...grant, maxPerHour: grant.maxPerHour + 1 }),
      maxPerRun: grant => ({ ...grant, maxPerRun: 8 }),
    };

    const schemaKeys = Object.keys(CloudflareDeployGrantSchema.shape).sort();
    const roleKeys = Object.keys(DEPLOY_GRANT_FIELD_ROLE).sort();
    expect(roleKeys).toEqual(schemaKeys);

    const source = deployGrantCoverageSource(base);
    const snapshotKey = deployGrantSnapshotKey(base);
    for (const [field, role] of Object.entries(DEPLOY_GRANT_FIELD_ROLE)) {
      if (field === 'grant') continue;
      const mutate = mutators[field as Exclude<keyof CloudflareDeployGrant, 'grant'>];
      if (mutate === undefined) throw new Error(`missing variant for ${field}`);
      const variant = mutate(base);
      if (role === 'coverage') {
        expect(deployGrantCoverageSource(variant)).not.toBe(source);
      } else {
        expect(deployGrantCoverageSource(variant)).toBe(source);
      }
      expect(deployGrantSnapshotKey(variant)).not.toBe(snapshotKey);
    }
  });

  it('encodes permission groups as JSON tuples so an embedding name cannot alias two groups', () => {
    const base = bouncerGrant();
    const one: CloudflareDeployGrant = {
      ...base,
      permissionGroups: [{ id: D1_GROUP, scope: 'account', name: `x+${ROUTES_GROUP}:zone:y` }],
    };
    const two: CloudflareDeployGrant = {
      ...base,
      permissionGroups: [
        { id: D1_GROUP, scope: 'account', name: 'x' },
        { id: ROUTES_GROUP, scope: 'zone', name: 'y' },
      ],
    };
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(two));
    expect(deployGrantSnapshotKey(one)).not.toBe(deployGrantSnapshotKey(two));
  });

  it('fingerprints compiled coverage by privilege fields only, stably under reordering', () => {
    const base = bouncerGrant();
    const source = deployGrantCoverageSource(base);
    const firstGroup = base.permissionGroups[0];
    if (firstGroup === undefined) throw new Error('no permission group');
    const variants: CloudflareDeployGrant[] = [
      // Each privilege-carrying field moves the fingerprint on its own.
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, id: 'f'.repeat(32) } : group
        ),
      },
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, scope: group.scope === 'account' ? 'zone' : 'account' } : group
        ),
      },
      {
        ...base,
        permissionGroups: base.permissionGroups.map((group, index) =>
          index === 0 ? { ...group, name: `${group.name} (narrowed)` } : group
        ),
      },
      { ...base, zones: base.zones.length === 0 ? ['0'.repeat(32)] : base.zones.slice(1) },
      {
        ...base,
        intendedScripts: [...base.intendedScripts, 'extra-worker'],
      },
      { ...base, intendedRoutes: [...base.intendedRoutes, 'example.com/*'] },
      {
        ...base,
        scriptTags: { ...(base.scriptTags ?? {}), web: 'a'.repeat(32) },
      },
      {
        ...base,
        intendedRoutesByScript: {
          ...(base.intendedRoutesByScript ?? {}),
          web: ['example.com/*'],
        },
      },
      { ...base, allowAllScripts: true },
    ];
    for (const variant of variants) {
      expect(deployGrantCoverageSource(variant)).not.toBe(source);
    }
    // Limits, lifetime and the permission-set name carry no privilege a minted token holds,
    // so none of them moves the coverage fingerprint (the policy hash still moves; see
    // policy.test.ts).
    expect(
      deployGrantCoverageSource({
        ...base,
        permissionSet: 'renamed-set',
        ttlSeconds: base.ttlSeconds + 60,
        maxActive: base.maxActive + 1,
        maxPerHour: base.maxPerHour + 1,
      })
    ).toBe(source);
    // Declaration order is not coverage: reversed lists fingerprint identically.
    expect(
      deployGrantCoverageSource({
        ...base,
        permissionGroups: [...base.permissionGroups].reverse(),
        zones: [...base.zones].reverse(),
        intendedScripts: [...base.intendedScripts].reverse(),
        intendedRoutes: [...base.intendedRoutes].reverse(),
      })
    ).toBe(source);
  });

  it('omits a base group a script does not list in permissionGroupsByScript, and keeps base otherwise', () => {
    const grant: CloudflareDeployGrant = {
      ...bouncerGrant(),
      permissionGroups: [
        { id: QUEUES_GROUP, scope: 'account', name: 'Queues Write' },
        { id: D1_GROUP, scope: 'account', name: 'D1 Write' },
      ],
      zones: [],
      permissionGroupsByScript: { bouncer: [D1_GROUP] },
    };
    const idsOf = (policies: CloudflareTokenPolicy[]) =>
      policies.flatMap(policy => policy.permission_groups.map(group => group.id));
    // The named script lists no Queues Write: its token omits the group entirely.
    expect(
      idsOf(deployTokenPolicies(ACCOUNT_ID, grant, { pins: TEST_PINS, script: 'bouncer' }))
    ).toEqual([D1_GROUP]);
    // An unlisted script, and a mint naming no script, keep the base set unchanged.
    expect(
      idsOf(deployTokenPolicies(ACCOUNT_ID, grant, { pins: TEST_PINS, script: 'bouncer-watch' }))
    ).toEqual(expect.arrayContaining([QUEUES_GROUP, D1_GROUP]));
    expect(idsOf(deployTokenPolicies(ACCOUNT_ID, grant, { pins: TEST_PINS }))).toEqual(
      expect.arrayContaining([QUEUES_GROUP, D1_GROUP])
    );
  });

  it('fingerprints permissionGroupsByScript into the grant coverage and fingerprint', () => {
    const base = bouncerGrant();
    const one: CloudflareDeployGrant = {
      ...base,
      permissionGroupsByScript: { bouncer: [D1_GROUP] },
    };
    const two: CloudflareDeployGrant = {
      ...base,
      permissionGroupsByScript: { bouncer: [CONTAINERS_GROUP] },
    };
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(base));
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(two));
    expect(deployGrantFingerprintSource(one, ACCOUNT_ID, TEST_PINS, undefined)).not.toBe(
      deployGrantFingerprintSource(two, ACCOUNT_ID, TEST_PINS, undefined)
    );
    // A scoped fingerprint carries the minted script's narrowed policies.
    expect(
      deployGrantFingerprintSource(one, ACCOUNT_ID, TEST_PINS, [SCRIPT_TAG], 'bouncer')
    ).not.toBe(deployGrantFingerprintSource(one, ACCOUNT_ID, TEST_PINS, [SCRIPT_TAG]));
  });

  it('canonicalizes multi-zone resource keys by full key for order-independent fingerprints', () => {
    const base = bouncerGrant();
    const reversed: CloudflareDeployGrant = {
      ...base,
      zones: [MORE_ZONES[0], ZONE_ID],
    };
    const forward: CloudflareDeployGrant = { ...base, zones: [ZONE_ID, MORE_ZONES[0]] };
    expect(deployGrantFingerprintSource(reversed, ACCOUNT_ID, TEST_PINS, undefined)).toBe(
      deployGrantFingerprintSource(forward, ACCOUNT_ID, TEST_PINS, undefined)
    );
  });

  it('mints a named script without the base groups permissionGroupsByScript omits for it', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const narrowed: CloudflareDeployGrant = {
      ...grant,
      permissionGroups: [
        ...grant.permissionGroups,
        { id: D1_GROUP, scope: 'account', name: 'D1 Write' },
      ],
      permissionGroupsByScript: { bouncer: [D1_GROUP] },
    };
    const scripted = authority.policies.get('development', 'ci-deploy-scripted');
    if (scripted === null) throw new Error('no scripted policy');
    DeployTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (environment, workload) =>
        workload === 'ci-deploy-scripted' && environment === 'development'
          ? { ...scripted, dynamic: [narrowed] }
          : authority.policies.get(environment, workload),
    };
    try {
      const minted = await getDeployTokenStub(env, config).mint({
        environment: 'development',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          'ci-deploy-scripted'
        ),
        caller: {
          workload: 'ci-deploy-scripted',
          identity: 'github',
          channel: 'http',
          run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
        },
        grant: narrowed,
        script: 'bouncer',
        requestedAt: Date.now(),
      });
      if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      const [create] = cloudflare.creates();
      const body = create.body as { policies: CloudflareTokenPolicy[] };
      const sentIds = body.policies.flatMap(policy =>
        policy.permission_groups.map(group => group.id)
      );
      // Only D1 survives the narrowing: Containers, Workers Routes and the account-wide
      // Workers Scripts Write group are all absent; the per-Worker editor still applies.
      expect(sentIds).toEqual(expect.arrayContaining([D1_GROUP, PER_WORKER_GROUP]));
      expect(sentIds).not.toContain(CONTAINERS_GROUP);
      expect(sentIds).not.toContain(ROUTES_GROUP);
      expect(sentIds).not.toContain(SCRIPTS_GROUP);
      // The unchanged narrowed grant revokes nothing on the next alarm: the stored
      // fingerprint recomputes with the row's script and matches.
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
      expect(cloudflare.tokens.has(minted.tokenId)).toBe(true);
      const deleteCauses = await runInDurableObject(
        getDeployTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ delete_cause: string | null }>('SELECT delete_cause FROM deploy_token')
            .toArray()
            .map(row => row.delete_cause)
      );
      expect(deleteCauses).toEqual([null]);
      const storedZones = await runInDurableObject(
        getDeployTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ zones: string }>(
              `SELECT zones FROM deploy_token WHERE token_id = '${minted.tokenId}'`
            )
            .one().zones
      );
      expect(JSON.parse(storedZones)).toEqual([]);
      const [mintedEvent] = await deployTokenEvents('minted');
      expect(mintedEvent?.data.attributes.zones).toEqual([]);
      // Changing that script's narrowed group list moves the fingerprint: the next alarm
      // marks the token grant_withdrawn and deletes it.
      const changed: CloudflareDeployGrant = {
        ...narrowed,
        permissionGroupsByScript: { bouncer: [CONTAINERS_GROUP] },
      };
      DeployTokenDO.policyIndexOverride = {
        ...authority.policies,
        get: (environment, workload) =>
          workload === 'ci-deploy-scripted' && environment === 'development'
            ? { ...scripted, dynamic: [changed] }
            : authority.policies.get(environment, workload),
      };
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
      expect(cloudflare.tokens.has(minted.tokenId)).toBe(false);
      const revoked = (await tokenEvents()).filter(
        event => event.type === 'ai.kilo.sts.deploy_token.revoked'
      );
      expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('narrows zone resources, stored row, audit and fingerprint with zonesByScript', async () => {
    const cloudflare = installFakes(github);
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const secondZone = MORE_ZONES[0];
    const base: CloudflareDeployGrant = { ...grant, zones: [ZONE_ID, secondZone] };
    const one: CloudflareDeployGrant = {
      ...base,
      zonesByScript: { bouncer: [ZONE_ID], 'bouncer-watch': [secondZone] },
    };
    const two: CloudflareDeployGrant = {
      ...base,
      zonesByScript: { bouncer: [secondZone], 'bouncer-watch': [ZONE_ID] },
    };
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(base));
    expect(deployGrantCoverageSource(one)).not.toBe(deployGrantCoverageSource(two));
    expect(
      deployGrantFingerprintSource(one, ACCOUNT_ID, TEST_PINS, [SCRIPT_TAG], 'bouncer')
    ).not.toBe(deployGrantFingerprintSource(two, ACCOUNT_ID, TEST_PINS, [SCRIPT_TAG], 'bouncer'));
    expect(
      deployTokenPolicies(ACCOUNT_ID, one, {
        scriptTags: [SCRIPT_TAG],
        pins: TEST_PINS,
        script: 'bouncer',
      })
    ).toContainEqual({
      effect: 'allow',
      permission_groups: [{ id: ROUTES_GROUP }],
      resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
    });

    const scripted = authority.policies.get('development', 'ci-deploy-scripted');
    if (scripted === null) throw new Error('no scripted policy');
    DeployTokenDO.policyIndexOverride = {
      ...authority.policies,
      get: (environment, workload) =>
        workload === 'ci-deploy-scripted' && environment === 'development'
          ? { ...scripted, dynamic: [one] }
          : authority.policies.get(environment, workload),
    };
    try {
      const minted = await getDeployTokenStub(env, config).mint({
        environment: 'development',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          'ci-deploy-scripted'
        ),
        caller: {
          workload: 'ci-deploy-scripted',
          identity: 'github',
          channel: 'http',
          run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
        },
        grant: one,
        script: 'bouncer',
        requestedAt: Date.now(),
      });
      if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      const [create] = cloudflare.creates();
      const body = create.body as { policies: CloudflareTokenPolicy[] };
      const zonePolicy = body.policies.find(policy =>
        policy.permission_groups.some(group => group.id === ROUTES_GROUP)
      );
      expect(zonePolicy?.resources).toEqual({
        [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*',
      });
      const storedZones = await runInDurableObject(
        getDeployTokenStub(env, config),
        (_instance, state) =>
          state.storage.sql
            .exec<{ zones: string }>(
              `SELECT zones FROM deploy_token WHERE token_id = '${minted.tokenId}'`
            )
            .one().zones
      );
      expect(JSON.parse(storedZones)).toEqual([ZONE_ID]);
      const [mintedEvent] = await deployTokenEvents('minted');
      expect(mintedEvent?.data.attributes.zones).toEqual([ZONE_ID]);
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('deletes a scoped token when the per-worker pin narrows, and not before', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const minted = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-scripted'
      ),
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      script: 'bouncer',
      requestedAt: Date.now(),
    });
    if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
    // Unchanged pins: the recomputed fingerprint matches and nothing is owed.
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(minted.tokenId)).toBe(true);
    DeployTokenDO.cloudflareDeployPins = {
      ...TEST_PINS,
      perWorkerScriptsGroup: { id: 'f'.repeat(32), name: PER_WORKER_NAME },
    };
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
    }
    expect(cloudflare.tokens.has(minted.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toContain('grant_withdrawn');
  });

  it('withdraws a live token on the next alarm when its tag is then reserved for another workload', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grant = authority.policies.get('development', 'ci-deploy-scripted')?.dynamic[0];
    if (grant?.grant !== 'cloudflare-deploy') throw new Error('no scripted grant');
    const minted = await getDeployTokenStub(env, config).mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        'ci-deploy-scripted'
      ),
      caller: {
        workload: 'ci-deploy-scripted',
        identity: 'github',
        channel: 'http',
        run: { jobWorkflowRef: SCRIPTED_WORKFLOW, runId: '1' },
      },
      grant,
      script: 'bouncer',
      requestedAt: Date.now(),
    });
    if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
    // Unchanged pins: nothing is owed.
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.has(minted.tokenId)).toBe(true);
    // Pin change only: the grant and its mint fingerprint are untouched, but the tag this
    // token was scoped to is now reserved for sts's dedicated workload. The reaper must
    // withdraw the live token instead of leaving it to run to expiry.
    DeployTokenDO.cloudflareDeployPins = {
      ...TEST_PINS,
      reservedScriptTags: {
        [SCRIPT_TAG]: { script: 'sts', ownerWorkload: 'ci-deploy-sts' },
      },
    };
    try {
      await runDurableObjectAlarm(getDeployTokenStub(env, config));
    } finally {
      DeployTokenDO.cloudflareDeployPins = TEST_PINS;
    }
    expect(cloudflare.tokens.has(minted.tokenId)).toBe(false);
    const revoked = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.revoked'
    );
    expect(revoked.map(event => event.data.attributes.cause)).toEqual(['grant_withdrawn']);
  });

  it('keeps retrying an expired token Cloudflare will not delete, at most a bounded number per alarm', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    cloudflare.setDeleteStatus(500);
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.deletes().length).toBeLessThanOrEqual(DEPLOY_TOKEN_DELETES_PER_ALARM);
    expect(cloudflare.deletes()).toHaveLength(2);
    // Expired, but still owed: an expired Cloudflare token counts against the account cap.
    cloudflare.setDeleteStatus(200);
    await sqlInObject('UPDATE deploy_token SET delete_retry_at = 0');
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.tokens.size).toBe(0);
    const reaped = (await tokenEvents())
      .filter(event => event.type === 'ai.kilo.sts.deploy_token.reaped')
      .map(event => event.data.attributes.result);
    expect(reaped).toEqual(['delete_failed', 'delete_failed', 'deleted', 'deleted']);
  });

  it('sweeps expired tokens of this environment that STS holds no row for, and nothing else', async () => {
    const cloudflare = installFakes(github);
    const live = issued((await mint()).result);
    const past = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const future = new Date(Date.now() + 600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    cloudflare.tokens.set('1'.repeat(32), {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: past,
    });
    cloudflare.tokens.set('2'.repeat(32), {
      name: 'sts-production-ci-deploy-bouncer-1-9',
      expiresOn: past,
    });
    cloudflare.tokens.set('3'.repeat(32), {
      name: 'sts-development-ci-deploy-bouncer-2-9',
      expiresOn: future,
    });
    cloudflare.tokens.set('4'.repeat(32), { name: 'someone-elses-token', expiresOn: past });
    // A token of this environment's prefix without an expiry is never one STS handed over.
    cloudflare.tokens.set('5'.repeat(32), {
      name: 'sts-development-ci-deploy-bouncer-3-9',
      expiresOn: '',
    });
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    expect(cloudflare.deletes().map(call => call.path.split('/').pop())).toEqual([
      '1'.repeat(32),
      '5'.repeat(32),
    ]);
    expect([...cloudflare.tokens.keys()].sort()).toEqual(
      [live.tokenId, '2'.repeat(32), '3'.repeat(32), '4'.repeat(32)].sort()
    );
    const swept = (await tokenEvents()).filter(
      event => event.type === 'ai.kilo.sts.deploy_token.reaped'
    );
    expect(swept.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        source: 'sweep',
        tokenId: '1'.repeat(32),
        tokenName: 'sts-development-ci-deploy-bouncer-1-9',
        result: 'deleted',
      }),
      expect.objectContaining({ source: 'sweep', tokenId: '5'.repeat(32), result: 'deleted' }),
    ]);
    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number; page: number | null }>(
          'SELECT next_sweep_at, page FROM deploy_token_sweep'
        )
        .one()
    );
    expect(next.page).toBeNull();
    expect(next.next_sweep_at).toBeGreaterThan(Date.now() + 23 * 3600_000);
  });

  it('retries the sweep later when Cloudflare cannot list tokens', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    cloudflare.setListStatus(503);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    await runDurableObjectAlarm(getDeployTokenStub(env, config));
    const next = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
        .one()
    );
    expect(next.next_sweep_at).toBeGreaterThan(Date.now());
    expect(next.next_sweep_at).toBeLessThan(Date.now() + 5 * 60_000);
  });

  it('holds every Cloudflare call of the alarm after a refused credential, the sweep included, doubling the hold', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    cloudflare.setDeleteStatus(401);
    const readsBefore = cloudflare.manager.reads.length;
    const holdState = async () =>
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => ({
        sweep: state.storage.sql
          .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
          .one(),
        hold: state.storage.sql
          .exec<{ until: number; hold_ms: number }>(
            'SELECT until, hold_ms FROM deploy_token_credential_hold'
          )
          .toArray()
          .at(0),
      }));
    await alarmNow();
    // Both owed deletions run concurrently on the cached credential and are refused;
    // the episode sets one hold, and no new read and no sweep call follow it.
    expect(cloudflare.deletes()).toHaveLength(2);
    expect(cloudflare.manager.reads.length - readsBefore).toBe(0);
    expect(cloudflare.calls.filter(call => call.method === 'GET')).toEqual([]);
    const first = await holdState();
    expect(first.hold?.hold_ms).toBe(DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS);
    // The skipped sweep waits for the hold, not one second.
    expect(first.sweep.next_sweep_at).toBeGreaterThanOrEqual(
      Date.now() + DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS - 1000
    );
    // The relay alarm a few seconds later reads nothing and calls nothing either.
    await alarmNow();
    expect(cloudflare.deletes()).toHaveLength(2);
    expect(cloudflare.manager.reads.length - readsBefore).toBe(0);

    // After the hold, one fresh read and the deletes run again; refused again, the hold doubles.
    advanceClock(DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS + 1000);
    await alarmNow();
    expect(cloudflare.deletes()).toHaveLength(4);
    expect(cloudflare.manager.reads.length - readsBefore).toBe(1);
    expect(cloudflare.calls.filter(call => call.method === 'GET')).toEqual([]);
    const second = await holdState();
    expect(second.hold?.hold_ms).toBe(2 * DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS);
    expect(second.sweep.next_sweep_at).toBeGreaterThanOrEqual(
      Date.now() + 2 * DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS - 1000
    );

    // Cloudflare takes the credential again: the hold ends and the deletes and the sweep resume.
    cloudflare.setDeleteStatus(200);
    advanceClock(2 * DEPLOY_TOKEN_CREDENTIAL_REFUSED_HOLD_MS + 1000);
    await alarmNow();
    expect(cloudflare.tokens.size).toBe(0);
    expect((await holdState()).hold).toBeUndefined();
    expect(
      cloudflare.calls.filter(call => call.method === 'GET' && call.path.includes('/tokens?'))
    ).toHaveLength(1);
  });

  it('fails only that deletion on a 403, with no hold, and goes on with the next one', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    // A token an earlier minting token created may refuse deletion by this one alone.
    cloudflare.setDeleteStatus(403);
    const readsBefore = cloudflare.manager.reads.length;
    await alarmNow();
    expect(cloudflare.deletes()).toHaveLength(2);
    expect(cloudflare.manager.reads.length - readsBefore).toBe(0);
    expect(await credentialHold()).toBeUndefined();
    const reaped = (await deployTokenEvents('reaped')).map(event => event.data.attributes.result);
    expect(reaped).toEqual(['delete_failed', 'delete_failed']);
    expect(cloudflare.tokens.size).toBe(2);
  });

  it('runs one alarm owed deletions concurrently', async () => {
    const cloudflare = installFakes(github);
    issued((await mint()).result);
    issued((await mint()).result);
    await sqlInObject(`UPDATE deploy_token SET expires_at = ${Date.now() - 1000}`);
    const release = cloudflare.holdDeletes();
    const alarm = alarmNow();
    // Both deletes are in flight together behind the gate; a sequential alarm would
    // show only the first until the gate opens.
    await vi.waitFor(() => {
      expect(cloudflare.deletes()).toHaveLength(2);
    });
    release();
    await alarm;
    expect(cloudflare.tokens.size).toBe(0);
    const reaped = (await deployTokenEvents('reaped')).map(event => event.data.attributes.result);
    expect(reaped).toEqual(['deleted', 'deleted']);
  });

  it('coalesces row-expiry pruning onto the prune cadence', async () => {
    const interval = DEPLOY_TOKEN_PRUNE_INTERVAL_MS;
    const boundary = 1_800_000_000_000 - (1_800_000_000_000 % interval);
    expect(coalescedRowPruneAt(boundary)).toBe(boundary);
    expect(coalescedRowPruneAt(boundary + 1)).toBe(boundary + interval);
    expect(coalescedRowPruneAt(boundary + interval - 1)).toBe(boundary + interval);
    expect(coalescedRowPruneAt(boundary - 1)).toBe(boundary);
  });

  it('passes over an orphan Cloudflare refuses with 403, sweeps a deletable one on a later page, and ends the sweep', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const live = issued((await mint()).result);
    const past = cloudflareIso(Date.now() - 60_000);
    const stuck = '1'.repeat(32);
    const later = '2'.repeat(32);
    cloudflare.tokens.set(stuck, {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: past,
    });
    // The rest of the first page: tokens the sweep leaves alone.
    for (let index = 0; cloudflare.tokens.size < DEPLOY_TOKEN_SWEEP_PAGE_SIZE; index += 1) {
      cloudflare.tokens.set(index.toString(16).padStart(32, 'c'), {
        name: `someone-elses-token-${index}`,
        expiresOn: past,
      });
    }
    cloudflare.tokens.set(later, {
      name: 'sts-development-ci-deploy-bouncer-2-9',
      expiresOn: past,
    });
    // A token an earlier minting token created, which this one may not delete.
    cloudflare.deleteStatusFor.set(stuck, 403);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    await alarmNow();
    advanceClock(DEPLOY_TOKEN_DELETE_RETRY_MS + 1000);
    await alarmNow();
    expect(cloudflare.tokens.has(later)).toBe(false);
    expect(cloudflare.tokens.has(stuck)).toBe(true);
    expect(cloudflare.tokens.has(live.tokenId)).toBe(true);
    const sweep = await sweepState();
    expect(sweep.page).toBeNull();
    expect(sweep.next_sweep_at).toBeGreaterThan(Date.now() + 23 * 3600_000);
    // The stuck orphan was tried again by id after its wait, and audited once.
    expect(cloudflare.deletes().filter(call => call.path.endsWith(`/${stuck}`))).toHaveLength(2);
    const swept = (await deployTokenEvents('reaped')).map(event => [
      event.data.attributes.tokenId,
      event.data.attributes.result,
    ]);
    expect(swept).toEqual([
      [stuck, 'delete_failed'],
      [later, 'deleted'],
    ]);
  });

  it('tries a stuck orphan again by id after a wait that doubles up to a day, and audits its failure once', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    const stuck = '1'.repeat(32);
    cloudflare.tokens.set(stuck, {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: cloudflareIso(Date.now() - 60_000),
    });
    // A 5xx that never clears.
    cloudflare.deleteStatusFor.set(stuck, 503);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    await alarmNow();
    const stuckDeletes = () =>
      cloudflare.deletes().filter(call => call.path.endsWith(`/${stuck}`)).length;
    const waits: number[] = [];
    for (let failures = 1; failures <= 14; failures += 1) {
      const [retry] = await sweepRetries();
      expect(retry).toMatchObject({ token_id: stuck, attempts: failures, failure_audited: 1 });
      waits.push(retry.retry_at - Date.now());
      expect(await currentAlarm()).toBeLessThanOrEqual(retry.retry_at);
      // Not before its retry time, and the daily sweeps pass it over.
      advanceClock(retry.retry_at - Date.now() - 1000);
      await alarmNow();
      expect(stuckDeletes()).toBe(failures);
      advanceClock(1000);
      await alarmNow();
      expect(stuckDeletes()).toBe(failures + 1);
    }
    expect(waits).toEqual(
      Array.from({ length: 14 }, (_, index) =>
        Math.min(DEPLOY_TOKEN_SWEEP_INTERVAL_MS, DEPLOY_TOKEN_DELETE_RETRY_MS * 2 ** index)
      )
    );
    const stuckResults = async () =>
      (await deployTokenEvents('reaped'))
        .filter(event => event.data.attributes.tokenId === stuck)
        .map(event => event.data.attributes.result);
    expect(await stuckResults()).toEqual(['delete_failed']);

    // Cloudflare takes it at last: one more row, and it leaves the retry table.
    cloudflare.deleteStatusFor.delete(stuck);
    const [last] = await sweepRetries();
    advanceClock(last.retry_at - Date.now());
    await alarmNow();
    expect(cloudflare.tokens.has(stuck)).toBe(false);
    expect(await sweepRetries()).toEqual([]);
    expect(await stuckResults()).toEqual(['delete_failed', 'deleted']);
  });

  it('keeps an existing audited sweep retry row when the reaped audit append fails, then audits the gone outcome', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    const stuck = '1'.repeat(32);
    cloudflare.tokens.set(stuck, {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: cloudflareIso(Date.now() - 60_000),
    });
    cloudflare.deleteStatusFor.set(stuck, 503);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    await alarmNow();
    const [failed] = await sweepRetries();
    expect(failed).toMatchObject({ token_id: stuck, attempts: 1, failure_audited: 1 });
    expect(cloudflare.tokens.has(stuck)).toBe(true);

    // Cloudflare deletes it on the retry, but the reaped event's audit append fails.
    cloudflare.deleteStatusFor.delete(stuck);
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER audit_append_fails BEFORE INSERT ON audit_event BEGIN SELECT RAISE(ABORT, 'audit store unavailable'); END`
      );
    });
    try {
      advanceClock(failed.retry_at - Date.now());
      await alarmNow();
      expect(cloudflare.tokens.has(stuck)).toBe(false);
      const [pending] = await sweepRetries();
      expect(pending).toMatchObject({ token_id: stuck, attempts: 2, failure_audited: 1 });
      expect(pending.retry_at - Date.now()).toBe(
        Math.min(DEPLOY_TOKEN_SWEEP_INTERVAL_MS, DEPLOY_TOKEN_DELETE_RETRY_MS * 2)
      );
      const audited = (await deployTokenEvents('reaped'))
        .filter(event => event.data.attributes.tokenId === stuck)
        .map(event => event.data.attributes.result);
      expect(audited).toEqual(['delete_failed']);
    } finally {
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
        state.storage.sql.exec('DROP TRIGGER audit_append_fails');
      });
    }

    // Once audit writes recover, the retry by id gets a 404 ('gone'), audits it, and clears the row.
    const [pending] = await sweepRetries();
    advanceClock(pending.retry_at - Date.now());
    await alarmNow();
    expect(await sweepRetries()).toEqual([]);
    const audited = (await deployTokenEvents('reaped'))
      .filter(event => event.data.attributes.tokenId === stuck)
      .map(event => event.data.attributes.result);
    expect(audited).toEqual(['delete_failed', 'gone']);
  });

  it('inserts a sweep retry row when a fresh orphan is deleted before its audit append fails', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    const fresh = '2'.repeat(32);
    cloudflare.tokens.set(fresh, {
      name: 'sts-development-ci-deploy-bouncer-2-9',
      expiresOn: cloudflareIso(Date.now() - 60_000),
    });
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER audit_append_fails BEFORE INSERT ON audit_event BEGIN SELECT RAISE(ABORT, 'audit store unavailable'); END`
      );
    });
    try {
      advanceClock(0);
      await alarmNow();
      expect(cloudflare.tokens.has(fresh)).toBe(false);
      const [pending] = await sweepRetries();
      expect(pending).toMatchObject({ token_id: fresh, attempts: 1, failure_audited: 0 });
      expect(pending.retry_at - Date.now()).toBe(DEPLOY_TOKEN_DELETE_RETRY_MS);
      expect(
        (await deployTokenEvents('reaped')).filter(event => event.data.attributes.tokenId === fresh)
      ).toEqual([]);
    } finally {
      await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
        state.storage.sql.exec('DROP TRIGGER audit_append_fails');
      });
    }

    // Once audit writes recover, the retry by id gets a 404 ('gone') and audits it.
    const [pending] = await sweepRetries();
    advanceClock(pending.retry_at - Date.now());
    await alarmNow();
    expect(await sweepRetries()).toEqual([]);
    const audited = (await deployTokenEvents('reaped'))
      .filter(event => event.data.attributes.tokenId === fresh)
      .map(event => event.data.attributes.result);
    expect(audited).toEqual(['gone']);
  });

  it('persists sweep deletion intent before calling Cloudflare so a crash after deletion still audits the orphan on retry', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    const fresh = '2'.repeat(32);
    const tokenName = 'sts-development-ci-deploy-bouncer-2-9';
    const expiresAt = Math.floor((Date.now() - 60_000) / 1000) * 1000;
    cloudflare.tokens.set(fresh, {
      name: tokenName,
      expiresOn: cloudflareIso(expiresAt),
    });
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    const startedAt = Date.now();
    let aborted = false;
    const fetchBefore = globalThis.fetch;
    try {
      await runInDurableObject(getDeployTokenStub(env, config), async (instance, state) => {
        await state.storage.deleteAlarm();
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await fetchBefore(input, init);
          const url = new URL(
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          );
          if (
            (init?.method ?? 'GET') === 'DELETE' &&
            url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/tokens/${fresh}`
          ) {
            // The fake Cloudflare has already deleted the token; crash before the audit commits.
            aborted = true;
            state.abort('seeded mid-sweep crash');
          }
          return response;
        });
        await instance.alarm().catch(() => undefined);
      }).catch(() => undefined);
    } finally {
      vi.stubGlobal('fetch', fetchBefore);
    }
    expect(aborted).toBe(true);
    expect(cloudflare.tokens.has(fresh)).toBe(false);

    const [retry] = await sweepRetries();
    expect(retry).toMatchObject({ token_id: fresh, attempts: 1, failure_audited: 0 });
    expect(retry.retry_at).toBe(startedAt + DEPLOY_TOKEN_DELETE_RETRY_MS);
    const stored = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ token_name: string; expires_at: number }>(
          'SELECT token_name, expires_at FROM deploy_token_sweep_retry WHERE token_id = ?',
          fresh
        )
        .one()
    );
    expect(stored).toEqual({ token_name: tokenName, expires_at: expiresAt });
    expect(
      (await deployTokenEvents('reaped')).filter(event => event.data.attributes.tokenId === fresh)
    ).toEqual([]);
    const armed = await currentAlarm();
    expect(armed).not.toBeNull();
    expect(armed).toBeLessThanOrEqual(retry.retry_at);

    advanceClock(retry.retry_at - Date.now());
    await alarmNow();
    expect(await sweepRetries()).toEqual([]);
    const reaped = (await deployTokenEvents('reaped')).filter(
      event => event.data.attributes.tokenId === fresh
    );
    expect(reaped.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        source: 'sweep',
        tokenId: fresh,
        tokenName,
        expiresAt: new Date(expiresAt).toISOString(),
        result: 'gone',
      }),
    ]);
  });

  it('batches sweep page lookups and preserves retry state across retry deletions', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const known = issued((await mint()).result);
    const past = cloudflareIso(Date.now() - 60_000);
    const pendingId = '6'.repeat(32);
    const orphanA = '7'.repeat(32);
    const orphanB = '8'.repeat(32);
    // The minted row's token is a known deploy_token; an expired list entry makes it a candidate.
    cloudflare.tokens.set(known.tokenId, {
      name: 'sts-development-ci-deploy-bouncer-known-9',
      expiresOn: past,
    });
    cloudflare.tokens.set(pendingId, {
      name: 'sts-development-ci-deploy-bouncer-pending-9',
      expiresOn: past,
    });
    cloudflare.tokens.set(orphanA, {
      name: 'sts-development-ci-deploy-bouncer-orphan-a-9',
      expiresOn: past,
    });
    cloudflare.tokens.set(orphanB, {
      name: 'sts-development-ci-deploy-bouncer-orphan-b-9',
      expiresOn: past,
    });
    const retryAt = Date.now() + 3600_000;
    await sqlInObject(
      `INSERT INTO deploy_token_sweep_retry (token_id, token_name, expires_at, retry_at, attempts, failure_audited) VALUES ('${pendingId}', 'sts-development-ci-deploy-bouncer-pending-9', ${Date.now() - 60_000}, ${retryAt}, 1, 1)`
    );

    // The list response repeats one orphan id; the sweep deduplicates it within the page.
    const listFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await listFetch(input, init);
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (
        (init?.method ?? 'GET') === 'GET' &&
        url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/tokens`
      ) {
        const body = (await response.json()) as { result: { id: string }[] };
        const duplicate = body.result.find(token => token.id === orphanA);
        if (duplicate !== undefined) body.result.push({ ...duplicate });
        return Response.json(body);
      }
      return response;
    });

    const candidateIds = new Set([known.tokenId, pendingId, orphanA, orphanB]);
    const captureAlarm = async () => {
      const captured: { sql: string; params: unknown[] }[] = [];
      await runInDurableObject(getDeployTokenStub(env, config), async (instance, state) => {
        type SqlExec = DurableObjectState['storage']['sql']['exec'];
        const exec = state.storage.sql.exec.bind(state.storage.sql);
        state.storage.sql.exec = ((query: string, ...params: unknown[]) => {
          captured.push({ sql: query, params });
          return exec(query, ...params);
        }) as SqlExec;
        try {
          await instance.alarm();
        } finally {
          state.storage.sql.exec = exec;
        }
      });
      const selects = captured.filter(({ sql }) => /^\s*select\b/i.test(sql));
      const pointLookups = selects.filter(
        ({ sql, params }) =>
          (sql.includes('deploy_token') || sql.includes('deploy_token_sweep_retry')) &&
          /token_id"?\s*=\s*\?/i.test(sql) &&
          params.some(param => candidateIds.has(String(param)))
      );
      return { selects, pointLookups };
    };

    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    const sweep = await captureAlarm();

    expect(sweep.pointLookups).toEqual([]);
    const selectList = (sql: string) =>
      sql
        .replace(/^\s*select\s+/i, '')
        .split(/\s+from\s+/i)[0]
        .replace(/["`]/g, '')
        .trim();
    // The page that deleted orphans is re-read by design; each page issues one batched existence
    // query and, only for absent rows, one batched retry query.
    const deployIn = sweep.selects.filter(
      ({ sql }) => sql.includes('"deploy_token"') && /token_id"?\s+in\s*\(/i.test(sql)
    );
    expect(deployIn).toHaveLength(2);
    expect(deployIn.every(query => selectList(query.sql) === 'token_id')).toBe(true);
    expect(deployIn.map(query => query.params)).toEqual([
      [known.tokenId, pendingId, orphanA, orphanB],
      [known.tokenId, pendingId],
    ]);
    const retryIn = sweep.selects.filter(
      ({ sql }) => sql.includes('"deploy_token_sweep_retry"') && /token_id"?\s+in\s*\(/i.test(sql)
    );
    expect(retryIn).toHaveLength(2);
    expect(retryIn.every(query => selectList(query.sql) === 'token_id')).toBe(true);
    expect(retryIn.map(query => query.params)).toEqual([
      [pendingId, orphanA, orphanB],
      [pendingId],
    ]);
    expect(cloudflare.deletes().map(call => call.path.split('/').pop())).toEqual([
      orphanA,
      orphanB,
    ]);
    expect(cloudflare.tokens.has(known.tokenId)).toBe(true);
    expect(cloudflare.tokens.has(pendingId)).toBe(true);
    expect(await sweepRetries()).toEqual([
      expect.objectContaining({ token_id: pendingId, attempts: 1, failure_audited: 1 }),
    ]);

    // A due retry deletion passes its fetched retry row into the deletion: a 5xx counts one more
    // attempt, keeps failure_audited, and writes no second failure event; a later success audits
    // the deleted outcome and clears the row.
    const stuck = '9'.repeat(32);
    cloudflare.tokens.set(stuck, {
      name: 'sts-development-ci-deploy-bouncer-stuck-9',
      expiresOn: past,
    });
    await sqlInObject(
      `INSERT INTO deploy_token_sweep_retry (token_id, token_name, expires_at, retry_at, attempts, failure_audited) VALUES ('${stuck}', 'sts-development-ci-deploy-bouncer-stuck-9', ${Date.now() - 60_000}, 0, 2, 1)`
    );
    candidateIds.add(stuck);
    cloudflare.deleteStatusFor.set(stuck, 503);
    const failed = await captureAlarm();
    expect(failed.pointLookups).toEqual([]);
    expect(await sweepRetries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token_id: pendingId, attempts: 1, failure_audited: 1 }),
        expect.objectContaining({ token_id: stuck, attempts: 3, failure_audited: 1 }),
      ])
    );
    expect(
      (await deployTokenEvents('reaped')).filter(event => event.data.attributes.tokenId === stuck)
    ).toEqual([]);

    cloudflare.deleteStatusFor.delete(stuck);
    await sqlInObject(
      `UPDATE deploy_token_sweep_retry SET retry_at = 0 WHERE token_id = '${stuck}'`
    );
    const deleted = await captureAlarm();
    expect(deleted.pointLookups).toEqual([]);
    expect(await sweepRetries()).toEqual([
      expect.objectContaining({ token_id: pendingId, attempts: 1, failure_audited: 1 }),
    ]);
    expect(
      (await deployTokenEvents('reaped'))
        .filter(event => event.data.attributes.tokenId === stuck)
        .map(event => event.data.attributes.result)
    ).toEqual(['deleted']);
  });

  it('stops the sweep after a 429 or a 401 on an orphan, as before, and adds no wait of the token’s own', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    issued((await mint()).result);
    const past = cloudflareIso(Date.now() - 60_000);
    const first = '1'.repeat(32);
    const second = '2'.repeat(32);
    cloudflare.tokens.set(first, {
      name: 'sts-development-ci-deploy-bouncer-1-9',
      expiresOn: past,
    });
    cloudflare.tokens.set(second, {
      name: 'sts-development-ci-deploy-bouncer-2-9',
      expiresOn: past,
    });
    // A 429 without Retry-After still asks STS to wait.
    cloudflare.deleteStatusFor.set(first, 429);
    await sqlInObject('UPDATE deploy_token_sweep SET next_sweep_at = 0');
    advanceClock(0);
    await alarmNow();
    const deleted = () => cloudflare.deletes().map(call => call.path.split('/').pop());
    expect(deleted()).toEqual([first]);
    expect(await sweepRetries()).toEqual([
      expect.objectContaining({ token_id: first, attempts: 0 }),
    ]);
    const waiting = await sweepState();
    expect(waiting.page).toBe(1);
    expect(waiting.next_sweep_at).toBeGreaterThanOrEqual(Date.now() + 60_000);

    // After the wait, a 401 on the retry starts the credential hold and stops the alarm's calls.
    cloudflare.deleteStatusFor.set(first, 401);
    advanceClock(61_000);
    await alarmNow();
    expect(deleted()).toEqual([first, first]);
    expect(await credentialHold()).toBeDefined();
    expect(await sweepRetries()).toEqual([
      expect.objectContaining({ token_id: first, attempts: 0 }),
    ]);
    expect(cloudflare.tokens.has(second)).toBe(true);
    expect((await deployTokenEvents('reaped')).map(event => event.data.attributes.result)).toEqual([
      'delete_failed',
    ]);
  });

  it('ends a creation an earlier instance left pending, audits it, and brings the sweep forward', async () => {
    installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const deadline = Date.now() - 1000;
    await sqlInObject(
      `INSERT INTO deploy_token (slot, workload, caller, run_id, permission_set, state, created_at, expires_at, intended_scripts, intended_routes, zones) VALUES (41, 'ci-deploy-bouncer', '${JSON.stringify(CALLER)}', '1', 'bouncer-deploy', 'pending', ${deadline - 30_000}, ${deadline}, '["bouncer"]', '[]', '[]')`
    );
    await alarmNow();
    const state = await runInDurableObject(
      getDeployTokenStub(env, config),
      (_instance, storage) => ({
        row: storage.storage.sql
          .exec<{ state: string; outcome_unknown: number }>(
            'SELECT state, outcome_unknown FROM deploy_token WHERE slot = 41'
          )
          .one(),
        sweep: storage.storage.sql
          .exec<{ next_sweep_at: number }>('SELECT next_sweep_at FROM deploy_token_sweep')
          .one(),
      })
    );
    expect(state.row).toEqual({ state: 'failed', outcome_unknown: 1 });
    // Such a token expires at most 1 hour after the budget ended; the sweep comes 2 minutes later.
    expect(state.sweep.next_sweep_at).toBe(deadline + 3600_000 + 120_000);
    const failed = await deployTokenEvents('mint_failed');
    expect(failed.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        outcome: 'unknown',
        slot: 41,
        tokenName: 'sts-development-ci-deploy-bouncer-1-41',
        workload: 'ci-deploy-bouncer',
      }),
    ]);
  });
});

describe('window check', () => {
  it('runs about 2 minutes after a revoke and audits a Worker its intendedScripts does not name, once', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = Date.now();
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    const revokedAt = Date.now();
    cloudflare.scripts.push(
      { id: 'bouncer', modified_on: cloudflareIso(revokedAt) },
      { id: 'evil-worker', modified_on: cloudflareIso(revokedAt) },
      { id: 'old-worker', modified_on: cloudflareIso(before - 10 * 60_000) }
    );
    // The window has not closed yet; the alarm comes back when it has, not a day later.
    await alarmNow();
    expect(cloudflare.scriptLists()).toEqual([]);
    expect(await currentAlarm()).toBeLessThanOrEqual(revokedAt + 2 * 60_000 + 1000);

    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(1);
    expect(cloudflare.scriptLists()[0].authorization).toBe(`Bearer ${MINTING_CREDENTIAL}`);
    expect(cloudflare.routeLists().map(call => [call.path, call.authorization])).toEqual([
      [`/zones/${ZONE_ID}/workers/routes`, `Bearer ${MINTING_CREDENTIAL}`],
    ]);
    const flagged = await deployTokenEvents('unexpected_script');
    expect(flagged.map(event => event.data.attributes)).toEqual([
      {
        environment: 'development',
        provider: 'cloudflare',
        script: 'evil-worker',
        modifiedAt: expect.any(String),
        tokenIds: [token.tokenId],
        workloads: ['ci-deploy-bouncer'],
        runIds: ['9001'],
        intendedScripts: ['bouncer', 'bouncer-watch'],
        unexpectedInCheck: 1,
      },
    ]);
    // The window is checked: later alarms list nothing and write no second row.
    advanceClock(60 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(1);
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(1);
  });

  it('checks no window still open, and writes a bounded number of rows per check', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    for (let index = 0; index < 25; index += 1) {
      cloudflare.scripts.push({ id: `stray-${index}`, modified_on: cloudflareIso(Date.now()) });
    }
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toEqual([]);

    expect((await revoke(token.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = await deployTokenEvents('unexpected_script');
    expect(flagged).toHaveLength(DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK);
    expect(flagged.every(event => event.data.attributes.unexpectedInCheck === 25)).toBe(true);
  });

  it('reports a change inside two windows once, at the check of the first window to close', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = issued((await mint()).result);
    const second = issued((await mint()).result);
    cloudflare.scripts.push({ id: 'evil-worker', modified_on: cloudflareIso(Date.now()) });
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = await deployTokenEvents('unexpected_script');
    expect(flagged.map(event => [...(event.data.attributes.tokenIds as string[])].sort())).toEqual([
      [first.tokenId, second.tokenId].sort(),
    ]);

    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(2);
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(1);
  });

  it('leaves the window unchecked when the script list drops unreadable scripts', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    cloudflare.scripts.push(
      { id: 'no-time' },
      { modified_on: cloudflareIso(Date.now()) },
      { id: 'bouncer', modified_on: cloudflareIso(Date.now()) }
    );
    advanceClock(3 * 60_000);
    await alarmNow();
    // An incomplete list is no check: the window stays open for a later complete list.
    expect(await windowCheckOf(token.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 1,
    });
    cloudflare.scripts.length = 0;
    cloudflare.scripts.push({ id: 'bouncer', modified_on: cloudflareIso(Date.now()) });
    advanceClock(DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1000);
    await alarmNow();
    expect((await windowCheckOf(token.tokenId))?.window_check).toBe('checked');
  });

  it('audits a route that points at a script no token of its zone intended, against the previous list', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
      { id: 'route-site', pattern: 'www.example.invalid/*', script: 'site-worker' },
      { id: 'route-off', pattern: 'off.example.invalid/*' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    // No earlier list of the zone: every route outside the intended scripts counts, once —
    // including the route that runs no Worker, which no token intended either.
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes)
    ).toEqual([
      expect.objectContaining({
        routeId: 'route-off',
        removed: false,
        firstListOfZone: true,
        tokenIds: [first.tokenId],
      }),
      expect.objectContaining({
        routeId: 'route-site',
        script: 'site-worker',
        firstListOfZone: true,
        tokenIds: [first.tokenId],
      }),
    ]);

    // The next deploy repoints a route it does not own and adds one it intends.
    const second = issued((await mint()).result);
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'evil-worker' },
      { id: 'route-site', pattern: 'www.example.invalid/*', script: 'site-worker' },
      { id: 'route-watch', pattern: 'watch.example.invalid/*', script: 'bouncer-watch' },
    ]);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_route')).map(
      event => event.data.attributes
    );
    // The repointed route and the removed `route-off` both count in this check.
    expect(flagged).toHaveLength(4);
    expect(flagged[2]).toEqual(
      expect.objectContaining({
        routeId: 'route-off',
        removed: true,
        firstListOfZone: false,
        tokenIds: [second.tokenId],
        unexpectedInCheck: 2,
      })
    );
    expect(flagged[3]).toEqual({
      environment: 'development',
      provider: 'cloudflare',
      zone: ZONE_ID,
      routeId: 'route-own',
      pattern: 'bouncer.example.invalid/*',
      script: 'evil-worker',
      previousScript: 'bouncer',
      firstListOfZone: false,
      tokenIds: [second.tokenId],
      workloads: ['ci-deploy-bouncer'],
      runIds: ['9001'],
      intendedScripts: ['bouncer', 'bouncer-watch'],
      unexpectedInCheck: 2,
    });
  });

  it('audits a route whose pattern changed or appeared outside intendedRoutes, even to an intended Worker', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_route')).toEqual([]);

    // The next deploy widens its own route and adds one for another host, both to `bouncer`.
    const second = issued((await mint()).result);
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: '*.example.invalid/*', script: 'bouncer' },
      { id: 'route-new', pattern: 'admin.example.invalid/*', script: 'bouncer' },
    ]);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_route')).map(
      event => event.data.attributes
    );
    expect(flagged.map(route => [route.routeId, route.pattern, route.script]).sort()).toEqual([
      ['route-new', 'admin.example.invalid/*', 'bouncer'],
      ['route-own', '*.example.invalid/*', 'bouncer'],
    ]);
  });

  it('audits a route that sends one token’s intended pattern to another token’s intended Worker', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const grant = bouncerGrant();
    const stub = getDeployTokenStub(env, config);
    const tokenIds = await runInDurableObject(stub, async instance => {
      const ids: string[] = [];
      for (const name of ['alpha', 'beta']) {
        const tweaked = {
          ...grant,
          intendedScripts: [name],
          intendedRoutes: [`${name}.example.invalid/*`],
          intendedRoutesByScript: { [name]: [`${name}.example.invalid/*`] },
        };
        DeployTokenDO.policyIndexOverride = grantIndex(tweaked);
        const minted = await instance.mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant: tweaked,
          requestedAt: Date.now(),
        });
        if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
        ids.push(minted.tokenId);
      }
      DeployTokenDO.policyIndexOverride = authority.policies;
      return ids;
    });
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-beta', pattern: 'beta.example.invalid/*', script: 'beta' },
      { id: 'route-crossed', pattern: 'alpha.example.invalid/*', script: 'beta' },
    ]);
    await runInDurableObject(stub, async instance => {
      for (const tokenId of tokenIds) {
        await instance.revoke({ environment: 'development', caller: CALLER, tokenId });
      }
    });
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes.routeId)
    ).toEqual(['route-crossed']);
  });

  it('audits taking over another service’s or a scriptless route to an intended pair, but not an intended pair-to-pair move or a new intended route', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
      { id: 'route-other', pattern: 'www.example.invalid/*', script: 'site-worker' },
      { id: 'route-off', pattern: 'off.example.invalid/*' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes.routeId)
    ).toEqual(['route-off', 'route-other']);

    // The next deploy points two routes it does not own at intended (script, pattern) pairs,
    // moves its own route between two intended pairs, and adds a new intended route.
    const second = issued((await mint()).result);
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'watch.example.invalid/*', script: 'bouncer-watch' },
      { id: 'route-other', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
      { id: 'route-off', pattern: 'watch.example.invalid/*', script: 'bouncer-watch' },
      { id: 'route-new', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
    ]);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_route')).map(
      event => event.data.attributes
    );
    expect(flagged.slice(2)).toEqual([
      expect.objectContaining({
        routeId: 'route-off',
        pattern: 'watch.example.invalid/*',
        script: 'bouncer-watch',
        tokenIds: [second.tokenId],
      }),
      expect.objectContaining({
        routeId: 'route-other',
        pattern: 'bouncer.example.invalid/*',
        script: 'bouncer',
        previousScript: 'site-worker',
        tokenIds: [second.tokenId],
      }),
    ]);
  });

  it('audits crossing two live tokens’ grants to update a route to an intended pair', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-alpha', pattern: 'alpha.example.invalid/*', script: 'alpha' },
      { id: 'route-beta', pattern: 'beta.example.invalid/*', script: 'beta' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();

    const grant = bouncerGrant();
    const stub = getDeployTokenStub(env, config);
    const tokenIds = await runInDurableObject(stub, async instance => {
      const ids: string[] = [];
      for (const name of ['alpha', 'beta']) {
        const tweaked = {
          ...grant,
          intendedScripts: [name],
          intendedRoutes: [`${name}.example.invalid/*`],
          intendedRoutesByScript: { [name]: [`${name}.example.invalid/*`] },
        };
        DeployTokenDO.policyIndexOverride = grantIndex(tweaked);
        const minted = await instance.mint({
          environment: 'development',
          policyIdentityDigest: await fixtureIdentityDigest(
            authority.policies,
            'development',
            CALLER.workload
          ),
          caller: CALLER,
          grant: tweaked,
          requestedAt: Date.now(),
        });
        if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
        ids.push(minted.tokenId);
      }
      DeployTokenDO.policyIndexOverride = authority.policies;
      return ids;
    });
    // Alpha intends the new pair and beta the prior one, but no single token intends both.
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-alpha', pattern: 'alpha.example.invalid/*', script: 'alpha' },
      { id: 'route-beta', pattern: 'alpha.example.invalid/*', script: 'alpha' },
    ]);
    await runInDurableObject(stub, async instance => {
      for (const tokenId of tokenIds) {
        await instance.revoke({ environment: 'development', caller: CALLER, tokenId });
      }
    });
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_route')).map(
      event => event.data.attributes
    );
    expect(flagged.slice(2)).toEqual([
      expect.objectContaining({
        routeId: 'route-beta',
        pattern: 'alpha.example.invalid/*',
        script: 'alpha',
        previousScript: 'beta',
      }),
    ]);
  });

  it('audits clearing a route’s script to null while changing its pattern, but not at the same pattern', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'bouncer.example.invalid/*', script: 'bouncer' },
      { id: 'route-watch', pattern: 'watch.example.invalid/*', script: 'bouncer-watch' },
    ]);
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_route')).toEqual([]);

    const second = issued((await mint()).result);
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-own', pattern: 'www.example.invalid/*' },
      // Clearing script at the same pattern is a legitimate teardown of the token's own route.
      { id: 'route-watch', pattern: 'watch.example.invalid/*' },
    ]);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes)
    ).toEqual([
      expect.objectContaining({
        routeId: 'route-own',
        pattern: 'www.example.invalid/*',
        previousScript: 'bouncer',
        tokenIds: [second.tokenId],
      }),
    ]);
  });

  it('writes a bounded number of route rows per check, and fails a check on a zone with too many routes', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const strays = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `stray-${index}`,
        pattern: `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }));
    cloudflare.routes.set(ZONE_ID, strays(25));
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = await deployTokenEvents('unexpected_route');
    expect(flagged).toHaveLength(DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK);
    expect(flagged.every(event => event.data.attributes.unexpectedInCheck === 25)).toBe(true);
    // The remaining evidence is paged on the retry instead of dropped with the baseline.
    advanceClock(DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_route')).toHaveLength(25);
    expect((await windowCheckOf(first.tokenId))?.window_check).toBe('checked');

    cloudflare.routes.set(ZONE_ID, strays(DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX + 1));
    const second = issued((await mint()).result);
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await windowCheckOf(second.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 1,
    });
    expect(await deployTokenEvents('unexpected_route')).toHaveLength(25);
  });

  it('pages route evidence past the failure bound without failing the window or backing off', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // 85 unexpected routes = 5 pages at 20 rows: more than 3 attempts x 20 rows, so counting
    // paging as failure would mark the window failed before the evidence ran out.
    const total = 4 * DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK + 5;
    cloudflare.routes.set(
      ZONE_ID,
      Array.from({ length: total }, (_, index) => ({
        id: `stray-${index}`,
        pattern: `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }))
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 0,
    });
    // Each follow-up is prompt (1s), never the exponential failure retry.
    for (let page = 1; page < 5; page += 1) {
      advanceClock(1_000);
      await alarmNow();
      expect((await deployTokenEvents('unexpected_route')).length).toBeLessThanOrEqual(total);
    }
    expect(await deployTokenEvents('unexpected_route')).toHaveLength(total);
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: 'checked',
      window_check_attempts: 0,
    });
    expect(await deployTokenEvents('script_check_failed')).toEqual([]);
  });

  it('stores a fixed-length route-evidence hash that changes when a tuple pattern changes', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const strays = (pattern: string) =>
      Array.from({ length: 25 }, (_, index) => ({
        id: `stray-${index}`,
        pattern: index === 24 ? pattern : `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }));
    cloudflare.routes.set(ZONE_ID, strays('first.example.invalid/*'));
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const before = await routeEvidenceCursor();
    expect(before?.offset).toBe(DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK);
    // A 43-char base64url SHA-256, never the raw joined route list.
    expect(before?.signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(before?.signature).not.toContain('stray-');
    cloudflare.routes.set(ZONE_ID, strays('second.example.invalid/*'));
    advanceClock(1_000);
    await alarmNow();
    const after = await routeEvidenceCursor();
    expect(after?.signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(after?.signature).not.toBe(before?.signature);
    expect(after?.resets).toBe(1);
    expect(after?.offset).toBe(DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK);
  });

  it('pages excess unexpected script and custom-domain evidence across retries without dropping entries', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = issued((await mint()).result);
    const modifiedAt = new Date(Date.now() + 1_000).toISOString();
    const totalScripts = DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK + 4;
    for (let index = 0; index < totalScripts; index += 1) {
      cloudflare.scripts.push({
        id: `stray-script-${String(index).padStart(2, '0')}`,
        modified_on: modifiedAt,
      });
    }
    const totalDomains = DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK + 3;
    for (let index = 0; index < totalDomains; index += 1) {
      cloudflare.domains.push({
        id: `dom-${index}`,
        hostname: `stray-${String(index).padStart(2, '0')}.example.invalid`,
        service: `stray-svc-${index}`,
      });
    }
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);

    // Page 1: scripts page 1 (incomplete) -> window stays unchecked, no domain events yet.
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(
      DEPLOY_TOKEN_UNEXPECTED_SCRIPT_EVENTS_PER_CHECK
    );
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 0,
    });

    // Page 2: remaining scripts finish, domains page 1 runs (incomplete).
    advanceClock(1_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(totalScripts);
    expect(await deployTokenEvents('unexpected_domain')).toHaveLength(
      DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK
    );
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 0,
    });

    // Page 3: remaining domains finish without duplicating script rows, window marks checked.
    advanceClock(1_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toHaveLength(totalScripts);
    expect(await deployTokenEvents('unexpected_domain')).toHaveLength(totalDomains);
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: 'checked',
      window_check_attempts: 0,
    });
  });

  it('coalesces concurrent alarm calls and does not start a global credential hold on a zone route 403', async () => {
    installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    let routeFetches = 0;
    const gate = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(`/zones/${ZONE_ID}/workers/routes`)) {
        routeFetches += 1;
        await gate.promise;
        return Response.json({ success: false }, { status: 403 });
      }
      return await originalFetch(input, init);
    });
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    const stub = getDeployTokenStub(env, config);
    const concurrent = runInDurableObject(stub, async instance => {
      const a = instance.alarm();
      const b = instance.alarm();
      gate.resolve();
      await Promise.all([a, b]);
    });
    await concurrent;
    expect(routeFetches).toBe(1);
    expect(await credentialHold()).toBeUndefined();
  });

  it('serializes each route-evidence tuple once when sorting and hashing the cursor', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const total = 60;
    cloudflare.routes.set(
      ZONE_ID,
      Array.from({ length: total }, (_, index) => ({
        id: `stray-${index}`,
        pattern: `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }))
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    let tupleSerializations = 0;
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      await alarmNow();
      tupleSerializations = stringify.mock.calls.filter(
        ([value]) =>
          Array.isArray(value) &&
          value.length === 12 &&
          value[0] === ZONE_ID &&
          typeof value[1] === 'string' &&
          value[1].startsWith('stray-')
      ).length;
    } finally {
      stringify.mockRestore();
    }
    expect(await routeEvidenceCursor()).toMatchObject({
      offset: DEPLOY_TOKEN_UNEXPECTED_ROUTE_EVENTS_PER_CHECK,
    });
    expect(tupleSerializations).toBe(total);
  });

  it('clears the route-evidence cursor when a window check fails terminally', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cloudflare.routes.set(
      ZONE_ID,
      Array.from({ length: 25 }, (_, index) => ({
        id: `stray-${index}`,
        pattern: `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }))
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await routeEvidenceCursor()).toBeDefined();
    cloudflare.setRoutesStatus(403);
    advanceClock(1_000);
    await alarmNow();
    advanceClock(DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1);
    await alarmNow();
    advanceClock(2 * DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1);
    await alarmNow();
    expect((await deployTokenEvents('script_check_failed')).length).toBeGreaterThanOrEqual(1);
    expect(await routeEvidenceCursor()).toBeUndefined();
  });

  it('bounds route-evidence churn resets instead of livelocking on 1s retries', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const strays = (pattern: string) =>
      Array.from({ length: 25 }, (_, index) => ({
        id: `stray-${index}`,
        pattern: index === 24 ? pattern : `stray-${index}.example.invalid/*`,
        script: `stray-${index}`,
      }));
    cloudflare.routes.set(ZONE_ID, strays('churn-0.example.invalid/*'));
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await routeEvidenceCursor()).toBeDefined();
    for (let churn = 1; churn <= DEPLOY_TOKEN_WINDOW_CHECK_ATTEMPTS; churn += 1) {
      cloudflare.routes.set(ZONE_ID, strays(`churn-${churn}.example.invalid/*`));
      advanceClock(1_000);
      await alarmNow();
    }
    // The churn spent a window-check attempt and cleared the cursor; the backoff retry,
    // not a 1s paging retry, is now the only way forward, so the batch cannot spin.
    expect(await routeEvidenceCursor()).toBeUndefined();
    expect(await windowCheckOf(first.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 1,
    });
    const flagged = (await deployTokenEvents('unexpected_route')).length;
    advanceClock(1_000);
    await alarmNow();
    expect((await deployTokenEvents('unexpected_route')).length).toBe(flagged);
    expect((await windowCheckOf(first.tokenId))?.window_check_attempts).toBe(1);
  });

  it('lists at most 8 zones per check and leaves the windows with further zones for the next alarm', async () => {
    const cloudflare = installFakes(github);
    const zoneIds = MORE_ZONES;
    const stub = getDeployTokenStub(env, config);
    const tokenIds: string[] = [];
    for (const zones of [zoneIds.slice(0, 4), zoneIds.slice(4, 8), zoneIds.slice(8)]) {
      const zoned = { ...bouncerGrant(), zones, maxActive: 3, maxPerHour: 12 };
      DeployTokenDO.policyIndexOverride = grantIndex(zoned);
      const minted = await stub.mint({
        environment: 'development',
        policyIdentityDigest: await fixtureIdentityDigest(
          authority.policies,
          'development',
          CALLER.workload
        ),
        caller: CALLER,
        grant: zoned,
        requestedAt: Date.now(),
      });
      if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
      tokenIds.push(minted.tokenId);
    }
    DeployTokenDO.policyIndexOverride = authority.policies;
    for (const tokenId of tokenIds) {
      expect(await stub.revoke({ environment: 'development', caller: CALLER, tokenId })).toEqual({
        status: 'revoked',
      });
    }
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.routeLists()).toHaveLength(DEPLOY_TOKEN_ROUTE_ZONES_PER_CHECK);
    expect(await windowCheckOf(tokenIds[2])).toEqual({
      window_check: null,
      window_check_attempts: 0,
    });
    await alarmNow();
    expect(cloudflare.routeLists()).toHaveLength(9);
    expect(cloudflare.scriptLists()).toHaveLength(2);
    expect(await windowCheckOf(tokenIds[2])).toMatchObject({ window_check: 'checked' });
  });

  it('tries a failed check again later, gives up after 3 failures with script_check_failed, and stops holding the row', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    cloudflare.setScriptsStatus(503);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(1);
    // Not again before its retry time.
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(1);

    // A day later the row is past retention, but an owed check keeps it.
    advanceClock(DEPLOY_TOKEN_ROW_RETENTION_MS);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(2);
    expect(await windowCheckOf(token.tokenId)).toEqual({
      window_check: null,
      window_check_attempts: 2,
    });
    expect(await deployTokenEvents('script_check_failed')).toEqual([]);

    advanceClock(2 * DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(3);
    const failed = await deployTokenEvents('script_check_failed');
    expect(failed.map(event => event.data.attributes)).toEqual([
      expect.objectContaining({
        workload: 'ci-deploy-bouncer',
        provider: 'cloudflare',
        permissionSet: 'bouncer-deploy',
        tokenId: token.tokenId,
        attempts: 3,
        reason: 'cloudflare script list failed with status 503',
        runId: '9001',
      }),
    ]);
    // Given up: the prune of that alarm removed the row, and no further list follows.
    expect(await windowCheckOf(token.tokenId)).toBeUndefined();
    advanceClock(4 * DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS);
    await alarmNow();
    expect(cloudflare.scriptLists()).toHaveLength(3);
  });

  it('names the refused zone in a failed route list', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    cloudflare.setRoutesStatus(403);
    advanceClock(3 * 60_000);
    await alarmNow();
    advanceClock(DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1);
    await alarmNow();
    advanceClock(2 * DEPLOY_TOKEN_WINDOW_CHECK_RETRY_MS + 1);
    await alarmNow();
    const failed = await deployTokenEvents('script_check_failed');
    expect(failed.map(event => event.data.attributes.reason)).toEqual([
      `cloudflare route list for zone ${ZONE_ID} failed with status 403`,
    ]);
  });

  it('audits every unexpected Worker of the account alike, with no environment label', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = issued((await mint()).result);
    expect((await revoke(token.tokenId)).status).toBe(200);
    const modifiedAt = Date.now();
    cloudflare.scripts.push(
      { id: 'notifications-preview', modified_on: cloudflareIso(modifiedAt) },
      { id: 'notifications', modified_on: cloudflareIso(modifiedAt) }
    );
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_script'))
      .map(event => event.data.attributes)
      .sort((left, right) => String(left.script).localeCompare(String(right.script)));
    expect(flagged.map(attributes => attributes.script)).toEqual([
      'notifications',
      'notifications-preview',
    ]);
    for (const attributes of flagged) expect(attributes).not.toHaveProperty('scriptEnvironment');
  });

  it('hashes which script a route belongs to, not the order of the mapping', async () => {
    const name = 'ci-deploy-bouncer';
    const source = deployPolicy(name, 'acme/bouncer', DEPLOY_WORKFLOW, ['321', '654']);
    const hash = (yaml: string) =>
      loadPolicies({ [`${name}.yaml`]: yaml }, { cloudflareDeployPins: TEST_PINS }).hash(
        'development'
      );
    const bouncer = "      bouncer: ['bouncer.example.invalid/*']";
    const watch = "      bouncer-watch: ['watch.example.invalid/*']";
    expect(await hash(source.replace(`${bouncer}\n${watch}`, `${watch}\n${bouncer}`))).toBe(
      await hash(source)
    );
    expect(
      await hash(
        source.replace(
          `${bouncer}\n${watch}`,
          `${bouncer.replace('bouncer.example', 'watch.example')}\n${watch.replace('watch.example', 'bouncer.example')}`
        )
      )
    ).not.toBe(await hash(source));
  });

  it('audits Custom Domains added, repointed or removed since the previous list, and only warns when the list is refused', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    cloudflare.domains.push(
      { id: 'domain-own', hostname: 'bouncer.example.invalid', service: 'bouncer' },
      { id: 'domain-site', hostname: 'www.example.invalid', service: 'site-worker' },
      { id: 'domain-movable', hostname: 'movable.example.invalid', service: 'bouncer' },
      { id: 'domain-old', hostname: 'old.example.invalid', service: 'old-worker' }
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    // No earlier list: every domain outside the intended Workers counts, once.
    expect(
      (await deployTokenEvents('unexpected_domain')).map(event => event.data.attributes)
    ).toEqual([
      expect.objectContaining({ hostname: 'old.example.invalid', firstListOfDomains: true }),
      expect.objectContaining({ hostname: 'www.example.invalid', firstListOfDomains: true }),
    ]);

    // The next deploy repoints a domain, removes one, and adds one to an intended Worker.
    const second = issued((await mint()).result);
    cloudflare.domains.splice(
      0,
      cloudflare.domains.length,
      { id: 'domain-own', hostname: 'bouncer.example.invalid', service: 'evil-worker' },
      { id: 'domain-site', hostname: 'www.example.invalid', service: 'site-worker' },
      { id: 'domain-movable', hostname: 'movable.example.invalid', service: 'bouncer-watch' },
      { id: 'domain-watch', hostname: 'watch.example.invalid', service: 'bouncer-watch' }
    );
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_domain')).map(
      event => event.data.attributes
    );
    expect(flagged.slice(2)).toEqual([
      expect.objectContaining({
        hostname: 'bouncer.example.invalid',
        service: 'evil-worker',
        previousService: 'bouncer',
        firstListOfDomains: false,
        // Only the token live since the previous list, not the one checked before it.
        tokenIds: [second.tokenId],
      }),
      expect.objectContaining({
        hostname: 'old.example.invalid',
        removed: true,
        previousService: 'old-worker',
        tokenIds: [second.tokenId],
      }),
    ]);
    expect(flagged[3]).not.toHaveProperty('service');

    // A refused domain list leaves the script and route check whole: the window is checked, no
    // credential hold starts, and the next list still compares against the last good one.
    const third = issued((await mint()).result);
    cloudflare.setDomainsStatus(403);
    expect((await revoke(third.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await windowCheckOf(third.tokenId)).toMatchObject({ window_check: 'checked' });
    expect(await credentialHold()).toBeUndefined();
    expect(await deployTokenEvents('script_check_failed')).toEqual([]);
    expect(await deployTokenEvents('unexpected_domain')).toHaveLength(4);
    expect(warn).toHaveBeenCalledWith(
      'sts: deploy token window check skipped Custom Domains',
      expect.anything()
    );

    // Once Custom Domains recovers, the next list still compares against the last good snapshot
    // (not treated as a first list).
    cloudflare.setDomainsStatus(200);
    const target = cloudflare.domains.find(d => d.hostname === 'bouncer.example.invalid');
    if (target === undefined) throw new Error('missing domain fixture');
    target.service = 'bouncer';
    const fourth = issued((await mint()).result);
    expect((await revoke(fourth.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const recovered = (await deployTokenEvents('unexpected_domain')).map(
      event => event.data.attributes
    );
    expect(recovered).toHaveLength(5);
    expect(recovered[4]).toMatchObject({
      hostname: 'bouncer.example.invalid',
      service: 'bouncer',
      previousService: 'evil-worker',
      firstListOfDomains: false,
      tokenIds: [third.tokenId, fourth.tokenId],
    });

    // An unchanged domain list stays quiet and keeps comparing against the same snapshot.
    advanceClock(3600_000 + 1000);
    const fifth = issued((await mint()).result);
    expect((await revoke(fifth.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_domain')).toHaveLength(5);
  });

  it('builds the live-window service index only when a Custom Domain changed', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const intended = Array.from({ length: 64 }, (_, index) => `svc-${String(index)}`);
    const grant: CloudflareDeployGrant = { ...bouncerGrant(), intendedScripts: intended };
    DeployTokenDO.policyIndexOverride = grantIndex(grant);
    const stub = getDeployTokenStub(env, config);
    try {
      const policyIdentityDigest = await fixtureIdentityDigest(
        authority.policies,
        'development',
        CALLER.workload
      );
      cloudflare.domains.push({
        id: 'domain-own',
        hostname: 'bouncer.example.invalid',
        service: intended[0],
      });
      const mintToken = async () => {
        const minted = await stub.mint({
          environment: 'development',
          policyIdentityDigest,
          caller: CALLER,
          grant,
          requestedAt: Date.now(),
        });
        if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
        return minted;
      };
      const first = await mintToken();
      expect(
        await stub.revoke({ environment: 'development', caller: CALLER, tokenId: first.tokenId })
      ).toEqual({ status: 'revoked' });
      advanceClock(3 * 60_000);
      // The first list stores the snapshot every later list compares against.
      await alarmNow();
      expect(await deployTokenEvents('unexpected_domain')).toEqual([]);

      const second = await mintToken();
      expect(
        await stub.revoke({ environment: 'development', caller: CALLER, tokenId: second.tokenId })
      ).toEqual({ status: 'revoked' });
      advanceClock(3 * 60_000);
      const setAdd = vi.spyOn(Set.prototype, 'add');
      try {
        await alarmNow();
        // The unchanged list scans no window: only each live window's own intended, route and
        // zone sets are built, not the k² co-intended pairs an eager index would add.
        expect(setAdd.mock.calls.length).toBeLessThan(1000);
      } finally {
        setAdd.mockRestore();
      }
      expect(await deployTokenEvents('unexpected_domain')).toEqual([]);
      expect(await windowCheckOf(second.tokenId)).toMatchObject({ window_check: 'checked' });
    } finally {
      DeployTokenDO.policyIndexOverride = authority.policies;
    }
  });

  it('audits a Worker deleted since the previous complete script list, but not from a list that dropped scripts', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const old = cloudflareIso(Date.now() - 10 * 60_000);
    cloudflare.scripts.push(
      { id: 'bouncer', modified_on: old },
      { id: 'bouncer-watch', modified_on: old },
      { id: 'stale-worker', modified_on: old }
    );
    const first = issued((await mint()).result);
    expect((await revoke(first.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toEqual([]);

    // Two Workers are gone, but the list dropped an unreadable script: no deletion is reported,
    // and the complete list before it stays the baseline.
    const second = issued((await mint()).result);
    cloudflare.scripts.splice(
      0,
      cloudflare.scripts.length,
      { id: 'bouncer', modified_on: old },
      { modified_on: old }
    );
    expect((await revoke(second.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await deployTokenEvents('unexpected_script')).toEqual([]);

    // A complete list: the deleted Worker no token intended counts; the intended one does not.
    const third = issued((await mint()).result);
    cloudflare.scripts.splice(0, cloudflare.scripts.length, { id: 'bouncer', modified_on: old });
    expect((await revoke(third.tokenId)).status).toBe(200);
    advanceClock(3 * 60_000);
    await alarmNow();
    const flagged = (await deployTokenEvents('unexpected_script')).map(
      event => event.data.attributes
    );
    expect(flagged).toEqual([
      expect.objectContaining({
        script: 'stale-worker',
        // The tokens live since the baseline list, not the one checked before it.
        tokenIds: [second.tokenId, third.tokenId],
        unexpectedInCheck: 1,
      }),
    ]);
  });

  it('expects a route only for its own (script, pattern) tuple, reads a Worker named like an Object member safely, and drops the tuples with the row', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tweaked: CloudflareDeployGrant = {
      ...bouncerGrant(),
      intendedScripts: ['constructor', 'beta'],
      intendedRoutes: ['alpha.example.invalid/*', 'beta.example.invalid/*'],
      intendedRoutesByScript: {
        constructor: ['alpha.example.invalid/*'],
        beta: ['beta.example.invalid/*'],
      },
    };
    const stub = getDeployTokenStub(env, config);
    DeployTokenDO.policyIndexOverride = grantIndex(tweaked);
    const minted = await stub.mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        CALLER.workload
      ),
      caller: CALLER,
      grant: tweaked,
      requestedAt: Date.now(),
    });
    DeployTokenDO.policyIndexOverride = authority.policies;
    if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
    const legacySidecars = async () =>
      await runInDurableObject(stub, (_instance, state) => {
        const entries = [
          'slot_routes_by_script:',
          'slot_grant_fingerprint:',
          'slot_identity_digest:',
        ].flatMap(prefix => [...state.storage.kv.list({ prefix })]);
        return Object.fromEntries(entries);
      });
    const metadata = await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          slot: number;
          intended_routes_by_script: string | null;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT slot, intended_routes_by_script, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${minted.tokenId}'`
        )
        .one();
      return row;
    });
    expect(metadata.intended_routes_by_script).toBe(
      JSON.stringify({
        constructor: ['alpha.example.invalid/*'],
        beta: ['beta.example.invalid/*'],
      })
    );
    expect(metadata.grant_fingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(metadata.policy_identity_digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Mint writes no legacy KV sidecars: the SQLite row is the sole source of truth.
    expect(await legacySidecars()).toEqual({});
    // A row minted before the SQLite columns reads its tuples from the legacy KV sidecar, which
    // the alarm migrates into the row and drains before the window check.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE deploy_token SET intended_routes_by_script = NULL WHERE token_id = '${minted.tokenId}'`
      );
      state.storage.kv.put(
        `slot_routes_by_script:${metadata.slot}`,
        JSON.parse(metadata.intended_routes_by_script ?? '{}')
      );
    });

    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-beta', pattern: 'beta.example.invalid/*', script: 'beta' },
      { id: 'route-constructor', pattern: 'alpha.example.invalid/*', script: 'constructor' },
      // Both halves are intended, but not as one tuple.
      { id: 'route-crossed', pattern: 'alpha.example.invalid/*', script: 'beta' },
      { id: 'route-proto', pattern: 'proto.example.invalid/*', script: '__proto__' },
    ]);
    expect(
      await stub.revoke({ environment: 'development', caller: CALLER, tokenId: minted.tokenId })
    ).toEqual({ status: 'revoked' });
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(await windowCheckOf(minted.tokenId)).toMatchObject({ window_check: 'checked' });
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes.routeId)
    ).toEqual(['route-crossed', 'route-proto']);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ intended_routes_by_script: string | null }>(
            `SELECT intended_routes_by_script FROM deploy_token WHERE token_id = '${minted.tokenId}'`
          )
          .one()
      )
    ).toEqual({ intended_routes_by_script: metadata.intended_routes_by_script });
    expect(await legacySidecars()).toEqual({});

    // The retention prune removes the row, and its tuples with it.
    advanceClock(DEPLOY_TOKEN_ROW_RETENTION_MS + 60_000);
    await alarmNow();
    expect(await windowCheckOf(minted.tokenId)).toBeUndefined();
    expect(await legacySidecars()).toEqual({});
  });

  it('migrates NULL metadata from legacy KV sidecars and drains migrated, redundant, orphaned, and invalid keys', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = getDeployTokenStub(env, config);
    const token = issued((await mint()).result);
    const legacy = await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          slot: number;
          intended_routes_by_script: string | null;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT slot, intended_routes_by_script, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET intended_routes_by_script = NULL, grant_fingerprint = NULL, policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_routes_by_script:${row.slot}`, {
        bouncer: ['bouncer.example.invalid/*'],
      });
      state.storage.kv.put(`slot_grant_fingerprint:${row.slot}`, row.grant_fingerprint);
      state.storage.kv.put(`slot_identity_digest:${row.slot}`, row.policy_identity_digest);
      // Orphaned rows, malformed keys, and non-string values are drained without migrating.
      state.storage.kv.put('slot_grant_fingerprint:999999', 'orphan');
      state.storage.kv.put('slot_grant_fingerprint:not-a-slot', 'invalid-key');
      state.storage.kv.put('slot_identity_digest:999999', 42);
      state.storage.kv.put('slot_routes_by_script:999999', { not: 'valid-routes' });
      return row;
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          intended_routes_by_script: string | null;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT intended_routes_by_script, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      expect(row).toEqual({
        intended_routes_by_script: JSON.stringify({ bouncer: ['bouncer.example.invalid/*'] }),
        grant_fingerprint: legacy.grant_fingerprint,
        policy_identity_digest: legacy.policy_identity_digest,
      });
      const entries = [
        'slot_routes_by_script:',
        'slot_grant_fingerprint:',
        'slot_identity_digest:',
      ].flatMap(prefix => [...state.storage.kv.list({ prefix })]);
      expect(entries).toEqual([]);
    });
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);

    // An unusable value for a NULL column fails closed: the row is not grandfathered, so the
    // mismatching sentinel revokes its token.
    await runInDurableObject(stub, (_instance, state) => {
      const { slot } = state.storage.sql
        .exec<{ slot: number }>(`SELECT slot FROM deploy_token WHERE token_id = '${token.tokenId}'`)
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET grant_fingerprint = NULL WHERE token_id = '${token.tokenId}'`
      );
      state.storage.kv.put(`slot_grant_fingerprint:${slot}`, 42);
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, (_instance, state) => {
      const { grant_fingerprint } = state.storage.sql
        .exec<{ grant_fingerprint: string | null }>(
          `SELECT grant_fingerprint FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      expect(grant_fingerprint).not.toBeNull();
      expect([...state.storage.kv.list({ prefix: 'slot_grant_fingerprint:' })]).toEqual([]);
    });
    expect(cloudflare.tokens.has(token.tokenId)).toBe(false);
  });

  it('fails closed on a malformed legacy routes sidecar instead of widening route expectations', async () => {
    const cloudflare = installFakes(github);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tweaked: CloudflareDeployGrant = {
      ...bouncerGrant(),
      intendedScripts: ['alpha', 'beta'],
      intendedRoutes: ['alpha.example.invalid/*', 'beta.example.invalid/*'],
      intendedRoutesByScript: {
        alpha: ['alpha.example.invalid/*'],
        beta: ['beta.example.invalid/*'],
      },
    };
    const stub = getDeployTokenStub(env, config);
    DeployTokenDO.policyIndexOverride = grantIndex(tweaked);
    const minted = await stub.mint({
      environment: 'development',
      policyIdentityDigest: await fixtureIdentityDigest(
        authority.policies,
        'development',
        CALLER.workload
      ),
      caller: CALLER,
      grant: tweaked,
      requestedAt: Date.now(),
    });
    DeployTokenDO.policyIndexOverride = authority.policies;
    if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
    await runInDurableObject(stub, (_instance, state) => {
      const { slot } = state.storage.sql
        .exec<{ slot: number }>(
          `SELECT slot FROM deploy_token WHERE token_id = '${minted.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET intended_routes_by_script = NULL WHERE token_id = '${minted.tokenId}'`
      );
      state.storage.kv.put(`slot_routes_by_script:${slot}`, '{not json');
    });
    cloudflare.routes.set(ZONE_ID, [
      { id: 'route-intended', pattern: 'alpha.example.invalid/*', script: 'alpha' },
    ]);
    expect(
      await stub.revoke({ environment: 'development', caller: CALLER, tokenId: minted.tokenId })
    ).toEqual({ status: 'revoked' });
    advanceClock(3 * 60_000);
    await alarmNow();
    expect(
      (await deployTokenEvents('unexpected_route')).map(event => event.data.attributes.routeId)
    ).toEqual(['route-intended']);
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{ intended_routes_by_script: string | null }>(
          `SELECT intended_routes_by_script FROM deploy_token WHERE token_id = '${minted.tokenId}'`
        )
        .one();
      expect(row.intended_routes_by_script).not.toBeNull();
      expect([...state.storage.kv.list({ prefix: 'slot_routes_by_script:' })]).toEqual([]);
    });
  });

  it('drains legacy sidecar keys past the first kv.list page for every prefix', async () => {
    const cloudflare = installFakes(github);
    const stub = getDeployTokenStub(env, config);
    const token = issued((await mint()).result);
    const legacy = await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          slot: number;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT slot, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      state.storage.sql.exec(
        `UPDATE deploy_token SET intended_routes_by_script = NULL, grant_fingerprint = NULL, policy_identity_digest = NULL WHERE token_id = '${token.tokenId}'`
      );
      // Leading-zero suffixes sort before the real positive slot and are invalid slots, so an
      // unpaginated scan stops among them and never reaches the real keys.
      for (let index = 0; index < 1005; index += 1) {
        const suffix = `0${String(index).padStart(4, '0')}`;
        state.storage.kv.put(`slot_routes_by_script:${suffix}`, 'filler');
        state.storage.kv.put(`slot_grant_fingerprint:${suffix}`, 'filler');
        state.storage.kv.put(`slot_identity_digest:${suffix}`, 'filler');
      }
      state.storage.kv.put(`slot_routes_by_script:${row.slot}`, {
        bouncer: ['bouncer.example.invalid/*'],
      });
      state.storage.kv.put(`slot_grant_fingerprint:${row.slot}`, row.grant_fingerprint);
      state.storage.kv.put(`slot_identity_digest:${row.slot}`, row.policy_identity_digest);
      return row;
    });
    const listCalls: Array<{ prefix?: string; limit?: number; startAfter?: string }> = [];
    const originalList = await runInDurableObject(stub, (_instance, state) => {
      const orig = state.storage.kv.list.bind(state.storage.kv);
      // Mirror Cloudflare's 1000-entry default page cap when `limit` is omitted.
      (state.storage.kv as { list: typeof orig }).list = ((options?: {
        prefix?: string;
        limit?: number;
        startAfter?: string;
      }) => {
        listCalls.push({
          prefix: options?.prefix,
          limit: options?.limit,
          startAfter: options?.startAfter,
        });
        return orig({ ...options, limit: Math.min(options?.limit ?? 1000, 1000) });
      }) as typeof orig;
      return orig;
    });
    try {
      await runDurableObjectAlarm(stub);
    } finally {
      await runInDurableObject(stub, (_instance, state) => {
        (state.storage.kv as { list: typeof originalList }).list = originalList;
      });
    }
    for (const prefix of [
      'slot_routes_by_script:',
      'slot_grant_fingerprint:',
      'slot_identity_digest:',
    ]) {
      const calls = listCalls.filter(call => call.prefix === prefix);
      expect(calls.length).toBeGreaterThan(1);
      expect(calls.every(call => call.limit === 1000)).toBe(true);
      expect(calls[1]?.startAfter).toBeDefined();
    }
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          intended_routes_by_script: string | null;
          grant_fingerprint: string | null;
          policy_identity_digest: string | null;
        }>(
          `SELECT intended_routes_by_script, grant_fingerprint, policy_identity_digest FROM deploy_token WHERE token_id = '${token.tokenId}'`
        )
        .one();
      expect(row).toEqual({
        intended_routes_by_script: JSON.stringify({ bouncer: ['bouncer.example.invalid/*'] }),
        grant_fingerprint: legacy.grant_fingerprint,
        policy_identity_digest: legacy.policy_identity_digest,
      });
      const entries = [
        'slot_routes_by_script:',
        'slot_grant_fingerprint:',
        'slot_identity_digest:',
      ].flatMap(prefix => [...state.storage.kv.list({ prefix })]);
      expect(entries).toEqual([]);
    });
    expect(cloudflare.tokens.has(token.tokenId)).toBe(true);
  });
});

describe('returned grant check', () => {
  const grant = bouncerGrant();
  const sent = deployTokenPolicies(ACCOUNT_ID, grant, { pins: TEST_PINS });
  const returned = () =>
    sent.map(policy => ({
      effect: policy.effect,
      permissionGroups: policy.permission_groups.map(group => ({
        id: group.id,
        name: GROUP_NAMES[group.id],
      })),
      resources: { ...policy.resources },
    }));

  it('accepts exactly the grant sent, and refuses an unreadable list', () => {
    expect(returnedGrantProblem(returned(), sent, grant.permissionGroups)).toBeNull();
    expect(returnedGrantProblem(null, sent, grant.permissionGroups)).toMatch('unreadable');
  });

  it('accepts the nested per-Worker resource and refuses the same group widened to the account', () => {
    const scoped = deployTokenPolicies(ACCOUNT_ID, grant, {
      scriptTags: [SCRIPT_TAG],
      pins: TEST_PINS,
    });
    const named = [...grant.permissionGroups, TEST_PINS.perWorkerScriptsGroup];
    const scopedReturned = scoped.map(policy => ({
      effect: policy.effect,
      permissionGroups: policy.permission_groups.map(group => ({
        id: group.id,
        name: GROUP_NAMES[group.id],
      })),
      resources: structuredClone(policy.resources) as Record<
        string,
        string | Record<string, string>
      >,
    }));
    expect(returnedGrantProblem(scopedReturned, scoped, named)).toBeNull();
    const widened = structuredClone(scopedReturned);
    widened[1].resources = { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: '*' };
    expect(returnedGrantProblem(widened, scoped, named)).toMatch('differ');
  });
});

describe('policy', () => {
  const base = {
    workload: 'ci-deploy-x',
    environments: ['production'],
    identity: `
  kind: github-oidc
  repository: acme/x
  repositoryId: '1'
  repositoryOwnerId: '2'
  environment: production
  jobWorkflowRefs: [acme/x/.github/workflows/deploy.yml@refs/heads/main]
  events: [push]`,
    grant: `
  - grant: cloudflare-deploy
    permissionSet: x-deploy
    permissionGroups:
      - { id: '${D1_GROUP}', name: D1 Write, scope: account }
    intendedScripts: [x]
    maxActive: 1
    maxPerHour: 2`,
  };

  function policyFile(overrides: Partial<typeof base> & { secrets?: string } = {}): string {
    const value = { ...base, ...overrides };
    return `
workload: ${value.workload}
environments: [${value.environments.join(', ')}]
identity:${value.identity}
secrets: ${overrides.secrets ?? '[]'}
dynamic:${value.grant}
`;
  }

  function load(source: string) {
    return loadPolicies({ 'ci-deploy-x.yaml': source }, { cloudflareDeployPins: TEST_PINS });
  }

  it('loads a grant, defaults the lifetime to 1 hour, and snapshots it', () => {
    const index = load(policyFile());
    const grant = index.get('production', 'ci-deploy-x')?.dynamic[0];
    expect(grant).toMatchObject({ grant: 'cloudflare-deploy', ttlSeconds: 3600, zones: [] });
    expect(index.snapshot('production')[0].dynamic).toEqual([
      `cloudflare-deploy:x-deploy:3600:1:2:[["${D1_GROUP}","account","D1 Write"]]::["x"]:[]`,
    ]);
  });

  it('snapshots maxPerRun, and accepts a grant with no intended script', () => {
    const index = load(
      policyFile({
        grant: base.grant
          .replace('    intendedScripts: [x]\n', '')
          .replace('maxPerHour: 2', 'maxPerHour: 2\n    maxPerRun: 40'),
      })
    );
    expect(index.get('production', 'ci-deploy-x')?.dynamic[0]).toMatchObject({
      maxPerRun: 40,
      intendedScripts: [],
    });
    expect(index.snapshot('production')[0].dynamic).toEqual([
      `cloudflare-deploy:x-deploy:3600:1:2:[["${D1_GROUP}","account","D1 Write"]]::[]:[]:run40`,
    ]);
  });

  it('snapshots the script tag mapping and refuses a Worker outside intendedScripts', () => {
    const mapped = base.grant.replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x]\n    scriptTags:\n      x: '${SCRIPT_TAG}'`
    );
    const index = load(policyFile({ grant: mapped }));
    expect(index.snapshot('production')[0].dynamic).toEqual([
      `cloudflare-deploy:x-deploy:3600:1:2:[["${D1_GROUP}","account","D1 Write"]]::["x"]:[]:tags:[["x","${SCRIPT_TAG}"]]`,
    ]);
    expect(() => load(policyFile({ grant: mapped.replace("      x: '", "      y: '") }))).toThrow(
      'which intendedScripts does not list'
    );
  });

  it('refuses two Workers mapped to one script tag', () => {
    const mapped = base.grant.replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x, y]
    scriptTags:
      x: '${SCRIPT_TAG}'
      y: '${SCRIPT_TAG}'`
    );
    expect(() => load(policyFile({ grant: mapped }))).toThrow('maps two Workers to one script tag');
  });

  it('refuses a malformed script tag', () => {
    expect(() =>
      load(
        policyFile({
          grant: base.grant.replace(
            '    intendedScripts: [x]',
            `    intendedScripts: [x]\n    scriptTags:\n      x: 'not-a-tag'`
          ),
        })
      )
    ).toThrow();
  });

  it('refuses an empty tag map for a Worker deploy', () => {
    expect(() => load(policyFile({ grant: `${base.grant}\n    scriptTags: {}` }))).toThrow(
      'scriptTags must map every Worker in intendedScripts'
    );
  });

  it.each([
    ['no tag map', base.grant.replace('intendedScripts: [x]', 'intendedScripts: [x, y]')],
    ['only one intended Worker', `${base.grant}\n    scriptTags: { x: '${SCRIPT_TAG}' }`],
  ])('refuses allowAllScripts with %s', (_name, grant) => {
    expect(() => load(policyFile({ grant: `${grant}\n    allowAllScripts: true` }))).toThrow(
      'allowAllScripts requires scriptTags for at least two Workers'
    );
  });

  it('refuses allowAllScripts when an intended Worker has no tag', () => {
    const partial = base.grant.replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x, y]
    scriptTags: { x: '${SCRIPT_TAG}' }
    allowAllScripts: true`
    );
    expect(() => load(policyFile({ grant: partial }))).toThrow(
      'scriptTags must map every Worker in intendedScripts'
    );
  });

  it('changes the policy hash when the caller can omit the script', async () => {
    const mapped = base.grant.replace(
      '    intendedScripts: [x]',
      `    intendedScripts: [x, y]
    scriptTags: { x: '${SCRIPT_TAG}', y: '${OTHER_SCRIPT_TAG}' }`
    );
    const named = load(policyFile({ grant: mapped }));
    const all = load(policyFile({ grant: `${mapped}\n    allowAllScripts: true` }));
    expect(await all.hash('production')).not.toBe(await named.hash('production'));
  });

  it.each([
    [
      'a worker-binding policy',
      { identity: '\n  kind: worker-binding' },
      'only for a github-oidc policy',
    ],
    [
      // A development-only policy, so the production rule cannot be the one that refuses it.
      'a GitHub policy without an environment',
      {
        environments: ['development'],
        identity: base.identity.replace('  environment: production\n', ''),
      },
      'with dynamic cloudflare-deploy must bind identity.environment',
    ],
    [
      'a production policy on another ref',
      {
        identity: base.identity
          .replace('refs/heads/main]', 'refs/heads/release]')
          .replace('events: [push]', 'events: [push]\n  refs: [refs/heads/release]'),
      },
      'accepts only refs/heads/main',
    ],
    [
      // Development only, so the production rule cannot be the one that refuses it.
      'a non-production policy that accepts another ref',
      {
        environments: ['development'],
        identity: base.identity.replace(
          'events: [push]',
          'events: [push]\n  refs: [refs/heads/main, refs/heads/feature-x]'
        ),
      },
      'accepts only refs/heads/main',
    ],
    ['a lifetime above 1 hour', { grant: `${base.grant}\n    ttlSeconds: 7200` }, 'ttlSeconds'],
    [
      'maxActive above 3',
      { grant: base.grant.replace('maxActive: 1', 'maxActive: 4') },
      'maxActive is above 3',
    ],
    [
      'maxPerHour above 30',
      { grant: base.grant.replace('maxPerHour: 2', 'maxPerHour: 31') },
      'maxPerHour is above 30',
    ],
    [
      'maxPerRun above 64',
      { grant: base.grant.replace('maxPerHour: 2', 'maxPerHour: 2\n    maxPerRun: 65') },
      'does not match the policy schema',
    ],
    [
      'maxActive times maxPerRun above the environment share of 110 tokens',
      {
        grant: base.grant
          .replace('maxActive: 1', 'maxActive: 2')
          .replace('maxPerHour: 2', 'maxPerHour: 2\n    maxPerRun: 56'),
      },
      'maxActive times maxPerRun is above 110',
    ],
    [
      'more than 64 intended scripts',
      {
        grant: base.grant.replace(
          'intendedScripts: [x]',
          `intendedScripts: [${Array.from({ length: 65 }, (_, index) => `w${String(index)}`).join(', ')}]`
        ),
      },
      'does not match the policy schema',
    ],
    [
      'a group that creates API tokens',
      { grant: base.grant.replace('D1 Write', 'Account API Tokens Write') },
      'administers tokens or members',
    ],
    [
      'a group that manages members',
      { grant: base.grant.replace('D1 Write', 'Memberships Write') },
      'administers tokens or members',
    ],
    [
      'a zone group without zones',
      { grant: base.grant.replace('scope: account', 'scope: zone') },
      'needs zones',
    ],
    [
      'zones without a zone group',
      { grant: `${base.grant}\n    zones: ['${ZONE_ID}']` },
      'zones without a zone-scoped permission group',
    ],
    [
      'a group listed twice',
      {
        grant: base.grant.replace(
          'scope: account }',
          `scope: account }\n      - { id: '${D1_GROUP}', name: Again, scope: account }`
        ),
      },
      'lists a group twice',
    ],
    ['the grant listed twice', { grant: `${base.grant}${base.grant}` }, 'lists a grant twice'],
    [
      'a permission group by name only',
      { grant: base.grant.replace(`id: '${D1_GROUP}', `, '') },
      'does not match',
    ],
  ])('refuses %s', (_name, overrides, message) => {
    expect(() => load(policyFile(overrides))).toThrow(message);
  });

  it('refuses any policy that names a minting credential, whatever its identity', () => {
    expect(() => load(policyFile({ secrets: `[${CLOUDFLARE_MINTING_TOKEN_SECRET}]` }))).toThrow(
      'is a minting credential'
    );
    expect(() =>
      loadPolicies({
        'web.yaml': `
workload: web
environments: [production]
identity:
  kind: worker-binding
secrets: [${CLOUDFLARE_MINTING_TOKEN_SECRET}]
`,
      })
    ).toThrow('is a minting credential');
  });

  it('refuses a group whose id is pinned as forbidden, whatever its name', () => {
    expect(() =>
      loadPolicies(
        { 'ci-deploy-x.yaml': policyFile() },
        { cloudflareDeployPins: { ...TEST_PINS, forbiddenGroupIds: [D1_GROUP] } }
      )
    ).toThrow('is a forbidden group');
    // Filled at setup step 3; every pinned value is a permission-group or zone id.
    const pinned = [
      ...CLOUDFLARE_DEPLOY_PINS.forbiddenGroupIds,
      ...CLOUDFLARE_DEPLOY_PINS.allowedGroups.map(group => group.id),
      ...Object.values(CLOUDFLARE_DEPLOY_PINS.allowedZones).flat(),
      CLOUDFLARE_DEPLOY_PINS.scriptsWriteGroupId,
      CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.id,
    ];
    expect(pinned.every(id => /^[0-9a-f]{32}$/.test(id))).toBe(true);
    expect(CLOUDFLARE_DEPLOY_PINS.perWorkerScriptsGroup.name).toBe('Individual Workers Editor');
  });

  it.each<[string, CloudflareDeployPins, string]>([
    [
      'a group outside the allowed ones',
      { ...TEST_PINS, allowedGroups: [] },
      'is not an allowed deploy group',
    ],
    [
      'an allowed group under another scope',
      { ...TEST_PINS, allowedGroups: [{ id: D1_GROUP, name: 'D1 Write', scope: 'zone' }] },
      'is not an allowed deploy group',
    ],
  ])('refuses %s', (_name, pins, message) => {
    expect(() =>
      loadPolicies({ 'ci-deploy-x.yaml': policyFile() }, { cloudflareDeployPins: pins })
    ).toThrow(message);
  });

  it('refuses a zone that is not allowed in every environment the policy grants', () => {
    const zoned = policyFile({
      environments: ['production', 'development'],
      grant: `${base.grant.replace('scope: account', 'scope: zone')}\n    zones: ['${ZONE_ID}']`,
    });
    const pins: CloudflareDeployPins = {
      ...TEST_PINS,
      allowedGroups: [{ id: D1_GROUP, name: 'D1 Write', scope: 'zone' }],
      allowedZones: { development: [], production: [ZONE_ID] },
    };
    expect(() =>
      loadPolicies({ 'ci-deploy-x.yaml': zoned }, { cloudflareDeployPins: pins })
    ).toThrow(`zone ${ZONE_ID} is not an allowed development zone`);
    expect(() =>
      loadPolicies(
        { 'ci-deploy-x.yaml': zoned },
        {
          cloudflareDeployPins: {
            ...pins,
            allowedZones: { ...pins.allowedZones, development: [ZONE_ID] },
          },
        }
      )
    ).not.toThrow();
  });
});

describe('minting folder', () => {
  it('never returns a /ci/minting secret from the /ci read, and reads it alone non-recursively', async () => {
    const reads: URL[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'manager-access-token', expiresIn: 600 });
      }
      reads.push(url);
      const entry = (path: string, name: string, value: string, hidden = false) => ({
        id: `${path}/${name}`,
        secretKey: name,
        secretValue: value,
        version: 1,
        type: 'shared',
        secretPath: path,
        secretValueHidden: hidden,
      });
      return Response.json({
        secrets: [
          entry('/ci/ci-deploy-bouncer', 'BOUNCER_KEY', 'synthetic-bundle-value'),
          entry(MINTING_FOLDER, CLOUDFLARE_MINTING_TOKEN_SECRET, MINTING_CREDENTIAL),
          entry(`${MINTING_FOLDER}/old`, 'OLD', 'synthetic-old-minting-value'),
          entry(MINTING_FOLDER, 'HIDDEN', '', true),
        ],
      });
    });
    const client = new InfisicalClient(config.manager, () => signManagerAssertion(env, config));
    const folder = await client.readFolder('/ci', null);
    expect(folder).toMatchObject({ status: 'fresh', hidden: 0 });
    if (folder.status !== 'fresh') throw new Error('expected a read');
    expect(folder.entries.map(entry => `${entry.path}/${entry.name}`)).toEqual([
      '/ci/ci-deploy-bouncer/BOUNCER_KEY',
    ]);
    expect(JSON.stringify(folder)).not.toContain('minting');

    expect(await client.readMintingSecret(CLOUDFLARE_MINTING_TOKEN_SECRET)).toEqual({
      status: 'ok',
      value: MINTING_CREDENTIAL,
    });
    expect(reads[1].searchParams.get('secretPath')).toBe(MINTING_FOLDER);
    expect(reads[1].searchParams.get('recursive')).toBe('false');
    expect(await client.readMintingSecret('OLD')).toEqual({ status: 'missing' });
  });
});

describe('deploy token lifecycle indexes', () => {
  const lifecycleIndexes = [
    'deploy_token_workload_state_expires',
    'deploy_token_active_expires',
    'deploy_token_pending_expires',
    'deploy_token_owed_deletion',
    'deploy_token_unchecked_window',
    'deploy_token_prunable_end',
    'deploy_token_outcome_unknown',
  ];

  const deployTokenIndexes = () =>
    runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'deploy_token'"
        )
        .toArray()
        .map(row => row.name)
    );

  type QueryBuilder = {
    toSQL(): { sql: string; params: unknown[] };
  };

  const queryInfo = (build: (db: DeployTokenDatabase) => QueryBuilder) =>
    runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      const { sql, params } = build(db).toSQL();
      const plan = state.storage.sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...(params as SqlStorageValue[]))
        .toArray()
        .map(row => row.detail);
      return { sql, plan, bindings: params.length };
    });

  const expectIndexPlan = (plan: string[], ...indexes: string[]) => {
    const detail = plan.join('\n');
    for (const index of indexes) expect(detail).toContain(index);
    expect(detail).not.toContain('TEMP B-TREE');
    expect(detail).not.toMatch(/\bSCAN deploy_token\b(?! USING)/);
  };

  const expectQueryPlan = async (
    build: (db: DeployTokenDatabase) => QueryBuilder,
    expected: { indexes: string[]; bindings: number | [number, number] }
  ) => {
    const info = await queryInfo(build);
    expectIndexPlan(info.plan, ...expected.indexes);
    const [minBindings, maxBindings] = Array.isArray(expected.bindings)
      ? expected.bindings
      : [expected.bindings, expected.bindings];
    expect(info.bindings).toBeGreaterThanOrEqual(minBindings);
    expect(info.bindings).toBeLessThanOrEqual(maxBindings);
    return info;
  };

  it('creates the additive deploy token lifecycle indexes', async () => {
    expect(await deployTokenIndexes()).toEqual(expect.arrayContaining(lifecycleIndexes));
  });

  it('applies the lifecycle index migration once per schema version on upgrade and restart', async () => {
    expect(await deployTokenIndexes()).toEqual(expect.arrayContaining(lifecycleIndexes));
    const schemaVersion = await runInDurableObject(
      getDeployTokenStub(env, config),
      (_instance, state) => {
        for (const index of lifecycleIndexes) {
          state.storage.sql.exec(`DROP INDEX IF EXISTS ${index}`);
        }
        return state.storage.kv.get<number>('schema-version');
      }
    );
    expect(typeof schemaVersion).toBe('number');

    // A cold start at the current schema version skips migration DDL.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.abort('test restart')
    ).catch(() => undefined);
    for (const index of lifecycleIndexes) {
      expect(await deployTokenIndexes()).not.toContain(index);
    }

    // Downgrade the stored migration bookkeeping to the pre-index version: the next cold start
    // runs migration 0002 once and recreates the indexes.
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      state.storage.sql.exec(
        'DELETE FROM __drizzle_migrations WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)'
      );
      state.storage.kv.put('schema-version', (schemaVersion as number) - 1);
    });
    await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) =>
      state.abort('test migrate restart')
    ).catch(() => undefined);
    expect(await deployTokenIndexes()).toEqual(expect.arrayContaining(lifecycleIndexes));
  });

  it('uses the lifecycle indexes for alarm expiry, recovery, window, and limit queries', async () => {
    await expectQueryPlan(db => expireDeployTokensQuery(db, 0), {
      indexes: ['deploy_token_active_expires'],
      bindings: 2,
    });
    await expectQueryPlan(db => activeDeployTokensQuery(db), {
      indexes: ['deploy_token_active_expires'],
      bindings: 0,
    });
    await expectQueryPlan(db => nextExpiryQuery(db), {
      indexes: ['deploy_token_active_expires'],
      bindings: 0,
    });
    await expectQueryPlan(db => interruptedCreationsQuery(db, 0), {
      indexes: ['deploy_token_pending_expires'],
      bindings: 1,
    });
    await expectQueryPlan(db => pendingCreationsQuery(db), {
      indexes: ['deploy_token_pending_expires'],
      bindings: 0,
    });
    await expectQueryPlan(db => activeWorkloadTokensQuery(db, 'ci-deploy-bouncer', 0), {
      indexes: ['deploy_token_workload_state_expires'],
      bindings: 4,
    });
  });

  it('uses the partial owed-deletion, window, prune, and account-limit indexes', async () => {
    const alarm = await expectQueryPlan(db => owedDeletionsQuery(db, 0, 10), {
      indexes: ['deploy_token_owed_deletion'],
      bindings: [3, 4],
    });
    expect(alarm.sql).not.toContain('coalesce(');
    await expectQueryPlan(db => owedDeletionsQuery(db, Number.MAX_SAFE_INTEGER, 1), {
      indexes: ['deploy_token_owed_deletion'],
      bindings: [3, 4],
    });
    await expectQueryPlan(db => dueWindowCheckQuery(db, 0), {
      indexes: ['deploy_token_unchecked_window'],
      bindings: [3, 4],
    });
    await expectQueryPlan(db => nextWindowCheckQuery(db), {
      indexes: ['deploy_token_unchecked_window'],
      bindings: 1,
    });
    await expectQueryPlan(db => nextRowPruneQuery(db), {
      indexes: ['deploy_token_prunable_end'],
      bindings: 0,
    });
    await expectQueryPlan(db => pruneEndedDeployTokensQuery(db, 0), {
      indexes: ['deploy_token_prunable_end'],
      bindings: 1,
    });
    const accountLimit = await expectQueryPlan(db => accountLimitQuery(db, 0), {
      indexes: [
        'deploy_token_pending_expires',
        'deploy_token_active_expires',
        'deploy_token_owed_deletion',
      ],
      bindings: 1,
    });
    expect(accountLimit.plan.join('\n')).toContain('MULTI-INDEX OR');
  });

  it('computes the earliest scheduled window check from eligible rows', async () => {
    const now = 1_700_000_000_000;
    const tolerance = DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS;
    const results = await runInDurableObject(
      getDeployTokenStub(env, config),
      (_instance, state) => {
        const db = drizzle(state.storage, { schema });
        const base = {
          workload: 'ci-deploy-bouncer',
          caller: '{}',
          runId: '1',
          permissionSet: 'bouncer-deploy',
          createdAt: now,
          intendedScripts: '[]',
          intendedRoutes: '[]',
          zones: '[]',
        };
        const insert = (
          values: Partial<typeof schema.deployToken.$inferInsert> & {
            state: schema.DeployTokenState;
            expiresAt: number;
          }
        ) => {
          db.insert(schema.deployToken)
            .values({ ...base, ...values })
            .run();
        };
        const empty = nextWindowCheckQuery(db).get();

        insert({ slot: 1, state: 'pending', expiresAt: now });
        insert({ slot: 2, state: 'failed', expiresAt: now, endedAt: now - 1000 });
        insert({
          slot: 3,
          state: 'active',
          expiresAt: now,
          windowCheck: 'checked',
          windowCheckRetryAt: now - 1000,
        });
        insert({
          slot: 4,
          state: 'deleted',
          expiresAt: now,
          windowCheck: 'failed',
          endedAt: now - 5000,
        });
        const ineligibleOnly = nextWindowCheckQuery(db).get();

        state.storage.sql.exec('DELETE FROM deploy_token');
        insert({ slot: 5, state: 'active', expiresAt: now });
        const withoutEndedAt = nextWindowCheckQuery(db).get();

        state.storage.sql.exec('DELETE FROM deploy_token');
        insert({ slot: 6, state: 'deleted', expiresAt: now, endedAt: now - 1000 });
        const withEarlierEndedAt = nextWindowCheckQuery(db).get();

        state.storage.sql.exec('DELETE FROM deploy_token');
        insert({ slot: 7, state: 'active', expiresAt: now, endedAt: now + 1000 });
        const withLaterEndedAt = nextWindowCheckQuery(db).get();

        state.storage.sql.exec('DELETE FROM deploy_token');
        insert({
          slot: 8,
          state: 'active',
          expiresAt: now,
          windowCheckRetryAt: now + tolerance + 500,
        });
        const withLaterRetry = nextWindowCheckQuery(db).get();

        state.storage.sql.exec('DELETE FROM deploy_token');
        insert({
          slot: 9,
          state: 'active',
          expiresAt: now,
          windowCheckRetryAt: now + tolerance - 500,
        });
        const withEarlierRetry = nextWindowCheckQuery(db).get();

        state.storage.sql.exec('DELETE FROM deploy_token');
        insert({
          slot: 10,
          state: 'active',
          expiresAt: now + 3000,
          windowCheckRetryAt: now + 1000,
        });
        insert({
          slot: 11,
          state: 'deleted',
          expiresAt: now + 5000,
          endedAt: now,
        });
        insert({
          slot: 12,
          state: 'deleted',
          expiresAt: now + 1000,
          windowCheckRetryAt: now + 5000,
        });
        const multiple = nextWindowCheckQuery(db).get();

        return {
          empty,
          ineligibleOnly,
          withoutEndedAt,
          withEarlierEndedAt,
          withLaterEndedAt,
          withLaterRetry,
          withEarlierRetry,
          multiple,
        };
      }
    );
    expect(results).toEqual({
      empty: { at: null },
      ineligibleOnly: { at: null },
      withoutEndedAt: { at: now + tolerance },
      withEarlierEndedAt: { at: now - 1000 + tolerance },
      withLaterEndedAt: { at: now + tolerance },
      withLaterRetry: { at: now + tolerance + 500 },
      withEarlierRetry: { at: now + tolerance },
      multiple: { at: now + tolerance },
    });
  });

  it('marks active unowed tokens expired at the exact expiry boundary', async () => {
    const now = 1_700_000_000_000;
    const rows = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      state.storage.sql.exec('DELETE FROM deploy_token');
      const base = {
        workload: 'ci-deploy-bouncer',
        caller: '{}',
        runId: '1',
        permissionSet: 'bouncer-deploy',
        createdAt: now - 1000,
        intendedScripts: '[]',
        intendedRoutes: '[]',
        zones: '[]',
      };
      db.insert(schema.deployToken)
        .values([
          { ...base, slot: 1, state: 'active', expiresAt: now - 1 },
          { ...base, slot: 2, state: 'active', expiresAt: now },
          { ...base, slot: 3, state: 'active', expiresAt: now + 1 },
          {
            ...base,
            slot: 4,
            state: 'active',
            expiresAt: now,
            deleteCause: 'caller',
          },
          { ...base, slot: 5, state: 'pending', expiresAt: now },
        ])
        .run();
      expireDeployTokensQuery(db, now).run();
      return db
        .select({ slot: schema.deployToken.slot, deleteCause: schema.deployToken.deleteCause })
        .from(schema.deployToken)
        .orderBy(schema.deployToken.slot)
        .all();
    });
    expect(rows).toEqual([
      { slot: 1, deleteCause: 'expired' },
      { slot: 2, deleteCause: 'expired' },
      { slot: 3, deleteCause: null },
      { slot: 4, deleteCause: 'caller' },
      { slot: 5, deleteCause: null },
    ]);
  });

  it('counts owed deletions with unset and set retry times in the account limit', async () => {
    const now = 1_700_000_000_000;
    const counts = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      state.storage.sql.exec('DELETE FROM deploy_token');
      const base = {
        workload: 'ci-deploy-bouncer',
        caller: '{}',
        runId: '1',
        permissionSet: 'bouncer-deploy',
        createdAt: now,
        expiresAt: now - 1000,
        intendedScripts: '[]',
        intendedRoutes: '[]',
        zones: '[]',
      };
      db.insert(schema.deployToken)
        .values([
          {
            ...base,
            slot: 1,
            tokenId: 't1',
            state: 'active',
            deleteCause: 'expired',
            deleteRetryAt: null,
          },
          {
            ...base,
            slot: 2,
            tokenId: 't2',
            state: 'failed',
            deleteCause: 'expired',
            deleteRetryAt: null,
          },
          {
            ...base,
            slot: 3,
            tokenId: 't3',
            state: 'deleted',
            deleteCause: null,
            deleteRetryAt: null,
          },
        ])
        .run();
      const unsetRetry = accountLimitQuery(db, now + 1000).get();
      db.insert(schema.deployToken)
        .values([
          {
            ...base,
            slot: 4,
            tokenId: 't4',
            state: 'active',
            deleteCause: 'caller',
            deleteRetryAt: now + 3600_000,
          },
          {
            ...base,
            slot: 5,
            tokenId: 't5',
            state: 'failed',
            deleteCause: 'expired',
            deleteRetryAt: 0,
          },
          {
            ...base,
            slot: 6,
            tokenId: 't6',
            state: 'deleted',
            deleteCause: null,
            deleteRetryAt: 0,
          },
        ])
        .run();
      const withRetry = accountLimitQuery(db, now + 1000).get();
      return { unsetRetry, withRetry };
    });
    expect(counts).toEqual({
      unsetRetry: { outstanding: 2 },
      withRetry: { outstanding: 4 },
    });
  });

  it('orders owed deletions by unset retry time, then retry time and slot, within the limit', async () => {
    const dueBy = 2000;
    const slots = await runInDurableObject(getDeployTokenStub(env, config), (_instance, state) => {
      const db = drizzle(state.storage, { schema });
      state.storage.sql.exec('DELETE FROM deploy_token');
      const base = {
        workload: 'ci-deploy-bouncer',
        caller: '{}',
        runId: '1',
        permissionSet: 'bouncer-deploy',
        createdAt: 0,
        expiresAt: 0,
        intendedScripts: '[]',
        intendedRoutes: '[]',
        zones: '[]',
      };
      const rows = [
        {
          ...base,
          slot: 1,
          tokenId: 't1',
          state: 'active' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: 1500,
        },
        {
          ...base,
          slot: 2,
          tokenId: 't2',
          state: 'failed' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: 500,
        },
        {
          ...base,
          slot: 3,
          tokenId: 't3',
          state: 'active' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: null,
        },
        {
          ...base,
          slot: 4,
          tokenId: 't4',
          state: 'failed' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: 500,
        },
        {
          ...base,
          slot: 5,
          tokenId: 't5',
          state: 'active' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: dueBy,
        },
        {
          ...base,
          slot: 6,
          tokenId: 't6',
          state: 'failed' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: null,
        },
        {
          ...base,
          slot: 7,
          tokenId: 't7',
          state: 'active' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: dueBy + 1,
        },
        {
          ...base,
          slot: 8,
          tokenId: null,
          state: 'failed' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: null,
        },
        {
          ...base,
          slot: 9,
          tokenId: 't9',
          state: 'deleted' as const,
          deleteCause: 'expired' as const,
          deleteRetryAt: null,
        },
        {
          ...base,
          slot: 10,
          tokenId: 't10',
          state: 'active' as const,
          deleteCause: null,
          deleteRetryAt: null,
        },
      ];
      for (let i = 0; i < rows.length; i += 5) {
        db.insert(schema.deployToken)
          .values(rows.slice(i, i + 5))
          .run();
      }
      return {
        all: owedDeletionsQuery(db, dueBy, 10)
          .all()
          .map(row => row.slot),
        limited: owedDeletionsQuery(db, dueBy, 3)
          .all()
          .map(row => row.slot),
      };
    });
    expect(slots).toEqual({
      all: [3, 6, 2, 4, 1, 5],
      limited: [3, 6, 2],
    });
  });
});
