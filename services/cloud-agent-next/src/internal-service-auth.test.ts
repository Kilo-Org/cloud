import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { internalCredentialAcceptance } from '@kilocode/worker-utils/internal-service-receiver';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BALANCE_BYPASS,
  INTERNAL_PROCEDURES,
  createServiceTokenVerifier,
  decideBalanceBypass,
  serviceTokenRefusalCause,
  serviceTokenRefusalHeaders,
} from './internal-service-auth.js';
import {
  serviceToken,
  stubKeySet,
  testSigner,
  type TestSigner,
  type TokenOverrides,
} from './internal-service-auth.test-fixture.js';
import type { Env } from './types.js';

const SECRET = 'test-internal-secret';

let signer: TestSigner;
let otherSigner: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
  otherSigner = await testSigner();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const bypassToken = (overrides: TokenOverrides = {}, by?: TestSigner) =>
  serviceToken(by ?? signer, { scope: BALANCE_BYPASS.scope, ...overrides });

const USER = { userId: 'usr_1', authToken: 'verified-user-token' };
const NO_USER = { userId: undefined, authToken: undefined };

function decide(
  headers: Record<string, string>,
  mode: string | undefined,
  actionWorkload?: string,
  user: { userId: string | undefined; authToken: string | undefined } = USER,
  delegatedAuthority = false
) {
  return decideBalanceBypass({
    site: 'balance',
    request: new Request('https://cloud-agent-next.test/trpc/start', { method: 'POST', headers }),
    env: {
      INTERNAL_API_SECRET: SECRET,
      INTERNAL_CREDENTIAL_ACCEPT: mode,
      STS_ENVIRONMENT: 'production',
    } as Env,
    executionCtx: undefined,
    actionWorkload,
    delegatedAuthority,
    ...user,
  });
}

