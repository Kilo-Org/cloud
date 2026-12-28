import { env, evictDurableObject, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SandboxContainers } from '../../src/sandbox-containers/SandboxContainers.js';
import { encodeCloudflareProviderRef } from '../../src/sandbox-control/provider-ref.js';
import type { EgressAuditRequest } from '../../src/shared/egress-audit.js';

const sandboxId = 'sbx__egress_audit';
const PREFIX = 'containers:egress-audit:chunk:';
const NOW = Date.parse('2026-10-19T12:00:00.000Z');
const MAX_RECORDS = 64 * 256;
const allocationRefs = ['first', 'second', 'third'].map(instanceId =>
  encodeCloudflareProviderRef({ sandboxId, containment: false, instanceId })
);

type AuditRow = {
  id: number;
  request_id: string;
  record_json: string;
  committed_at_ms: number;
};

function request(overrides: Partial<EgressAuditRequest> = {}): EgressAuditRequest {
  return {
    requestId: crypto.randomUUID(),
    allocationRef: allocationRefs[0],
    timestamp: '2026-10-15T15:00:00.000Z',
    method: 'POST',
    hostname: 'example.com',
    protocol: 'https:',
    port: 443,
    decision: 'allowed',
    ...overrides,
  };
}

function readAuditRows(state: DurableObjectState): AuditRow[] {
  return [
    ...state.storage.sql.exec<AuditRow>(
      'SELECT id, request_id, record_json, committed_at_ms FROM egress_audit_records ORDER BY id ASC'
    ),
  ];
}

