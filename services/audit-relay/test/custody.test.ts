import { createScheduledController, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src';
import { getRegistryDOStub } from '../src/dos/RegistryDO';
import { getStreamDOStub } from '../src/dos/StreamDO';
import { getVerifierDOStub } from '../src/dos/VerifierDO';
import { deliverBatch, writeDirectBatch } from '../src/relay/direct-archive';
import type { HoleScanState } from '../src/relay/holes';
import { auditBatch, axiomOk, captureLogs, env, recordingFetch, uniqueStream } from './helpers';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('counts parked and Axiom-owed custody rows per stream object', async () => {
  const stream = uniqueStream('custody-counts');
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put({
      'hot_copy_parked:000000000002': { stream },
      'hot_copy:000000000003': { stream },
      'pending:000000000004': { stream },
      dead_letter_backup_counters: { rows: 2, bytes: 10, conflicts: 1, unpaged: 0 },
    });
  });
  await expect(stub.custodyCounts()).resolves.toEqual({ hotCopyParked: 1, axiomOwed: 4 });
});

it('reports hole custody only when the archive scan is complete', async () => {
  const stream = uniqueStream('custody-holes');
  const stub = getVerifierDOStub(env, stream);
  // No state at all: never a proven zero.
  await expect(stub.holeCustody()).resolves.toMatchObject({ complete: false });
  await runInDurableObject(stub, async (_instance, state) => {
    const holes: HoleScanState = {
      legacyFloor: 0,
      highSeq: 9,
      holes: [
        { fromSeq: 2, toSeq: 2, firstSeenAtMs: 1 },
        { fromSeq: 5, toSeq: 6, firstSeenAtMs: 2 },
      ],
      // A forward cursor left by a truncated scan: not complete.
      forwardCursor: 'cursor-1',
      next: 'forward',
    };
    await state.storage.put('sequence_holes', holes);
    await state.storage.put('scan_complete', false);
  });
  await expect(stub.holeCustody()).resolves.toMatchObject({
    complete: false,
    unresolvedHoles: 2,
    highSeq: 9,
  });
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put('scan_complete', true);
  });
  await expect(stub.holeCustody()).resolves.toMatchObject({
    complete: true,
    unresolvedHoles: 2,
    highSeq: 9,
  });
});

it('a direct batch in R2 without an Axiom ack fails custody until acked', async () => {
  const stream = uniqueStream('custody-direct-pending');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const registry = getRegistryDOStub(env);
  const before = await registry.stsBundleCustody();
  expect(before.directAxiomPending).toBeGreaterThanOrEqual(1);
  await registry.noteAxiomAcked(stream, 1, 1);
  const after = await registry.stsBundleCustody();
  expect(after.directAxiomPending).toBe(before.directAxiomPending - 1);
});

it('an out-of-order first ack never seeds the watermark from its own range', async () => {
  const stream = uniqueStream('custody-ack-order');
  const registry = getRegistryDOStub(env);
  const readAck = () =>
    runInDurableObject(registry, async (_instance, state) =>
      state.storage.get<{ through: number; ahead: [number, number][] }>(`axiom_acked:${stream}`)
    );
  await registry.noteAxiomAcked(stream, 10, 12);
  await expect(readAck()).resolves.toMatchObject({ through: 0, ahead: [[10, 12]] });
  await registry.noteAxiomAcked(stream, 1, 9);
  await expect(readAck()).resolves.toMatchObject({ through: 12, ahead: [] });
});

it('deliverBatch notes the Axiom ack only after ingestion succeeds', async () => {
  const stream = uniqueStream('custody-deliver-ack');
  vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
  await deliverBatch(env, auditBatch(1, 2, stream));
  const acked = await runInDurableObject(getRegistryDOStub(env), async (_instance, state) =>
    state.storage.get(`axiom_acked:${stream}`)
  );
  expect(acked).toMatchObject({ through: 2 });
});

it('aggregates STS bundle custody in the registry and the hourly sweep log', async () => {
  const stream = uniqueStream('custody-sweep');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(3, 3, stream));
  const streamStub = getStreamDOStub(env, stream);
  await runInDurableObject(streamStub, async (_instance, state) => {
    await state.storage.put({ 'hot_copy_parked:000000000002': { stream } });
  });

  const totals = await getRegistryDOStub(env).stsBundleCustody();
  expect(totals.streamsChecked).toBeGreaterThanOrEqual(1);
  expect(totals.hotCopyParked).toBeGreaterThanOrEqual(1);
  expect(totals.sequenceHoles).toBeGreaterThanOrEqual(1);

  const logs = captureLogs();
  vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
  await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
  const sweep = logs.lines
    .map(line => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .find(line => line?.event === 'audit_relay.hole_sweep');
  expect(sweep).toMatchObject({ event: 'audit_relay.hole_sweep' });
  expect(typeof sweep?.hot_copy_parked).toBe('number');
  expect(typeof sweep?.dead_letter_axiom_owed).toBe('number');
  expect(typeof sweep?.sequence_holes).toBe('number');
  expect(sweep?.hot_copy_parked as number).toBeGreaterThanOrEqual(1);
});