describe('decideBalanceBypass under a delegated Cloud Agent authority', () => {
  it('refuses a no-action bypass before verification, even with a valid token', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetch = stubKeySet(signer);
    expect(
      await decide(
        { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken() },
        'legacy-and-sts',
        undefined,
        USER,
        true
      )
    ).toEqual({ kind: 'refused', reason: 'delegated_authority' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('admits a same-workload bypass after an STS-admitted action', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    stubKeySet(signer);
    expect(
      await decide(
        { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken() },
        'legacy-and-sts',
        'web',
        USER,
        true
      )
    ).toEqual({ kind: 'sts', workload: 'web' });
  });
});

describe('decideBalanceBypass without an action token', () => {
  it('admits only an authenticated user with a valid bypass token, and logs subject and workload', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    stubKeySet(signer);
    const credential = await bypassToken();
    expect(await decide({ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: credential }, 'sts-only')).toEqual(
      { kind: 'sts', workload: 'web' }
    );
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: 'cloud_agent_next_balance_bypass_admitted',
        site: 'balance',
        subject: 'usr_1',
        workload: 'web',
      },
    ]);
    expect(log.mock.calls.join('\n')).not.toContain(credential.slice(7));
  });

  it('refuses a bypass token alone, without an authenticated user, before verification', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetch = stubKeySet(signer);
    for (const user of [NO_USER, { userId: 'usr_1', authToken: '' }]) {
      expect(
        await decide(
          { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken() },
          'legacy-and-sts',
          undefined,
          user
        )
      ).toEqual({ kind: 'refused', reason: 'missing_user_context' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses an authenticated user without a bypass token or with the wrong audience or scope', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    expect(await decide({}, 'sts-only')).toEqual({
      kind: 'refused',
      reason: 'missing_bypass_credential',
    });
    const wrongAudience = await bypassToken({ aud: 'o11y', scope: 'o11y:alerting.read' });
    expect(
      await decide({ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: wrongAudience }, 'sts-only')
    ).toEqual({ kind: 'refused', reason: 'audience' });
    const wrongScope = await bypassToken({ scope: 'cloud-agent-next:session.cleanup' });
    expect(await decide({ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: wrongScope }, 'sts-only')).toEqual(
      { kind: 'refused', reason: 'scope_mismatch' }
    );
  });

  it('never downgrades an unverified action token to the user-only rule', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetch = stubKeySet(signer);
    const headers = {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await serviceToken(otherSigner, {
        scope: INTERNAL_PROCEDURES.prepareSession.scope,
      }),
      [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken(),
    };
    expect(await decide(headers, 'legacy-and-sts')).toEqual({
      kind: 'refused',
      reason: 'unverified_action_credential',
    });
    expect(
      await decide(
        { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: 'Bearer x', 'x-internal-api-key': SECRET },
        'legacy-and-sts'
      )
    ).toEqual({ kind: 'refused', reason: 'unverified_action_credential' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('internalCredentialAcceptance', () => {
  it('maps unset and empty to legacy-only and refuses values outside the closed set', () => {
    expect(internalCredentialAcceptance(undefined)).toEqual({ legacy: true, sts: false });
    expect(internalCredentialAcceptance('')).toEqual({ legacy: true, sts: false });
    expect(internalCredentialAcceptance('sts-only')).toEqual({ legacy: false, sts: true });
    expect(internalCredentialAcceptance('STS-ONLY')).toBeNull();
    expect(internalCredentialAcceptance('toString')).toBeNull();
  });

  it('pins production to STS except for an explicit disable', () => {
    expect(internalCredentialAcceptance('legacy-and-sts', { production: true })).toEqual({
      legacy: false,
      sts: true,
    });
    expect(internalCredentialAcceptance('legacy-only', { production: true })).toEqual({
      legacy: false,
      sts: true,
    });
    expect(internalCredentialAcceptance('disabled', { production: true })).toEqual({
      legacy: false,
      sts: false,
    });
  });
});

describe('contracts', () => {
  it('uses the registered scope names, one per action, and the expected callers', () => {
    expect(INTERNAL_PROCEDURES).toEqual({
      prepareSession: {
        scope: 'cloud-agent-next:session.prepare',
        workloads: [
          'web',
          'kilo-code-review-worker',
          'security-auto-analysis',
          'cloudflare-webhook-agent-ingest',
        ],
        localWorkloads: ['dev-stack'],
      },
      updateSession: {
        scope: 'cloud-agent-next:session.update',
        workloads: ['kilo-code-review-worker'],
        localWorkloads: ['dev-stack'],
      },
      cleanupSession: { scope: 'cloud-agent-next:session.cleanup', workloads: ['web'] },
    });
    expect(BALANCE_BYPASS).toEqual({
      scope: 'cloud-agent-next:balance.bypass',
      workloads: ['web', 'kilo-code-review-worker'],
      localWorkloads: ['dev-stack'],
    });
  });
});

describe('verifyServiceToken', () => {
  it('answers 503 when the key set is unavailable', async () => {
    // A loopback issuer the file has not verified against yet, so this test builds its own
    // verifier instead of reading the production key set another test already cached.
    stubKeySet(signer, { up: false });
    const verdict = await createServiceTokenVerifier()(
      { STS_ENVIRONMENT: 'development', STS_ISSUER: LOCAL_STS_ISSUER },
      await bypassToken({ iss: LOCAL_STS_ISSUER, env: 'development' }),
      BALANCE_BYPASS,
      undefined
    );
    expect(verdict).toMatchObject({ ok: false, status: 503 });
  });

  it('challenges a workload outside the contract with its scope and metadata', async () => {
    stubKeySet(signer);
    const verdict = await createServiceTokenVerifier()(
      { STS_ENVIRONMENT: 'production' },
      await bypassToken({ workload: 'ai-gateway' }),
      BALANCE_BYPASS,
      undefined
    );
    expect(verdict).toMatchObject({ ok: false, status: 403, reason: 'workload_not_allowed' });
    if (verdict.ok) throw new Error('expected a refusal');
    expect(verdict.response.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${BALANCE_BYPASS.scope}", resource_metadata="https://cloud-agent-next.kilosessions.ai/.well-known/oauth-protected-resource/internal"`
    );
  });

  it('admits a local security-auto-analysis token to prepareSession under the loopback issuer', async () => {
    // A resource origin no earlier case used, so this receiver starts with an empty key-set cache.
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      return url === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`
        ? Response.json(signer.jwks)
        : new Response('unavailable', { status: 500 });
    });
    vi.stubGlobal('fetch', fetch);
    const env = {
      STS_ENVIRONMENT: 'development',
      STS_ISSUER: LOCAL_STS_ISSUER,
      STS_RESOURCE_ORIGIN: 'http://127.0.0.1:8794',
    };
    const verdict = await createServiceTokenVerifier()(
      env,
      await serviceToken(signer, {
        iss: LOCAL_STS_ISSUER,
        env: 'development',
        workload: 'security-auto-analysis',
        scope: INTERNAL_PROCEDURES.prepareSession.scope,
      }),
      INTERNAL_PROCEDURES.prepareSession,
      undefined
    );
    expect(verdict).toEqual({ ok: true, workload: 'security-auto-analysis' });
  });
});

describe('decideBalanceBypass', () => {
  it('runs exactly the legacy comparison when unset, without reading the bypass header', async () => {
    const fetch = stubKeySet(signer);
    const credential = { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken() };
    expect(await decide({ 'x-internal-api-key': SECRET, ...credential }, undefined)).toEqual({
      kind: 'legacy',
      admitted: true,
    });
    expect(await decide({ 'x-internal-api-key': 'wrong' }, undefined)).toEqual({
      kind: 'legacy',
      admitted: false,
    });
    expect(await decide(credential, undefined)).toEqual({ kind: 'legacy', admitted: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('admits a balance.bypass token of an allowed workload', async () => {
    stubKeySet(signer);
    for (const workload of ['web', 'kilo-code-review-worker']) {
      const headers = { [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({ workload }) };
      expect(await decide(headers, 'legacy-and-sts')).toEqual({ kind: 'sts', workload });
      expect(await decide(headers, 'sts-only')).toEqual({ kind: 'sts', workload });
    }
  });

  it('keeps the legacy path in legacy-and-sts when no bypass token is sent', async () => {
    const fetch = stubKeySet(signer);
    expect(await decide({ 'x-internal-api-key': SECRET }, 'legacy-and-sts')).toEqual({
      kind: 'legacy',
      admitted: true,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a mixed shared secret and bypass token before verification', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetch = stubKeySet(signer);
    const credential = await bypassToken();
    const decision = await decide(
      { 'x-internal-api-key': SECRET, [BALANCE_BYPASS_AUTHORIZATION_HEADER]: credential },
      'legacy-and-sts'
    );
    expect(decision).toEqual({ kind: 'refused', reason: 'mixed_credentials' });
    expect(fetch).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: 'cloud_agent_next_balance_bypass_refused',
        site: 'balance',
        reason: 'mixed_credentials',
      },
    ]);
    expect(warn.mock.calls.join('\n')).not.toContain(credential.slice(7));
  });

  it('refuses a missing bypass token in sts-only even with a valid shared secret', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    expect(await decide({ 'x-internal-api-key': SECRET }, 'sts-only')).toEqual({
      kind: 'refused',
      reason: 'missing_bypass_credential',
    });
  });

  it('never lets the shared secret grant a bypass after an STS-admitted action', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    expect(await decide({ 'x-internal-api-key': SECRET }, 'legacy-and-sts', 'web')).toEqual({
      kind: 'refused',
      reason: 'missing_bypass_credential',
    });
  });

  it('refuses invalid bypass tokens: forged, expired, an action scope, a disallowed workload', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    const cases: Array<[string, string]> = [
      [await bypassToken({}, otherSigner), 'signature'],
      [await bypassToken({ expired: true }), 'expired'],
      [await bypassToken({ scope: INTERNAL_PROCEDURES.prepareSession.scope }), 'scope_mismatch'],
      [await bypassToken({ workload: 'ai-gateway' }), 'workload_not_allowed'],
    ];
    for (const [credential, reason] of cases) {
      expect(
        await decide({ [BALANCE_BYPASS_AUTHORIZATION_HEADER]: credential }, 'legacy-and-sts')
      ).toEqual({ kind: 'refused', reason });
    }
  });
  it('requires the bypass token to name the workload that admitted the action', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    const codeReview = {
      [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await bypassToken({
        workload: 'kilo-code-review-worker',
      }),
    };
    expect(await decide(codeReview, 'legacy-and-sts', 'web')).toEqual({
      kind: 'refused',
      reason: 'workload_mismatch',
    });
    expect(await decide(codeReview, 'legacy-and-sts', 'kilo-code-review-worker')).toEqual({
      kind: 'sts',
      workload: 'kilo-code-review-worker',
    });
  });

  it('refuses when disabled or misconfigured', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stubKeySet(signer);
    expect(await decide({ 'x-internal-api-key': SECRET }, 'disabled')).toEqual({
      kind: 'refused',
      reason: 'accept_disabled',
    });
    expect(await decide({ 'x-internal-api-key': SECRET }, 'sts')).toEqual({
      kind: 'refused',
      reason: 'accept_mode',
    });
  });

  it('pins a production deployment to STS, whatever the selector says', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubKeySet(signer);
    expect(
      await decideBalanceBypass({
        site: 'balance',
        request: new Request('https://cloud-agent-next.test/trpc/start', {
          method: 'POST',
          headers: { 'x-internal-api-key': SECRET },
        }),
        env: {
          ENVIRONMENT: 'production',
          INTERNAL_API_SECRET: SECRET,
          INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
          STS_ENVIRONMENT: 'production',
        } as Env,
        executionCtx: undefined,
        actionWorkload: undefined,
        delegatedAuthority: false,
        ...USER,
      })
    ).toEqual({ kind: 'refused', reason: 'missing_bypass_credential' });
  });
});

describe('service token refusal headers', () => {
  it('carries the challenge, retry hint and no-store directive through an error cause', () => {
    const challenge = 'Bearer error="insufficient_scope", scope="cloud-agent-next:session:prepare"';
    const response = new Response(null, {
      status: 403,
      headers: {
        'www-authenticate': challenge,
        'retry-after': '7',
        'cache-control': 'no-store',
      },
    });
    expect(serviceTokenRefusalHeaders(serviceTokenRefusalCause(response))).toEqual({
      'www-authenticate': challenge,
      'retry-after': '7',
      'cache-control': 'no-store',
    });
  });

  it('ignores an unrelated cause', () => {
    expect(serviceTokenRefusalHeaders({ error: 'some_client_error', retryable: false })).toBeNull();
    expect(serviceTokenRefusalHeaders(undefined)).toBeNull();
  });
});
