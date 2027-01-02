import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OperationLedger from '@kilocode/db/operation-ledger';
import type { Env } from '../types.js';
import { claimIdempotency, requestHash, type IdempotencyClaim } from './idempotency.js';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  getOperation: vi.fn(),
  admit: vi.fn(),
  settle: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
  queue: vi.fn(),
  getStub: vi.fn(),
}));

vi.mock('../db/pg.js', () => ({ getPgDb: () => ({}) }));
vi.mock('../sandbox-id.js', () => ({
  hashToSandboxId: async (input: string, prefix: string) => `${prefix}_${input}`,
}));
vi.mock('../sandbox-control/stub.js', () => ({
  getSandboxControlStub: mocks.getStub,
}));
vi.mock('@kilocode/db/operation-ledger', async importOriginal => {
  const actual = await importOriginal<typeof OperationLedger>();
  return {
    ...actual,
    MAX_CANONICAL_RESULT_BYTES: 4096,
    formatSandboxV1OperationKey: (input: { operation: string; key: string }) =>
      `${input.operation}:${input.key}`,
    getOperation: mocks.getOperation,
    admitOperation: mocks.admit,
    settleOperation: mocks.settle,
  };
});

const env = {
  WORKSPACE_ARTIFACTS_BUCKET: {
    get: mocks.get,
    put: mocks.put,
    delete: mocks.delete,
  },
} as unknown as Env;

type Fresh = Extract<IdempotencyClaim, { kind: 'fresh' }>;
type ClaimInfo = {
  requestSha256: string;
  resourceId: string;
  claimToken: string;
};

type AcquireOptions = { operation?: string; parentId?: string | null };

async function acquire({
  operation = 'exec',
  parentId = 'worktree_1',
}: AcquireOptions = {}): Promise<{ claim: Fresh; info: ClaimInfo }> {
  mocks.admit.mockImplementation(
    async (_db: unknown, input: { claimToken: string; initialCanonicalResult: ClaimInfo }) => ({
      admission: 'admitted',
      row: {
        id: 'row-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        canonical_result: {
          ...input.initialCanonicalResult,
          _claimToken: input.claimToken,
        },
      },
    })
  );
  const claim = await claimIdempotency(env, {
    userId: 'user-1',
    orgId: null,
    operation,
    parentId: parentId ?? undefined,
    key: 'key-1',
    intent: { action: 'test' },
  });
  if (claim.kind !== 'fresh') throw new Error('expected a fresh claim');
  const input = mocks.admit.mock.calls.at(-1)?.[1] as {
    claimToken: string;
    initialCanonicalResult: ClaimInfo;
    expectedCanonicalField: { value: string };
  };
  return {
    claim,
    info: {
      requestSha256: input.expectedCanonicalField.value,
      resourceId: input.initialCanonicalResult.resourceId,
      claimToken: input.claimToken,
    },
  };
}

function canonicalEntry(info: ClaimInfo, body: unknown) {
  return {
    requestSha256: info.requestSha256,
    resourceId: info.resourceId,
    _claimToken: info.claimToken,
    responseStatus: 200,
    responseResourceId: null,
    responseBody: body,
  };
}

function canonicalBytes(info: ClaimInfo, body: unknown) {
  return new TextEncoder().encode(JSON.stringify(canonicalEntry(info, body))).byteLength;
}

/** Builds a JSON-serializable body whose merged canonical receipt is exactly targetBytes. */
function bodyAtByteSize(info: ClaimInfo, targetBytes: number, unit: string) {
  const base = canonicalBytes(info, '');
  const unitBytes = new TextEncoder().encode(unit).byteLength;
  let remaining = targetBytes - base;
  let body = '';
  if (remaining >= unitBytes) {
    const count = Math.floor(remaining / unitBytes);
    body += unit.repeat(count);
    remaining -= count * unitBytes;
  }
  if (remaining > 0) body += 'a'.repeat(remaining);
  expect(canonicalBytes(info, body)).toBe(targetBytes);
  return body;
}

function spyBodyEncoding(bodyJson: string) {
  const original = TextEncoder.prototype.encode;
  const calls: unknown[] = [];
  const spy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (
    this: TextEncoder,
    input?: string
  ) {
    calls.push(input);
    return original.call(this, input);
  });
  return {
    bodyJsonCalls: () => calls.filter(input => input === bodyJson).length,
    calls: () => calls,
    restore: () => spy.mockRestore(),
  };
}

function spyDigest() {
  const original = crypto.subtle.digest.bind(crypto.subtle);
  const inputs: BufferSource[] = [];
  const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
    inputs.push(data);
    return original(algorithm, data);
  });
  return {
    inputs: () => inputs,
    restore: () => spy.mockRestore(),
  };
}

