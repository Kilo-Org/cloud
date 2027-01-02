import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { EgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
import {
  compileEgressPolicy,
  connectionInvalidated,
  intercepted,
  permitted,
  secretHost,
  type EgressPolicy,
} from './egress-lease.js';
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

  it('refuses renewals after expiry and requires a fresh snapshot to restore grants', async () => {
    vi.useFakeTimers();
    const onExpired = vi.fn();
    const grants = createGrantRegistry({ ...registry().authority, onExpired });
    grants.replace([grant()], 30_000);
    const close = vi.fn();
    const lease = await grants.acquire('10.0.1.20', 'example.com', close, signal());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(close).toHaveBeenCalledOnce();
    expect(grants.fresh()).toBe(false);
    expect(grants.renew(30_000)).toBe(false);
    expect(onExpired).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(grants.fresh()).toBe(false);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    expect(grants.renew(30_000)).toBe(false);
    expect(onExpired).toHaveBeenCalledOnce();
    expect(() => lease.policy()).toThrow();

    grants.replace([grant()], 12_000);
    expect(grants.fresh()).toBe(true);
    expect(grants.lookup('10.0.1.20')?.sandboxId).toBe('sbx_test');
    expect(grants.renew(12_000)).toBe(true);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(grants.lookup('10.0.1.20')).toBeDefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    expect(onExpired).toHaveBeenCalledTimes(2);
    grants.close();
  });

  it('rejects a renewal that lands on the exact expiry boundary before the timer callback', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const onExpired = vi.fn();
    const grants = createGrantRegistry({ ...registry().authority, onExpired });
    grants.replace([grant()], 30_000);
    vi.setSystemTime(start + 30_000);
    expect(grants.fresh()).toBe(false);
    expect(grants.renew(30_000)).toBe(false);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    expect(onExpired).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(grants.renew(30_000)).toBe(false);
    expect(onExpired).toHaveBeenCalledOnce();
    grants.close();
  });
});

