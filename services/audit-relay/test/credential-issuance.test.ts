import { Buffer } from 'node:buffer';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  decodeAuditBatch,
  encodeAuditBatch,
  type AuditBatch,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src';
import type { Env } from '../src/env';
import { getStreamDOStub } from '../src/dos/StreamDO';
import { deadLetterKey } from '../src/relay/archive';
import { canonicalJson } from '../src/relay/canonical';
import {
  isCredentialIssuanceReceipt,
  webCredentialIssuanceReceipt,
} from '../src/relay/credential-issuance';
import { directBatchKey, directBatchPrefix } from '../src/relay/direct-archive';
import { streamRefusal } from '../src/relay/stream-producer';
import {
  auditEvent,
  axiomOk,
  captureLogs,
  env,
  eventIds,
  listObjectKeys,
  recordingFetch,
  uniqueStream,
} from './helpers';

const WEB_QUEUE = 'kilo-audit-credential-issuance-web-local';
const UTS_QUEUE = 'kilo-audit-credential-issuance-uts-local';
const WEB_STREAM = 'credential-issuance:development:web';
const UTS_STREAM = 'credential-issuance:development:uts';
const SOURCE = 'kilo:credential-issuance:development';
const TYPE = 'ai.kilo.user_credential.issued';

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

const SYNTHETIC_CANARY = 'SYNTHETIC_CANARY_CREDENTIAL_ISSUANCE_4b2e';

function wireWithDiscardedCanary(payload: AuditBatch): Uint8Array {
  const json = `{"stream":"discarded.${SYNTHETIC_CANARY}",${JSON.stringify(payload).slice(1)}`;
  const gzip = gzipSync(json);
  gzip[3] |= 0x10;
  return Buffer.concat([
    gzip.subarray(0, 10),
    Buffer.from(`${SYNTHETIC_CANARY}\0`),
    gzip.subarray(10),
  ]);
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

it('archives Web queue deliveries immutably across primary and dead-letter replay', async () => {
  const posted = recordingFetch(request => axiomOk(request));
  vi.stubGlobal('fetch', posted.impl);
  const event = webEvent(1);
  const payload = batch(event);
  const wire = withDiscardedWireData(payload);
  await deliver(WEB_QUEUE, wire);
  await deliver(`${WEB_QUEUE}-dlq`, wire);

  const key = await directBatchKey(WEB_STREAM, payload);
  expect(await listObjectKeys(directBatchPrefix(WEB_STREAM))).toEqual([key]);
  expect(await readCanonicalArchive(key)).toEqual(payload);
  expect(posted.requests.map(eventIds)).toEqual([[event.id], [event.id]]);
  expect(await listObjectKeys('dead-letter/')).toEqual([]);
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

it('retains only refusal metadata for C4 ack conflicts and final DLQ preservation', async () => {
  const sink = recordingFetch(request => axiomOk(request));
  vi.stubGlobal('fetch', sink.impl);
  const logs = captureLogs();

  const send = async (
    queue: string,
    bytes: Uint8Array,
    id: string,
    attempts: number,
    target: Env
  ) => {
    const timestamp = new Date();
    const messages = createMessageBatch(queue, [
      { id, timestamp, attempts, body: new Uint8Array(bytes).buffer },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(messages, target);
    const result = await getQueueResult(messages, ctx);
    expect(result.explicitAcks).toEqual([id]);
    expect(result.retryMessages).toEqual([]);
    return timestamp;
  };

  const first = batch(webEvent(1));
  await send(WEB_QUEUE, await encodeAuditBatch(first), 'c4-conflict-first', 1, env);

  const conflict = batch({ ...webEvent(1), id: crypto.randomUUID() });
  const conflictWire = wireWithDiscardedCanary(conflict);
  await send(WEB_QUEUE, conflictWire, 'c4-conflict-second', 1, env);
  const conflictKeys = (await listObjectKeys('dead-letter/unknown/')).filter(key =>
    key.includes('c4-conflict-second')
  );
  expect(conflictKeys).toHaveLength(1);
  const conflictText = await (await env.AUDIT_ARCHIVE.get(conflictKeys[0]))?.text();
  expect(conflictText).toBe(JSON.stringify({ queue: WEB_QUEUE, reason: 'ack_conflict' }));
  expect(conflictText).not.toContain(SYNTHETIC_CANARY);

  const final = batch({ ...webEvent(1), id: crypto.randomUUID() });
  const finalWire = wireWithDiscardedCanary(final);
  const r2Failing: Env = {
    ...env,
    AUDIT_ARCHIVE: {
      ...env.AUDIT_ARCHIVE,
      put: async (...args: Parameters<R2Bucket['put']>) => {
        if (typeof args[0] === 'string' && args[0].startsWith('streams/')) {
          throw new Error('r2 down');
        }
        return env.AUDIT_ARCHIVE.put(...args);
      },
    },
  };
  const dlq = `${WEB_QUEUE}-dlq`;
  const r2Timestamp = await send(dlq, finalWire, 'c4-final-r2', 101, r2Failing);
  const r2Key = deadLetterKey(WEB_STREAM, r2Timestamp, 'c4-final-r2');
  const r2Text = await (await env.AUDIT_ARCHIVE.get(r2Key))?.text();
  expect(r2Text).toBe(JSON.stringify({ queue: dlq, reason: 'final_dlq_attempt' }));
  expect(r2Text).not.toContain(SYNTHETIC_CANARY);

  const allFailing: Env = {
    ...env,
    AUDIT_ARCHIVE: {
      ...env.AUDIT_ARCHIVE,
      put: async () => {
        throw new Error('r2 down');
      },
    },
  };
  await send(dlq, finalWire, 'c4-final-backup', 101, allFailing);
  const held = await runInDurableObject(
    getStreamDOStub(env, WEB_STREAM),
    async (_instance, state) => {
      const rows = [
        ...(
          await state.storage.list<{ bytes: Uint8Array }>({ prefix: 'dead_letter_backup:' })
        ).values(),
      ];
      return rows.map(row => new TextDecoder().decode(row.bytes));
    }
  );
  expect(held).toContain(JSON.stringify({ queue: dlq, reason: 'final_dlq_attempt' }));
  expect(held.join('\n')).not.toContain(SYNTHETIC_CANARY);

  expect(JSON.stringify(sink.requests)).not.toContain(SYNTHETIC_CANARY);
  expect(logs.lines.join('\n')).not.toContain(SYNTHETIC_CANARY);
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