beforeEach(() => {
  mocks.get.mockReset();
  mocks.getStub.mockReset().mockReturnValue({ queueV1ReplayArtifactExpiry: mocks.queue });
  mocks.getOperation.mockReset().mockResolvedValue(null);
  mocks.admit.mockReset();
  mocks.settle.mockReset();
  mocks.put.mockReset().mockResolvedValue(undefined);
  mocks.delete.mockReset().mockResolvedValue(undefined);
  mocks.queue.mockReset().mockResolvedValue('artifact-key');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('v1 idempotency completion', () => {
  it('keeps the exact 4096-byte inline threshold for ASCII and multi-byte bodies', async () => {
    for (const unit of ['a', 'é', '€', '😀']) {
      for (const target of [4096, 4097]) {
        mocks.put.mockReset().mockResolvedValue(undefined);
        mocks.delete.mockReset().mockResolvedValue(undefined);
        mocks.queue.mockReset().mockResolvedValue('artifact-key');
        mocks.settle.mockReset().mockResolvedValue({ settled: true });

        const { claim, info } = await acquire();
        const body = bodyAtByteSize(info, target, unit);
        const bodyJson = JSON.stringify(body) ?? '';
        const encoding = spyBodyEncoding(bodyJson);

        await claim.complete({ status: 200, body });

        const settled = mocks.settle.mock.calls.at(-1)?.[1] as {
          canonicalResult: Record<string, unknown>;
        };
        expect(encoding.bodyJsonCalls(), `encode ${unit} ${target}`).toBeLessThanOrEqual(1);

        if (target === 4096) {
          expect(mocks.put, `inline ${unit}`).not.toHaveBeenCalled();
          expect(settled.canonicalResult.responseBody).toBe(body);
          expect(settled.canonicalResult.responseArtifactKey).toBeUndefined();
        } else {
          expect(mocks.put, `spill ${unit}`).toHaveBeenCalledTimes(1);
          const [key, written] = mocks.put.mock.calls[0] as [string, Uint8Array];
          expect(key).toBe('artifact-key');
          expect(written).toBeInstanceOf(Uint8Array);
          expect(new TextDecoder().decode(written)).toBe(bodyJson);
          expect(JSON.parse(new TextDecoder().decode(written))).toEqual(body);
          expect(settled.canonicalResult.responseArtifactKey).toBe('artifact-key');
          expect(settled.canonicalResult.responseArtifactSha256).toBe(
            createHash('sha256').update(bodyJson).digest('hex')
          );
        }
        encoding.restore();
      }
    }
  });

  it('serializes response.body at most once before settling', async () => {
    for (const spill of [false, true]) {
      mocks.put.mockReset().mockResolvedValue(undefined);
      mocks.delete.mockReset().mockResolvedValue(undefined);
      mocks.queue.mockReset().mockResolvedValue('artifact-key');
      mocks.settle.mockReset().mockResolvedValue({ settled: true });
      const { claim } = await acquire();
      let serializations = 0;
      const body = {
        toJSON() {
          serializations++;
          return spill ? 'x'.repeat(5000) : 'small';
        },
      };

      await claim.complete({ status: 200, body });

      // settleOperation is stubbed here; this asserts only the serialization
      // idempotency.ts performs before it hands the canonical result off.
      expect(serializations, `spill=${spill}`).toBe(1);
      expect(mocks.put).toHaveBeenCalledTimes(spill ? 1 : 0);
    }
  });

  it('does not encode a small inline response body at all', async () => {
    mocks.settle.mockResolvedValue({ settled: true });
    mocks.put.mockResolvedValue(undefined);
    const { claim } = await acquire();
    const body = 'unique-small-response-marker';
    const encoding = spyBodyEncoding(JSON.stringify(body) ?? '');

    await claim.complete({ status: 200, body });

    expect(encoding.calls().some(input => String(input).includes(body))).toBe(false);
    expect(mocks.put).not.toHaveBeenCalled();
    encoding.restore();
  });

  it('hashes a spilled payload concurrently with ordered persistence', async () => {
    mocks.settle.mockResolvedValue({ settled: true });
    mocks.queue.mockResolvedValue('artifact-key');
    let releasePut: (() => void) | undefined;
    mocks.put.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          releasePut = resolve;
        })
    );
    const { claim } = await acquire();
    const body = 'x'.repeat(5000);
    const bodyJson = JSON.stringify(body) ?? '';
    const encoding = spyBodyEncoding(bodyJson);
    const digest = spyDigest();

    const done = claim.complete({ status: 200, body });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.put).toHaveBeenCalledTimes(1);
    expect(digest.inputs().length).toBe(1);
    const written = mocks.put.mock.calls[0]?.[1];
    expect(written).toBeInstanceOf(Uint8Array);
    expect(digest.inputs()[0]).toBe(written);
    expect(encoding.bodyJsonCalls()).toBe(1);

    releasePut?.();
    await done;
    expect(mocks.settle).toHaveBeenCalledTimes(1);
    encoding.restore();
    digest.restore();
  });

  it('fails fast before encoding when an oversized response cannot spill', async () => {
    for (const body of ['€'.repeat(3000), 'x'.repeat(5000)]) {
      mocks.put.mockReset().mockResolvedValue(undefined);
      mocks.delete.mockReset().mockResolvedValue(undefined);
      mocks.queue.mockReset().mockResolvedValue('artifact-key');
      mocks.settle.mockReset().mockResolvedValue({ settled: true });
      const { claim } = await acquire({ operation: 'unknown.operation', parentId: null });
      const encoding = spyBodyEncoding(JSON.stringify(body) ?? '');

      await expect(claim.complete({ status: 200, body })).rejects.toMatchObject({
        status: 503,
        code: 'idempotency_replay_unavailable',
      });

      expect(mocks.put).not.toHaveBeenCalled();
      expect(mocks.queue).not.toHaveBeenCalled();
      expect(encoding.calls().some(input => String(input).includes(body))).toBe(false);
      encoding.restore();
    }
  });

  it('deletes the spilled artifact and returns 409 when the claim was lost', async () => {
    mocks.put.mockResolvedValue(undefined);
    mocks.delete.mockResolvedValue(undefined);
    mocks.queue.mockResolvedValue('artifact-key');
    mocks.settle.mockResolvedValue({ settled: false });
    const { claim } = await acquire();

    await expect(claim.complete({ status: 200, body: 'x'.repeat(5000) })).rejects.toMatchObject({
      status: 409,
      code: 'idempotency_in_progress',
    });
    expect(mocks.delete).toHaveBeenCalledWith('artifact-key');
  });

  it('preserves undefined response bodies without spilling', async () => {
    mocks.settle.mockResolvedValue({ settled: true });
    mocks.put.mockResolvedValue(undefined);
    const { claim } = await acquire();

    await claim.complete({ status: 200, body: undefined });

    const settled = mocks.settle.mock.calls.at(-1)?.[1] as {
      canonicalResult: Record<string, unknown>;
    };
    expect(mocks.put).not.toHaveBeenCalled();
    expect(settled.canonicalResult).toEqual({
      responseStatus: 200,
      responseResourceId: null,
      responseBody: undefined,
    });
    expect('responseArtifactKey' in settled.canonicalResult).toBe(false);
  });
});

