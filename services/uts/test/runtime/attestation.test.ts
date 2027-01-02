import { Buffer } from 'node:buffer';
import {
  UTS_ATTESTATION_REFUSAL_HEADER,
  UTS_MOBILE_BROWSER_ADMISSION_PARAM,
  UTS_MOBILE_BROWSER_ADMISSION_VALUE,
  UTS_OAUTH_PROVIDERS,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { TURNSTILE_MOBILE_AUTHORIZE_ACTION } from '../../src/signin/email/turnstile';
import { signInHandoff } from '../../src/signin/handoff';
import { SESSION_COOKIE } from '../../src/signin/session';
import type { SignInDeps } from '../../src/signin/deps';
import type { SignInConfig } from '../../src/signin/providers/config';
import type { AttestationSettings } from '../../src/attest/config';
import {
  ATTESTATION_IN_FLIGHT_LEASE_MS,
  attestCodeExchange,
  type AttestationGateDeps,
  type AttestationService,
  type AttestedCode,
  secondsUntilPacificMidnight,
} from '../../src/attest/gate';
import type { PlayDecode } from '../../src/attest/play-integrity';
import type {
  AttestationAccess,
  AttestationStore,
  ClaimInput,
  ClaimResult,
  SettleInput,
  SettleOutcome,
} from '../../src/attest/store';
import { IdentityStoreError } from '../../src/db/client';
import { paramsOf } from '../../src/oauth/params';
import { type OAuthDeps, handleOAuthRequest } from '../../src/oauth/routes';
import { randomCredential, sha256 } from '../../src/token/credentials';
import {
  clientDataHashOf,
  playIntegrityToken,
  playRequestHashOf,
  playVerdict,
  standInAppAttestCa,
  standInAppAttestDevice,
} from '../../scripts/attest-standins';
import {
  dpopKey,
  dpopProof,
  errorOf,
  fakeGrants,
  formRequest,
  minted,
  oauthDeps,
} from './oauth-support';
import { config } from './test-env';

/**
 * The attestation step of the `kilo-mobile` code exchange and the authorization endpoint's
 * refusal, through the OAuth routes with a recording attestation store, stand-in App Attest
 * devices and a stand-in Play Integrity decode.
 */

const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const PACKAGE = 'com.example.kilo';
const APP_ID = 'ABCDE12345.com.example.kilo';
const DIGEST = new Uint8Array(32).fill(0x5a);
const MOBILE_SCOPE = 'notifications:badges.read';
/** The account a claimed code's own row names. */
const ACCOUNT_ID = 'account-of-the-code';

function claimed(): ClaimResult {
  return { outcome: 'claimed', accountId: ACCOUNT_ID, storedKey: null };
}

async function call(request: Request, deps: OAuthDeps) {
  const response = await handleOAuthRequest(request, new URL(request.url).pathname, deps);
  if (response === null) throw new Error('not an OAuth path');
  return response;
}

/**
 * A store that answers claims with `claim`, Play decode reservations with `reserve`, and records
 * every statement.
 */
function recordingStore(
  claim: (input: ClaimInput) => ClaimResult,
  settle: SettleOutcome = 'attested',
  reserve: (clientIp?: string | null) => Promise<boolean> = async () => true
) {
  const claims: ClaimInput[] = [];
  const settles: SettleInput[] = [];
  const reservations: string[] = [];
  const store: AttestationStore = {
    async claim(input) {
      claims.push(input);
      return claim(input);
    },
    async claimPlayAttestation(input, clientIp) {
      claims.push(input);
      const result = claim(input);
      if (result.outcome !== 'claimed') return result;
      reservations.push(result.accountId);
      return (await reserve(clientIp)) ? result : { outcome: 'budget_exhausted' };
    },
    async settle(input) {
      settles.push(input);
      return input.result.kind === 'released' ? 'released' : settle;
    },
    async exempt() {
      throw new Error('unexpected exempt');
    },
    async appAttestKey() {
      throw new Error('unexpected appAttestKey');
    },
    async registerAppAttestKey() {
      throw new Error('unexpected registerAppAttestKey');
    },
    async advanceAppAttestKey() {
      throw new Error('unexpected advanceAppAttestKey');
    },
    async countEmailStartPlayDecode() {
      throw new Error('unexpected countEmailStartPlayDecode');
    },
  };
  const access: AttestationAccess = work => work(store);
  return { access, claims, settles, reservations };
}

async function service(
  store: AttestationAccess,
  decode: PlayDecode = async () => {
    throw new Error('unexpected decode');
  },
  e2e: AttestationSettings['e2e'] = null
) {
  const ca = await standInAppAttestCa();
  const settings: AttestationSettings = {
    appAttest: { appId: APP_ID, rootCertificate: ca.root, environments: ['production'] },
    play: {
      auth: {
        kind: 'service_account_key',
        key: { clientEmail: 'sa@example.com', privateKeyId: 'c'.repeat(40), privateKeyPem: '' },
      },
      endpoints: { tokenUri: 'http://127.0.0.1:9/token', apiBase: 'http://127.0.0.1:9/v1' },
      expectation: { packageName: PACKAGE, certificateDigests: [DIGEST] },
    },
    e2e,
  };
  const gate: AttestationGateDeps = {
    environment: config.environment,
    settings,
    decode,
    store,
    inFlight: new Map(),
    now: Date.now,
  };
  const attestation: AttestationService = { kind: 'verified', gate };
  return { ca, attestation, gate };
}

function issuingGrants() {
  return fakeGrants({
    exchangeCode: async () => ({
      outcome: 'issued',
      refreshExpiresAt: new Date(Date.now() + 60 * 86_400_000),
      ...minted({ scopes: [MOBILE_SCOPE] }),
    }),
  });
}

async function exchangeRequest(code: string, attestation: Record<string, string> = {}) {
  return formRequest(
    '/token',
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: MOBILE_REDIRECT,
      client_id: 'kilo-mobile',
      code_verifier: randomCredential(),
      ...attestation,
    },
    { DPoP: await dpopProof(await dpopKey()) }
  );
}

