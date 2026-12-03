import { createExecutionContext } from 'cloudflare:test';
import { LOCAL_STS_ISSUER, STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import {
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_APP_EVENTS_SCOPE,
  UTS_AUTHORITY_SCOPE,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_ENDPOINTS,
  UTS_GUIDED_CLAIM_SCOPE,
  UTS_GUIDED_RESUME_SCOPE,
  UTS_GUIDED_START_SCOPE,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UTS_TOKEN_EXCHANGE_ACTOR,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { JWKS_JITTER, JWKS_RETRY_MS, type JwksSource } from '@kilocode/verify';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import type { UtsConfig } from '../../src/env';
import type { StsCallerVerifier } from '../../src/exchange/endpoint';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';

const KID = 'sts-test-0';
const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: 'EdDSA', use: 'sig' };

const served: JwksSource = async () => ({ body: { keys: [jwk] }, age: null, oldestAge: null });
const unreachable: JwksSource = async () => {
  throw new Error('connection refused');
};

function configFor(environment: UtsEnvironment): UtsConfig {
  return {
    environment,
    endpoints: UTS_ENDPOINTS[environment],
    jurisdiction: environment === 'development' ? 'none' : 'eu',
    relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
    extensionReleaseClient: false,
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
  } = {}
): Promise<string> {
  const environment = options.environment ?? 'staging';
  const key = options.foreignKey
    ? (await generateKeyPair('EdDSA', { crv: 'Ed25519' })).privateKey
    : pair.privateKey;
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ client_id: workload, req: workload, scope, env: environment })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: KID })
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
  it('admits the web app on every internal route scope', async () => {
    for (const scope of [UTS_AUTHORITY_SCOPE, UTS_APP_EVENTS_SCOPE, 'uts:subjects.revoke']) {
      const token = await stsToken('web', scope);
      expect(await callers('staging').serviceTokens(`Bearer ${token}`, scope)).toEqual({
        status: 'verified',
        workload: 'web',
      });
    }
  });

  it('refuses a missing credential, another scope, another audience and a foreign key', async () => {
    const { serviceTokens } = callers('staging');
    expect(await serviceTokens(null, UTS_AUTHORITY_SCOPE)).toEqual({ status: 'missing' });
    const other = await stsToken('web', UTS_APP_EVENTS_SCOPE);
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

  it('admits Web for consent retirement and account import or read in production', async () => {
    for (const scope of [
      UTS_ACCOUNT_IMPORT_SCOPE,
      UTS_ACCOUNT_CHECK_SCOPE,
      UTS_WORK_GRANT_REVOKE_SCOPE,
    ]) {
      const token = await stsToken('web', scope, { environment: 'production' });
      expect(await callers('production').serviceTokens(`Bearer ${token}`, scope)).toEqual({
        status: 'verified',
        workload: 'web',
      });
      resetStsCallerVerifier();
    }
  });

  it('admits only the exact Web revoke scope in the configured environment', async () => {
    const mismatched = await stsToken('web', UTS_ACCOUNT_CHECK_SCOPE, {
      environment: 'production',
    });
    expect(
      await callers('production').serviceTokens(`Bearer ${mismatched}`, UTS_WORK_GRANT_REVOKE_SCOPE)
    ).toMatchObject({ status: 'insufficient_scope' });
    resetStsCallerVerifier();
    const staging = await stsToken('web', UTS_WORK_GRANT_REVOKE_SCOPE);
    expect(
      await callers('staging').serviceTokens(`Bearer ${staging}`, UTS_WORK_GRANT_REVOKE_SCOPE)
    ).toMatchObject({ status: 'workload_refused' });
  });

  it.each(['staging', 'production'] as const)(
    'requires the exact Web workload and action on guided routes in %s',
    async environment => {
      const { serviceTokens } = callers(environment);
      const start = await stsToken('web', UTS_GUIDED_START_SCOPE, { environment });
      const claim = await stsToken('web', UTS_GUIDED_CLAIM_SCOPE, { environment });
      const resume = await stsToken('web', UTS_GUIDED_RESUME_SCOPE, { environment });
      const unrelated = await stsToken('cloud-agent', UTS_GUIDED_CLAIM_SCOPE, { environment });
      expect(await serviceTokens(`Bearer ${start}`, UTS_GUIDED_START_SCOPE)).toMatchObject({
        status: 'verified',
      });
      expect(await serviceTokens(`Bearer ${claim}`, UTS_GUIDED_CLAIM_SCOPE)).toMatchObject({
        status: 'verified',
      });
      expect(await serviceTokens(`Bearer ${resume}`, UTS_GUIDED_RESUME_SCOPE)).toMatchObject({
        status: 'verified',
      });
      expect(await serviceTokens(`Bearer ${claim}`, UTS_GUIDED_RESUME_SCOPE)).toMatchObject({
        status: 'insufficient_scope',
      });
      expect(await serviceTokens(`Bearer ${start}`, UTS_GUIDED_CLAIM_SCOPE)).toMatchObject({
        status: 'insufficient_scope',
      });
      expect(await serviceTokens(`Bearer ${unrelated}`, UTS_GUIDED_CLAIM_SCOPE)).toMatchObject({
        status: 'workload_refused',
      });
    }
  );

  it('keeps production closed on every other internal scope and for another workload', async () => {
    const { serviceTokens } = callers('production');
    for (const scope of [UTS_AUTHORITY_SCOPE, UTS_APP_EVENTS_SCOPE, 'uts:subjects.revoke']) {
      const token = await stsToken('web', scope, { environment: 'production' });
      expect(await serviceTokens(`Bearer ${token}`, scope)).toEqual({
        status: 'workload_refused',
        workload: 'web',
      });
      resetStsCallerVerifier();
    }
    for (const scope of [UTS_ACCOUNT_IMPORT_SCOPE, UTS_ACCOUNT_CHECK_SCOPE]) {
      const intruder = await stsToken('cloud-agent', scope, { environment: 'production' });
      expect(await serviceTokens(`Bearer ${intruder}`, scope)).toEqual({
        status: 'workload_refused',
        workload: 'cloud-agent',
      });
      resetStsCallerVerifier();
    }
  });

  it.each(['staging', 'production'] as const)(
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
      await callers('staging').serviceTokens(`Bearer ${intruder}`, UTS_AUTHORITY_SCOPE)
    ).toEqual({ status: 'workload_refused', workload: 'cloud-agent' });
    const web = await stsToken('web', UTS_AUTHORITY_SCOPE, { environment: 'production' });
    expect(await callers('production').serviceTokens(`Bearer ${web}`, UTS_AUTHORITY_SCOPE)).toEqual(
      { status: 'workload_refused', workload: 'web' }
    );
  });

  it('hands the bot-token route any service workload on its scope, in every environment, and leaves the allow-list to its policies', async () => {
    for (const environment of ['production', 'staging'] as const) {
      const watch = await stsToken('bouncer-watch', UTS_BOT_TOKEN_MINT_SCOPE, { environment });
      expect(
        await callers(environment).botTokenCallers(`Bearer ${watch}`, UTS_BOT_TOKEN_MINT_SCOPE)
      ).toEqual({ status: 'verified', workload: 'bouncer-watch' });
      resetStsCallerVerifier();
    }
    const { botTokenCallers, serviceTokens } = callers('staging');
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

  it.each(['production', 'staging'] as const)(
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
      expect(await stsCallers(web)).toEqual(
        environment === 'production'
          ? { status: 'verified', caller: { workload: 'web', scope: UTS_TOKEN_EXCHANGE_STS_SCOPE } }
          : { status: 'invalid' }
      );
    }
  );

  it.each(['production', 'development'] as const)(
    'admits Cloud Agent exchange and renewal without admitting its other internal calls in %s',
    async environment => {
      const stsEnv = environment === 'development' ? 'staging' : environment;
      const stsIssuer = environment === 'development' ? LOCAL_STS_ISSUER : undefined;
      const checks = callers(environment);
      const exchange = await stsToken(UTS_RUNTIME_DELEGATION_ACTOR, UTS_TOKEN_EXCHANGE_STS_SCOPE, {
        environment: stsEnv,
        issuer: stsIssuer,
      });
      expect(await exchangeOf(checks)(exchange)).toEqual({
        status: 'verified',
        caller: { workload: UTS_RUNTIME_DELEGATION_ACTOR, scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
      });
      const renew = await stsToken(UTS_RUNTIME_DELEGATION_ACTOR, UTS_RUNTIME_DELEGATION_STS_SCOPE, {
        environment: stsEnv,
        issuer: stsIssuer,
      });
      expect(
        await checks.runtimeDelegationCallers(`Bearer ${renew}`, UTS_RUNTIME_DELEGATION_STS_SCOPE)
      ).toEqual({ status: 'verified', workload: UTS_RUNTIME_DELEGATION_ACTOR });
      const broker = await stsToken(UTS_TOKEN_EXCHANGE_ACTOR, UTS_RUNTIME_DELEGATION_STS_SCOPE, {
        environment: stsEnv,
        issuer: stsIssuer,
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

  it('fails closed with unavailable and the wait verify names while the STS key set cannot be read', async () => {
    const { serviceTokens } = callers('staging', unreachable);
    const stsCallers = exchangeOf(callers('staging', unreachable));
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