function ledgerRow(
  requestSha256: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const now = Date.now();
  return {
    id: 'row-1',
    domain: 'sandbox_v1',
    organization_id: null,
    status: 'completed',
    expires_at: new Date(now + 60_000).toISOString(),
    lease_expires_at: new Date(now + 60_000).toISOString(),
    canonical_result: {
      requestSha256,
      resourceId: 'resource-1',
      responseStatus: 201,
      responseResourceId: 'resource-1',
      responseBody: { ok: true },
    },
    ...overrides,
  };
}

const baseRequest = {
  userId: 'user-1',
  orgId: null,
  operation: 'exec',
  parentId: 'worktree_1',
  key: 'key-1',
  intent: { action: 'test' },
};

describe('v1 idempotency read-only fast path', () => {
  it('replays a completed inline receipt without admitting or locking', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    mocks.getOperation.mockResolvedValue(ledgerRow(requestSha256));
    const beforeReplay = vi.fn(async () => {});

    const claim = await claimIdempotency(env, { ...baseRequest, beforeReplay });

    expect(claim).toEqual({
      kind: 'replay',
      status: 201,
      body: { ok: true },
      resourceId: 'resource-1',
    });
    expect(mocks.getOperation).toHaveBeenCalledWith(
      {},
      { userId: 'user-1', domain: 'sandbox_v1', operationKey: 'exec:key-1' }
    );
    expect(mocks.admit).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
    expect(beforeReplay).toHaveBeenCalledWith('resource-1');
  });

  it('authorizes before fetching an artifact and validates its digest', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    const body = { ok: 'artifact' };
    const bodyJson = JSON.stringify(body);
    const responseArtifactSha256 = createHash('sha256').update(bodyJson).digest('hex');
    mocks.getOperation.mockResolvedValue(
      ledgerRow(requestSha256, {
        canonical_result: {
          requestSha256,
          resourceId: 'resource-1',
          responseStatus: 200,
          responseResourceId: 'resource-1',
          responseArtifactKey: 'artifact-key',
          responseArtifactSha256,
        },
      })
    );
    const order: string[] = [];
    mocks.get.mockImplementation(async (key: string) => {
      order.push(`get:${key}`);
      return { text: async () => bodyJson };
    });

    const claim = await claimIdempotency(env, {
      ...baseRequest,
      beforeReplay: async resourceId => {
        order.push(`authorize:${resourceId}`);
      },
    });

    expect(claim).toEqual({
      kind: 'replay',
      status: 200,
      body,
      resourceId: 'resource-1',
    });
    expect(order).toEqual(['authorize:resource-1', 'get:artifact-key']);
    expect(mocks.admit).not.toHaveBeenCalled();

    mocks.get.mockClear();
    await expect(
      claimIdempotency(env, {
        ...baseRequest,
        beforeReplay: async () => {
          throw new Error('forbidden');
        },
      })
    ).rejects.toThrow('forbidden');
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it.each(['admitted', 'reconcile_pending'] as const)(
    'answers a %s live lease as in flight without admission',
    async status => {
      const requestSha256 = await requestHash(baseRequest.intent);
      mocks.getOperation.mockResolvedValue(
        ledgerRow(requestSha256, {
          status,
          canonical_result: { requestSha256 },
        })
      );

      await expect(claimIdempotency(env, baseRequest)).rejects.toMatchObject({
        status: 409,
        code: 'idempotency_in_progress',
        options: { retryable: true, retryAfterSeconds: 1 },
      });
      expect(mocks.admit).not.toHaveBeenCalled();
    }
  );

  it('keeps expiry and lease boundaries aligned with admission', async () => {
    const fixed = 1_900_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(fixed);
    const requestSha256 = await requestHash(baseRequest.intent);
    const atBoundary = ledgerRow(requestSha256, {
      status: 'admitted',
      expires_at: new Date(fixed).toISOString(),
      lease_expires_at: new Date(fixed).toISOString(),
      canonical_result: { requestSha256, resourceId: 'resource-1' },
    });
    mocks.getOperation.mockResolvedValue(atBoundary);

    await expect(claimIdempotency(env, baseRequest)).rejects.toMatchObject({
      status: 409,
      code: 'idempotency_in_progress',
    });
    expect(mocks.admit).not.toHaveBeenCalled();

    mocks.getOperation.mockResolvedValue({
      ...atBoundary,
      lease_expires_at: new Date(fixed - 1).toISOString(),
    });
    mocks.admit.mockResolvedValue({
      admission: 'takeover',
      row: {
        ...atBoundary,
        canonical_result: { requestSha256, resourceId: 'resource-1', _claimToken: 'next-token' },
      },
    });

    const takenOver = await claimIdempotency(env, baseRequest);

    expect(takenOver).toMatchObject({ kind: 'fresh', resourceId: 'resource-1', isNew: false });
    expect(mocks.admit).toHaveBeenCalledTimes(1);
  });

  it('answers live leases past retention as in flight without admission', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = new Date(Date.now() - 1).toISOString();
    for (const status of ['admitted', 'reconcile_pending'] as const) {
      mocks.getOperation.mockResolvedValue(
        ledgerRow(requestSha256, {
          status,
          expires_at: past,
          lease_expires_at: future,
          canonical_result: { requestSha256, resourceId: 'resource-1' },
        })
      );
      mocks.admit.mockReset();

      await expect(claimIdempotency(env, baseRequest)).rejects.toMatchObject({
        status: 409,
        code: 'idempotency_in_progress',
      });
      expect(mocks.admit, status).not.toHaveBeenCalled();
    }
  });

  it('classifies unknown statuses as settled without admission', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    mocks.getOperation.mockResolvedValue(
      ledgerRow(requestSha256, {
        status: 'no_op',
      })
    );

    const claim = await claimIdempotency(env, baseRequest);

    expect(claim).toEqual({
      kind: 'replay',
      status: 201,
      body: { ok: true },
      resourceId: 'resource-1',
    });
    expect(mocks.admit).not.toHaveBeenCalled();
  });

  it('routes missing, expired, mismatched and failed rows through admission', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = new Date(Date.now() - 1).toISOString();
    const cases: Array<[string, Record<string, unknown> | null]> = [
      ['missing', null],
      [
        'expired completed',
        ledgerRow(requestSha256, {
          expires_at: past,
          lease_expires_at: future,
        }),
      ],
      [
        'expired lease',
        ledgerRow(requestSha256, {
          status: 'admitted',
          lease_expires_at: past,
          canonical_result: { requestSha256 },
        }),
      ],
      [
        'failed',
        ledgerRow(requestSha256, {
          status: 'failed',
          canonical_result: { requestSha256 },
        }),
      ],
      ['organization mismatch', ledgerRow(requestSha256, { organization_id: 'org-other' })],
      [
        'request hash mismatch',
        ledgerRow(requestSha256, {
          canonical_result: { requestSha256: 'different', resourceId: 'resource-1' },
        }),
      ],
    ];

    for (const [label, row] of cases) {
      mocks.getOperation.mockResolvedValue(row);
      mocks.admit.mockReset().mockResolvedValue({
        admission: 'admitted',
        row: {
          id: 'row-2',
          expires_at: future,
          canonical_result: { requestSha256, resourceId: 'resource-2', _claimToken: 'token' },
        },
      });

      const claim = await claimIdempotency(env, baseRequest);

      expect(claim.kind, label).toBe('fresh');
      expect(mocks.admit, label).toHaveBeenCalledTimes(1);
    }
  });
});