async function seedFullHistory(stub: DurableObjectStub<SandboxContainers>, committedAt: number) {
  return runInDurableObject(stub, async (instance, state) => {
    await instance.getEgressAudit();
    state.storage.transactionSync(() => {
      const batchSize = 24;
      for (let start = 1; start <= MAX_RECORDS; start += batchSize) {
        const batch = Array.from(
          { length: Math.min(batchSize, MAX_RECORDS - start + 1) },
          (_, offset) => ({ ...request(), id: start + offset })
        );
        const placeholders = batch.map(() => '(?, ?, ?, ?)').join(', ');
        const params = batch.flatMap(record => [
          record.id,
          record.requestId,
          JSON.stringify(record),
          committedAt,
        ]);
        state.storage.sql.exec(
          `INSERT INTO egress_audit_records (id, request_id, record_json, committed_at_ms) VALUES ${placeholders}`,
          ...params
        );
      }
      state.storage.sql.exec(
        'UPDATE egress_audit_meta SET last_id = ?, record_count = ?, legacy_checked = 1 WHERE id = 1',
        MAX_RECORDS,
        MAX_RECORDS
      );
    });
    const byId = (id: number) => {
      const [row] = state.storage.sql.exec<{ record_json: string }>(
        'SELECT record_json FROM egress_audit_records WHERE id = ? LIMIT 1',
        id
      );
      if (!row) throw new Error(`missing audit record ${id}`);
      return JSON.parse(row.record_json);
    };
    return {
      pruned: byId(64),
      retained: byId(65),
      last: byId(MAX_RECORDS),
    };
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('SandboxContainers egress audit RPC storage', () => {
  it('runs the actual Durable Object without a container and persists sanitized records', async () => {
    const stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    await runInDurableObject(stub, (instance, state) => {
      expect(instance).toBeInstanceOf(SandboxContainers);
      expect(state.container).toBeUndefined();
    });
    await expect(stub.getEgressAudit()).resolves.toEqual({ records: [], nextCursor: null });

    const input = request();
    const record = await stub.recordEgressRequest({
      ...input,
      url: 'https://user:secret@example.com/private?token=secret',
      headers: { Authorization: 'Bearer secret' },
      body: 'secret',
      error: 'secret',
    });
    expect(record).toEqual({ ...input, id: 1 });
    await expect(stub.getEgressAudit()).resolves.toEqual({ records: [record], nextCursor: null });
    const persisted = await runInDurableObject(stub, async (_instance, state) => ({
      rows: readAuditRows(state),
      kv: await state.storage.list(),
    }));
    expect(persisted.rows).toHaveLength(1);
    expect(persisted.rows[0]).toMatchObject({
      id: 1,
      request_id: input.requestId,
      committed_at_ms: expect.any(Number),
    });
    expect(JSON.parse(persisted.rows[0]?.record_json ?? '')).toEqual(record);
    expect(persisted.kv.size).toBe(0);
    expect(JSON.stringify(persisted.rows)).not.toContain('secret');
  });

  it('lazily migrates legacy chunk rows once and removes only migrated keys', async () => {
    let stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const legacyChunks = await runInDurableObject(stub, async (_instance, state) => {
      const chunks = [
        {
          records: Array.from({ length: 64 }, (_, index) => ({
            ...request(),
            id: index + 1,
          })),
          lastCommittedAtMs: NOW - 10_000,
        },
        {
          records: Array.from({ length: 2 }, (_, index) => ({
            ...request(),
            id: 65 + index,
          })),
          lastCommittedAtMs: NOW - 5_000,
        },
      ];
      for (const [index, chunk] of chunks.entries()) {
        await state.storage.put(`${PREFIX}${String(index).padStart(16, '0')}`, chunk);
      }
      await state.storage.put('containers:record:v1', { state: 'idle' });
      await state.storage.put('containers:billing-schedules:v1', []);
      return chunks;
    });
    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    await expect(stub.recordEgressRequest(legacyChunks[0].records[0])).resolves.toEqual(
      legacyChunks[0].records[0]
    );
    const next = await stub.recordEgressRequest(request());
    expect(next.id).toBe(67);
    const persisted = await runInDurableObject(stub, async (_instance, state) => ({
      rows: readAuditRows(state),
      chunks: await state.storage.list({ prefix: PREFIX }),
      unrelated: await state.storage.get('containers:record:v1'),
      schedules: await state.storage.get('containers:billing-schedules:v1'),
    }));
    expect(persisted.rows).toHaveLength(67);
    expect(JSON.parse(persisted.rows[0].record_json)).toEqual(legacyChunks[0].records[0]);
    expect(persisted.rows[0].committed_at_ms).toBe(NOW - 10_000);
    expect(JSON.parse(persisted.rows[64].record_json)).toEqual(legacyChunks[1].records[0]);
    expect(persisted.rows[64].committed_at_ms).toBe(NOW - 5_000);
    expect(JSON.parse(persisted.rows[66].record_json)).toEqual(next);
    expect(persisted.chunks.size).toBe(0);
    expect(persisted.unrelated).toEqual({ state: 'idle' });
    expect(persisted.schedules).toEqual([]);

    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    await expect(stub.getEgressAudit({ cursor: 64, limit: 10 })).resolves.toEqual({
      records: [...legacyChunks[1].records, next],
      nextCursor: null,
    });
    await expect(stub.recordEgressRequest(legacyChunks[0].records[0])).resolves.toEqual(
      legacyChunks[0].records[0]
    );
  });

  it('assigns unique monotonic ids to concurrent RPCs on cold and warm storage', async () => {
    const stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const expected = [];
    for (let batch = 0; batch < 2; batch++) {
      const inputs = Array.from({ length: 32 }, (_, index) =>
        request({
          allocationRef: allocationRefs[index % allocationRefs.length],
          decision: index % 2 === 0 ? 'allowed' : 'denied',
        })
      );
      const records = await Promise.all(inputs.map(input => stub.recordEgressRequest(input)));
      expect(records.map(record => record.id).sort((left, right) => left - right)).toEqual(
        Array.from({ length: inputs.length }, (_, index) => batch * inputs.length + index + 1)
      );
      for (const [index, record] of records.entries()) {
        expect(record).toEqual({ ...inputs[index], id: record.id });
      }
      expected.push(...records);
    }
    expect(new Set(expected.map(record => record.id)).size).toBe(64);
    await expect(stub.getEgressAudit({ limit: 100 })).resolves.toEqual({
      records: expected.sort((left, right) => left.id - right.id),
      nextCursor: null,
    });
    expect((await stub.recordEgressRequest(request())).id).toBe(65);
  });

  it('deduplicates concurrent repeated request ids including normalized UUID casing', async () => {
    const stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const input = request({ requestId: crypto.randomUUID() });
    const records = await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        stub.recordEgressRequest({
          ...input,
          requestId: index % 2 === 0 ? input.requestId : input.requestId.toUpperCase(),
        })
      )
    );
    for (const record of records) expect(record).toEqual({ ...input, id: 1 });
    await expect(stub.getEgressAudit()).resolves.toEqual({
      records: [{ ...input, id: 1 }],
      nextCursor: null,
    });
    expect((await stub.recordEgressRequest(request())).id).toBe(2);
  });

  it('replays an ambiguously acknowledged write after eviction without overwriting or consuming an id', async () => {
    let stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const input = request();
    await expect(
      stub.recordEgressRequest(input).then(() => {
        throw new Error('caller lost the committed RPC reply');
      })
    ).rejects.toThrow('caller lost the committed RPC reply');

    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const original = { ...input, id: 1 };
    await expect(stub.recordEgressRequest(input)).resolves.toEqual(original);
    await expect(
      stub.recordEgressRequest({
        ...input,
        allocationRef: allocationRefs[1],
        timestamp: '2026-10-15T16:00:00.000Z',
        hostname: 'changed.example.com',
        decision: 'denied',
      })
    ).resolves.toEqual(original);
    const next = await stub.recordEgressRequest(request({ allocationRef: allocationRefs[1] }));
    expect(next.id).toBe(2);
    await expect(stub.getEgressAudit()).resolves.toEqual({
      records: [original, next],
      nextCursor: null,
    });
  });

  it('returns deterministic numeric-id pages with exclusive cursors and bounded page sizes', async () => {
    const stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const expected = [];
    for (let index = 0; index < 125; index++) {
      expected.push(
        await stub.recordEgressRequest(
          request({
            allocationRef: allocationRefs[index % allocationRefs.length],
            timestamp: new Date(
              Date.parse('2026-10-15T15:00:00.000Z') - index * 1000
            ).toISOString(),
          })
        )
      );
    }

    await expect(stub.getEgressAudit()).resolves.toEqual({
      records: expected.slice(0, 50),
      nextCursor: 50,
    });
    const first = await stub.getEgressAudit({ limit: 10 });
    expect(first).toEqual({ records: expected.slice(0, 10), nextCursor: 10 });
    await expect(stub.getEgressAudit({ limit: 10 })).resolves.toEqual(first);

    const second = await stub.getEgressAudit({ cursor: first.nextCursor ?? 0, limit: 100 });
    expect(second).toEqual({ records: expected.slice(10, 110), nextCursor: 110 });
    const last = await stub.getEgressAudit({ cursor: second.nextCursor ?? 0, limit: 100 });
    expect(last).toEqual({ records: expected.slice(110), nextCursor: null });
    expect([...first.records, ...second.records, ...last.records]).toEqual(expected);
    await expect(stub.getEgressAudit({ cursor: 115, limit: 10 })).resolves.toEqual({
      records: expected.slice(115),
      nextCursor: null,
    });
    for (const cursor of [125, 126, Number.MAX_SAFE_INTEGER]) {
      await expect(stub.getEgressAudit({ cursor })).resolves.toEqual({
        records: [],
        nextCursor: null,
      });
    }
  });

  it('retains all allocation records, the cursor, and the sequence across reconstruction', async () => {
    let stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const first = await stub.recordEgressRequest(request());
    const second = await stub.recordEgressRequest(request({ allocationRef: allocationRefs[1] }));
    const page = await stub.getEgressAudit({ limit: 1 });
    expect(page).toEqual({ records: [first], nextCursor: 1 });

    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    await expect(stub.getEgressAudit({ limit: 1 })).resolves.toEqual(page);
    await expect(stub.recordEgressRequest(first)).resolves.toEqual(first);
    const third = await stub.recordEgressRequest(request({ allocationRef: allocationRefs[2] }));
    expect(third.id).toBe(3);
    await expect(stub.getEgressAudit({ cursor: page.nextCursor ?? 0 })).resolves.toEqual({
      records: [second, third],
      nextCursor: null,
    });

    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    await expect(stub.getEgressAudit()).resolves.toEqual({
      records: [first, second, third],
      nextCursor: null,
    });
    expect((await stub.recordEgressRequest(request())).id).toBe(4);
  });

  it('prunes only the oldest 64 rows atomically and preserves retained retries, cursors, unrelated data, and high-water ids across eviction', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    let stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const { pruned, retained, last } = await seedFullHistory(stub, NOW - 60_000);
    const unrelated = {
      'containers:record:v1': {
        state: 'idle',
        allocationRef: null,
        stopOpId: null,
        lastSnapshot: null,
      },
      'containers:billing-schedules:v1': [],
    };
    await runInDurableObject(stub, (_instance, state) => state.storage.put(unrelated));
    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    await expect(stub.recordEgressRequest(pruned)).resolves.toEqual(pruned);
    const next = await stub.recordEgressRequest(request());
    expect(next.id).toBe(16_385);
    const afterPrune = await runInDurableObject(stub, async (_instance, state) => ({
      rows: readAuditRows(state),
      chunks: await state.storage.list({ prefix: PREFIX }),
      record: await state.storage.get('containers:record:v1'),
      schedules: await state.storage.get('containers:billing-schedules:v1'),
    }));
    expect(afterPrune.rows).toHaveLength(MAX_RECORDS - 63);
    expect(afterPrune.rows[0]?.id).toBe(65);
    expect(afterPrune.rows.at(-1)?.id).toBe(16_385);
    expect(JSON.parse(afterPrune.rows.at(-1)?.record_json ?? '')).toEqual(next);
    expect(afterPrune.chunks.size).toBe(0);
    expect(afterPrune.record).toEqual(unrelated['containers:record:v1']);
    expect(afterPrune.schedules).toEqual(unrelated['containers:billing-schedules:v1']);
    await expect(stub.getEgressAudit({ cursor: 1, limit: 1 })).resolves.toEqual({
      records: [retained],
      nextCursor: retained.id,
    });
    await expect(stub.getEgressAudit({ cursor: last.id - 1 })).resolves.toEqual({
      records: [last, next],
      nextCursor: null,
    });
    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    await expect(stub.recordEgressRequest(retained)).resolves.toEqual(retained);
    expect((await stub.recordEgressRequest(request())).id).toBe(16_386);
    expect((await stub.recordEgressRequest(pruned)).id).toBe(16_387);
    const final = await runInDurableObject(stub, async (_instance, state) => ({
      count: readAuditRows(state).length,
      chunks: await state.storage.list({ prefix: PREFIX }),
    }));
    expect(final.count).toBe(MAX_RECORDS - 61);
    expect(final.chunks.size).toBe(0);
  });

  it('fails closed at capacity to protect recent retries and recovers after the retention window', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW + 59_999);
    let stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const { pruned } = await seedFullHistory(stub, NOW);
    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    const input = request();
    await runInDurableObject(stub, async instance => {
      await expect(instance.recordEgressRequest(input)).rejects.toThrow(
        'capacity reached within retry retention'
      );
    });
    await expect(stub.recordEgressRequest(pruned)).resolves.toEqual(pruned);
    expect(
      (await runInDurableObject(stub, (_instance, state) => readAuditRows(state))).length
    ).toBe(MAX_RECORDS);
    clock.mockReturnValue(NOW + 60_000);
    expect((await stub.recordEgressRequest(input)).id).toBe(16_385);
    await evictDurableObject(stub);
    stub = env.SANDBOX_CONTAINERS.getByName(sandboxId);
    expect((await stub.recordEgressRequest(input)).id).toBe(16_385);
    const rows = await runInDurableObject(stub, (_instance, state) => readAuditRows(state));
    expect(rows).toHaveLength(MAX_RECORDS - 63);
    expect(rows[0]?.id).toBe(65);
    expect(rows.at(-1)?.id).toBe(16_385);
  });
});
