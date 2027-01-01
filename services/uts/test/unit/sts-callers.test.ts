import { createExecutionContext } from 'cloudflare:test';
import {
  STS_ISSUERS,
  STS_SCOPE_REGISTRY,
  STS_UTS_PAT_LOOKUP,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import {
  DISCORD_RUN_STREAM_PATHS,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
  UTS_ACCOUNT_AUDIENCE,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_SCOPE,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_ENDPOINTS,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_PAT_LOOKUP_PATH,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UTS_SIGNUP_JA4_SCOPE,
  UTS_SUBJECT_OPERATIONS,
  UTS_TOKEN_EXCHANGE_ACTOR,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  type UtsEnvironment,
  type UtsPatLookupResult,
} from '@kilocode/uts-contracts';
import { JWKS_JITTER, JWKS_RETRY_MS, type JwksSource } from '@kilocode/verify';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import type { StsCallerVerifier } from '../../src/exchange/endpoint';
import { handleRequest } from '../../src/http';
import { hexOfHash } from '../pat-format-support';
import { EXA_SEARCH_PAT_TARGET, handlePatLookup } from '../../src/pat/http';
import { type PatRow, lookupPatHash } from '../../src/pat/lookup';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import { env } from '../runtime/test-env';

const { scope: UTS_PAT_LOOKUP_SCOPE } = STS_UTS_PAT_LOOKUP;
const KID = 'sts-test-0';
const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'EdDSA', use: 'sig' };

const served: JwksSource = async () => ({ body: { keys: [jwk] }, age: null, oldestAge: null });
const unreachable: JwksSource = async () => {
  throw new Error('connection refused');
};
const keySetOf =
  (keys: () => readonly JWK[]): JwksSource =>
  async () => ({
    body: { keys: keys() },
    age: null,
    oldestAge: null,
  });

function configFor(environment: UtsEnvironment): UtsConfig {
  return {
    environment,
    endpoints: UTS_ENDPOINTS[environment],
    jurisdiction: environment === 'development' ? 'none' : 'eu',
    relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
  };
}

async function stsToken(
  workload: string,
  scope: string,
  options: {
    environment?: StsEnvironment;
    audience?: string;
    foreignKey?: boolean;
    issuer?: string;
    kid?: string;
    key?: typeof pair.privateKey;
    payloadPad?: number;
    headerPad?: number;
  } = {}
): Promise<string> {
  const environment = options.environment ?? 'development';
  const key =
    options.key ??
    (options.foreignKey
      ? (await generateKeyPair('EdDSA', { crv: 'Ed25519' })).privateKey
      : pair.privateKey);
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    client_id: workload,
    req: workload,
    scope,
    env: environment,
    ...(options.payloadPad ? { pad: 'x'.repeat(options.payloadPad) } : {}),
  })
    .setProtectedHeader({
      alg: 'EdDSA',
      typ: 'at+jwt',
      kid: options.kid ?? KID,
      ...(options.headerPad ? { pad: 'x'.repeat(options.headerPad) } : {}),
    })
    .setIssuer(options.issuer ?? STS_ISSUERS[environment])
    .setAudience(options.audience ?? 'uts')
    .setSubject(`service:${workload}`)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(key);
}

const callers = (environment: UtsEnvironment, jwks: JwksSource = served) =>
  deployedStsCallers(configFor(environment), createExecutionContext(), () => jwks);

/** The exchange check of an environment that offers the exchange. */
function exchangeOf(checks: { stsCallers: StsCallerVerifier | null }): StsCallerVerifier {
  if (checks.stsCallers === null) throw new Error('this environment offers no exchange');
  return checks.stsCallers;
}

afterEach(() => {
  resetStsCallerVerifier();
});

