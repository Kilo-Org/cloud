import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  alertMarkerKey,
  readAlertMarkers,
  readAlertSuppression,
  shouldSuppress,
  recordAlertFired,
} from '../src/alerting/dedup';
import { BURN_RATE_WINDOWS } from '../src/alerting/slo-config';

function makeKvMock() {
  const store = new Map<string, { value: string; expiration?: number }>();
  const putSpy = vi.fn(async (key: string, value: string, opts?: { expirationTtl?: number }) => {
    store.set(key, { value, expiration: opts?.expirationTtl });
  });
  const kv = {
    get: vi.fn(async (keyOrKeys: string | string[]) => {
      if (Array.isArray(keyOrKeys)) {
        const result = new Map<string, string | null>();
        for (const key of keyOrKeys) result.set(key, store.get(key)?.value ?? null);
        return result;
      }
      const entry = store.get(keyOrKeys);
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

  it('escapes colons and percent signs in a versioned namespace and keeps distinct tuples distinct', () => {
    expect(alertMarkerKey('page', 'error_rate', 'a:b', 'c', 'd')).toBe(
      'o11y:v2:alert:page:error_rate:a%3Ab:c:d'
    );
    expect(alertMarkerKey('page', 'error_rate', 'a%3Ab', 'c', 'd')).toBe(
      'o11y:v2:alert:page:error_rate:a%253Ab:c:d'
    );
    expect(alertMarkerKey('page', 'error_rate', 'a:b', 'c', 'd')).not.toBe(
      alertMarkerKey('page', 'error_rate', 'a', 'b:c', 'd')
    );
  });

  it('writes only the versioned canonical marker when escaping is needed', async () => {
    const kv = makeKvMock();
    await recordAlertFired(kv.kv, 'ticket', 'error_rate', 'a:b', 'c', 'd');
    expect(kv.putSpy.mock.calls.map(call => call[0])).toEqual([
      'o11y:v2:alert:ticket:error_rate:a%3Ab:c:d',
    ]);
    for (const call of kv.putSpy.mock.calls) {
      expect(call[2]).toEqual({ expirationTtl: 4 * 60 * 60 });
    }
  });

  it('does not write a legacy marker for a percent-named dimension', async () => {
    const kv = makeKvMock();
    await recordAlertFired(kv.kv, 'ticket', 'error_rate', 'a%3Ab', 'c', 'd');
    expect(kv.putSpy.mock.calls.map(call => call[0])).toEqual([
      'o11y:v2:alert:ticket:error_rate:a%253Ab:c:d',
    ]);
  });

  it('falls back to the unambiguous legacy marker when the canonical marker is missing', async () => {
    const kv = makeKvMock();
    await kv.kv.put('o11y:alert:page:error_rate:a%3Ab:c:d', 'marker');
    await expect(shouldSuppress(kv.kv, 'page', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(
      true
    );
  });

  it('ignores ambiguous legacy markers for tuples containing a colon', async () => {
    const kv = makeKvMock();
    await kv.kv.put('o11y:alert:page:error_rate:a:b:c:d', 'marker');
    await expect(shouldSuppress(kv.kv, 'page', 'error_rate', 'a:b', 'c', 'd')).resolves.toBe(false);
    await expect(shouldSuppress(kv.kv, 'page', 'error_rate', 'a', 'b:c', 'd')).resolves.toBe(false);
  });

  it('keeps colon-colliding tuples and percent-named tuples isolated', async () => {
    const kv = makeKvMock();
    await recordAlertFired(kv.kv, 'page', 'error_rate', 'a:b', 'c', 'd');
    await expect(shouldSuppress(kv.kv, 'page', 'error_rate', 'a', 'b:c', 'd')).resolves.toBe(false);
    await expect(shouldSuppress(kv.kv, 'page', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(
      false
    );

    await recordAlertFired(kv.kv, 'page', 'error_rate', 'a%3Ab', 'c', 'd');
    await expect(shouldSuppress(kv.kv, 'page', 'error_rate', 'a:b', 'c', 'd')).resolves.toBe(true);
    await expect(shouldSuppress(kv.kv, 'page', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(
      true
    );
  });

  it('prefers the canonical marker over the legacy marker and treats an empty canonical as false', async () => {
    const store = new Map<string, string>([
      ['o11y:alert:page:error_rate:a%3Ab:c:d', 'legacy'],
      ['o11y:v2:alert:page:error_rate:a%253Ab:c:d', 'canonical'],
    ]);
    const calls: string[][] = [];
    const get = vi.fn(async (keys: string[]) => {
      calls.push(keys);
      return new Map(keys.map(key => [key, store.get(key) ?? null]));
    });
    const kv = { get } as unknown as KVNamespace;
    await expect(shouldSuppress(kv, 'page', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(true);
    expect(calls).toEqual([
      ['o11y:v2:alert:page:error_rate:a%253Ab:c:d', 'o11y:alert:page:error_rate:a%3Ab:c:d'],
    ]);

    store.set('o11y:v2:alert:page:error_rate:a%253Ab:c:d', '');
    await expect(shouldSuppress(kv, 'page', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(false);
  });

  it('reads ticket suppression markers in bounded bulk chunks with canonical precedence', async () => {
    const calls: string[][] = [];
    const store = new Map<string, string | null>([
      ['o11y:alert:ticket:error_rate:openai:m1:kilo-gateway', 'marker'],
      ['o11y:alert:page:error_rate:openai:m2:kilo-gateway', 'marker'],
      // Canonical empty string takes precedence over an existing legacy marker.
      ['o11y:v2:alert:ticket:error_rate:a%253Ab:c:d', ''],
      ['o11y:alert:ticket:error_rate:a%3Ab:c:d', 'legacy'],
    ]);
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, store.get(key) ?? null]));
      },
    } as unknown as KVNamespace;
    const dimensions = [
      { provider: 'openai', model: 'm1', clientName: 'kilo-gateway' },
      { provider: 'openai', model: 'm2', clientName: 'kilo-gateway' },
      { provider: 'openai', model: 'missing', clientName: 'kilo-gateway' },
      { provider: 'a%3Ab', model: 'c', clientName: 'd' },
      ...Array.from({ length: 60 }, (_, index) => ({
        provider: 'p%q',
        model: `m${index}`,
        clientName: 'c',
      })),
    ];

    const suppression = await readAlertSuppression(kv, 'ticket', 'error_rate', dimensions);

    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every(keys => keys.length <= 100)).toBe(true);
    expect(suppression.size).toBe(dimensions.length);
    expect(
      suppression.get(alertMarkerKey('ticket', 'error_rate', 'openai', 'm1', 'kilo-gateway'))
    ).toBe(true);
    expect(
      suppression.get(alertMarkerKey('ticket', 'error_rate', 'openai', 'm2', 'kilo-gateway'))
    ).toBe(true);
    expect(
      suppression.get(alertMarkerKey('ticket', 'error_rate', 'openai', 'missing', 'kilo-gateway'))
    ).toBe(false);
    expect(suppression.get(alertMarkerKey('ticket', 'error_rate', 'a%3Ab', 'c', 'd'))).toBe(false);
  });

  it('reads unambiguous legacy markers in bulk and keys the map by canonical key within the KV bound', async () => {
    const calls: string[][] = [];
    const store = new Map<string, string | null>([
      ['o11y:alert:page:error_rate:a%3Ab:c:d', 'marker'],
      ['o11y:v2:alert:page:error_rate:x%253Ay:m0:n', 'canonical'],
    ]);
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, store.get(key) ?? null]));
      },
    } as unknown as KVNamespace;
    const dimensions = [
      { provider: 'a%3Ab', model: 'c', clientName: 'd' },
      { provider: 'a%3Ab', model: 'c', clientName: 'd' },
      { provider: 'x%3Ay', model: 'm0', clientName: 'n' },
      ...Array.from({ length: 60 }, (_, index) => ({
        provider: 'p%q',
        model: `m${index}`,
        clientName: 'c',
      })),
    ];

    const markers = await readAlertMarkers(kv, 'page', 'error_rate', dimensions);

    expect(calls.every(keys => keys.length <= 100)).toBe(true);
    expect(markers.size).toBe(62);
    expect(markers.get('o11y:v2:alert:page:error_rate:a%253Ab:c:d')).toBe(true);
    expect(markers.get('o11y:v2:alert:page:error_rate:x%253Ay:m0:n')).toBe(true);
    expect(markers.get('o11y:v2:alert:page:error_rate:p%25q:m0:c')).toBe(false);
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

  it('fetches current and higher severity markers in one bounded multi-get', async () => {
    const store = new Map<string, string | null>([
      ['o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway', 'page-marker'],
    ]);
    const calls: string[][] = [];
    const get = vi.fn(async (keys: string[]) => {
      calls.push(keys);
      return new Map(keys.map(key => [key, store.get(key) ?? null]));
    });
    const batchKv = { get } as unknown as KVNamespace;

    const result = await shouldSuppress(
      batchKv,
      'info',
      'error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );

    expect(result).toBe(true);
    expect(calls).toEqual([
      [
        'o11y:alert:info:error_rate:openai:gpt-4:kilo-gateway',
        'o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway',
        'o11y:alert:ticket:error_rate:openai:gpt-4:kilo-gateway',
      ],
    ]);
    expect(calls.every(keys => keys.length <= 100)).toBe(true);
  });

  it('batches canonical and unambiguous legacy keys for all checked severities', async () => {
    const calls: string[][] = [];
    const store = new Map<string, string | null>([
      ['o11y:alert:page:error_rate:a%3Ab:c:d', 'legacy-page-marker'],
    ]);
    const get = vi.fn(async (keys: string[]) => {
      calls.push(keys);
      return new Map(keys.map(key => [key, store.get(key) ?? null]));
    });
    const batchKv = { get } as unknown as KVNamespace;

    const result = await shouldSuppress(batchKv, 'info', 'error_rate', 'a%3Ab', 'c', 'd');

    expect(result).toBe(true);
    expect(calls).toEqual([
      [
        'o11y:v2:alert:info:error_rate:a%253Ab:c:d',
        'o11y:alert:info:error_rate:a%3Ab:c:d',
        'o11y:v2:alert:page:error_rate:a%253Ab:c:d',
        'o11y:alert:page:error_rate:a%3Ab:c:d',
        'o11y:v2:alert:ticket:error_rate:a%253Ab:c:d',
        'o11y:alert:ticket:error_rate:a%3Ab:c:d',
      ],
    ]);
  });

  it('does not query ambiguous legacy keys when batching severities', async () => {
    const calls: string[][] = [];
    const store = new Map<string, string | null>([
      ['o11y:alert:page:error_rate:a:b:c:d', 'ambiguous-legacy-marker'],
    ]);
    const get = vi.fn(async (keys: string[]) => {
      calls.push(keys);
      return new Map(keys.map(key => [key, store.get(key) ?? null]));
    });
    const batchKv = { get } as unknown as KVNamespace;

    const result = await shouldSuppress(batchKv, 'info', 'error_rate', 'a:b', 'c', 'd');

    expect(result).toBe(false);
    expect(calls).toEqual([
      [
        'o11y:v2:alert:info:error_rate:a%3Ab:c:d',
        'o11y:v2:alert:page:error_rate:a%3Ab:c:d',
        'o11y:v2:alert:ticket:error_rate:a%3Ab:c:d',
      ],
    ]);
  });

  it('reads ticket suppression markers in a single multi-get', async () => {
    const store = new Map<string, string | null>([
      ['o11y:alert:page:error_rate:a%3Ab:c:d', 'legacy-page-marker'],
    ]);
    const calls: string[][] = [];
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, store.get(key) ?? null]));
      },
    } as unknown as KVNamespace;

    await expect(shouldSuppress(kv, 'ticket', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(true);
    expect(calls).toEqual([
      [
        'o11y:v2:alert:ticket:error_rate:a%253Ab:c:d',
        'o11y:alert:ticket:error_rate:a%3Ab:c:d',
        'o11y:v2:alert:page:error_rate:a%253Ab:c:d',
        'o11y:alert:page:error_rate:a%3Ab:c:d',
      ],
    ]);
  });

  it('reads a live ticket marker and higher severities in one multi-get', async () => {
    const store = new Map<string, string | null>([
      ['o11y:alert:ticket:error_rate:openai:gpt-4:kilo-gateway', 'ticket-marker'],
    ]);
    const calls: string[][] = [];
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, store.get(key) ?? null]));
      },
    } as unknown as KVNamespace;

    await expect(
      shouldSuppress(kv, 'ticket', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway')
    ).resolves.toBe(true);
    expect(calls).toEqual([
      [
        'o11y:alert:ticket:error_rate:openai:gpt-4:kilo-gateway',
        'o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway',
      ],
    ]);
  });

  it('does not suppress when all ticket cooldown keys miss in one multi-get', async () => {
    const calls: string[][] = [];
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, null]));
      },
    } as unknown as KVNamespace;

    await expect(shouldSuppress(kv, 'ticket', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(
      false
    );
    expect(calls).toEqual([
      [
        'o11y:v2:alert:ticket:error_rate:a%253Ab:c:d',
        'o11y:alert:ticket:error_rate:a%3Ab:c:d',
        'o11y:v2:alert:page:error_rate:a%253Ab:c:d',
        'o11y:alert:page:error_rate:a%3Ab:c:d',
      ],
    ]);
  });

  it('falls back to the legacy ticket marker when the canonical marker is missing', async () => {
    const entries = new Map<string, string | null>([
      ['o11y:v2:alert:ticket:error_rate:a%253Ab:c:d', null],
      ['o11y:alert:ticket:error_rate:a%3Ab:c:d', 'legacy-ticket-marker'],
    ]);
    const calls: string[][] = [];
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, entries.get(key) ?? null]));
      },
    } as unknown as KVNamespace;

    await expect(shouldSuppress(kv, 'ticket', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(true);
    expect(calls).toEqual([
      [
        'o11y:v2:alert:ticket:error_rate:a%253Ab:c:d',
        'o11y:alert:ticket:error_rate:a%3Ab:c:d',
        'o11y:v2:alert:page:error_rate:a%253Ab:c:d',
        'o11y:alert:page:error_rate:a%3Ab:c:d',
      ],
    ]);
  });

  it('treats an empty canonical ticket marker as shadowing a live legacy marker', async () => {
    const entries = new Map<string, string | null>([
      ['o11y:v2:alert:ticket:error_rate:a%253Ab:c:d', ''],
      ['o11y:alert:ticket:error_rate:a%3Ab:c:d', 'legacy-ticket-marker'],
    ]);
    const calls: string[][] = [];
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, entries.get(key) ?? null]));
      },
    } as unknown as KVNamespace;

    await expect(shouldSuppress(kv, 'ticket', 'error_rate', 'a%3Ab', 'c', 'd')).resolves.toBe(
      false
    );
    expect(calls).toEqual([
      [
        'o11y:v2:alert:ticket:error_rate:a%253Ab:c:d',
        'o11y:alert:ticket:error_rate:a%3Ab:c:d',
        'o11y:v2:alert:page:error_rate:a%253Ab:c:d',
        'o11y:alert:page:error_rate:a%3Ab:c:d',
      ],
    ]);
  });

  it('propagates multi-get read failures from the ticket suppression path', async () => {
    const calls: string[][] = [];
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        throw new Error('kv read failed');
      },
    } as unknown as KVNamespace;

    await expect(
      shouldSuppress(kv, 'ticket', 'error_rate', 'openai', 'gpt-4', 'kilo-gateway')
    ).rejects.toThrow('kv read failed');
    expect(calls).toEqual([
      [
        'o11y:alert:ticket:error_rate:openai:gpt-4:kilo-gateway',
        'o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway',
      ],
    ]);
  });
});
