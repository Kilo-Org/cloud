import { Buffer } from 'node:buffer';
import {
  KILO_MOBILE_CLIENT_ID,
  emailStartAttestationChallengeInput,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { verifyKeyAttestation } from '../../src/attest/app-attest';
import type { AttestationSettings } from '../../src/attest/config';
import {
  attestCodeExchange,
  attestEmailStart,
  type AttestedCode,
  type AttestationGateDeps,
} from '../../src/attest/gate';
import type { PlayDecode } from '../../src/attest/play-integrity';
import type {
  AppAttestKey,
  AttestationAccess,
  AttestationStore,
  ClaimInput,
  ClaimPlayResult,
  ClaimResult,
  SettleInput,
  SettleOutcome,
} from '../../src/attest/store';
import {
  createIdentityStoreSession,
  type IdentityStore,
  type IdentityStoreSession,
  type WaitUntil,
} from '../../src/db/client';
import { paramsOf } from '../../src/oauth/params';
import { randomCredential } from '../../src/token/credentials';
import {
  attestationChallenge,
  clientDataHashOf,
  playIntegrityToken,
  playVerdict,
  standInAppAttestCa,
  standInAppAttestDevice,
  type StandInAppAttestCa,
} from '../../scripts/attest-standins';

const APP_ID = 'ABCDE12345.com.example.kilo';
const PACKAGE = 'com.example.kilo';
const DIGEST = new Uint8Array(32).fill(0x5a);
const ALLOWED_ACCOUNT = '11111111-2222-4333-8444-555555555555';

type QueryRecord = { clientId: number; text: string };

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryRecord[] = [];
let events: string[] = [];
let nextClientId = 0;

function queryText(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  return (arg as { text?: string }).text ?? '';
}

function resetPgState(): void {
  clients = [];
  queries = [];
  events = [];
  nextClientId = 0;
}

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

async function drain(promises: Promise<unknown>[]): Promise<void> {
  while (promises.length > 0) {
    const batch = promises.splice(0);
    await Promise.all(batch);
  }
}

async function probe(store: IdentityStore, label: string): Promise<void> {
  await store.rows({ text: `SELECT '${label}'`, values: [] }, z.object({}));
}

type Handlers = {
  claim?: (input: ClaimInput) => ClaimResult;
  claimPlayAttestation?: (
    input: ClaimInput,
    clientIp?: string | null
  ) => ClaimPlayResult | Promise<ClaimPlayResult>;
  settle?: (input: SettleInput) => SettleOutcome;
  reservePlayDecode?: (accountId: string, clientIp?: string | null) => boolean | Promise<boolean>;
  appAttestKey?: (keyId: Uint8Array) => AppAttestKey | null;
  advanceAppAttestKey?: (input: { keyId: Uint8Array; signCount: number }) => boolean;
  registerAppAttestKey?: (input: {
    keyId: Uint8Array;
    publicKey: Uint8Array;
  }) => 'registered' | 'key_known';
  countEmailStartPlayDecode?: () => boolean;
};

function harness(handlers: Handlers): {
  session: IdentityStoreSession;
  access: AttestationAccess;
  context: WaitUntil;
  promises: Promise<unknown>[];
} {
  const { context, promises } = waitUntilCollector();
  const session = createIdentityStoreSession('unused', context);
  const access: AttestationAccess = work =>
    session.access(async identityStore => {
      const unexpected = (method: string) => {
        throw new Error(`unexpected ${method}`);
      };
      const store: AttestationStore = {
        claim: async input => {
          await probe(identityStore, 'claim');
          return handlers.claim === undefined ? unexpected('claim') : handlers.claim(input);
        },
        claimPlayAttestation: async (input, clientIp) => {
          await probe(identityStore, 'claimPlayAttestation');
          return handlers.claimPlayAttestation === undefined
            ? unexpected('claimPlayAttestation')
            : await handlers.claimPlayAttestation(input, clientIp);
        },
        settle: async input => {
          await probe(identityStore, 'settle');
          return handlers.settle === undefined ? unexpected('settle') : handlers.settle(input);
        },
        reservePlayDecode: async (accountId, clientIp) => {
          await probe(identityStore, 'reserve');
          if (handlers.reservePlayDecode === undefined) return unexpected('reservePlayDecode');
          return await handlers.reservePlayDecode(accountId, clientIp);
        },
        exempt: async () => unexpected('exempt'),
        appAttestKey: async keyId => {
          await probe(identityStore, 'appAttestKey');
          if (handlers.appAttestKey === undefined) return unexpected('appAttestKey');
          return handlers.appAttestKey(keyId);
        },
        registerAppAttestKey: async input => {
          await probe(identityStore, 'registerAppAttestKey');
          if (handlers.registerAppAttestKey === undefined) {
            return unexpected('registerAppAttestKey');
          }
          return handlers.registerAppAttestKey(input);
        },
        advanceAppAttestKey: async input => {
          await probe(identityStore, 'advanceAppAttestKey');
          if (handlers.advanceAppAttestKey === undefined) {
            return unexpected('advanceAppAttestKey');
          }
          return handlers.advanceAppAttestKey(input);
        },
        countEmailStartPlayDecode: async () => {
          await probe(identityStore, 'countEmailStartPlayDecode');
          if (handlers.countEmailStartPlayDecode === undefined) {
            return unexpected('countEmailStartPlayDecode');
          }
          return handlers.countEmailStartPlayDecode();
        },
      };
      return await work(store);
    });
  access.release = () => session.release();
  return { session, access, context, promises };
}

function settingsFor(
  ca: StandInAppAttestCa | null,
  e2e: AttestationSettings['e2e'] = null
): AttestationSettings {
  return {
    appAttest: {
      appId: APP_ID,
      rootCertificate: ca?.root ?? new Uint8Array(),
      environments: ['production'],
    },
    play: {
      auth: {
        kind: 'service_account_key',
        key: { clientEmail: 'sa@example.com', privateKeyId: 'c'.repeat(40), privateKeyPem: '' },
      },
      endpoints: { tokenUri: 'https://example.com/token', apiBase: 'https://example.com/v1' },
      expectation: { packageName: PACKAGE, certificateDigests: [DIGEST] },
    },
    e2e,
  };
}

function gateFor(
  access: AttestationAccess,
  session: IdentityStoreSession,
  settings: AttestationSettings,
  decode: PlayDecode
): AttestationGateDeps {
  return {
    environment: 'development',
    settings,
    decode,
    store: access,
    releaseStore: () => {
      events.push('releaseStore');
      session.release();
    },
    inFlight: new Set(),
    now: Date.now,
  };
}

const unexpectedDecode: PlayDecode = async () => {
  throw new Error('unexpected decode');
};

function attestedCode(code: string): AttestedCode {
  return {
    code,
    codeHash: new Uint8Array(32).fill(0x11),
    clientId: KILO_MOBILE_CLIENT_ID,
    redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
    codeChallenge: 'B'.repeat(43),
    dpopJkt: new Uint8Array(32).fill(0x22),
    clientIp: '198.51.100.10',
  };
}

async function emailProofTarget(challenge: string): Promise<{
  requestHash: string;
  clientDataHash: Uint8Array;
}> {
  const requestHash = Buffer.from(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(emailStartAttestationChallengeInput(challenge))
    )
  ).toString('hex');
  const clientDataHash = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(requestHash))
  );
  return { requestHash, clientDataHash };
}