describe('deployed STS callers', () => {
  it('accepts every registered audience-uts STS scope and the runtime-mint exception', async () => {
    const { botTokenCallers } = callers('development');
    const scopes = [
      ...(STS_SCOPE_REGISTRY[UTS_ACCOUNT_AUDIENCE]?.scopes ?? []),
      SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
    ];
    expect(scopes).toContain('uts:tickets.redeem');
    for (const scope of new Set(scopes)) {
      const token = await stsToken('web', scope);
      expect(await botTokenCallers(`Bearer ${token}`, scope)).toEqual({
        status: 'verified',
        workload: 'web',
      });
    }
  });

  it('refuses a token naming a foreign issuer', async () => {
    const foreign = 'http://127.0.0.1:8826';
    const { serviceTokens } = callers('development');
    const token = await stsToken('web', UTS_AUTHORITY_SCOPE, { issuer: foreign });
    expect(await serviceTokens(`Bearer ${token}`, UTS_AUTHORITY_SCOPE)).not.toMatchObject({
      status: 'verified',
    });
  });

  it('admits the web app on every internal route scope', async () => {
    for (const scope of [UTS_AUTHORITY_SCOPE, 'uts:subjects.revoke']) {
      const token = await stsToken('web', scope);
      expect(await callers('development').serviceTokens(`Bearer ${token}`, scope)).toEqual({
        status: 'verified',
        workload: 'web',
      });
    }
  });

  it.each(['development', 'production'] as const)(
    'admits only an exact Web sign-up JA4 credential in %s',
    async environment => {
      const { serviceTokens } = callers(environment);
      const scope = UTS_SIGNUP_JA4_SCOPE;
      const web = await stsToken('web', scope, { environment });
      expect(await serviceTokens(`Bearer ${web}`, scope)).toEqual({
        status: 'verified',
        workload: 'web',
      });
      const other = await stsToken('cloud-agent-next', scope, { environment });
      expect(await serviceTokens(`Bearer ${other}`, scope)).toEqual({
        status: 'workload_refused',
        workload: 'cloud-agent-next',
      });
      const broader = await stsToken('web', `${scope} ${UTS_ACCOUNT_CHECK_SCOPE}`, {
        environment,
      });
      expect(await serviceTokens(`Bearer ${broader}`, scope)).not.toMatchObject({
        status: 'verified',
      });
    }
  );

  it.each(['development', 'production'] as const)(
    'admits only the declared workload for each Discord stream scope in %s',
    async environment => {
      for (const [path, expected] of [
        ['/internal/discord-stream/register', 'cloud-agent-next'],
        ['/internal/discord-stream/issue', 'web'],
        ['/internal/discord-stream/redeem', 'cloud-agent-next'],
      ] as const) {
        const scope = DISCORD_RUN_STREAM_PATHS[path];
        const other = expected === 'web' ? 'cloud-agent-next' : 'web';
        const token = await stsToken(expected, scope, { environment });
        expect(await callers(environment).serviceTokens(`Bearer ${token}`, scope)).toEqual({
          status: 'verified',
          workload: expected,
        });
        resetStsCallerVerifier();
        const wrong = await stsToken(other, scope, { environment });
        expect(await callers(environment).serviceTokens(`Bearer ${wrong}`, scope)).toEqual({
          status: 'workload_refused',
          workload: other,
        });
        resetStsCallerVerifier();
        const broader = await stsToken(expected, `${scope} ${UTS_ACCOUNT_CHECK_SCOPE}`, {
          environment,
        });
        const broaderResult = await callers(environment).serviceTokens(`Bearer ${broader}`, scope);
        expect(broaderResult).not.toMatchObject({ status: 'verified' });
        resetStsCallerVerifier();
      }
    }
  );

  it('refuses a missing credential, another scope, another audience and a foreign key', async () => {
    const { serviceTokens } = callers('development');
    expect(await serviceTokens(null, UTS_AUTHORITY_SCOPE)).toEqual({ status: 'missing' });
    const other = await stsToken('web', UTS_ACCOUNT_IMPORT_SCOPE);
    expect(await serviceTokens(`Bearer ${other}`, UTS_AUTHORITY_SCOPE)).toEqual({
      status: 'insufficient_scope',
    });
    const audience = await stsToken('web', UTS_AUTHORITY_SCOPE, { audience: 'uts-feed' });
    expect(await serviceTokens(`Bearer ${audience}`, UTS_AUTHORITY_SCOPE)).not.toEqual(
      expect.objectContaining({ status: 'verified' })
    );
    const forged = await stsToken('web', UTS_AUTHORITY_SCOPE, { foreignKey: true });
    expect(await serviceTokens(`Bearer ${forged}`, UTS_AUTHORITY_SCOPE)).toEqual({
      status: 'invalid',
    });
  });

  it('admits Web for consent retirement, account import or read and authority writes in production', async () => {
    for (const scope of [
      UTS_ACCOUNT_IMPORT_SCOPE,
      UTS_ACCOUNT_CHECK_SCOPE,
      UTS_WORK_GRANT_REVOKE_SCOPE,
      UTS_AUTHORITY_SCOPE,
      UTS_SUBJECT_OPERATIONS.revoke.scope,
    ]) {
      const token = await stsToken('web', scope, { environment: 'production' });
      expect(await callers('production').serviceTokens(`Bearer ${token}`, scope)).toEqual({
        status: 'verified',
        workload: 'web',
      });
      resetStsCallerVerifier();
    }
  });

  it('admits only the Web workload in production for the audited git-forge migration', async () => {
    const scope = UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE;
    const production = await stsToken('web', scope, { environment: 'production' });
    expect(await callers('production').serviceTokens(`Bearer ${production}`, scope)).toEqual({
      status: 'verified',
      workload: 'web',
    });
    resetStsCallerVerifier();
    const intruder = await stsToken('security-auto-analysis', scope, { environment: 'production' });
    expect(await callers('production').serviceTokens(`Bearer ${intruder}`, scope)).toEqual({
      status: 'workload_refused',
      workload: 'security-auto-analysis',
    });
  });

  it('admits only the exact Web revoke scope in the configured environment', async () => {
    const mismatched = await stsToken('web', UTS_ACCOUNT_CHECK_SCOPE, {
      environment: 'production',
    });
    expect(
      await callers('production').serviceTokens(`Bearer ${mismatched}`, UTS_WORK_GRANT_REVOKE_SCOPE)
    ).toMatchObject({ status: 'insufficient_scope' });
  });

  it('refuses another workload in production', async () => {
    const { serviceTokens } = callers('production');
    for (const scope of [UTS_ACCOUNT_IMPORT_SCOPE, UTS_ACCOUNT_CHECK_SCOPE]) {
      const intruder = await stsToken('cloud-agent', scope, { environment: 'production' });
      expect(await serviceTokens(`Bearer ${intruder}`, scope)).toEqual({
        status: 'workload_refused',
        workload: 'cloud-agent',
      });
      resetStsCallerVerifier();
    }
  });

  it.each(['development', 'production'] as const)(
    'admits exactly notifications and the web app on the grant liveness read in %s',
    async environment => {
      for (const workload of ['notifications', 'web']) {
        const token = await stsToken(workload, UTS_GRANTS_LIVE_SCOPE, { environment });
        expect(
          await callers(environment).serviceTokens(`Bearer ${token}`, UTS_GRANTS_LIVE_SCOPE)
        ).toEqual({ status: 'verified', workload });
        resetStsCallerVerifier();
      }
      const intruder = await stsToken('cloud-agent', UTS_GRANTS_LIVE_SCOPE, { environment });
      expect(
        await callers(environment).serviceTokens(`Bearer ${intruder}`, UTS_GRANTS_LIVE_SCOPE)
      ).toEqual({ status: 'workload_refused', workload: 'cloud-agent' });
      resetStsCallerVerifier();
      const notifications = await stsToken('notifications', UTS_AUTHORITY_SCOPE, { environment });
      expect(
        await callers(environment).serviceTokens(`Bearer ${notifications}`, UTS_AUTHORITY_SCOPE)
      ).toEqual({ status: 'workload_refused', workload: 'notifications' });
    }
  );

  it('requires the token scope to be exactly the production route scope', async () => {
    const importToken = await stsToken('web', UTS_ACCOUNT_IMPORT_SCOPE, {
      environment: 'production',
    });
    expect(
      await callers('production').serviceTokens(`Bearer ${importToken}`, UTS_ACCOUNT_CHECK_SCOPE)
    ).toEqual({ status: 'insufficient_scope' });
  });

  it('refuses a workload the environment does not list, by workload', async () => {
    const intruder = await stsToken('cloud-agent', UTS_AUTHORITY_SCOPE);
    expect(
      await callers('development').serviceTokens(`Bearer ${intruder}`, UTS_AUTHORITY_SCOPE)
    ).toEqual({ status: 'workload_refused', workload: 'cloud-agent' });
  });

  it('hands the bot-token route any service workload on its scope, in every environment, and leaves the allow-list to its policies', async () => {
    for (const environment of ['production', 'development'] as const) {
      const watch = await stsToken('bouncer-watch', UTS_BOT_TOKEN_MINT_SCOPE, { environment });
      expect(
        await callers(environment).botTokenCallers(`Bearer ${watch}`, UTS_BOT_TOKEN_MINT_SCOPE)
      ).toEqual({ status: 'verified', workload: 'bouncer-watch' });
      resetStsCallerVerifier();
    }
    const { botTokenCallers, serviceTokens } = callers('development');
    const other = await stsToken('bouncer-watch', UTS_AUTHORITY_SCOPE);
    expect(await botTokenCallers(`Bearer ${other}`, UTS_BOT_TOKEN_MINT_SCOPE)).toEqual({
      status: 'insufficient_scope',
    });
    // The bot scope does not open the web app's routes to the workload.
    const watch = await stsToken('bouncer-watch', UTS_BOT_TOKEN_MINT_SCOPE);
    expect(await serviceTokens(`Bearer ${watch}`, UTS_BOT_TOKEN_MINT_SCOPE)).toEqual({
      status: 'workload_refused',
      workload: 'bouncer-watch',
    });
  });

  it.each(['production', 'development'] as const)(
    'admits only the exchange actors and scopes configured for %s',
    async environment => {
      const stsCallers = exchangeOf(callers(environment));
      const broker = await stsToken(UTS_TOKEN_EXCHANGE_ACTOR, UTS_TOKEN_EXCHANGE_STS_SCOPE, {
        environment,
      });
      expect(await stsCallers(broker)).toEqual({
        status: 'verified',
        caller: { workload: UTS_TOKEN_EXCHANGE_ACTOR, scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
      });
      const otherScope = await stsToken(UTS_TOKEN_EXCHANGE_ACTOR, UTS_AUTHORITY_SCOPE, {
        environment,
      });
      expect(await stsCallers(otherScope)).toEqual({ status: 'invalid' });
      const web = await stsToken('web', UTS_TOKEN_EXCHANGE_STS_SCOPE, { environment });
      expect(await stsCallers(web)).toEqual({
        status: 'verified',
        caller: { workload: 'web', scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
      });
    }
  );

  it.each(['production', 'development'] as const)(
    'admits Cloud Agent exchange and renewal without admitting its other internal calls in %s',
    async environment => {
      const checks = callers(environment);
      const exchange = await stsToken(UTS_RUNTIME_DELEGATION_ACTOR, UTS_TOKEN_EXCHANGE_STS_SCOPE, {
        environment,
      });
      expect(await exchangeOf(checks)(exchange)).toEqual({
        status: 'verified',
        caller: { workload: UTS_RUNTIME_DELEGATION_ACTOR, scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
      });
      const renew = await stsToken(UTS_RUNTIME_DELEGATION_ACTOR, UTS_RUNTIME_DELEGATION_STS_SCOPE, {
        environment,
      });
      expect(
        await checks.runtimeDelegationCallers(`Bearer ${renew}`, UTS_RUNTIME_DELEGATION_STS_SCOPE)
      ).toEqual({ status: 'verified', workload: UTS_RUNTIME_DELEGATION_ACTOR });
      const broker = await stsToken(UTS_TOKEN_EXCHANGE_ACTOR, UTS_RUNTIME_DELEGATION_STS_SCOPE, {
        environment,
      });
      expect(
        await checks.runtimeDelegationCallers(`Bearer ${broker}`, UTS_RUNTIME_DELEGATION_STS_SCOPE)
      ).toEqual({ status: 'workload_refused', workload: UTS_TOKEN_EXCHANGE_ACTOR });
      expect(
        await checks.serviceTokens(`Bearer ${renew}`, UTS_RUNTIME_DELEGATION_STS_SCOPE)
      ).toEqual({
        status: 'workload_refused',
        workload: UTS_RUNTIME_DELEGATION_ACTOR,
      });
    }
  );

  it('isolates unknown-kid refresh cooldowns between exchange, internal, and operator lanes', async () => {
    const rotated = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const rotatedKid = 'sts-test-1';
    const rotatedJwk: JWK = {
      ...(await exportJWK(rotated.publicKey)),
      kid: rotatedKid,
      alg: 'EdDSA',
      use: 'sig',
    };
    let keys: JWK[] = [jwk];
    const checks = callers(
      'production',
      keySetOf(() => keys)
    );
    const exchange = exchangeOf(checks);
    const operatorScopes = [UTS_KEYS_REVOKE_KID_SCOPE, UTS_RECOVERY_CLEAR_SCOPE];
    const preloadExchange = await stsToken(UTS_TOKEN_EXCHANGE_ACTOR, UTS_TOKEN_EXCHANGE_STS_SCOPE, {
      environment: 'production',
    });
    expect(await exchange(preloadExchange)).toMatchObject({ status: 'verified' });
    const preloadInternal = await stsToken('web', UTS_AUTHORITY_SCOPE, {
      environment: 'production',
    });
    expect(await checks.serviceTokens(`Bearer ${preloadInternal}`, UTS_AUTHORITY_SCOPE)).toEqual({
      status: 'verified',
      workload: 'web',
    });
    for (const scope of operatorScopes) {
      const preloadOperator = await stsToken('web', scope, { environment: 'production' });
      expect(await checks.serviceTokens(`Bearer ${preloadOperator}`, scope)).toEqual({
        status: 'verified',
        workload: 'web',
      });
    }

    const stranger = await stsToken(UTS_TOKEN_EXCHANGE_ACTOR, UTS_TOKEN_EXCHANGE_STS_SCOPE, {
      environment: 'production',
      kid: 'stranger',
    });
    expect(await exchange(stranger)).toEqual({ status: 'invalid' });

    keys = [rotatedJwk];
    const rotatedInternal = await stsToken('web', UTS_AUTHORITY_SCOPE, {
      environment: 'production',
      kid: rotatedKid,
      key: rotated.privateKey,
    });
    expect(await checks.serviceTokens(`Bearer ${rotatedInternal}`, UTS_AUTHORITY_SCOPE)).toEqual({
      status: 'verified',
      workload: 'web',
    });
    for (const scope of operatorScopes) {
      const rotatedOperator = await stsToken('web', scope, {
        environment: 'production',
        kid: rotatedKid,
        key: rotated.privateKey,
      });
      expect(await checks.serviceTokens(`Bearer ${rotatedOperator}`, scope)).toEqual({
        status: 'verified',
        workload: 'web',
      });
    }
  });

  it('isolates unknown-kid refresh cooldowns between internal and break-glass operator lanes', async () => {
    const rotated = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const rotatedKid = 'sts-test-1';
    const rotatedJwk: JWK = {
      ...(await exportJWK(rotated.publicKey)),
      kid: rotatedKid,
      alg: 'EdDSA',
      use: 'sig',
    };
    let keys: JWK[] = [jwk];
    const checks = callers(
      'production',
      keySetOf(() => keys)
    );
    const preloadInternal = await stsToken('web', UTS_AUTHORITY_SCOPE, {
      environment: 'production',
    });
    expect(await checks.serviceTokens(`Bearer ${preloadInternal}`, UTS_AUTHORITY_SCOPE)).toEqual({
      status: 'verified',
      workload: 'web',
    });
    const preloadOperator = await stsToken('web', UTS_KEYS_REVOKE_KID_SCOPE, {
      environment: 'production',
    });
    expect(
      await checks.serviceTokens(`Bearer ${preloadOperator}`, UTS_KEYS_REVOKE_KID_SCOPE)
    ).toEqual({ status: 'verified', workload: 'web' });

    const stranger = await stsToken('web', UTS_AUTHORITY_SCOPE, {
      environment: 'production',
      kid: 'stranger',
    });
    expect(await checks.serviceTokens(`Bearer ${stranger}`, UTS_AUTHORITY_SCOPE)).toEqual({
      status: 'invalid',
    });

    keys = [rotatedJwk];
    const rotatedOperator = await stsToken('web', UTS_KEYS_REVOKE_KID_SCOPE, {
      environment: 'production',
      kid: rotatedKid,
      key: rotated.privateKey,
    });
    expect(
      await checks.serviceTokens(`Bearer ${rotatedOperator}`, UTS_KEYS_REVOKE_KID_SCOPE)
    ).toEqual({ status: 'verified', workload: 'web' });
  });

  it('isolates WaiterGate saturation between exchange and internal/operator lanes', async () => {
    const heldAnswer = Promise.withResolvers<Awaited<ReturnType<JwksSource>>>();
    let calls = 0;
    const source: JwksSource = async () => {
      calls += 1;
      if (calls === 1) return await heldAnswer.promise;
      return { body: { keys: [jwk] }, age: null, oldestAge: null };
    };
    const checks = callers('production', source);
    const exchange = exchangeOf(checks);
    const broker = await stsToken(UTS_TOKEN_EXCHANGE_ACTOR, UTS_TOKEN_EXCHANGE_STS_SCOPE, {
      environment: 'production',
    });
    const owner = exchange(broker);
    expect(calls).toBe(1);
    const waiters = Array.from({ length: 130 }, () => exchange(broker));
    const pending = [owner, ...waiters];
    try {
      for (const result of await Promise.all(waiters.slice(128))) {
        expect(result).toEqual({ status: 'unavailable' });
      }
      expect(calls).toBe(1);
      const internal = await stsToken('web', UTS_AUTHORITY_SCOPE, {
        environment: 'production',
      });
      expect(await checks.serviceTokens(`Bearer ${internal}`, UTS_AUTHORITY_SCOPE)).toEqual({
        status: 'verified',
        workload: 'web',
      });
      const operator = await stsToken('web', UTS_KEYS_REVOKE_KID_SCOPE, {
        environment: 'production',
      });
      expect(await checks.serviceTokens(`Bearer ${operator}`, UTS_KEYS_REVOKE_KID_SCOPE)).toEqual({
        status: 'verified',
        workload: 'web',
      });
    } finally {
      heldAnswer.resolve({ body: { keys: [jwk] }, age: null, oldestAge: null });
      await Promise.allSettled(pending);
    }
  }, 10_000);

  it('isolates WaiterGate saturation between internal and break-glass operator lanes', async () => {
    const heldAnswer = Promise.withResolvers<Awaited<ReturnType<JwksSource>>>();
    let keys: JWK[] = [jwk];
    let calls = 0;
    const source: JwksSource = async () => {
      calls += 1;
      if (calls === 3) return await heldAnswer.promise;
      return { body: { keys }, age: null, oldestAge: null };
    };
    const checks = callers('production', source);
    const preloadInternal = await stsToken('web', UTS_AUTHORITY_SCOPE, {
      environment: 'production',
    });
    expect(await checks.serviceTokens(`Bearer ${preloadInternal}`, UTS_AUTHORITY_SCOPE)).toEqual({
      status: 'verified',
      workload: 'web',
    });
    const preloadOperator = await stsToken('web', UTS_KEYS_REVOKE_KID_SCOPE, {
      environment: 'production',
    });
    expect(
      await checks.serviceTokens(`Bearer ${preloadOperator}`, UTS_KEYS_REVOKE_KID_SCOPE)
    ).toEqual({ status: 'verified', workload: 'web' });
    expect(calls).toBe(2);

    const stranger = await stsToken('web', UTS_AUTHORITY_SCOPE, {
      environment: 'production',
      kid: 'stranger',
    });
    const owner = checks.serviceTokens(`Bearer ${stranger}`, UTS_AUTHORITY_SCOPE);
    expect(calls).toBe(3);
    const waiters = Array.from({ length: 130 }, () =>
      checks.serviceTokens(`Bearer ${stranger}`, UTS_AUTHORITY_SCOPE)
    );
    const pending = [owner, ...waiters];
    try {
      for (const result of await Promise.all(waiters.slice(128))) {
        expect(result).toMatchObject({ status: 'unavailable' });
      }
      expect(calls).toBe(3);
      const rotated = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
      const rotatedKid = 'sts-test-1';
      keys = [
        { ...(await exportJWK(rotated.publicKey)), kid: rotatedKid, alg: 'EdDSA', use: 'sig' },
      ];
      const rotatedOperator = await stsToken('web', UTS_KEYS_REVOKE_KID_SCOPE, {
        environment: 'production',
        kid: rotatedKid,
        key: rotated.privateKey,
      });
      expect(
        await checks.serviceTokens(`Bearer ${rotatedOperator}`, UTS_KEYS_REVOKE_KID_SCOPE)
      ).toEqual({ status: 'verified', workload: 'web' });
    } finally {
      heldAnswer.resolve({ body: { keys }, age: null, oldestAge: null });
      await Promise.allSettled(pending);
    }
  }, 10_000);

  it('fails closed with unavailable and the wait verify names while the STS key set cannot be read', async () => {
    const { serviceTokens } = callers('development', unreachable);
    const stsCallers = exchangeOf(callers('development', unreachable));
    const web = await stsToken('web', UTS_AUTHORITY_SCOPE);
    const check = await serviceTokens(`Bearer ${web}`, UTS_AUTHORITY_SCOPE);
    if (check.status !== 'unavailable')
      throw new Error(`expected unavailable, got ${check.status}`);
    // verify names what is left of its wait (at most JWKS_RETRY_MS plus JWKS_JITTER), never the
    // fixed default.
    expect(check.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(check.retryAfterSeconds).toBeLessThanOrEqual(
      Math.ceil((JWKS_RETRY_MS * (1 + JWKS_JITTER)) / 1000)
    );
    const broker = await stsToken(UTS_TOKEN_EXCHANGE_ACTOR, UTS_TOKEN_EXCHANGE_STS_SCOPE);
    expect(await stsCallers(broker)).toEqual({ status: 'unavailable' });
  });
});

describe('the PAT lookup HTTP boundary', () => {
  const hash = '1a'.repeat(32);
  const unknown = '2b'.repeat(32);
  const audienceMismatch = '3c'.repeat(32);
  const scopeMismatch = '4d'.repeat(32);
  const expired = '5e'.repeat(32);

  function request(token: string | null, body: BodyInit = JSON.stringify({ hash })): Request {
    return new Request(`https://uts.example.test${UTS_PAT_LOOKUP_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      body,
    });
  }

  const productionLookup = () => ({
    environment: 'production' as const,
    callers: callers('production').patLookupCallers,
  });

  async function tokenAtAuthorizationLength(length: number): Promise<string> {
    const target = length - 'Bearer '.length;
    for (let headerPad = 0; headerPad <= 3; headerPad++) {
      let low = 0;
      let high = target;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const token = await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, {
          environment: 'production',
          payloadPad: mid,
          headerPad,
        });
        if (token.length === target) return token;
        if (token.length < target) low = mid + 1;
        else high = mid - 1;
      }
    }
    throw new Error(`cannot build an Authorization header of length ${length}`);
  }

  it.each([8_193, 12_000, 16_384])(
    'admits a valid STS Authorization header of length %i and invokes lookup',
    async length => {
      const token = await tokenAtAuthorizationLength(length);
      const req = request(token);
      expect(req.headers.get('authorization')).toHaveLength(length);
      const lookup = vi.fn(async () => ({ status: 'not_found' as const }));
      const response = await handlePatLookup(req, { ...productionLookup(), lookup });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ status: 'not_found' });
      expect(lookup).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects an Authorization header one character above 16,384 before verifying or lookup', async () => {
    const req = request('x'.repeat(16_385 - 'Bearer '.length));
    expect(req.headers.get('authorization')).toHaveLength(16_385);
    const verify = vi.fn(async () => ({ status: 'verified' as const, workload: 'ai-gateway' }));
    const lookup = vi.fn(async () => ({ status: 'not_found' as const }));
    const response = await handlePatLookup(req, {
      environment: 'production',
      callers: verify,
      lookup,
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      'Bearer realm="uts", error="invalid_token"'
    );
    expect(await response.json()).toEqual({ error: 'invalid_token' });
    expect(verify).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(['production'] as const)(
    'serves the %s Gateway only its own live PATs',
    async environment => {
      const token = await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { environment });
      const audience = KILO_GATEWAY_AUDIENCE;
      const scope = KILO_GATEWAY_INFERENCE_SCOPE;
      const row: PatRow = {
        patId: crypto.randomUUID(),
        accountId: 'oauth/test-subject',
        audience,
        scope,
        orgId: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      };
      const rows: Record<string, PatRow> = {
        [hash]: row,
        [audienceMismatch]: { ...row, audience: 'uts' },
        [scopeMismatch]: { ...row, scope: 'uts:probe.read' },
        [expired]: { ...row, expiresAt: new Date(0) },
      };
      const find = (value: string) =>
        handlePatLookup(request(token, JSON.stringify({ hash: value })), {
          environment,
          callers: callers(environment).patLookupCallers,
          lookup: (key, target) =>
            lookupPatHash(
              key,
              async bytes => {
                const match = rows[hexOfHash(bytes)];
                return match?.audience === target.audience &&
                  match.scope === target.scope &&
                  match.expiresAt.getTime() > Date.now()
                  ? match
                  : null;
              },
              3
            ),
        });
      const response = await find(hash);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        status: 'found',
        record: {
          patId: row.patId,
          subject: row.accountId,
          audience,
          scope,
          scopes: [scope],
          org: row.orgId,
          ssoOrg: null,
          expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
        },
      });
      for (const other of [unknown, audienceMismatch, scopeMismatch, expired]) {
        const notFound = await find(other);
        expect(notFound.status).toBe(200);
        expect(notFound.headers.get('cache-control')).toBe('no-store');
        expect(await notFound.text()).toBe('{"status":"not_found"}');
      }
      rows[hash] = { ...row, expiresAt: new Date(0) };
      expect(await (await find(hash)).json()).toEqual({ status: 'not_found' });
    }
  );

  it.each(['production', 'development'] as const)(
    'resolves the %s web workload to the Exa target before lookup',
    async environment => {
      const token = await stsToken('web', UTS_PAT_LOOKUP_SCOPE, { environment });
      const seen: { target?: unknown } = {};
      const lookup = vi.fn(async (_hash: string, target: unknown) => {
        seen.target = target;
        return { status: 'not_found' as const };
      });
      const response = await handlePatLookup(request(token), {
        environment,
        callers: callers(environment).patLookupCallers,
        lookup,
      });
      expect(response.status).toBe(200);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(seen.target).toEqual(EXA_SEARCH_PAT_TARGET);
    }
  );

  it('answers not_found when a PAT expires between the query and the response', async () => {
    const token = await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { environment: 'production' });
    const expiresAt = Math.floor(Date.now() / 1000) + 30;
    const started = Promise.withResolvers<void>();
    const query = Promise.withResolvers<UtsPatLookupResult>();
    const reply = handlePatLookup(request(token), {
      ...productionLookup(),
      lookup: () => {
        started.resolve();
        return query.promise;
      },
    });
    await started.promise;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt * 1000);
    try {
      query.resolve({
        status: 'found',
        record: {
          patId: crypto.randomUUID(),
          subject: 'oauth/test-subject',
          audience: KILO_GATEWAY_AUDIENCE,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          org: null,
          expiresAt,
        },
      });
      const response = await reply;
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('{"status":"not_found"}');
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects missing or invalid STS credentials, an unrelated scope and a look-alike workload', async () => {
    const lookup = vi.fn(async () => ({ status: 'not_found' as const }));
    const deps = { ...productionLookup(), lookup };
    const production = { environment: 'production' } as const;
    const queries = [
      [null, 401],
      [await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { environment: 'development' }), 401],
      [
        await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { ...production, audience: 'uts-feed' }),
        403,
      ],
      [
        await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { ...production, foreignKey: true }),
        401,
      ],
      [await stsToken('ai-gateway', UTS_ACCOUNT_CHECK_SCOPE, production), 403],
      [await stsToken('web-preview', UTS_PAT_LOOKUP_SCOPE, production), 403],
      [await stsToken('constructor', UTS_PAT_LOOKUP_SCOPE, production), 403],
    ] as const;
    for (const [token, status] of queries) {
      const response = await handlePatLookup(request(token), deps);
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does not let a production workload look up a PAT in development', async () => {
    // A token from another STS environment fails verification in development, so the lookup is
    // refused as an invalid credential before any target or hash read.
    const token = await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { environment: 'production' });
    const lookup = vi.fn(async () => ({ status: 'not_found' as const }));
    const response = await handlePatLookup(request(token), {
      environment: 'development',
      callers: callers('development').patLookupCallers,
      lookup,
    });
    expect(response.status).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does not let a caller add a scope or send an oversized streaming body', async () => {
    const token = await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { environment: 'production' });
    const lookup = vi.fn(async () => ({ status: 'not_found' as const }));
    const deps = { ...productionLookup(), lookup };
    const extraField = request(
      token,
      JSON.stringify({ hash, scope: KILO_GATEWAY_INFERENCE_SCOPE })
    );
    const oversized = request(
      token,
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(' '.repeat(129)));
          controller.close();
        },
      })
    );
    for (const invalid of [extraField, oversized]) {
      expect((await handlePatLookup(invalid, deps)).status).toBe(400);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('cancels a stalled upload instead of starting a lookup', async () => {
    const token = await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { environment: 'production' });
    const lookup = vi.fn(async () => ({ status: 'not_found' as const }));
    const cancel = vi.fn();
    const response = await handlePatLookup(request(token, new ReadableStream({ cancel })), {
      ...productionLookup(),
      lookup,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(lookup).not.toHaveBeenCalled();
  }, 7000);

  it('does not log or return a hash quoted by a failed lookup', async () => {
    const logs = (['log', 'info', 'debug', 'warn', 'error'] as const).map(level =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    try {
      const token = await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, {
        environment: 'production',
      });
      const response = await handlePatLookup(request(token), {
        ...productionLookup(),
        lookup: key =>
          lookupPatHash(
            key,
            async bytes => {
              throw new Error(`failed on ${hexOfHash(bytes)}`);
            },
            3
          ),
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
      expect(logs.some(log => JSON.stringify(log.mock.calls).includes(hash))).toBe(false);
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });

  it('dispatches the scoped HTTPS POST before it needs a database binding', async () => {
    const context = createExecutionContext();
    const target = {
      ...env,
      UTS_ENVIRONMENT: 'production',
      DO_JURISDICTION: 'eu',
      WEBAUTHN_RP_ID: 'example.test',
      WEBAUTHN_ORIGINS: 'https://uts.example.test',
      PAT_LOOKUP_CONNECTIONS: '12',
      IDENTITY_STORE_PAT: undefined,
    };
    const token = await stsToken('ai-gateway', UTS_PAT_LOOKUP_SCOPE, { environment: 'production' });
    await callers('production').patLookupCallers(`Bearer ${token}`, UTS_PAT_LOOKUP_SCOPE);
    expect((await handleRequest(request(null), target, context)).status).toBe(401);
    const response = await handleRequest(request(token), target, context);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    const wrongMethod = new Request(request(token).url);
    expect((await handleRequest(wrongMethod, target, context)).headers.get('allow')).toBe('POST');
  });

  it('allows loopback HTTP on the unified PAT lookup route in development only', async () => {
    const devToken = await stsToken('cloud-agent-next', UTS_PAT_LOOKUP_SCOPE, {
      environment: 'development',
    });
    const prodToken = await stsToken('cloud-agent-next', UTS_PAT_LOOKUP_SCOPE, {
      environment: 'production',
    });
    const lookup = vi.fn(async () => ({ status: 'not_found' as const }));
    const loopback = (token: string) =>
      new Request(`http://127.0.0.1:8800${UTS_PAT_LOOKUP_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ hash }),
      });

    const devResponse = await handlePatLookup(loopback(devToken), {
      environment: 'development',
      callers: callers('development').patLookupCallers,
      lookup,
    });
    expect(devResponse.status).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);

    const prodResponse = await handlePatLookup(loopback(prodToken), {
      ...productionLookup(),
      lookup,
    });
    expect(prodResponse.status).toBe(400);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});
