import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
}));

vi.mock('../db/pg.js', () => ({ getPgDb: () => ({}) }));
vi.mock('../sandbox-id.js', () => ({
  hashToSandboxId: async (input: string, prefix: string) => `${prefix}_${input}`,
}));
vi.mock('../sandbox-control/stub.js', () => ({
  getSandboxControlStub: () => ({
    queueV1ReplayArtifactExpiry: mocks.queue,
  }),
}));
vi.mock('@kilocode/db/operation-ledger', () => ({
  MAX_CANONICAL_RESULT_BYTES: 4096,
  formatSandboxV1OperationKey: (input: { operation: string; key: string }) =>
    `${input.operation}:${input.key}`,
  getOperation: mocks.getOperation,
  admitOperation: mocks.admit,
  settleOperation: mocks.settle,
}));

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
  mocks.getOperation.mockReset().mockResolvedValue(null);
  mocks.admit.mockReset();
  mocks.settle.mockReset();
  mocks.put.mockReset().mockResolvedValue(undefined);
  mocks.delete.mockReset().mockResolvedValue(undefined);
  mocks.queue.mockReset().mockResolvedValue('artifact-key');
});

afterEach(() => {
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

  it('routes missing, expired, mismatched, failed and unknown rows through admission', async () => {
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
      [
        'unknown status',
        ledgerRow(requestSha256, {
          status: 'no_op',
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
      [
        'live lease past retention',
        ledgerRow(requestSha256, {
          status: 'admitted',
          expires_at: past,
          lease_expires_at: future,
          canonical_result: { requestSha256, resourceId: 'resource-1' },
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
