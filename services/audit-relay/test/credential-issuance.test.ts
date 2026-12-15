import { Buffer } from 'node:buffer';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  AUDIT_BATCH_MAX_COMPRESSED_BYTES,
  LOCAL_STS_ISSUER,
  STS_CREDENTIAL_ISSUANCE_PUBLISH,
  STS_ISSUERS,
  decodeAuditBatch,
  encodeAuditBatch,
  relayAudit,
  type AuditBatch,
  type AuditEvent,
  type AuditRow,
} from '@kilocode/sts-contracts';
import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src';
import { CREDENTIAL_ISSUANCE_PATH } from '../src/credential-issuance-ingress';
import type { Env } from '../src/env';
import { deadLetterKey } from '../src/relay/archive';
import { canonicalJson } from '../src/relay/canonical';
import { directBatchKey, directBatchPrefix } from '../src/relay/direct-archive';
import {
  auditEvent,
  axiomOk,
  env,
  eventIds,
  listObjectKeys,
  recordingFetch,
  uniqueStream,
} from './helpers';
import {
  isCredentialIssuanceReceipt,
  webCredentialIssuanceReceipt,
} from '../src/relay/credential-issuance';
import { streamRefusal } from '../src/relay/stream-producer';

const WEB_QUEUE = 'kilo-audit-credential-issuance-web-local';
const UTS_QUEUE = 'kilo-audit-credential-issuance-uts-local';
const WEB_STREAM = 'credential-issuance:development:web';
const UTS_STREAM = 'credential-issuance:development:uts';
const SOURCE = 'kilo:credential-issuance:development';
const TYPE = 'ai.kilo.user_credential.issued';
const { audience, scope } = STS_CREDENTIAL_ISSUANCE_PUBLISH;
const TEST_KID = 'sts-test-c4';

function webEvent(seq: number): AuditEvent {
  return {
    ...auditEvent(seq),
    source: SOURCE,
    type: TYPE,
    data: {
      classUid: 6003,
      activityId: seq === 1 ? 1 : 3,
      outcome: 'success',
      actor: { kind: 'system', id: 'web' },
      attributes: {
        producer: 'web',
        route: 'nextauth_session',
        version: 'dpl_CredentialReceiptTest',
        family: 'legacy',
        kind: 'browser_session',
        flow: seq === 1 ? 'sign_in' : 'renewal',
        change: seq === 1 ? 'created' : 'validity_extended',
      },
    },
  };
}

function utsEvent(seq: number): AuditEvent {
  return {
    ...webEvent(seq),
    data: {
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      actor: { kind: 'system', id: 'uts' },
      attributes: {
        producer: 'uts',
        route: 'device_token',
        version: '11111111-0022-4033-8044-555555555555',
        family: 'uts',
        kind: 'refresh',
        flow: 'device_code',
        change: 'created',
      },
    },
  };
}

function batch(event: AuditEvent, stream = WEB_STREAM): AuditBatch {
  return { schemaVersion: 1, stream, fromSeq: 1, toSeq: 1, events: [event] };
}

function withDiscardedWireData(payload: AuditBatch): Uint8Array {
  const json = `{"stream":"discarded.fixture.member",${JSON.stringify(payload).slice(1)}`;
  const gzip = gzipSync(json);
  gzip[3] |= 0x10; // RFC 1952 FCOMMENT; payload and CRC32 are unchanged.
  return Buffer.concat([
    gzip.subarray(0, 10),
    Buffer.from('discarded.fixture.comment\0'),
    gzip.subarray(10),
  ]);
}

async function readCanonicalArchive(key: string): Promise<AuditBatch> {
  const entry = await env.AUDIT_ARCHIVE.get(key);
  if (entry === null) throw new Error('Missing archived batch');
  const wire = new Uint8Array(await entry.arrayBuffer());
  const parsed = await decodeAuditBatch(wire);
  expect(wire[3]).toBe(0);
  expect(gunzipSync(wire).toString()).toBe(canonicalJson(parsed));
  return parsed;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

async function fixtureKeyPair(): Promise<CryptoKeyPair> {
  const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  if (!('privateKey' in key)) throw new Error('Expected an Ed25519 key pair');
  return key;
}

async function signingFixture() {
  const { privateKey, publicKey } = await fixtureKeyPair();
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  const signedToken = async (overrides: Record<string, unknown> = {}, signer = privateKey) => {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: LOCAL_STS_ISSUER,
      env: 'development',
      aud: audience,
      scope,
      sub: 'service:web',
      client_id: 'web',
      req: 'web',
      iat: now,
      exp: now + 120,
      jti: crypto.randomUUID(),
      ...overrides,
    };
    const encode = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));
    const input = `${encode({ alg: 'EdDSA', typ: 'at+jwt', kid: TEST_KID })}.${encode(claims)}`;
    const signature = await crypto.subtle.sign('Ed25519', signer, new TextEncoder().encode(input));
    return `${input}.${base64Url(new Uint8Array(signature))}`;
  };
  return {
    signedToken,
    reply: () => Response.json({ keys: [{ ...jwk, alg: 'EdDSA', kid: TEST_KID, use: 'sig' }] }),
  };
}

