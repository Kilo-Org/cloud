import { createScheduledController, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src';
import { getRegistryDOStub } from '../src/dos/RegistryDO';
import { getStreamDOStub } from '../src/dos/StreamDO';
import { getVerifierDOStub } from '../src/dos/VerifierDO';
import { writeDirectBatch } from '../src/relay/direct-archive';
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

it('reports unresolved holes from the verifier state', async () => {
  const stream = uniqueStream('custody-holes');
  const stub = getVerifierDOStub(env, stream);
  await runInDurableObject(stub, async (_instance, state) => {
    const holes: HoleScanState = {
      legacyFloor: 0,
      highSeq: 9,
      holes: [
        { fromSeq: 2, toSeq: 2, firstSeenAtMs: 1 },
        { fromSeq: 5, toSeq: 6, firstSeenAtMs: 2 },
      ],
      next: 'forward',
    };
    await state.storage.put('sequence_holes', holes);
  });
  await expect(stub.unresolvedHoles()).resolves.toBe(2);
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