describe('authorization endpoint', () => {
  const authorize = new Request(
    `${config.endpoints.issuer}/authorize?${new URLSearchParams({
      client_id: 'kilo-mobile',
      redirect_uri: MOBILE_REDIRECT,
      response_type: 'code',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
      scope: MOBILE_SCOPE,
      dpop_jkt: Buffer.alloc(32, 3).toString('base64url'),
    }).toString()}`
  );

  it('refuses kilo-mobile, before any hand-off, where attestation is not configured', async () => {
    const response = await call(
      authorize,
      oauthDeps(fakeGrants().access, { attestation: { kind: 'refused', problems: [] } })
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.searchParams.get('error')).toBe('unauthorized_client');
    expect(location.searchParams.get('iss')).toBeTruthy();
  });

  it('refuses kilo-mobile where the config is incomplete, naming no value', async () => {
    const response = await call(
      authorize,
      oauthDeps(fakeGrants().access, {
        attestation: { kind: 'refused', problems: ['PLAY_INTEGRITY_GCP'] },
      })
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.searchParams.get('error')).toBe('unauthorized_client');
    expect(location.searchParams.get('error_description')).not.toContain('PLAY_INTEGRITY');
  });

  it('hands kilo-mobile to the sign-in where attestation is verified', async () => {
    const store = recordingStore(() => ({ outcome: 'invalid_grant' }));
    const { attestation } = await service(store.access);
    let handedOff = false;
    const response = await call(
      authorize,
      oauthDeps(fakeGrants().access, {
        attestation,
        handoff: async () => {
          handedOff = true;
          return { status: 'interaction', response: new Response('sign in', { status: 200 }) };
        },
      })
    );
    expect(response.status).toBe(200);
    expect(handedOff).toBe(true);
  });
});