async function ingress(target: Env, body: Uint8Array, token?: string): Promise<Response> {
  const headers = new Headers({ 'content-type': 'application/gzip' });
  if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
  const req = new Request(`http://localhost:8820${CREDENTIAL_ISSUANCE_PATH}`, {
    method: 'POST',
    headers,
    body: new Uint8Array(body),
  });
  return worker.fetch(req, target, createExecutionContext());
}

async function deliver(queue: string, bytes: Uint8Array) {
  const id = crypto.randomUUID();
  const timestamp = new Date();
  const messages = createMessageBatch(queue, [
    { id, timestamp, attempts: 1, body: new Uint8Array(bytes).buffer },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(messages, env);
  const result = await getQueueResult(messages, ctx);
  expect(result.explicitAcks).toEqual([id]);
  expect(result.retryMessages).toEqual([]);
  return deadLetterKey(null, timestamp, id);
}

afterEach(() => vi.unstubAllGlobals());

it('enqueues only authenticated local Web receipts and reconciles the outbox, hot copy and immutable archive after replay', async () => {
  const auth = await signingFixture();
  const posted = recordingFetch(request => {
    if (request.url === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`) return auth.reply();
    if (request.url === 'https://axiom.test/v1/datasets/kilo-audit-test/ingest')
      return axiomOk(request);
    throw new Error('Unexpected fixture egress');
  });
  vi.stubGlobal('fetch', posted.impl);
  const queued: Uint8Array[] = [];
  let enqueueDown = false;
  const target: Env = {
    ...env,
    CREDENTIAL_ISSUANCE_RECEIPTS: 'true',
    CREDENTIAL_ISSUANCE_WEB_QUEUE: {
      send: async bytes => {
        if (enqueueDown) throw new Error('Fixture queue unavailable');
        queued.push(bytes);
        return {
          metadata: { metrics: { backlogCount: queued.length, backlogBytes: bytes.length } },
        };
      },
    },
  };
  const first = webEvent(1);
  const bytes = await encodeAuditBatch(batch(first));
  const webToken = await auth.signedToken();
  expect(
    (await ingress({ ...target, CREDENTIAL_ISSUANCE_RECEIPTS: 'false' }, bytes, webToken)).status
  ).toBe(404);
  expect(
    (await ingress({ ...target, CREDENTIAL_ISSUANCE_WEB_QUEUE: undefined }, bytes, webToken)).status
  ).toBe(503);
  expect(posted.requests).toEqual([]);
  expect((await ingress(target, bytes)).status).toBe(401);
  const badSignature = await fixtureKeyPair();
  for (const { claims, status } of [
    { claims: { env: 'production' }, status: 401 },
    { claims: { iss: STS_ISSUERS.production }, status: 401 },
    { claims: { aud: 'uts-feed' }, status: 403 },
    { claims: { scope: 'audit-relay:other' }, status: 403 },
    { claims: { client_id: 'uts', req: 'uts', sub: 'service:uts' }, status: 403 },
  ]) {
    expect((await ingress(target, bytes, await auth.signedToken(claims))).status).toBe(status);
  }
  expect(
    (await ingress(target, bytes, await auth.signedToken({}, badSignature.privateKey))).status
  ).toBe(401);
  expect(
    (await ingress(target, new Uint8Array(AUDIT_BATCH_MAX_COMPRESSED_BYTES + 1), webToken)).status
  ).toBe(413);
  expect(
    (await ingress(target, await encodeAuditBatch(batch(first, UTS_STREAM)), webToken)).status
  ).toBe(400);
  expect(queued).toEqual([]);
  expect(await listObjectKeys('streams/')).toEqual([]);
  expect(
    posted.requests.every(request => request.url === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`)
  ).toBe(true);

  const outbox: AuditRow[] = [{ seq: 1, event: first }];
  const tainted = withDiscardedWireData(batch(first));
  expect(await decodeAuditBatch(tainted)).toEqual(batch(first));
  let watermark = 0;
  const relay = () =>
    relayAudit({
      stream: WEB_STREAM,
      store: {
        nextRows: (cursor, limit) => outbox.filter(row => row.seq > cursor).slice(0, limit),
        watermark: () => watermark,
        advanceWatermark: seq => {
          watermark = seq;
        },
      },
      encode: async ({ stream, fromSeq, toSeq, rows }) =>
        fromSeq === 1
          ? tainted
          : await encodeAuditBatch({ schemaVersion: 1, stream, fromSeq, toSeq, events: rows }),
      send: async wire => {
        const response = await ingress(target, wire, webToken);
        if (response.status !== 202) throw new Error(`HTTP ${response.status}`);
      },
    });
  enqueueDown = true;
  await expect(relay()).rejects.toThrow('HTTP 503');
  expect(watermark).toBe(0);
  enqueueDown = false;
  expect(await relay()).toBe(1);
  expect(watermark).toBe(1);
  outbox.push({ seq: 2, event: webEvent(2) }, { seq: 3, event: webEvent(3) });
  expect(await relay()).toBe(2);
  expect(await relay()).toBe(0);
  expect(watermark).toBe(3);

  const [one, two] = queued;
  expect(queued).toHaveLength(2);
  expect(one[3]).toBe(0);
  expect(gunzipSync(one).toString()).toBe(gunzipSync(bytes).toString());
  await deliver(WEB_QUEUE, two);
  await deliver(WEB_QUEUE, one);
  await deliver(`${WEB_QUEUE}-dlq`, one);
  const keys = (await listObjectKeys(directBatchPrefix(WEB_STREAM))).sort();
  expect(keys).toHaveLength(2);
  const copies = await Promise.all(keys.map(readCanonicalArchive));
  expect(copies.map(copy => [copy.fromSeq, copy.toSeq])).toEqual([
    [1, 1],
    [2, 3],
  ]);
  expect(copies.flatMap(copy => copy.events)).toEqual(outbox.map(row => row.event));
  const posts = posted.requests.filter(request => request.url.startsWith('https://axiom.test/'));
  expect(posts.map(eventIds)).toEqual([
    [outbox[1].event.id, outbox[2].event.id],
    [first.id],
    [first.id],
  ]);
  expect([...new Set(posts.flatMap(eventIds))].sort()).toEqual(
    outbox.map(row => row.event.id).sort()
  );
  expect(await listObjectKeys('dead-letter/')).toEqual([]);
});

it('admits a token naming the secondary issuer when STS_ISSUER_SECONDARY is set', async () => {
  const auth = await signingFixture();
  const posted = recordingFetch(request => {
    if (request.url === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`) return auth.reply();
    throw new Error('Unexpected fixture egress');
  });
  vi.stubGlobal('fetch', posted.impl);
  const queued: Uint8Array[] = [];
  const secondary = 'http://127.0.0.1:8826';
  const target: Env = {
    ...env,
    CREDENTIAL_ISSUANCE_RECEIPTS: 'true',
    STS_ISSUER_SECONDARY: secondary,
    CREDENTIAL_ISSUANCE_WEB_QUEUE: {
      send: async bytes => {
        queued.push(bytes);
        return {
          metadata: { metrics: { backlogCount: queued.length, backlogBytes: bytes.length } },
        };
      },
    },
  };
  const bytes = await encodeAuditBatch(batch(webEvent(1)));
  const token = await auth.signedToken({ iss: secondary });
  expect((await ingress(target, bytes, token)).status).toBe(202);
  expect(queued).toHaveLength(1);
  expect((await ingress({ ...target, STS_ISSUER_SECONDARY: undefined }, bytes, token)).status).toBe(
    401
  );
});

it('allows only UTS completions on its exact environment queue and refuses relabelled C4 without retaining input', async () => {
  const sink = recordingFetch(request => {
    if (request.url.startsWith('https://axiom.test/')) return axiomOk(request);
    throw new Error('Unexpected fixture egress');
  });
  vi.stubGlobal('fetch', sink.impl);
  const access = utsEvent(2);
  access.data.attributes = {
    ...access.data.attributes,
    route: 'oauth_token',
    kind: 'access',
    flow: 'authorization_code',
    retry: 'code_retry',
    scope: 'kilo-gateway:inference',
  };
  const valid: AuditBatch = {
    schemaVersion: 1,
    stream: UTS_STREAM,
    fromSeq: 1,
    toSeq: 2,
    events: [utsEvent(1), access],
  };
  const acceptedIds = valid.events.map(event => event.id);
  const tainted = withDiscardedWireData(valid);
  expect(await decodeAuditBatch(tainted)).toEqual(valid);
  await deliver(UTS_QUEUE, tainted);
  expect(await readCanonicalArchive(await directBatchKey(UTS_STREAM, valid))).toEqual(valid);
  expect(sink.requests.map(eventIds)).toEqual([acceptedIds]);
  const acceptedKeys = await listObjectKeys('streams/');
  const privateLabel = utsEvent(1);
  privateLabel.data.attributes.email = 'must-not-retain@example.invalid';
  const invalidScope = {
    ...access,
    id: crypto.randomUUID(),
    data: { ...access.data, attributes: { ...access.data.attributes, scope: 'uts:invented' } },
  };
  const wrongSource = { ...utsEvent(1), source: 'kilo:credential-issuance:production' };
  const relabelled = { ...utsEvent(1), source: 'kilo:uts:development' };
  for (const { queue, payload, reason } of [
    {
      queue: `${UTS_QUEUE}-dlq`,
      payload: batch(webEvent(1), UTS_STREAM),
      reason: 'invalid_credential_issuance_receipt',
    },
    {
      queue: UTS_QUEUE,
      payload: batch(privateLabel, UTS_STREAM),
      reason: 'invalid_credential_issuance_receipt',
    },
    {
      queue: UTS_QUEUE,
      payload: batch(invalidScope, UTS_STREAM),
      reason: 'invalid_credential_issuance_receipt',
    },
    { queue: UTS_QUEUE, payload: batch(wrongSource, UTS_STREAM), reason: 'source_mismatch' },
    {
      queue: 'kilo-audit-credential-issuance-uts',
      payload: valid,
      reason: 'environment_mismatch',
    },
    {
      queue: 'kilo-audit-uts-local',
      payload: batch(relabelled, 'uts:development:0'),
      reason: 'source_mismatch',
    },
  ]) {
    const key = await deliver(queue, await encodeAuditBatch(payload));
    const refusal = await env.AUDIT_ARCHIVE.get(key);
    expect(await refusal?.text()).toBe(JSON.stringify({ queue, reason: `refused_${reason}` }));
  }
  expect(await listObjectKeys('streams/')).toEqual(acceptedKeys);
  expect(await listObjectKeys(directBatchPrefix(UTS_STREAM))).toHaveLength(1);
  expect(sink.requests.map(eventIds)).toEqual([acceptedIds]);
});

it('quarantines a malformed C4 marker on a legacy queue without retaining its wire body', async () => {
  const sink = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', sink.impl);
  const queue = 'kilo-audit';
  const stream = uniqueStream('malformed-c4');
  const event = auditEvent(1);
  const malformed = {
    ...batch(event, stream),
    events: [
      {
        ...event,
        type: TYPE,
        data: {
          ...event.data,
          actor: { ...event.data.actor, unexpected: 'fixture-only private label' },
        },
      },
    ],
  };
  const before = await listObjectKeys(directBatchPrefix(stream));
  const rejected = await deliver(queue, gzipSync(JSON.stringify(malformed)));
  expect(await (await env.AUDIT_ARCHIVE.get(rejected))?.text()).toBe(
    JSON.stringify({ queue, reason: 'undecodable' })
  );
  expect(await listObjectKeys(directBatchPrefix(stream))).toEqual(before);
  expect(sink.requests).toEqual([]);

  const legacy = batch(event, stream);
  const wire = withDiscardedWireData(legacy);
  await deliver(queue, wire);
  const stored = await env.AUDIT_ARCHIVE.get(await directBatchKey(stream, legacy));
  if (stored === null) throw new Error('Missing legacy archive batch');
  const rawStored = new Uint8Array(await stored.arrayBuffer());
  const storedText = await new Response(
    new Blob([rawStored]).stream().pipeThrough(new DecompressionStream('gzip'))
  ).text();
  expect(JSON.parse(storedText)).toEqual(legacy);
  expect(rawStored).not.toEqual(new Uint8Array(wire));
  expect(sink.requests.map(eventIds)).toEqual([[event.id]]);
});

it('admits encoded C4.5/C4.6 device and native Web receipts and refuses cross-arm labels', async () => {
  const version = 'dpl_CredentialReceiptTest012345';
  const receipt = (
    labels: Parameters<typeof webCredentialIssuanceReceipt>[0]['labels'],
    id: string
  ) =>
    webCredentialIssuanceReceipt({
      environment: 'development',
      labels,
      time: '2026-12-01T00:00:00.000Z',
      id,
    });
  const published = [
    receipt(
      {
        producer: 'web',
        route: 'device_auth_token',
        version,
        family: 'legacy',
        kind: 'access',
        flow: 'device_code',
        change: 'created',
      },
      '11111111-1111-4111-8111-111111111111'
    ),
    receipt(
      {
        producer: 'web',
        route: 'device_auth_token',
        version,
        family: 'legacy',
        kind: 'refresh',
        flow: 'device_code',
        change: 'created',
      },
      '22222222-2222-4222-8222-222222222222'
    ),
    receipt(
      {
        producer: 'web',
        route: 'device_auth_codes',
        version,
        family: 'legacy',
        kind: 'access',
        flow: 'device_code',
        change: 'created',
      },
      '66666666-6666-4666-8666-666666666666'
    ),
    receipt(
      {
        producer: 'web',
        route: 'native_token',
        version,
        family: 'legacy',
        kind: 'access',
        flow: 'native_sign_in',
        change: 'created',
      },
      '33333333-3333-4333-8333-333333333333'
    ),
    receipt(
      {
        producer: 'web',
        route: 'native_exchange',
        version,
        family: 'legacy',
        kind: 'refresh',
        flow: 'native_exchange',
        change: 'created',
      },
      '44444444-4444-4444-8444-444444444444'
    ),
    receipt(
      {
        producer: 'web',
        route: 'native_refresh',
        version,
        family: 'legacy',
        kind: 'access',
        flow: 'refresh_token',
        change: 'validity_extended',
      },
      '55555555-5555-4555-8555-555555555555'
    ),
  ];
  const encoded = await encodeAuditBatch({
    schemaVersion: 1,
    stream: WEB_STREAM,
    fromSeq: 1,
    toSeq: published.length,
    events: published,
  });
  const decoded = await decodeAuditBatch(encoded);
  expect(streamRefusal(decoded, WEB_QUEUE, 'development')).toBeNull();
  expect(decoded.events.map(event => isCredentialIssuanceReceipt(event, 'web'))).toEqual([
    true,
    true,
    true,
    true,
    true,
    true,
  ]);
  expect(decoded.events.every(event => !isCredentialIssuanceReceipt(event, 'uts'))).toBe(true);

  const wrongActor: AuditEvent = {
    ...published[0],
    data: { ...published[0].data, actor: { kind: 'system', id: 'uts' } },
  };
  expect(isCredentialIssuanceReceipt(wrongActor, 'web')).toBe(false);
  expect(streamRefusal({ ...decoded, events: [wrongActor] }, WEB_QUEUE, 'development')).toBe(
    'invalid_credential_issuance_receipt'
  );

  const wrongFamily: AuditEvent = {
    ...published[0],
    data: {
      ...published[0].data,
      attributes: { ...published[0].data.attributes, family: 'uts' },
    },
  };
  expect(isCredentialIssuanceReceipt(wrongFamily, 'web')).toBe(false);
  expect(streamRefusal({ ...decoded, events: [wrongFamily] }, WEB_QUEUE, 'development')).toBe(
    'invalid_credential_issuance_receipt'
  );

  const utsWithWebRoute: AuditEvent = {
    ...published[0],
    data: {
      ...published[0].data,
      actor: { kind: 'system', id: 'uts' },
      attributes: { ...published[0].data.attributes, producer: 'uts' },
    },
  };
  expect(isCredentialIssuanceReceipt(utsWithWebRoute, 'uts')).toBe(false);
  expect(isCredentialIssuanceReceipt(utsWithWebRoute, 'web')).toBe(false);

  const wrongEnvironment: AuditEvent = {
    ...published[0],
    source: 'kilo:credential-issuance:production',
  };
  expect(streamRefusal({ ...decoded, events: [wrongEnvironment] }, WEB_QUEUE, 'development')).toBe(
    'source_mismatch'
  );
});