describe('compiled egress policy host sets', () => {
  const policy: EgressPolicy = {
    sandboxId: 'sbx_test',
    allocationId: '11111111-1111-4111-8111-111111111111',
    allocationRef: 'allocation-1',
    allowlist: ['example.com'],
    audit: true,
    interceptedHosts: ['github.com'],
    networkSecretHosts: ['secret.example.com'],
  };
  function throwingList(values: string[]) {
    const list = [...values];
    Object.defineProperty(list, 'includes', {
      value: () => {
        throw new Error('linear host scan');
      },
    });
    return list;
  }

  it('compiles registry grants into Sets and looks up without Array.includes', async () => {
    const { grants } = registry();
    grants.replace(
      [
        grant({
          allowlist: throwingList(['example.com']),
          interceptedHosts: throwingList(['github.com']),
          networkSecretHosts: throwingList(['secret.example.com']),
        }),
      ],
      30_000
    );
    const live = grants.lookup('10.0.1.20');
    expect(live).toBeDefined();
    if (!live) return;
    expect(permitted(live, 'example.com')).toBe(true);
    expect(permitted(live, 'example.net')).toBe(false);
    expect(intercepted(live, 'github.com')).toBe(true);
    expect(intercepted(live, 'example.com')).toBe(false);
    expect(secretHost(live, 'secret.example.com')).toBe(true);
    expect(secretHost(live, 'example.com')).toBe(false);
    grants.close();
  });

  it('falls back to exact array lookups for uncompiled plain policies', () => {
    const plain = { ...policy };
    expect(permitted(plain, 'example.com')).toBe(true);
    expect(permitted(plain, 'example.net')).toBe(false);
    expect(intercepted(plain, 'github.com')).toBe(true);
    expect(secretHost(plain, 'secret.example.com')).toBe(true);
    expect(secretHost({}, 'secret.example.com')).toBe(false);
  });

  it('fails closed on non-canonical or malformed hostnames', () => {
    const compiled = compileEgressPolicy({ ...policy });
    const plain = { ...policy };
    for (const invalid of [
      '',
      'Example.com',
      'example.com.',
      'https://example.com',
      'example.com/path',
      '*.example.com',
      '127.0.0.1',
      'example.123',
      'example..com',
      '-example.com',
      'example-.com',
    ]) {
      expect(permitted(compiled, invalid)).toBe(false);
      expect(permitted(plain, invalid)).toBe(false);
      expect(intercepted(compiled, invalid)).toBe(false);
      expect(intercepted(plain, invalid)).toBe(false);
      expect(secretHost(compiled, invalid)).toBe(false);
      expect(secretHost(plain, invalid)).toBe(false);
    }
    expect(permitted(compiled, 'a'.repeat(64) + '.com')).toBe(false);
  });

  it('keeps compiled sets non-enumerable and drops them on spread overrides', () => {
    const compiled = compileEgressPolicy({ ...policy });
    const symbols = Object.getOwnPropertySymbols(compiled);
    expect(symbols).toHaveLength(1);
    expect(Object.getOwnPropertyDescriptor(compiled, symbols[0])?.enumerable).toBe(false);
    expect(Object.keys(compiled)).toEqual(Object.keys(policy));
    expect(JSON.parse(JSON.stringify(compiled))).toEqual(policy);

    const overridden = { ...compiled, allowlist: ['example.net'], interceptedHosts: [] };
    expect(Object.getOwnPropertySymbols(overridden)).toHaveLength(0);
    expect(permitted(overridden, 'example.com')).toBe(false);
    expect(permitted(overridden, 'example.net')).toBe(true);
    expect(intercepted(overridden, 'github.com')).toBe(false);
  });

  it('discards compiled sets when a grant is replaced', async () => {
    const { grants } = registry();
    grants.replace([grant({ allowlist: ['example.com'] })], 30_000);
    const first = grants.lookup('10.0.1.20');
    expect(first && permitted(first, 'example.com')).toBe(true);
    grants.put(grant({ allowlist: ['example.net'] }));
    const second = grants.lookup('10.0.1.20');
    expect(second && permitted(second, 'example.com')).toBe(false);
    expect(second && permitted(second, 'example.net')).toBe(true);
    if (second) {
      const copied = { ...second, allowlist: ['example.com'] };
      expect(Object.getOwnPropertySymbols(copied)).toHaveLength(0);
      expect(permitted(copied, 'example.com')).toBe(true);
    }
    grants.close();
  });

  it('checks scalar policy fields before host-set lookups on invalidation', () => {
    const guarded: EgressPolicy = {
      ...policy,
      allowlist: throwingList(['example.com']),
      interceptedHosts: throwingList(['github.com']),
      networkSecretHosts: throwingList(['secret.example.com']),
    };
    expect(
      connectionInvalidated(guarded, { ...guarded, allocationRef: 'allocation-2' }, 'example.com')
    ).toBe(true);
    expect(connectionInvalidated(guarded, { ...guarded, audit: false }, 'example.com')).toBe(true);
    expect(
      connectionInvalidated(guarded, { ...guarded, allowlist: undefined }, 'example.com')
    ).toBe(true);
    const normal = { ...policy };
    expect(connectionInvalidated(normal, normal, 'example.com')).toBe(false);
  });

  it('preserves invalidation semantics for allowlist, interception, and secret changes', () => {
    const compiled = compileEgressPolicy({ ...policy });
    expect(connectionInvalidated(compiled, compiled, 'example.com')).toBe(false);
    expect(
      connectionInvalidated(
        compiled,
        compileEgressPolicy({ ...policy, allowlist: ['example.net'] }),
        'example.com'
      )
    ).toBe(true);
    expect(
      connectionInvalidated(
        compiled,
        compileEgressPolicy({ ...policy, interceptedHosts: [] }),
        'github.com'
      )
    ).toBe(true);
    expect(
      connectionInvalidated(
        compiled,
        compileEgressPolicy({ ...policy, networkSecretHosts: [] }),
        'secret.example.com'
      )
    ).toBe(true);
  });
});