describe('token endpoint: kilo-mobile code exchange', () => {
  it('refuses the exchange where attestation is not configured', async () => {
    const grants = fakeGrants();
    const response = await call(
      await exchangeRequest(randomCredential()),
      oauthDeps(grants.access, { attestation: { kind: 'refused', problems: [] } })
    );
    expect(await errorOf(response)).toBe('unauthorized_client');
    expect(grants.calls).toEqual([]);
  });

  it('answers 503 with Retry-After while STS gives no bundle, and leaves the code unused', async () => {
    const grants = fakeGrants();
    const response = await call(
      await exchangeRequest(randomCredential()),
      oauthDeps(grants.access, { attestation: { kind: 'unavailable' } })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).not.toBeNull();
    expect(await errorOf(response)).toBe('temporarily_unavailable');
    expect(grants.calls).toEqual([]);
  });

  it('asks for an attestation when the request carries none and the code has none', async () => {
    const store = recordingStore(() => ({ outcome: 'proof_required' }));
    const { attestation } = await service(store.access);
    const grants = fakeGrants();
    const response = await call(
      await exchangeRequest(randomCredential()),
      oauthDeps(grants.access, { attestation })
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('attestation_required');
    expect(store.claims[0].proof).toBeNull();
    expect(grants.calls).toEqual([]);
  });

  it('attests a new App Attest key, stores it, then exchanges the code', async () => {
    const store = recordingStore(claimed);
    const { ca, attestation } = await service(store.access);
    const device = await standInAppAttestDevice(ca, APP_ID);
    const code = randomCredential();
    const grants = issuingGrants();
    const response = await call(
      await exchangeRequest(code, {
        attestation_type: 'app_attest_key',
        attestation_key_id: device.keyId,
        attestation: await device.attest(await clientDataHashOf(code)),
      }),
      oauthDeps(grants.access, { attestation })
    );
    expect(response.status).toBe(200);
    expect(store.claims).toHaveLength(1);
    expect(Buffer.from(store.claims[0].codeHash)).toEqual(Buffer.from(await sha256(code)));
    expect(store.claims[0].proof?.type).toBe('app_attest_key');
    expect(store.settles).toHaveLength(1);
    expect(store.settles[0].result).toMatchObject({ kind: 'attested', signCount: null });
    expect(grants.calls.map(call => call.method)).toEqual(['exchangeCode']);
  });

  it('verifies an assertion with the stored key and settles its counter', async () => {
    const ca = await standInAppAttestCa();
    const device = await standInAppAttestDevice(ca, APP_ID);
    const attestCode = randomCredential();
    // Register the key through a first exchange to learn its point.
    const first = recordingStore(claimed);
    const firstService = await service(first.access);
    firstService.gate.settings.appAttest.rootCertificate = ca.root;
    await call(
      await exchangeRequest(attestCode, {
        attestation_type: 'app_attest_key',
        attestation_key_id: device.keyId,
        attestation: await device.attest(await clientDataHashOf(attestCode)),
      }),
      oauthDeps(issuingGrants().access, { attestation: firstService.attestation })
    );
    const registered = first.settles[0].result;
    if (registered.kind !== 'attested' || registered.publicKey === null) {
      throw new Error('the key was not attested');
    }
    const publicKey = registered.publicKey;

    const store = recordingStore(() => ({
      outcome: 'claimed',
      accountId: ACCOUNT_ID,
      storedKey: { publicKey, signCount: 0 },
    }));
    const { attestation, gate } = await service(store.access);
    gate.settings.appAttest.rootCertificate = ca.root;
    const code = randomCredential();
    const response = await call(
      await exchangeRequest(code, {
        attestation_type: 'app_attest_assertion',
        attestation_key_id: device.keyId,
        attestation: await device.assert(await clientDataHashOf(code)),
      }),
      oauthDeps(issuingGrants().access, { attestation })
    );
    expect(response.status).toBe(200);
    expect(store.settles[0].result).toEqual({ kind: 'attested', publicKey: null, signCount: 1 });

    // The same assertion for another code signs other client data: refused, code dead.
    const replay = recordingStore(
      () => ({
        outcome: 'claimed',
        accountId: ACCOUNT_ID,
        storedKey: { publicKey, signCount: 1 },
      }),
      'refused'
    );
    const replayService = await service(replay.access);
    replayService.gate.settings.appAttest.rootCertificate = ca.root;
    const grants = fakeGrants();
    const replayed = await call(
      await exchangeRequest(randomCredential(), {
        attestation_type: 'app_attest_assertion',
        attestation_key_id: device.keyId,
        attestation: await device.assert(await clientDataHashOf(code)),
      }),
      oauthDeps(grants.access, { attestation: replayService.attestation })
    );
    expect(await errorOf(replayed)).toBe('invalid_grant');
    expect(replay.settles[0].result).toEqual({ kind: 'refused', reason: 'signature_invalid' });
    expect(grants.calls).toEqual([]);
  });

  it('asks for a new key when the assertion names a key the store does not hold', async () => {
    const store = recordingStore(() => ({ outcome: 'unknown_key' }));
    const { ca, attestation } = await service(store.access);
    const device = await standInAppAttestDevice(ca, APP_ID);
    const code = randomCredential();
    const response = await call(
      await exchangeRequest(code, {
        attestation_type: 'app_attest_assertion',
        attestation_key_id: device.keyId,
        attestation: await device.assert(await clientDataHashOf(code)),
      }),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(await errorOf(response)).toBe('attestation_required');
    expect(store.settles).toEqual([]);
  });

  it('decodes a Play Integrity token once, checks the verdict and exchanges', async () => {
    const code = randomCredential();
    const requestHash = await playRequestHashOf(code);
    const decoded: string[] = [];
    const store = recordingStore(claimed);
    const { attestation } = await service(store.access, async token => {
      decoded.push(token);
      return {
        status: 'decoded',
        verdict: {
          ...playVerdict({
            requestHash,
            packageName: PACKAGE,
            certificateDigest: Buffer.from(DIGEST).toString('base64url'),
          }),
          requestDetails: { requestPackageName: PACKAGE, requestHash, timestampMillis: Date.now() },
        },
      };
    });
    const token = playIntegrityToken();
    const grants = issuingGrants();
    const response = await call(
      await exchangeRequest(code, { attestation_type: 'play_integrity', attestation: token }),
      oauthDeps(grants.access, { attestation })
    );
    expect(response.status).toBe(200);
    expect(decoded).toEqual([token]);
    expect(store.claims[0].proof).toEqual({ type: 'play_integrity', keyId: null });
    expect(store.settles[0].result).toEqual({ kind: 'attested', publicKey: null, signCount: null });
  });

  it('refuses a Play Integrity verdict for another package and never exchanges', async () => {
    const code = randomCredential();
    const requestHash = await playRequestHashOf(code);
    const store = recordingStore(claimed, 'refused');
    const { attestation } = await service(store.access, async () => ({
      status: 'decoded',
      verdict: {
        ...playVerdict({
          requestHash,
          packageName: 'com.example.repackaged',
          certificateDigest: Buffer.from(DIGEST).toString('base64url'),
        }),
        requestDetails: {
          requestPackageName: 'com.example.repackaged',
          requestHash,
          timestampMillis: Date.now(),
        },
      },
    }));
    const grants = fakeGrants();
    const response = await call(
      await exchangeRequest(code, {
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      }),
      oauthDeps(grants.access, { attestation })
    );
    expect(await errorOf(response)).toBe('invalid_grant');
    expect(store.settles[0].result).toEqual({ kind: 'refused', reason: 'package_mismatch' });
    expect(grants.calls).toEqual([]);
  });

  it('releases the claim when Google is unavailable, so a retry can verify again', async () => {
    const store = recordingStore(claimed);
    const { attestation } = await service(store.access, async () => ({
      status: 'unavailable',
      reason: 'quota',
    }));
    const response = await call(
      await exchangeRequest(randomCredential(), {
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      }),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(store.settles[0].result).toEqual({ kind: 'released' });
  });

  it('exchanges an attested code again without a second verification', async () => {
    const decodes: string[] = [];
    const store = recordingStore(() => ({ outcome: 'attested' }));
    const { attestation } = await service(store.access, async token => {
      decodes.push(token);
      return { status: 'invalid_token' };
    });
    const grants = issuingGrants();
    const response = await call(
      await exchangeRequest(randomCredential(), {
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      }),
      oauthDeps(grants.access, { attestation })
    );
    expect(response.status).toBe(200);
    expect(decodes).toEqual([]);
    expect(store.settles).toEqual([]);
    expect(store.reservations).toEqual([]);
  });

  it('B3-29: reserves the claimed code account Play decode before Google is asked', async () => {
    const code = randomCredential();
    const requestHash = await playRequestHashOf(code);
    const reservedAtDecode: string[][] = [];
    const store = recordingStore(claimed);
    const { attestation } = await service(store.access, async () => {
      reservedAtDecode.push([...store.reservations]);
      return {
        status: 'decoded',
        verdict: {
          ...playVerdict({
            requestHash,
            packageName: PACKAGE,
            certificateDigest: Buffer.from(DIGEST).toString('base64url'),
          }),
          requestDetails: { requestPackageName: PACKAGE, requestHash, timestampMillis: Date.now() },
        },
      };
    });
    const response = await call(
      await exchangeRequest(code, {
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      }),
      oauthDeps(issuingGrants().access, { attestation })
    );
    expect(response.status).toBe(200);
    // The account comes from the claimed code row; the request names none.
    expect(reservedAtDecode).toEqual([[ACCOUNT_ID]]);
  });

  it('B3-29: answers slow_down until Pacific midnight on a spent budget without releasing the claim', async () => {
    let decodes = 0;
    const store = recordingStore(claimed, 'attested', async () => false);
    const { attestation, gate } = await service(store.access, async () => {
      decodes += 1;
      return { status: 'invalid_token' };
    });
    // 2026-03-08 06:30 UTC is 22:30 PST on March 7; the next Pacific midnight is 08:00 UTC
    // on March 8, before the 2 a.m. change to daylight time.
    gate.now = () => Date.UTC(2026, 2, 8, 6, 30);
    const grants = fakeGrants();
    const response = await call(
      await exchangeRequest(randomCredential(), {
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      }),
      oauthDeps(grants.access, { attestation })
    );
    expect(response.status).toBe(429);
    expect(await errorOf(response)).toBe('slow_down');
    expect(response.headers.get('Retry-After')).toBe(String(90 * 60));
    expect(store.reservations).toEqual([ACCOUNT_ID]);
    expect(store.settles).toEqual([]);
    expect(decodes).toBe(0);
    expect(grants.calls).toEqual([]);
  });

  it('B3-29: never decodes or releases the claim when the reservation fails', async () => {
    let decodes = 0;
    const store = recordingStore(claimed, 'attested', async () => {
      throw new IdentityStoreError('retryable', {
        sqlState: '40001',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
    });
    const { attestation } = await service(store.access, async () => {
      decodes += 1;
      return { status: 'invalid_token' };
    });
    const response = await call(
      await exchangeRequest(randomCredential(), {
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      }),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toBe('temporarily_unavailable');
    expect(store.settles).toEqual([]);
    expect(decodes).toBe(0);
  });

  it('B3-29: spends no Play decode budget on an App Attest exchange', async () => {
    const store = recordingStore(claimed);
    const { ca, attestation } = await service(store.access);
    const device = await standInAppAttestDevice(ca, APP_ID);
    const code = randomCredential();
    const response = await call(
      await exchangeRequest(code, {
        attestation_type: 'app_attest_key',
        attestation_key_id: device.keyId,
        attestation: await device.attest(await clientDataHashOf(code)),
      }),
      oauthDeps(issuingGrants().access, { attestation })
    );
    expect(response.status).toBe(200);
    expect(store.reservations).toEqual([]);
  });

  it.each([
    ['2026-07-01 12:00 PDT', Date.UTC(2026, 6, 1, 19), 12 * 3600],
    ['2026-01-15 23:59:59.5 PST', Date.UTC(2026, 0, 16, 7, 59, 59, 500), 1],
    ['2026-03-08 01:00 PST, the spring change', Date.UTC(2026, 2, 8, 9), 22 * 3600],
    ['2026-11-01 01:00 PDT, the fall change', Date.UTC(2026, 10, 1, 8), 24 * 3600],
  ] as const)(
    'B3-29: counts the seconds to the next Pacific midnight at %s',
    (_name, now, seconds) => {
      expect(secondsUntilPacificMidnight(now)).toBe(seconds);
    }
  );

  it('leaves a reused code to the exchange statement, which revokes its grant', async () => {
    const store = recordingStore(() => ({ outcome: 'reused' }));
    const { attestation } = await service(store.access);
    const grants = fakeGrants({
      exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
    });
    const response = await call(
      await exchangeRequest(randomCredential()),
      oauthDeps(grants.access, { attestation })
    );
    expect(await errorOf(response)).toBe('invalid_grant');
    expect(grants.calls.map(call => call.method)).toEqual(['exchangeCode']);
  });

  it.each([
    ['busy', 503],
    ['refused', 400],
    ['invalid_grant', 400],
  ] as const)('answers a %s claim without verifying or exchanging', async (outcome, status) => {
    const store = recordingStore(() => ({ outcome }));
    const { attestation } = await service(store.access);
    const grants = fakeGrants();
    const response = await call(
      await exchangeRequest(randomCredential(), {
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      }),
      oauthDeps(grants.access, { attestation })
    );
    expect(response.status).toBe(status);
    expect(store.settles).toEqual([]);
    expect(store.reservations).toEqual([]);
    expect(grants.calls).toEqual([]);
  });

  it.each([
    ['an unknown type', { attestation_type: 'safetynet', attestation: 'abc' }],
    [
      'a key id on a Play token',
      {
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
        attestation_key_id: 'AAAA',
      },
    ],
    [
      'no key id on an assertion',
      { attestation_type: 'app_attest_assertion', attestation: 'AAAA' },
    ],
    [
      'a short key id',
      { attestation_type: 'app_attest_key', attestation: 'AAAA', attestation_key_id: 'AAAA' },
    ],
    [
      'a value that is not base64',
      {
        attestation_type: 'app_attest_key',
        attestation: '***',
        attestation_key_id: Buffer.alloc(32).toString('base64'),
      },
    ],
    [
      'a value over 16 KiB',
      { attestation_type: 'play_integrity', attestation: `${'a'.repeat(16 * 1024)}.b.c.d.e` },
    ],
    ['a type without a value', { attestation_type: 'play_integrity' }],
  ])('refuses %s before any statement', async (_name, fields) => {
    const store = recordingStore(() => {
      throw new Error('unexpected claim');
    });
    const { attestation } = await service(store.access);
    const response = await call(
      await exchangeRequest(randomCredential(), fields),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(store.claims).toEqual([]);
  });

  it('asks for a new key when the attested key is stored already, and keeps the code', async () => {
    const store = recordingStore(claimed, 'key_known');
    const { ca, attestation, gate } = await service(store.access);
    gate.settings.appAttest.rootCertificate = ca.root;
    const device = await standInAppAttestDevice(ca, APP_ID);
    const code = randomCredential();
    const grants = fakeGrants();
    const response = await call(
      await exchangeRequest(code, {
        attestation_type: 'app_attest_key',
        attestation_key_id: device.keyId,
        attestation: await device.attest(await clientDataHashOf(code)),
      }),
      oauthDeps(grants.access, { attestation })
    );
    expect(await errorOf(response)).toBe('attestation_required');
    expect(store.settles[0].result).toMatchObject({ kind: 'attested' });
    expect(grants.calls).toEqual([]);
  });

  it('hands a well-shaped compact JWE to Google, which decides', async () => {
    const decoded: string[] = [];
    const store = recordingStore(claimed, 'refused');
    const { attestation } = await service(store.access, async token => {
      decoded.push(token);
      return { status: 'invalid_token' };
    });
    const token = playIntegrityToken();
    const response = await call(
      await exchangeRequest(randomCredential(), {
        attestation_type: 'play_integrity',
        attestation: token,
      }),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(await errorOf(response)).toBe('invalid_grant');
    expect(decoded).toEqual([token]);
    expect(store.settles[0].result).toEqual({ kind: 'refused', reason: 'token_invalid' });
  });

  it('refuses a Play token that is not a compact JWE before any Google call', async () => {
    const store = recordingStore(claimed);
    let decodes = 0;
    const { attestation } = await service(store.access, async () => {
      decodes += 1;
      return { status: 'invalid_token' };
    });
    const response = await call(
      await exchangeRequest(randomCredential(), {
        attestation_type: 'play_integrity',
        attestation: 'abc.def',
      }),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(await errorOf(response)).toBe('invalid_request');
    expect(decodes).toBe(0);
    expect(store.claims).toEqual([]);
  });

  it('answers the original error when verification throws, also when the release fails', async () => {
    const claims: ClaimInput[] = [];
    const failing: AttestationAccess = work =>
      work({
        async claim(input) {
          claims.push(input);
          return { outcome: 'claimed', accountId: ACCOUNT_ID, storedKey: null };
        },
        async claimPlayAttestation(input) {
          claims.push(input);
          return { outcome: 'claimed', accountId: ACCOUNT_ID, storedKey: null };
        },
        async settle() {
          throw new Error('the store is down');
        },
        async exempt() {
          throw new Error('unexpected exempt');
        },
        async appAttestKey() {
          throw new Error('unexpected appAttestKey');
        },
        async registerAppAttestKey() {
          throw new Error('unexpected registerAppAttestKey');
        },
        async advanceAppAttestKey() {
          throw new Error('unexpected advanceAppAttestKey');
        },
        async countEmailStartPlayDecode() {
          throw new Error('unexpected countEmailStartPlayDecode');
        },
      });
    const { attestation } = await service(failing, async () => {
      throw new TypeError('decode crashed');
    });
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: unknown) => errors.push(String(line));
    try {
      const response = await call(
        await exchangeRequest(randomCredential(), {
          attestation_type: 'play_integrity',
          attestation: playIntegrityToken(),
        }),
        oauthDeps(fakeGrants().access, { attestation })
      );
      expect(response.status).toBe(500);
    } finally {
      console.error = original;
    }
    expect(claims).toHaveLength(1);
    expect(errors.some(line => line.includes('uts.attestation.release_failed'))).toBe(true);
    expect(errors.some(line => line.includes('"error":"TypeError"'))).toBe(true);
  });

  it('marks the code exempt before the exchange in development without config', async () => {
    const exempted: Uint8Array[] = [];
    const store: AttestationAccess = work =>
      work({
        claim: async () => {
          throw new Error('unexpected claim');
        },
        claimPlayAttestation: async () => {
          throw new Error('unexpected claimPlayAttestation');
        },
        settle: async () => {
          throw new Error('unexpected settle');
        },
        exempt: async input => {
          exempted.push(input.codeHash);
        },
        async appAttestKey() {
          throw new Error('unexpected appAttestKey');
        },
        async registerAppAttestKey() {
          throw new Error('unexpected registerAppAttestKey');
        },
        async advanceAppAttestKey() {
          throw new Error('unexpected advanceAppAttestKey');
        },
        async countEmailStartPlayDecode() {
          throw new Error('unexpected countEmailStartPlayDecode');
        },
      });
    const code = randomCredential();
    const grants = issuingGrants();
    const response = await call(
      await exchangeRequest(code),
      oauthDeps(grants.access, { attestation: { kind: 'unattested_development', store } })
    );
    expect(response.status).toBe(200);
    expect(exempted.map(hash => Buffer.from(hash))).toEqual([Buffer.from(await sha256(code))]);
  });

  it('refuses a second request for a code this isolate verifies now', async () => {
    const held = Promise.withResolvers<void>();
    const decoding = Promise.withResolvers<void>();
    const store = recordingStore(claimed, 'refused');
    const { attestation } = await service(store.access, async () => {
      decoding.resolve();
      await held.promise;
      return { status: 'invalid_token' };
    });
    const code = randomCredential();
    const fields = { attestation_type: 'play_integrity', attestation: playIntegrityToken() };
    const first = call(
      await exchangeRequest(code, fields),
      oauthDeps(fakeGrants().access, { attestation })
    );
    await decoding.promise;
    const second = await call(
      await exchangeRequest(code, fields),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(second.status).toBe(503);
    held.resolve();
    expect((await first).status).toBe(400);
    expect(store.claims).toHaveLength(1);
  });

  function attestedCode(code: string): AttestedCode {
    return {
      code,
      codeHash: new Uint8Array(32).fill(0x11),
      clientId: 'kilo-mobile',
      redirectUri: MOBILE_REDIRECT,
      codeChallenge: 'B'.repeat(43),
      dpopJkt: new Uint8Array(32).fill(0x22),
      clientIp: null,
    };
  }

  function playParams(): ReturnType<typeof paramsOf> {
    return paramsOf(
      new URLSearchParams({
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      })
    );
  }

  it('releases a stalled code exchange on abort so a retry verifies', async () => {
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let decodes = 0;
    const store = recordingStore(claimed, 'refused');
    const { attestation, gate } = await service(store.access, async () => {
      decodes += 1;
      if (decodes === 1) {
        started.resolve();
        await held.promise;
      }
      return { status: 'invalid_token' };
    });
    const code = randomCredential();
    const fields = { attestation_type: 'play_integrity', attestation: playIntegrityToken() };
    const controller = new AbortController();
    const first = call(
      new Request(await exchangeRequest(code, fields), { signal: controller.signal }),
      oauthDeps(fakeGrants().access, { attestation })
    );
    await started.promise;
    expect(gate.inFlight.has(code)).toBe(true);

    controller.abort();
    expect(gate.inFlight.has(code)).toBe(false);

    const retry = await call(
      await exchangeRequest(code, fields),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(retry.status).toBe(400);
    expect(await errorOf(retry)).toBe('invalid_grant');
    expect(decodes).toBe(2);

    held.resolve();
    expect((await first).status).toBe(400);
  });

  it('prunes an expired in-flight entry when its finally block never runs', async () => {
    const code = randomCredential();
    const requestHash = await playRequestHashOf(code);
    const started = Promise.withResolvers<void>();
    let decodes = 0;
    let now = 1_000_000;
    const store = recordingStore(claimed);
    const { gate } = await service(store.access, async () => {
      decodes += 1;
      if (decodes === 1) {
        started.resolve();
        await new Promise<never>(() => undefined);
      }
      return {
        status: 'decoded',
        verdict: {
          ...playVerdict({
            requestHash,
            packageName: PACKAGE,
            certificateDigest: Buffer.from(DIGEST).toString('base64url'),
          }),
          requestDetails: { requestPackageName: PACKAGE, requestHash, timestampMillis: now },
        },
      };
    });
    gate.now = () => now;
    const params = playParams();
    const codeRecord = attestedCode(code);

    const stalled = attestCodeExchange(params, codeRecord, gate);
    await started.promise;
    expect(gate.inFlight.has(code)).toBe(true);

    now += ATTESTATION_IN_FLIGHT_LEASE_MS;
    const retry = await attestCodeExchange(params, codeRecord, gate);
    expect(retry).toEqual({ status: 'exchange' });
    expect(store.claims).toHaveLength(2);
    expect(store.settles[0].result).toEqual({
      kind: 'attested',
      publicKey: null,
      signCount: null,
    });
    expect(gate.inFlight.size).toBe(0);
    void stalled;
  });

  it('evicts unrelated leaked entries while keeping active ones', async () => {
    const store = recordingStore(() => ({ outcome: 'invalid_grant' }));
    const { gate } = await service(store.access);
    const now = 10_000_000;
    gate.now = () => now;
    gate.inFlight.set('expired-other-code', {
      startedAt: now - ATTESTATION_IN_FLIGHT_LEASE_MS,
    });
    gate.inFlight.set('active-other-code', {
      startedAt: now - ATTESTATION_IN_FLIGHT_LEASE_MS + 1,
    });

    const code = randomCredential();
    const outcome = await attestCodeExchange(playParams(), attestedCode(code), gate);
    expect(outcome instanceof Response && outcome.status).toBe(400);
    expect(gate.inFlight.has('expired-other-code')).toBe(false);
    expect(gate.inFlight.has('active-other-code')).toBe(true);
    expect(gate.inFlight.has(code)).toBe(false);
  });

  it('returns temporarily unavailable for an already-aborted signal without acquiring a slot', async () => {
    const store = recordingStore(claimed);
    const { gate } = await service(store.access);
    const controller = new AbortController();
    controller.abort();
    const code = randomCredential();

    const outcome = await attestCodeExchange(
      playParams(),
      attestedCode(code),
      gate,
      controller.signal
    );
    expect(outcome instanceof Response && outcome.status).toBe(503);
    expect(store.claims).toHaveLength(0);
    expect(gate.inFlight.has(code)).toBe(false);
  });

  it('keeps a newer entry when a lease-expired attempt settles late without an abort', async () => {
    const firstStarted = Promise.withResolvers<void>();
    const firstHeld = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const secondHeld = Promise.withResolvers<void>();
    let decodes = 0;
    let now = 1_000_000;
    const store = recordingStore(claimed, 'refused');
    const { gate } = await service(store.access, async () => {
      decodes += 1;
      if (decodes === 1) {
        firstStarted.resolve();
        await firstHeld.promise;
      } else {
        secondStarted.resolve();
        await secondHeld.promise;
      }
      return { status: 'invalid_token' };
    });
    gate.now = () => now;
    const code = randomCredential();
    const params = playParams();
    const codeRecord = attestedCode(code);

    const first = attestCodeExchange(params, codeRecord, gate);
    await firstStarted.promise;
    expect(gate.inFlight.has(code)).toBe(true);

    now += ATTESTATION_IN_FLIGHT_LEASE_MS;
    const second = attestCodeExchange(params, codeRecord, gate);
    await secondStarted.promise;
    expect(gate.inFlight.has(code)).toBe(true);

    firstHeld.resolve();
    const firstOutcome = await first;
    expect(firstOutcome instanceof Response && firstOutcome.status).toBe(400);
    expect(gate.inFlight.has(code)).toBe(true);

    secondHeld.resolve();
    const secondOutcome = await second;
    expect(secondOutcome instanceof Response && secondOutcome.status).toBe(400);
    expect(gate.inFlight.has(code)).toBe(false);
  });

  it('never lets a late-settling attempt release a newer request entry', async () => {
    const firstStarted = Promise.withResolvers<void>();
    const firstHeld = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const secondHeld = Promise.withResolvers<void>();
    let decodes = 0;
    const store = recordingStore(claimed, 'refused');
    const { gate } = await service(store.access, async () => {
      decodes += 1;
      if (decodes === 1) {
        firstStarted.resolve();
        await firstHeld.promise;
      } else {
        secondStarted.resolve();
        await secondHeld.promise;
      }
      return { status: 'invalid_token' };
    });
    const code = randomCredential();
    const params = playParams();
    const codeRecord = attestedCode(code);
    const controller = new AbortController();

    const first = attestCodeExchange(params, codeRecord, gate, controller.signal);
    await firstStarted.promise;
    controller.abort();
    expect(gate.inFlight.has(code)).toBe(false);

    const second = attestCodeExchange(params, codeRecord, gate);
    await secondStarted.promise;
    expect(gate.inFlight.has(code)).toBe(true);

    firstHeld.resolve();
    const firstOutcome = await first;
    expect(firstOutcome instanceof Response && firstOutcome.status).toBe(400);
    expect(gate.inFlight.has(code)).toBe(true);

    secondHeld.resolve();
    const secondOutcome = await second;
    expect(secondOutcome instanceof Response && secondOutcome.status).toBe(400);
    expect(gate.inFlight.has(code)).toBe(false);
  });

  it('accepts e2e_ed25519 for allowlisted kilo-mobile account without spending Play Integrity budget', async () => {
    const allowedAccount = '11111111-2222-4333-8444-555555555555';
    const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    if (!('publicKey' in keyPair)) throw new Error('expected CryptoKeyPair');
    const spkiBuf = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    if (!(spkiBuf instanceof ArrayBuffer)) throw new Error('expected ArrayBuffer');
    const publicKeySpki = new Uint8Array(spkiBuf);
    const store = recordingStore(() => ({
      outcome: 'claimed',
      accountId: allowedAccount,
      storedKey: null,
    }));
    const { attestation } = await service(
      store.access,
      async () => {
        throw new Error('Play Integrity decode must not run for e2e_ed25519');
      },
      { publicKeySpki, allowedAccountIds: new Set([allowedAccount]) }
    );
    const code = randomCredential();
    const challenge = await playRequestHashOf(code);
    const signature = Buffer.from(
      await crypto.subtle.sign('Ed25519', keyPair.privateKey, new TextEncoder().encode(challenge))
    ).toString('base64url');
    const response = await call(
      await exchangeRequest(code, { attestation_type: 'e2e_ed25519', attestation: signature }),
      oauthDeps(issuingGrants().access, { attestation })
    );
    expect(response.status).toBe(200);
    expect(store.reservations).toHaveLength(0);
    expect(store.settles).toHaveLength(1);
    expect(store.settles[0].result).toEqual({ kind: 'attested', publicKey: null, signCount: null });
  });

  it('refuses e2e_ed25519 for non-allowlisted accounts, bad signatures, or disabled config', async () => {
    const allowedAccount = '11111111-2222-4333-8444-555555555555';
    const otherAccount = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    if (!('publicKey' in keyPair)) throw new Error('expected CryptoKeyPair');
    const spkiBuf = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    if (!(spkiBuf instanceof ArrayBuffer)) throw new Error('expected ArrayBuffer');
    const publicKeySpki = new Uint8Array(spkiBuf);
    const code = randomCredential();
    const challenge = await playRequestHashOf(code);
    const signature = Buffer.from(
      await crypto.subtle.sign('Ed25519', keyPair.privateKey, new TextEncoder().encode(challenge))
    ).toString('base64url');

    // Non-allowlisted account refused
    const wrongAccountStore = recordingStore(
      () => ({ outcome: 'claimed', accountId: otherAccount, storedKey: null }),
      'refused'
    );
    const svc1 = await service(wrongAccountStore.access, undefined, {
      publicKeySpki,
      allowedAccountIds: new Set([allowedAccount]),
    });
    const r1 = await call(
      await exchangeRequest(code, { attestation_type: 'e2e_ed25519', attestation: signature }),
      oauthDeps(issuingGrants().access, { attestation: svc1.attestation })
    );
    expect(r1.status).toBe(400);
    expect(wrongAccountStore.settles[0].result).toEqual({
      kind: 'refused',
      reason: 'synthetic_account_not_allowed',
    });

    // Disabled config refused
    const disabledStore = recordingStore(
      () => ({ outcome: 'claimed', accountId: allowedAccount, storedKey: null }),
      'refused'
    );
    const svc2 = await service(disabledStore.access, undefined, null);
    const r2 = await call(
      await exchangeRequest(code, { attestation_type: 'e2e_ed25519', attestation: signature }),
      oauthDeps(issuingGrants().access, { attestation: svc2.attestation })
    );
    expect(r2.status).toBe(400);
    expect(disabledStore.settles[0].result).toEqual({
      kind: 'refused',
      reason: 'synthetic_disabled',
    });

    // Invalid signature refused
    const badSig = Buffer.alloc(64, 0x42).toString('base64url');
    const badSigStore = recordingStore(
      () => ({ outcome: 'claimed', accountId: allowedAccount, storedKey: null }),
      'refused'
    );
    const svc3 = await service(badSigStore.access, undefined, {
      publicKeySpki,
      allowedAccountIds: new Set([allowedAccount]),
    });
    const r3 = await call(
      await exchangeRequest(code, { attestation_type: 'e2e_ed25519', attestation: badSig }),
      oauthDeps(issuingGrants().access, { attestation: svc3.attestation })
    );
    expect(r3.status).toBe(400);
    expect(r3.headers.get(UTS_ATTESTATION_REFUSAL_HEADER)).toBe('1');
    expect(badSigStore.settles[0].result).toEqual({
      kind: 'refused',
      reason: 'synthetic_signature_invalid',
    });
  });

  it('exchanges a browser_verified code without device attestation and sets refusal header only on device refusals', async () => {
    const browserVerifiedStore = recordingStore(() => ({ outcome: 'browser_verified' }));
    const { attestation } = await service(browserVerifiedStore.access, async () => {
      throw new Error('Play Integrity decode must not run for browser_verified');
    });
    const ok = await call(
      await exchangeRequest(randomCredential()),
      oauthDeps(issuingGrants().access, { attestation })
    );
    expect(ok.status).toBe(200);
    expect(browserVerifiedStore.reservations).toHaveLength(0);
    expect(browserVerifiedStore.settles).toHaveLength(0);

    const refusedStore = recordingStore(() => ({ outcome: 'refused' }));
    const refusedSvc = await service(refusedStore.access);
    const refused = await call(
      await exchangeRequest(randomCredential()),
      oauthDeps(fakeGrants().access, { attestation: refusedSvc.attestation })
    );
    expect(refused.status).toBe(400);
    expect(refused.headers.get(UTS_ATTESTATION_REFUSAL_HEADER)).toBe('1');

    const invalidGrantStore = recordingStore(() => ({ outcome: 'invalid_grant' }));
    const invalidGrantSvc = await service(invalidGrantStore.access);
    const invalidGrant = await call(
      await exchangeRequest(randomCredential()),
      oauthDeps(fakeGrants().access, { attestation: invalidGrantSvc.attestation })
    );
    expect(invalidGrant.status).toBe(400);
    expect(invalidGrant.headers.get(UTS_ATTESTATION_REFUSAL_HEADER)).toBeNull();
  });
});

describe('mobile browser-verified admission at /authorize', () => {
  const SESSION_ID = '11111111-2222-4333-8444-555555555555';
  const SITE_KEY = '0x4AAAAAAA-mobile-browser';
  const COOKIE = `${SESSION_COOKIE}=${'C'.repeat(43)}`;

  function authorizeUrl(extra: Record<string, string> = {}, clientId = 'kilo-mobile') {
    return `${config.endpoints.issuer}/authorize?${new URLSearchParams({
      client_id: clientId,
      redirect_uri: clientId === 'kilo-mobile' ? MOBILE_REDIRECT : 'http://127.0.0.1:4100/callback',
      response_type: 'code',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
      scope: clientId === 'kilo-mobile' ? MOBILE_SCOPE : 'kilo-api:profile.read',
      dpop_jkt: Buffer.alloc(32, 3).toString('base64url'),
      ...extra,
    }).toString()}`;
  }

  function handoffDeps(options: {
    turnstileOutcome?: 'passed' | 'refused' | 'retryable' | 'misconfigured';
    turnstileOff?: boolean;
    onTurnstile?: (token: string | null, action: string | undefined) => void;
    onRelease?: () => void;
  }): SignInDeps {
    const mail: SignInConfig['mail'] = options.turnstileOff
      ? { status: 'off' }
      : {
          status: 'on',
          mailgun: {
            apiKey: 'test',
            domain: 'mail.example',
            baseUrl: 'https://mailgun.test',
            from: 'Kilo <no-reply@mail.example>',
          },
          turnstile: {
            siteKey: SITE_KEY,
            secretKey: 'secret',
            verifyUrl: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
          },
          recipients: { kind: 'any' },
        };
    const settings: SignInConfig = {
      providers: Object.fromEntries(
        UTS_OAUTH_PROVIDERS.map(provider => [provider, { status: 'off' as const }])
      ) as SignInConfig['providers'],
      sso: { status: 'off' },
      mail,
      emailHashKey: { status: 'off' },
    };
    const session = {
      sessionId: SESSION_ID,
      accountId: ACCOUNT_ID,
      primaryEmail: 'user@example.test',
      authTime: new Date(),
      provenAuthTime: new Date(),
      amr: ['passkey'] as const,
      ssoConnectionId: null,
      ssoOrganizationId: null,
      selectedSsoActivation: null,
      providerIssuer: null,
      providerClientId: null,
      providerSid: null,
    };
    return {
      config,
      signIn: async work =>
        work({
          readSession: async () => session,
        } as never),
      releaseStore: options.onRelease,
      methods: {
        config,
        settings,
        store: {} as never,
        email: { status: 'off' },
        ...(options.turnstileOff
          ? {}
          : {
              turnstile: async (token, _ip, action) => {
                options.onTurnstile?.(token, action);
                return options.turnstileOutcome ?? 'passed';
              },
            }),
      },
    };
  }

  function extractConfirmation(html: string): string {
    const match = /name="confirmation" value="([^"]+)"/.exec(html);
    if (!match) throw new Error('expected confirmation hidden field');
    return match[1];
  }

  it('rejects mobile_admission for non-mobile clients or invalid values', async () => {
    const store = recordingStore(() => ({ outcome: 'invalid_grant' }));
    const { attestation } = await service(store.access);
    const nonMobile = await call(
      new Request(
        authorizeUrl(
          { [UTS_MOBILE_BROWSER_ADMISSION_PARAM]: UTS_MOBILE_BROWSER_ADMISSION_VALUE },
          'kilo-cli'
        )
      ),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(nonMobile.status).toBe(302);
    expect(new URL(nonMobile.headers.get('Location') ?? '').searchParams.get('error')).toBe(
      'invalid_request'
    );

    const invalidVal = await call(
      new Request(authorizeUrl({ [UTS_MOBILE_BROWSER_ADMISSION_PARAM]: 'other' })),
      oauthDeps(fakeGrants().access, { attestation })
    );
    expect(invalidVal.status).toBe(302);
    expect(new URL(invalidVal.headers.get('Location') ?? '').searchParams.get('error')).toBe(
      'invalid_request'
    );
  });

  it('renders Quiet Turnstile on confirmAppPage, verifies Turnstile before issuing mobileBrowserVerified code, and lets Deny bypass Turnstile', async () => {
    const store = recordingStore(() => ({ outcome: 'invalid_grant' }));
    const { attestation } = await service(store.access);
    const grants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const turnstileCalls: Array<{ token: string | null; action: string | undefined }> = [];
    let released = 0;
    const deps = oauthDeps(grants.access, {
      attestation,
      handoff: signInHandoff(
        handoffDeps({
          turnstileOutcome: 'passed',
          onTurnstile: (token, action) => turnstileCalls.push({ token, action }),
          onRelease: () => {
            released += 1;
          },
        }),
        null
      ),
    });
    const url = authorizeUrl({
      [UTS_MOBILE_BROWSER_ADMISSION_PARAM]: UTS_MOBILE_BROWSER_ADMISSION_VALUE,
    });

    const getRes = await call(new Request(url, { headers: { Cookie: COOKIE } }), deps);
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain('data-turnstile="required"');
    expect(html).toContain(`data-sitekey="${SITE_KEY}"`);
    expect(html).toContain(`data-action="${TURNSTILE_MOBILE_AUTHORIZE_ACTION}"`);
    expect(html).toContain('data-appearance="interaction-only"');
    expect(html).toContain('data-turnstile-bypass="true"');
    expect(getRes.headers.get('Content-Security-Policy')).toContain(
      'https://challenges.cloudflare.com'
    );
    const confirmation = extractConfirmation(html);

    // Deny skips Turnstile completely.
    const denyRes = await call(
      new Request(url, {
        method: 'POST',
        headers: {
          Cookie: COOKIE,
          Origin: config.endpoints.issuer,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ confirmation, decision: 'deny' }).toString(),
      }),
      deps
    );
    expect(denyRes.status).toBe(302);
    expect(new URL(denyRes.headers.get('Location') ?? '').searchParams.get('error')).toBe(
      'access_denied'
    );
    expect(turnstileCalls).toHaveLength(0);

    // Continue verifies Turnstile, releases store first, and marks the issued code mobileBrowserVerified.
    const okRes = await call(
      new Request(url, {
        method: 'POST',
        headers: {
          Cookie: COOKIE,
          Origin: config.endpoints.issuer,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          confirmation,
          'cf-turnstile-response': 'ts-token-valid',
        }).toString(),
      }),
      deps
    );
    expect(okRes.status).toBe(302);
    expect(new URL(okRes.headers.get('Location') ?? '').searchParams.get('code')).toBeTruthy();
    expect(released).toBe(1);
    expect(turnstileCalls).toEqual([
      { token: 'ts-token-valid', action: TURNSTILE_MOBILE_AUTHORIZE_ACTION },
    ]);
    expect(grants.calls).toContainEqual(
      expect.objectContaining({
        method: 'issueCode',
        input: expect.objectContaining({ mobileBrowserVerified: true }),
      })
    );
  });

  it('fails closed when Turnstile refuses, is retryable, or is unconfigured', async () => {
    const store = recordingStore(() => ({ outcome: 'invalid_grant' }));
    const { attestation } = await service(store.access);
    const url = authorizeUrl({
      [UTS_MOBILE_BROWSER_ADMISSION_PARAM]: UTS_MOBILE_BROWSER_ADMISSION_VALUE,
    });

    // Unconfigured Turnstile fails closed with 503 on GET.
    const offGrants = fakeGrants();
    const offRes = await call(
      new Request(url, { headers: { Cookie: COOKIE } }),
      oauthDeps(offGrants.access, {
        attestation,
        handoff: signInHandoff(handoffDeps({ turnstileOff: true }), null),
      })
    );
    expect(offRes.status).toBe(503);
    expect(offGrants.calls).toHaveLength(0);

    // Refused Turnstile returns 400 with notice and issues no code.
    const refusedGrants = fakeGrants();
    const refusedDeps = oauthDeps(refusedGrants.access, {
      attestation,
      handoff: signInHandoff(handoffDeps({ turnstileOutcome: 'refused' }), null),
    });
    const confirmHtml = await (
      await call(new Request(url, { headers: { Cookie: COOKIE } }), refusedDeps)
    ).text();
    const confirmation = extractConfirmation(confirmHtml);
    const refusedRes = await call(
      new Request(url, {
        method: 'POST',
        headers: {
          Cookie: COOKIE,
          Origin: config.endpoints.issuer,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          confirmation,
          'cf-turnstile-response': 'ts-token-bad',
        }).toString(),
      }),
      refusedDeps
    );
    expect(refusedRes.status).toBe(400);
    expect(await refusedRes.text()).toContain('The check that you are a person did not pass');
    expect(refusedGrants.calls).toHaveLength(0);

    // Retryable Turnstile returns 503 with Retry-After and issues no code.
    const retryGrants = fakeGrants();
    const retryDeps = oauthDeps(retryGrants.access, {
      attestation,
      handoff: signInHandoff(handoffDeps({ turnstileOutcome: 'retryable' }), null),
    });
    const retryRes = await call(
      new Request(url, {
        method: 'POST',
        headers: {
          Cookie: COOKIE,
          Origin: config.endpoints.issuer,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          confirmation,
          'cf-turnstile-response': 'ts-token-retry',
        }).toString(),
      }),
      retryDeps
    );
    expect(retryRes.status).toBe(503);
    expect(retryRes.headers.get('Retry-After')).toBeTruthy();
    expect(retryGrants.calls).toHaveLength(0);

    // Standard kilo-mobile authorize without mobile_admission renders no Turnstile and leaves mobileBrowserVerified unset.
    const standardGrants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const standardDeps = oauthDeps(standardGrants.access, {
      attestation,
      handoff: signInHandoff(handoffDeps({ turnstileOutcome: 'passed' }), null),
    });
    const stdUrl = authorizeUrl();
    const stdGet = await call(new Request(stdUrl, { headers: { Cookie: COOKIE } }), standardDeps);
    const stdHtml = await stdGet.text();
    expect(stdHtml).not.toContain('cf-turnstile');
    const stdPost = await call(
      new Request(stdUrl, {
        method: 'POST',
        headers: {
          Cookie: COOKIE,
          Origin: config.endpoints.issuer,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ confirmation: extractConfirmation(stdHtml) }).toString(),
      }),
      standardDeps
    );
    expect(stdPost.status).toBe(302);
    expect(standardGrants.calls).toContainEqual(
      expect.objectContaining({
        method: 'issueCode',
        input: expect.not.objectContaining({ mobileBrowserVerified: true }),
      })
    );
  });
});