async function storedAppAttestKey(
  ca: StandInAppAttestCa,
  device: Awaited<ReturnType<typeof standInAppAttestDevice>>,
  clientDataHash: Uint8Array
): Promise<{ publicKey: Uint8Array; signCount: number }> {
  const result = await verifyKeyAttestation(
    {
      attestation: new Uint8Array(Buffer.from(await device.attest(clientDataHash), 'base64')),
      keyId: new Uint8Array(Buffer.from(device.keyId, 'base64')),
      clientDataHash,
      now: new Date(),
    },
    {
      appId: APP_ID,
      rootCertificate: ca.root,
      environments: ['production'],
    }
  );
  if (result.status !== 'verified') throw new Error(`attestation refused: ${result.reason}`);
  return { publicKey: result.publicKey, signCount: 0 };
}

beforeEach(() => {
  resetPgState();
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    clients.push({ id, ended: false });
    events.push(`connect:${id}`);
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    const client = clients.find(entry => entry.id === id);
    if (client !== undefined) client.ended = true;
    events.push(`end:${id}`);
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    queries.push({ clientId, text: queryText(arg) });
    events.push(`query:${clientId}`);
    return Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [], fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('attestation identity-store connection reuse', () => {
  it('reuses one connection for an app_attest_assertion email start', async () => {
    const ca = await standInAppAttestCa();
    const device = await standInAppAttestDevice(ca, APP_ID);
    const challenge = randomCredential();
    const { clientDataHash } = await emailProofTarget(challenge);
    const storedKey = await storedAppAttestKey(ca, device, clientDataHash);
    const { session, access, promises } = harness({
      appAttestKey: () => storedKey,
      advanceAppAttestKey: () => true,
    });
    const deps = gateFor(access, session, settingsFor(ca), unexpectedDecode);

    const outcome = await attestEmailStart({
      attestation: {
        type: 'app_attest_assertion',
        proof: await device.assert(clientDataHash),
        key_id: device.keyId,
      },
      challenge,
      deps,
    });
    expect(outcome).toBe('attested');
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(queries.map(query => query.text)).toEqual([
      "SELECT 'appAttestKey'",
      "SELECT 'advanceAppAttestKey'",
    ]);
    expect(clients[0]?.ended).toBe(true);
  });

  it.each(['app_attest_key', 'app_attest_assertion', 'e2e_ed25519'] as const)(
    'reuses one connection for local-only %s code-exchange claim, verification and settle',
    async proofType => {
      const code = randomCredential();
      const ca = proofType === 'e2e_ed25519' ? null : await standInAppAttestCa();
      let attestation: Record<string, string>;
      let storedKey: { publicKey: Uint8Array; signCount: number } | null = null;
      let e2e: AttestationSettings['e2e'] = null;

      if (proofType === 'e2e_ed25519') {
        const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
          'sign',
          'verify',
        ]);
        if (!('publicKey' in keyPair)) throw new Error('expected CryptoKeyPair');
        const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
        if (!(spki instanceof ArrayBuffer)) throw new Error('expected ArrayBuffer');
        const challenge = await attestationChallenge(code);
        const signature = Buffer.from(
          await crypto.subtle.sign(
            'Ed25519',
            keyPair.privateKey,
            new TextEncoder().encode(challenge)
          )
        ).toString('base64url');
        attestation = { attestation_type: 'e2e_ed25519', attestation: signature };
        e2e = {
          publicKeySpki: new Uint8Array(spki),
          allowedAccountIds: new Set([ALLOWED_ACCOUNT]),
        };
      } else {
        if (ca === null) throw new Error('expected App Attest CA');
        const device = await standInAppAttestDevice(ca, APP_ID);
        const clientDataHash = await clientDataHashOf(code);
        if (proofType === 'app_attest_key') {
          attestation = {
            attestation_type: 'app_attest_key',
            attestation: await device.attest(clientDataHash),
            attestation_key_id: device.keyId,
          };
        } else {
          storedKey = await storedAppAttestKey(ca, device, clientDataHash);
          attestation = {
            attestation_type: 'app_attest_assertion',
            attestation: await device.assert(clientDataHash),
            attestation_key_id: device.keyId,
          };
        }
      }

      const { session, access, promises } = harness({
        claim: () => ({ outcome: 'claimed', accountId: ALLOWED_ACCOUNT, storedKey }),
        settle: () => 'attested',
      });
      const deps = gateFor(access, session, settingsFor(ca, e2e), unexpectedDecode);
      const outcome = await attestCodeExchange(
        paramsOf(new URLSearchParams(attestation)),
        attestedCode(code),
        deps
      );
      expect(outcome).toEqual({ status: 'exchange' });
      await drain(promises);
      expect(clients.map(client => client.id)).toEqual([1]);
      expect(queries.map(query => query.text)).toEqual(["SELECT 'claim'", "SELECT 'settle'"]);
      expect(clients[0]?.ended).toBe(true);
    }
  );

  it('releases the connection and the claim on a fresh connection when local verification throws', async () => {
    const code = randomCredential();
    const ca = await standInAppAttestCa();
    const device = await standInAppAttestDevice(ca, APP_ID);
    const { session, access, promises } = harness({
      claim: () => ({ outcome: 'claimed', accountId: ALLOWED_ACCOUNT, storedKey: null }),
      settle: () => 'released',
    });
    const deps = gateFor(access, session, settingsFor(ca), unexpectedDecode);
    const params = paramsOf(
      new URLSearchParams({
        attestation_type: 'app_attest_assertion',
        attestation: await device.assert(await clientDataHashOf(code)),
        attestation_key_id: device.keyId,
      })
    );

    await expect(attestCodeExchange(params, attestedCode(code), deps)).rejects.toThrow(
      'an assertion claim came without its stored key'
    );
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1, 2]);
    expect(queries.map(query => ({ clientId: query.clientId, text: query.text }))).toEqual([
      { clientId: 1, text: "SELECT 'claim'" },
      { clientId: 2, text: "SELECT 'settle'" },
    ]);
    expect(clients.every(client => client.ended)).toBe(true);
  });

  it('releases the email-start connection before the Play Integrity decode', async () => {
    const challenge = randomCredential();
    const { requestHash } = await emailProofTarget(challenge);
    let decodeSawEndedConnection = false;
    const decode: PlayDecode = async () => {
      events.push('decode');
      decodeSawEndedConnection = clients[0]?.ended === true;
      return {
        status: 'decoded',
        verdict: {
          ...playVerdict({
            requestHash,
            packageName: PACKAGE,
            certificateDigest: Buffer.from(DIGEST).toString('base64url'),
          }),
          requestDetails: {
            requestPackageName: PACKAGE,
            requestHash,
            timestampMillis: Date.now(),
          },
        },
      };
    };
    const { session, access, promises } = harness({
      countEmailStartPlayDecode: () => true,
    });
    const deps = gateFor(access, session, settingsFor(null), decode);

    const outcome = await session.scope(() =>
      attestEmailStart({
        attestation: {
          type: 'play_integrity',
          proof: playIntegrityToken(),
        },
        challenge,
        deps,
      })
    );
    expect(outcome).toBe('attested');
    expect(decodeSawEndedConnection).toBe(true);
    const endAt = events.indexOf('end:1');
    expect(endAt).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('decode')).toBeGreaterThan(endAt);
    await drain(promises);
    expect(clients.map(client => client.id)).toEqual([1]);
    expect(clients[0]?.ended).toBe(true);
  });

  it('releases the code-exchange connection before the Play Integrity decode', async () => {
    const code = randomCredential();
    const requestHash = await attestationChallenge(code);
    let decodeSawEndedConnection = false;
    const decode: PlayDecode = async () => {
      events.push('decode');
      decodeSawEndedConnection = clients[0]?.ended === true;
      return {
        status: 'decoded',
        verdict: {
          ...playVerdict({
            requestHash,
            packageName: PACKAGE,
            certificateDigest: Buffer.from(DIGEST).toString('base64url'),
          }),
          requestDetails: {
            requestPackageName: PACKAGE,
            requestHash,
            timestampMillis: Date.now(),
          },
        },
      };
    };
    const { session, access, promises } = harness({
      claimPlayAttestation: () => ({
        outcome: 'claimed',
        accountId: ALLOWED_ACCOUNT,
        storedKey: null,
      }),
      settle: () => 'attested',
    });
    const deps = gateFor(access, session, settingsFor(null), decode);
    const params = paramsOf(
      new URLSearchParams({
        attestation_type: 'play_integrity',
        attestation: playIntegrityToken(),
      })
    );

    const outcome = await session.scope(() => attestCodeExchange(params, attestedCode(code), deps));
    expect(outcome).toEqual({ status: 'exchange' });
    expect(decodeSawEndedConnection).toBe(true);
    const endAt = events.indexOf('end:1');
    expect(endAt).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('decode')).toBeGreaterThan(endAt);
    await drain(promises);
    expect(clients.every(client => client.ended)).toBe(true);
  });
});
