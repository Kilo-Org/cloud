import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { EgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
import { createGrantRegistry } from './grants.js';

const grant = (overrides: Partial<AwsStackProxyGrant> = {}): AwsStackProxyGrant => ({
  address: '10.0.1.20',
  instanceId: 'i-0123456789abcdef0',
  sandboxId: 'sbx_test',
  allocationId: '11111111-1111-4111-8111-111111111111',
  allocationRef: 'allocation-1',
  allowlist: ['example.com', 'example.net'],
  audit: true,
  interceptedHosts: [],
  ...overrides,
});
const next = {
  instanceId: 'i-0fedcba9876543210',
  sandboxId: 'sbx_next',
  allocationId: '33333333-3333-4333-8333-333333333333',
  allocationRef: 'allocation-2',
};
const row = { requestId: crypto.randomUUID() } as EgressAuditRequest;

function registry() {
  const authority = {
    audit: vi.fn(async (_grant: AwsStackProxyGrant, _row: EgressAuditRequest) => {}),
    forwardScm: vi.fn(async (_grant: AwsStackProxyGrant, _request: Request) => new Response()),
    resolveSecret: vi.fn(async () => null),
  };
  return { authority, grants: createGrantRegistry(authority) };
}
const signal = () => new AbortController().signal;

afterEach(() => vi.useRealTimers());

describe('stack proxy grants by source address', () => {
  it('selects a grant by IPv4 or IPv4-mapped source and denies every other source', async () => {
    const { grants } = registry();
    grants.replace([grant()], 30_000);
    for (const source of ['10.0.1.20', '::ffff:10.0.1.20']) {
      const lease = await grants.acquire(source, 'example.com', () => {}, signal());
      expect(lease.policy().allocationRef).toBe('allocation-1');
      lease.release();
    }
    for (const source of [undefined, '10.0.1.21', '::1', 'fe80::1', '::ffff:10.0.1.21'])
      await expect(grants.acquire(source, 'example.com', () => {}, signal())).rejects.toMatchObject(
        { reason: 'grant_unavailable' }
      );
    expect(grants.lookup('::ffff:10.0.1.20')?.sandboxId).toBe('sbx_test');
    expect(grants.lookup('10.0.1.21')).toBeUndefined();
    grants.close();
  });

  it('keeps the next instance on a reused address safe from a late revoke', async () => {
    const { grants, authority } = registry();
    grants.replace([grant()], 30_000);
    const close = vi.fn();
    const old = await grants.acquire('10.0.1.20', 'example.com', close, signal());
    grants.put(grant(next));
    expect(close).toHaveBeenCalledOnce();
    expect(() => old.policy()).toThrow();
    await expect(old.audit(row, signal())).rejects.toThrow();
    grants.revoke('10.0.1.20', grant().allocationId);
    const current = await grants.acquire('10.0.1.20', 'example.com', () => {}, signal());
    expect(current.policy().sandboxId).toBe('sbx_next');
    await current.audit(row, signal());
    expect(authority.audit).toHaveBeenCalledWith(
      expect.objectContaining({ allocationId: next.allocationId }),
      row,
      expect.anything()
    );
    grants.revoke('10.0.1.20', next.allocationId);
    expect(() => current.policy()).toThrow();
    await expect(grants.acquire('10.0.1.20', 'example.com', () => {}, signal())).rejects.toThrow();
    grants.close();
  });

  it('closes only the connections that a policy change invalidates', async () => {
    const { grants } = registry();
    grants.replace([grant()], 30_000);
    const closeRemoved = vi.fn();
    const closeKept = vi.fn();
    await grants.acquire('10.0.1.20', 'example.net', closeRemoved, signal());
    const kept = await grants.acquire('10.0.1.20', 'example.com', closeKept, signal());
    grants.put(grant({ allowlist: ['example.com'] }));
    expect(closeRemoved).toHaveBeenCalledOnce();
    expect(closeKept).not.toHaveBeenCalled();
    expect(kept.policy().allowlist).toEqual(['example.com']);
    grants.put(grant({ allowlist: ['example.com'], audit: false }));
    expect(closeKept).toHaveBeenCalledOnce();
    grants.close();
  });

  it('drops every grant when the link stops renewing them', async () => {
    vi.useFakeTimers();
    const { grants } = registry();
    grants.replace([grant()], 30_000);
    const close = vi.fn();
    const lease = await grants.acquire('10.0.1.20', 'example.com', close, signal());
    await vi.advanceTimersByTimeAsync(20_000);
    grants.renew(30_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(close).toHaveBeenCalledOnce();
    expect(() => lease.policy()).toThrow();
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    grants.close();
  });

  it('applies a snapshot completely or not at all', async () => {
    const { grants } = registry();
    grants.replace([grant(), grant({ ...next, address: '10.0.1.21' })], 30_000);
    expect(() =>
      grants.replace([grant(), grant({ ...next, address: '10.0.1.20' })], 30_000)
    ).toThrow();
    expect(grants.lookup('10.0.1.21')?.sandboxId).toBe('sbx_next');
    const close = vi.fn();
    await grants.acquire('10.0.1.21', 'example.com', close, signal());
    grants.replace([grant()], 30_000);
    expect(close).toHaveBeenCalledOnce();
    expect(grants.lookup('10.0.1.21')).toBeUndefined();
    expect(grants.lookup('10.0.1.20')?.sandboxId).toBe('sbx_test');
    grants.close();
  });

  it('bounds the connections of one allocation', async () => {
    const grants = createGrantRegistry({
      ...registry().authority,
      maxConnectionsPerAllocation: 1,
    });
    grants.replace([grant()], 30_000);
    const first = await grants.acquire('10.0.1.20', 'example.com', () => {}, signal());
    await expect(
      grants.acquire('10.0.1.20', 'example.com', () => {}, signal())
    ).rejects.toMatchObject({ reason: 'grant_connection_limit' });
    first.release();
    (await grants.acquire('10.0.1.20', 'example.com', () => {}, signal())).release();
    grants.close();
  });

  it('anchors freshness to the request send time and clamps future skew', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { grants } = registry();
    const close = vi.fn();
    expect(grants.replace([grant()], 30_000, 994_000)).toBe(true);
    const lease = await grants.acquire('10.0.1.20', 'example.com', close, signal());
    await vi.advanceTimersByTimeAsync(23_999);
    expect(grants.lookup('10.0.1.20')).toBeDefined();
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledOnce();
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    await expect(lease.audit(row, signal())).rejects.toThrow();
    grants.close();

    vi.setSystemTime(2_000_000);
    const skewed = registry().grants;
    expect(skewed.replace([grant()], 30_000, 2_010_000)).toBe(true);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(skewed.lookup('10.0.1.20')).toBeDefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(skewed.lookup('10.0.1.20')).toBeUndefined();
    skewed.close();
  });

  it('fails closed when a snapshot or renew arrives after its anchored deadline or grants expired', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { grants } = registry();
    const staleClose = vi.fn();
    grants.replace([grant()], 30_000);
    await grants.acquire('10.0.1.20', 'example.com', staleClose, signal());
    expect(grants.replace([grant(next)], 30_000, 960_000)).toBe(false);
    expect(staleClose).toHaveBeenCalledOnce();
    expect(grants.lookup('10.0.1.20')).toBeUndefined();

    expect(grants.replace([grant()], 30_000, 1_000_000)).toBe(true);
    const expiredClose = vi.fn();
    await grants.acquire('10.0.1.20', 'example.com', expiredClose, signal());
    await vi.advanceTimersByTimeAsync(30_001);
    expect(expiredClose).toHaveBeenCalledOnce();
    // The frame was sent while grants were live, but it arrives after expiry and was dropped.
    expect(grants.renew(30_000, 1_015_000)).toBe(false);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();

    expect(grants.replace([grant()], 30_000, Date.now())).toBe(true);
    expect(grants.renew(30_000, Date.now() - 30_000)).toBe(false);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    grants.close();
  });
});