describe('stack proxy grant freshness anchored to send time', () => {
  it('deducts snapshot transit delay from freshness so grants expire at sentAt + freshForMs', async () => {
    vi.useFakeTimers();
    const sentAt = Date.now();
    const { grants } = registry();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(grants.replace([grant()], 30_000, sentAt)).toBe(true);
    const close = vi.fn();
    await grants.acquire('10.0.1.20', 'example.com', close, signal());
    await vi.advanceTimersByTimeAsync(19_999);
    expect(grants.fresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(grants.fresh()).toBe(false);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
    grants.close();
  });

  it('fails closed on a stale snapshot without activating its grants or keeping old ones', async () => {
    vi.useFakeTimers();
    const sentAt = Date.now();
    const authority = registry().authority;
    const onExpired = vi.fn();
    const grants = createGrantRegistry({ ...authority, onExpired });
    grants.replace([grant()], 30_000, sentAt);
    const close = vi.fn();
    const lease = await grants.acquire('10.0.1.20', 'example.com', close, signal());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(grants.replace([grant(next)], 10_000, sentAt)).toBe(false);
    expect(grants.fresh()).toBe(false);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
    expect(onExpired).toHaveBeenCalledOnce();
    expect(() => lease.policy()).toThrow();

    const emptyExpired = vi.fn();
    const empty = createGrantRegistry({ ...authority, onExpired: emptyExpired });
    expect(empty.replace([grant(next)], 10_000, sentAt)).toBe(false);
    expect(empty.fresh()).toBe(false);
    expect(empty.lookup('10.0.1.20')).toBeUndefined();
    expect(emptyExpired).not.toHaveBeenCalled();
    grants.close();
    empty.close();
  });

  it('anchors a delayed renewal to heartbeat send time instead of receipt time', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const { grants } = registry();
    grants.replace([grant()], 30_000, start);
    const close = vi.fn();
    await grants.acquire('10.0.1.20', 'example.com', close, signal());
    await vi.advanceTimersByTimeAsync(10_000);
    const heartbeatSentAt = Date.now();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(grants.renew(30_000, heartbeatSentAt)).toBe(true);
    await vi.advanceTimersByTimeAsync(10_999);
    expect(grants.fresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(grants.fresh()).toBe(false);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
    grants.close();
  });

  it('expires immediately when a delayed renewal arrives after its anchored deadline', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const authority = registry().authority;
    const onExpired = vi.fn();
    const grants = createGrantRegistry({ ...authority, onExpired });
    grants.replace([grant()], 30_000, start);
    const close = vi.fn();
    await grants.acquire('10.0.1.20', 'example.com', close, signal());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(grants.renew(5_000, start)).toBe(false);
    expect(grants.fresh()).toBe(false);
    expect(grants.lookup('10.0.1.20')).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
    expect(onExpired).toHaveBeenCalledOnce();
    grants.close();
  });

  it.each(['example.0x1', 'example.0x7f'])('rejects hex final label %s in admission', hostname => {
    expect(permitted({ allowlist: undefined }, hostname)).toBe(false);
    expect(permitted({ allowlist: [hostname] }, hostname)).toBe(false);
    expect(permitted(compileEgressPolicy({ allowlist: [hostname] }), hostname)).toBe(false);
    expect(intercepted({ interceptedHosts: [hostname] }, hostname)).toBe(false);
    expect(intercepted(compileEgressPolicy({ interceptedHosts: [hostname] }), hostname)).toBe(
      false
    );
    expect(secretHost({ networkSecretHosts: [hostname] }, hostname)).toBe(false);
    expect(secretHost(compileEgressPolicy({ networkSecretHosts: [hostname] }), hostname)).toBe(
      false
    );
  });

  it('accepts hyphenated numeric final label in admission when listed', () => {
    const hostname = 'example.1-2';
    expect(permitted(compileEgressPolicy({ allowlist: [hostname] }), hostname)).toBe(true);
    expect(intercepted(compileEgressPolicy({ interceptedHosts: [hostname] }), hostname)).toBe(true);
    expect(secretHost(compileEgressPolicy({ networkSecretHosts: [hostname] }), hostname)).toBe(
      true
    );
  });

  it('clamps a send timestamp ahead of local now after a backward clock step', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const { grants } = registry();
    grants.replace([grant()], 30_000, start);
    vi.setSystemTime(start + 10_000);
    const heartbeatSentAt = start + 10_000;
    vi.setSystemTime(start + 2_000);
    expect(grants.renew(30_000, heartbeatSentAt)).toBe(true);
    vi.setSystemTime(start + 31_999);
    expect(grants.fresh()).toBe(true);
    vi.setSystemTime(start + 32_000);
    expect(grants.fresh()).toBe(false);
    grants.close();
  });
});
