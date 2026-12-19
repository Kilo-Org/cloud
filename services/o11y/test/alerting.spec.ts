import { describe, it, expect, vi, beforeEach } from 'vitest';
import { shouldSuppress, recordAlertFired } from '../src/alerting/dedup';
import { BURN_RATE_WINDOWS } from '../src/alerting/slo-config';

function makeKvMock() {
  const store = new Map<string, { value: string; expiration?: number }>();
  const putSpy = vi.fn(async (key: string, value: string, opts?: { expirationTtl?: number }) => {
    store.set(key, { value, expiration: opts?.expirationTtl });
  });
  const kv = {
    get: vi.fn(async (key: string) => {
      const entry = store.get(key);
      if (!entry) return null;
      return entry.value;
    }),
    put: putSpy,
    delete: vi.fn(async () => {}),
    list: vi.fn(async () => ({ keys: [], list_complete: true, cacheStatus: null })),
    getWithMetadata: vi.fn(async () => ({ value: null, metadata: null, cacheStatus: null })),
  } as unknown as KVNamespace;
  return { kv, putSpy };
}

describe('slo-config', () => {
  it('has three burn-rate windows configured', () => {
    expect(BURN_RATE_WINDOWS).toHaveLength(3);
  });

  it('windows are ordered: two pages then one ticket', () => {
    const pages = BURN_RATE_WINDOWS.filter(w => w.severity === 'page');
    const tickets = BURN_RATE_WINDOWS.filter(w => w.severity === 'ticket');
    expect(pages).toHaveLength(2);
    expect(tickets).toHaveLength(1);
  });

  it('page burn rates are higher than ticket burn rates', () => {
    const pages = BURN_RATE_WINDOWS.filter(w => w.severity === 'page');
    const tickets = BURN_RATE_WINDOWS.filter(w => w.severity === 'ticket');
    for (const p of pages) {
      for (const t of tickets) {
        expect(p.burnRate).toBeGreaterThan(t.burnRate);
      }
    }
  });

  it('short windows are shorter than long windows', () => {
    for (const w of BURN_RATE_WINDOWS) {
      expect(w.shortWindowMinutes).toBeLessThan(w.longWindowMinutes);
    }
  });
});

describe('dedup', () => {
  let kv: KVNamespace;
  let putSpy: ReturnType<typeof makeKvMock>['putSpy'];

  beforeEach(() => {
    ({ kv, putSpy } = makeKvMock());
  });

  it('does not suppress when no prior alert exists', async () => {
    const result = await shouldSuppress(
      kv,
      'page',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(result).toBe(false);
  });

  it('suppresses when a prior alert exists', async () => {
    await recordAlertFired(kv, 'page', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'page',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(result).toBe(true);
  });

  it('does not suppress a different dimension', async () => {
    await recordAlertFired(kv, 'page', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'page',
      'error_rate',
      'anthropic',
      'claude-sonnet-4.5',
      'kilo-gateway'
    );
    expect(result).toBe(false);
  });

  it('does not suppress a different client for the same provider:model', async () => {
    await recordAlertFired(kv, 'page', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'page',
      'error_rate',
      'openai',
      'gpt-4',
      'other-client'
    );
    expect(result).toBe(false);
  });

  it('page suppresses ticket for the same dimension', async () => {
    await recordAlertFired(kv, 'page', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'ticket',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(result).toBe(true);
  });

  it('ticket does not suppress page', async () => {
    await recordAlertFired(kv, 'ticket', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'page',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(result).toBe(false);
  });

  it('page suppresses info for the same dimension', async () => {
    await recordAlertFired(kv, 'page', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'info',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(result).toBe(true);
  });

  it('ticket suppresses info for the same dimension', async () => {
    await recordAlertFired(kv, 'ticket', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'info',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(result).toBe(true);
  });

  it('info does not suppress ticket (escalation is independent)', async () => {
    await recordAlertFired(kv, 'info', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'ticket',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(result).toBe(false);
  });

  it('info does not suppress page', async () => {
    await recordAlertFired(kv, 'info', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'page',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(result).toBe(false);
  });

  it('records alert with TTL', async () => {
    await recordAlertFired(kv, 'page', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    expect(putSpy).toHaveBeenCalledWith(
      'o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway',
      expect.any(String),
      {
        expirationTtl: 15 * 60,
      }
    );
  });

  it('ticket cooldown is 4 hours', async () => {
    await recordAlertFired(kv, 'ticket', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    expect(putSpy).toHaveBeenCalledWith(
      'o11y:alert:ticket:error_rate:openai:gpt-4:kilo-gateway',
      expect.any(String),
      {
        expirationTtl: 4 * 60 * 60,
      }
    );
  });

  it('info cooldown is 4 hours', async () => {
    await recordAlertFired(kv, 'info', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    expect(putSpy).toHaveBeenCalledWith(
      'o11y:alert:info:error_rate:openai:gpt-4:kilo-gateway',
      expect.any(String),
      {
        expirationTtl: 4 * 60 * 60,
      }
    );
  });

  it('different dimensions are independent', async () => {
    await recordAlertFired(kv, 'page', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway');
    const result = await shouldSuppress(
      kv,
      'page',
      'error_rate',
      'openai',
      'gpt-4',
      'other-client'
    );
    expect(result).toBe(false);
  });

  it('short-circuits without higher-severity lookups when the same-severity marker exists', async () => {
    const get = vi.fn(async (key: string) =>
      key === 'o11y:alert:info:error_rate:openai:gpt-4:kilo-gateway' ? 'marker' : null
    );
    const shortCircuitKv = { get } as unknown as KVNamespace;

    const result = await shouldSuppress(
      shortCircuitKv,
      'info',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );

    expect(result).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('o11y:alert:info:error_rate:openai:gpt-4:kilo-gateway');
  });

  it('looks up higher severities sequentially and stops at the first marker', async () => {
    const pending: Array<{ key: string; resolve: (value: string | null) => void }> = [];
    const get = vi.fn(
      (key: string) =>
        new Promise<string | null>(resolve => {
          pending.push({ key, resolve });
        })
    );
    const sequentialKv = { get } as unknown as KVNamespace;

    const suppression = shouldSuppress(
      sequentialKv,
      'info',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );

    expect(get).toHaveBeenCalledTimes(1);
    expect(pending.map(entry => entry.key)).toEqual([
      'o11y:alert:info:error_rate:openai:gpt-4:kilo-gateway',
    ]);

    pending[0].resolve(null);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(pending.map(entry => entry.key)).toEqual([
      'o11y:alert:info:error_rate:openai:gpt-4:kilo-gateway',
      'o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway',
    ]);

    pending[1].resolve('page-marker');
    await expect(suppression).resolves.toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