type Outcome<T> =
  | { kind: 'resolved'; value: T }
  | { kind: 'rejected'; error: unknown }
  | { kind: 'watchdog' };

async function outcomeWithin<T>(promise: Promise<T>, advanceMs: number): Promise<Outcome<T>> {
  const settled = promise.then(
    value => ({ kind: 'resolved' as const, value }),
    error => ({ kind: 'rejected' as const, error })
  );
  const watchdog = new Promise<{ kind: 'watchdog' }>(resolve => {
    setTimeout(() => resolve({ kind: 'watchdog' }), advanceMs);
  });
  const raced = Promise.race([settled, watchdog]);
  await vi.advanceTimersByTimeAsync(advanceMs);
  return await raced;
}

function expectReplayUnavailable(outcome: Outcome<unknown>) {
  expect(outcome.kind).toBe('rejected');
  if (outcome.kind !== 'rejected') return;
  expect(outcome.error).toMatchObject({
    status: 503,
    code: 'idempotency_replay_unavailable',
    options: { retryable: true, retryAfterSeconds: 2 },
  });
}

describe('v1 idempotency bounded artifact I/O', () => {
  const WATCHDOG_MS = 20_000;
  const LATE_MS = 12_000;
  const OVERSIZED_BODY = 'x'.repeat(5000);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('bounds a never-settling expiry registration and never writes the artifact', async () => {
    const queueing = Promise.withResolvers<void>();
    mocks.queue.mockImplementationOnce(() => {
      queueing.resolve();
      return new Promise(() => {});
    });
    mocks.settle.mockResolvedValue({ settled: true });
    const { claim } = await acquire();

    const pending = claim.complete({ status: 200, body: OVERSIZED_BODY });
    await queueing.promise;
    const outcome = await outcomeWithin(pending, WATCHDOG_MS);

    expectReplayUnavailable(outcome);
    expect(mocks.getStub).toHaveBeenCalledWith(env, 'ses_worktree_1', { retry: { maxRetries: 0 } });
    expect(mocks.queue).toHaveBeenCalledTimes(1);
    expect(mocks.put).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
  });

  it('ignores a late expiry RPC resolution without writing or settling', async () => {
    const expiry = Promise.withResolvers<string>();
    mocks.queue.mockReturnValue(expiry.promise);
    mocks.settle.mockResolvedValue({ settled: true });
    const { claim } = await acquire();
    setTimeout(() => expiry.resolve('artifact-key'), LATE_MS);

    const outcome = await outcomeWithin(
      claim.complete({ status: 200, body: OVERSIZED_BODY }),
      WATCHDOG_MS
    );

    expectReplayUnavailable(outcome);
    expect(mocks.queue).toHaveBeenCalledTimes(1);
    expect(mocks.put).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('bounds a never-settling artifact write after expiry registration', async () => {
    mocks.queue.mockResolvedValue('artifact-key');
    const writing = Promise.withResolvers<void>();
    mocks.put.mockImplementationOnce(() => {
      writing.resolve();
      return new Promise(() => {});
    });
    mocks.settle.mockResolvedValue({ settled: true });
    const { claim } = await acquire();

    const pending = claim.complete({ status: 200, body: OVERSIZED_BODY });
    await writing.promise;
    const outcome = await outcomeWithin(pending, WATCHDOG_MS);

    expectReplayUnavailable(outcome);
    expect(mocks.put).toHaveBeenCalledTimes(1);
    expect(mocks.settle).not.toHaveBeenCalled();
  });

  it('cleans up a late write without settling a stale claim or deleting the winner', async () => {
    const stalePut = Promise.withResolvers<void>();
    const artifacts = new Map<string, Uint8Array>();
    mocks.put.mockImplementation((key: string, value: Uint8Array) => {
      if (key === 'stale-key') {
        return stalePut.promise.then(() => {
          artifacts.set(key, value);
        });
      }
      artifacts.set(key, value);
      return Promise.resolve();
    });
    mocks.delete.mockImplementation(async (key: string) => {
      artifacts.delete(key);
    });
    mocks.queue.mockResolvedValueOnce('stale-key');
    mocks.settle.mockResolvedValue({ settled: true });
    const { claim: stale } = await acquire();

    const staleOutcome = await outcomeWithin(
      stale.complete({ status: 200, body: OVERSIZED_BODY }),
      11_000
    );
    expectReplayUnavailable(staleOutcome);
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();

    mocks.queue.mockResolvedValueOnce('winner-key');
    const { claim: winner } = await acquire();
    await winner.complete({ status: 200, body: OVERSIZED_BODY });
    expect(mocks.settle).toHaveBeenCalledTimes(1);
    expect([...artifacts.keys()]).toEqual(['winner-key']);

    stalePut.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);

    expect([...artifacts.keys()]).toEqual(['winner-key']);
    expect(mocks.delete).toHaveBeenCalledWith('stale-key');
    expect(mocks.delete).not.toHaveBeenCalledWith('winner-key');
    expect(mocks.settle).toHaveBeenCalledTimes(1);
  });

  it('settles the failed caller path and recovers a same-key retry after a bounded failure', async () => {
    mocks.queue.mockImplementationOnce(() => new Promise(() => {}));
    mocks.settle.mockResolvedValue({ settled: true });
    const { claim, info } = await acquire();

    const first = await outcomeWithin(
      claim.complete({ status: 200, body: OVERSIZED_BODY }),
      11_000
    );
    expectReplayUnavailable(first);
    expect(mocks.settle).not.toHaveBeenCalled();

    await claim.fail();
    expect(mocks.settle).toHaveBeenLastCalledWith(
      {},
      {
        rowId: 'row-1',
        expectedClaimToken: info.claimToken,
        status: 'failed',
      }
    );

    mocks.queue.mockResolvedValue('recovered-key');
    mocks.put.mockResolvedValue(undefined);
    const retry = await claimIdempotency(env, {
      userId: 'user-1',
      orgId: null,
      operation: 'exec',
      parentId: 'worktree_1',
      key: 'key-1',
      resourceId: info.resourceId,
      intent: { action: 'test' },
    });
    expect(retry).toMatchObject({ kind: 'fresh', resourceId: info.resourceId, isNew: false });
    if (retry.kind !== 'fresh') throw new Error('expected a fresh retry claim');

    await retry.complete({ status: 200, body: OVERSIZED_BODY });

    const completed = mocks.settle.mock.calls.at(-1)?.[1] as {
      status: string;
      canonicalResult: Record<string, unknown>;
    };
    expect(completed.status).toBe('completed');
    expect(completed.canonicalResult).toMatchObject({ responseArtifactKey: 'recovered-key' });
  });

  it('bounds a stalled artifact fetch and recovers when the bucket clears', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    const body = { ok: 'artifact' };
    const bodyJson = JSON.stringify(body);
    const responseArtifactSha256 = createHash('sha256').update(bodyJson).digest('hex');
    mocks.getOperation.mockResolvedValue(
      ledgerRow(requestSha256, {
        canonical_result: {
          requestSha256,
          resourceId: 'resource-1',
          responseStatus: 200,
          responseResourceId: 'resource-1',
          responseArtifactKey: 'artifact-key',
          responseArtifactSha256,
        },
      })
    );
    const fetching = Promise.withResolvers<void>();
    mocks.get.mockImplementationOnce(() => {
      fetching.resolve();
      return new Promise(() => {});
    });

    const pending = claimIdempotency(env, baseRequest);
    await fetching.promise;
    const first = await outcomeWithin(pending, WATCHDOG_MS);
    expectReplayUnavailable(first);

    mocks.get.mockResolvedValue({ text: async () => bodyJson });
    await expect(claimIdempotency(env, baseRequest)).resolves.toEqual({
      kind: 'replay',
      status: 200,
      body,
      resourceId: 'resource-1',
    });
  });

  it('bounds a stalled replay artifact digest and ignores its late completion', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    const body = { ok: 'artifact' };
    const bodyJson = JSON.stringify(body);
    const responseArtifactSha256 = createHash('sha256').update(bodyJson).digest('hex');
    const artifactDigest = Uint8Array.from(Buffer.from(responseArtifactSha256, 'hex'))
      .buffer as ArrayBuffer;
    const digestStarted = Promise.withResolvers<void>();
    const stalledDigest = Promise.withResolvers<ArrayBuffer>();
    mocks.getOperation.mockImplementationOnce(async () => {
      vi.spyOn(crypto.subtle, 'digest').mockImplementation(() => {
        digestStarted.resolve();
        return stalledDigest.promise;
      });
      return ledgerRow(requestSha256, {
        canonical_result: {
          requestSha256,
          resourceId: 'resource-1',
          responseStatus: 200,
          responseResourceId: 'resource-1',
          responseArtifactKey: 'artifact-key',
          responseArtifactSha256,
        },
      });
    });
    mocks.get.mockResolvedValue({ text: async () => bodyJson });

    const pending = claimIdempotency(env, baseRequest);
    await digestStarted.promise;
    const outcome = await outcomeWithin(pending, 11_000);

    expectReplayUnavailable(outcome);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.admit).not.toHaveBeenCalled();

    stalledDigest.resolve(artifactDigest);
    await vi.advanceTimersByTimeAsync(LATE_MS);
    await expect(pending).rejects.toMatchObject({
      status: 503,
      code: 'idempotency_replay_unavailable',
    });
    expect(mocks.admit).not.toHaveBeenCalled();
  });

  it('removes a completed spill write on digest timeout without touching a retry', async () => {
    const artifacts = new Map<string, Uint8Array>();
    mocks.put.mockImplementation(async (key: string, value: Uint8Array) => {
      artifacts.set(key, value);
    });
    mocks.delete.mockImplementation(async (key: string) => {
      artifacts.delete(key);
    });
    mocks.queue.mockResolvedValueOnce('stale-key');
    mocks.settle.mockResolvedValue({ settled: true });
    const { claim: stale } = await acquire();
    const digestStarted = Promise.withResolvers<void>();
    const stalledDigest = Promise.withResolvers<ArrayBuffer>();
    const digestSpy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(() => {
      digestStarted.resolve();
      return stalledDigest.promise;
    });

    const pending = stale.complete({ status: 200, body: OVERSIZED_BODY });
    await digestStarted.promise;
    await vi.advanceTimersByTimeAsync(0);
    const outcome = await outcomeWithin(pending, 11_000);

    expectReplayUnavailable(outcome);
    expect(mocks.put).toHaveBeenCalledTimes(1);
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.delete).toHaveBeenCalledWith('stale-key');
    expect([...artifacts.keys()]).toEqual([]);

    digestSpy.mockRestore();
    mocks.queue.mockResolvedValueOnce('winner-key');
    const { claim: retry } = await acquire();
    await retry.complete({ status: 200, body: OVERSIZED_BODY });

    expect(mocks.settle).toHaveBeenCalledTimes(1);
    expect([...artifacts.keys()]).toEqual(['winner-key']);

    stalledDigest.resolve(new ArrayBuffer(32));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(mocks.delete).toHaveBeenCalledTimes(1);
    expect(mocks.delete).not.toHaveBeenCalledWith('winner-key');
    expect([...artifacts.keys()]).toEqual(['winner-key']);
    expect(mocks.settle).toHaveBeenCalledTimes(1);
  });

  it('shares one deadline across replay fetch, body read, and digest stages', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    const body = { ok: 'artifact' };
    const bodyJson = JSON.stringify(body);
    const responseArtifactSha256 = createHash('sha256').update(bodyJson).digest('hex');
    const artifactDigest = Uint8Array.from(Buffer.from(responseArtifactSha256, 'hex'))
      .buffer as ArrayBuffer;
    const stageDelayMs = 4_000;
    const cancel = vi.fn(async () => {});
    const fetching = Promise.withResolvers<void>();
    const digest = vi.fn(
      () =>
        new Promise<ArrayBuffer>(resolve => {
          setTimeout(() => resolve(artifactDigest), stageDelayMs);
        })
    );
    mocks.getOperation.mockImplementationOnce(async () => {
      vi.spyOn(crypto.subtle, 'digest').mockImplementation(digest);
      return ledgerRow(requestSha256, {
        canonical_result: {
          requestSha256,
          resourceId: 'resource-1',
          responseStatus: 200,
          responseResourceId: 'resource-1',
          responseArtifactKey: 'artifact-key',
          responseArtifactSha256,
        },
      });
    });
    mocks.get.mockImplementation(() => {
      fetching.resolve();
      return new Promise(resolve => {
        setTimeout(
          () =>
            resolve({
              body: { cancel },
              text: () =>
                new Promise<string>(textResolve => {
                  setTimeout(() => textResolve(bodyJson), stageDelayMs);
                }),
            }),
          stageDelayMs
        );
      });
    });

    const pending = claimIdempotency(env, baseRequest);
    await fetching.promise;
    const outcome = await outcomeWithin(pending, WATCHDOG_MS);

    expectReplayUnavailable(outcome);
    expect(cancel).not.toHaveBeenCalled();
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it('replays a response whose fetch, body read, and digest finish within the shared deadline', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    const body = { ok: 'artifact' };
    const bodyJson = JSON.stringify(body);
    const responseArtifactSha256 = createHash('sha256').update(bodyJson).digest('hex');
    const artifactDigest = Uint8Array.from(Buffer.from(responseArtifactSha256, 'hex'))
      .buffer as ArrayBuffer;
    const stageDelayMs = 2_000;
    const cancel = vi.fn(async () => {});
    const fetching = Promise.withResolvers<void>();
    const digest = vi.fn(
      () =>
        new Promise<ArrayBuffer>(resolve => {
          setTimeout(() => resolve(artifactDigest), stageDelayMs);
        })
    );
    mocks.getOperation.mockImplementationOnce(async () => {
      vi.spyOn(crypto.subtle, 'digest').mockImplementation(digest);
      return ledgerRow(requestSha256, {
        canonical_result: {
          requestSha256,
          resourceId: 'resource-1',
          responseStatus: 200,
          responseResourceId: 'resource-1',
          responseArtifactKey: 'artifact-key',
          responseArtifactSha256,
        },
      });
    });
    mocks.get.mockImplementation(() => {
      fetching.resolve();
      return new Promise(resolve => {
        setTimeout(
          () =>
            resolve({
              body: { cancel },
              text: () =>
                new Promise<string>(textResolve => {
                  setTimeout(() => textResolve(bodyJson), stageDelayMs);
                }),
            }),
          stageDelayMs
        );
      });
    });

    const pending = claimIdempotency(env, baseRequest);
    await fetching.promise;
    const outcome = await outcomeWithin(pending, 7_000);

    expect(outcome).toEqual({
      kind: 'resolved',
      value: {
        kind: 'replay',
        status: 200,
        body,
        resourceId: 'resource-1',
      },
    });
    expect(digest).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('bounds a stalled artifact body read and cancels the pending stream', async () => {
    const requestSha256 = await requestHash(baseRequest.intent);
    const bodyJson = JSON.stringify({ ok: 'artifact' });
    const responseArtifactSha256 = createHash('sha256').update(bodyJson).digest('hex');
    mocks.getOperation.mockResolvedValue(
      ledgerRow(requestSha256, {
        canonical_result: {
          requestSha256,
          resourceId: 'resource-1',
          responseStatus: 200,
          responseResourceId: 'resource-1',
          responseArtifactKey: 'artifact-key',
          responseArtifactSha256,
        },
      })
    );
    const cancel = vi.fn(async () => {});
    const reading = Promise.withResolvers<void>();
    mocks.get.mockResolvedValue({
      body: { cancel },
      text: () => {
        reading.resolve();
        return new Promise(() => {});
      },
    });

    const pending = claimIdempotency(env, baseRequest);
    await reading.promise;
    const outcome = await outcomeWithin(pending, WATCHDOG_MS);

    expectReplayUnavailable(outcome);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(['fetch', 'body'] as const)(
    'ignores a late artifact %s resolution after the deadline',
    async stage => {
      const requestSha256 = await requestHash(baseRequest.intent);
      const body = { ok: 'artifact' };
      const bodyJson = JSON.stringify(body);
      const responseArtifactSha256 = createHash('sha256').update(bodyJson).digest('hex');
      mocks.getOperation.mockResolvedValue(
        ledgerRow(requestSha256, {
          canonical_result: {
            requestSha256,
            resourceId: 'resource-1',
            responseStatus: 200,
            responseResourceId: 'resource-1',
            responseArtifactKey: 'artifact-key',
            responseArtifactSha256,
          },
        })
      );
      const cancel = vi.fn(async () => {});
      if (stage === 'fetch') {
        const fetch = Promise.withResolvers<{
          body: { cancel: () => Promise<void> };
          text: () => Promise<string>;
        }>();
        const called = Promise.withResolvers<void>();
        const text = vi.fn(async () => bodyJson);
        mocks.get.mockImplementationOnce(() => {
          called.resolve();
          return fetch.promise;
        });
        setTimeout(() => fetch.resolve({ body: { cancel }, text }), LATE_MS);

        const pending = claimIdempotency(env, baseRequest);
        await called.promise;
        const outcome = await outcomeWithin(pending, WATCHDOG_MS);
        expectReplayUnavailable(outcome);
        expect(text).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledTimes(1);
      } else {
        const text = Promise.withResolvers<string>();
        const called = Promise.withResolvers<void>();
        mocks.get.mockResolvedValue({
          body: { cancel },
          text: () => {
            called.resolve();
            return text.promise;
          },
        });
        setTimeout(() => text.resolve(bodyJson), LATE_MS);

        const pending = claimIdempotency(env, baseRequest);
        await called.promise;
        const outcome = await outcomeWithin(pending, WATCHDOG_MS);
        expectReplayUnavailable(outcome);
        expect(cancel).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('bounds lost-claim artifact deletion while preserving the 409', async () => {
    mocks.queue.mockResolvedValue('artifact-key');
    mocks.put.mockResolvedValue(undefined);
    mocks.settle.mockResolvedValue({ settled: false });
    const deleting = Promise.withResolvers<void>();
    mocks.delete.mockImplementation(() => {
      deleting.resolve();
      return new Promise(() => {});
    });
    const { claim } = await acquire();

    const pending = claim.complete({ status: 200, body: OVERSIZED_BODY });
    await deleting.promise;
    const outcome = await outcomeWithin(pending, 11_000);

    expect(outcome.kind).toBe('rejected');
    if (outcome.kind !== 'rejected') return;
    expect(outcome.error).toMatchObject({
      status: 409,
      code: 'idempotency_in_progress',
      options: { retryable: true, retryAfterSeconds: 1 },
    });
    expect(mocks.delete).toHaveBeenCalledWith('artifact-key');
  });
});
