import { describe, expect, it } from '@jest/globals';
import type { CustomRouterListEntry } from '@kilocode/auto-routing-contracts';
import {
  aliasTargetsFromModels,
  entryRoutingStatus,
  hasUnsettledEntries,
} from './custom-router-display';

function entry(overrides: Partial<CustomRouterListEntry> = {}): CustomRouterListEntry {
  return {
    key: 'gateway:vendor/a',
    entry: { kind: 'gateway', model: 'vendor/a' },
    needsClientEval: false,
    variants: [{ variant: null, status: 'ready', failureReason: null, linked: false }],
    ...overrides,
  };
}

function aliasEntry(overrides: Partial<CustomRouterListEntry> = {}): CustomRouterListEntry {
  return entry({
    key: 'gateway:~vendor/model-latest',
    entry: { kind: 'gateway', model: '~vendor/model-latest' },
    ...overrides,
  });
}

const paused = { reason: 'No payer could be charged.', models: ['vendor/a'] };

describe('entryRoutingStatus', () => {
  it('shows a measured model as active in routing', () => {
    const status = entryRoutingStatus(entry());
    expect(status.kind).toBe('active');
  });

  it('shows a never-requested model as honestly inactive, not benchmarking', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
      })
    );
    expect(status.kind).toBe('not-benchmarked');
    expect(status.label).toBe('Not benchmarked yet');
    expect(status.label).not.toContain('Benchmarking');
    expect(status.label).not.toContain('Paused');
  });

  it('does not present a missing row as paused without a paused request naming it', () => {
    const status = entryRoutingStatus(
      entry({
        key: 'gateway:vendor/b',
        entry: { kind: 'gateway', model: 'vendor/b' },
        variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
      }),
      { paused }
    );
    expect(status.kind).toBe('not-benchmarked');
  });

  it('shows a first measurement as benchmarking but not serving', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [{ variant: null, status: 'running', failureReason: null, linked: false }],
      })
    );
    expect(status.kind).toBe('benchmarking');
    expect(status.detail).toContain('cannot serve a route until this finishes');
  });

  it('keeps a measured model active while a newer measurement runs', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [
          { variant: null, status: 'ready', failureReason: null, linked: false },
          { variant: 'high', status: 'running', failureReason: null, linked: false },
        ],
      })
    );
    expect(status.kind).toBe('benchmarking');
    expect(status.detail).toContain('keeps using its current measurement');
  });

  it('keeps an older measured model active while a newer measurement runs', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [
          { variant: null, status: 'stale', failureReason: null, linked: false },
          { variant: 'high', status: 'pending', failureReason: null, linked: false },
        ],
      })
    );
    expect(status.kind).toBe('benchmarking');
  });

  it('shows a queued model that cannot serve yet as benchmarking but inactive', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [{ variant: null, status: 'pending', failureReason: null, linked: false }],
      })
    );
    expect(status.kind).toBe('benchmarking');
  });

  it('shows the paused state and its reason for a model the paused request covers', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
      }),
      { paused }
    );
    expect(status.kind).toBe('paused');
    expect(status.detail).toBe('No payer could be charged.');
  });

  it('shows a permanent failure from a real status row and keeps last measurement serving', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            availability: 'permanent_failure',
            failure: {
              kind: 'permanent',
              failureClass: 'model_not_found',
              reason: 'the provider removed this model',
              attempts: 6,
              firstFailedAt: '2026-11-18T00:00:00.000Z',
              lastFailedAt: '2026-11-20T00:00:00.000Z',
              cause: 'terminal_class',
            },
          },
        ],
      })
    );
    expect(status.kind).toBe('permanently-failed');
    expect(status.label).toBe('Permanently failed');
    expect(status.detail).toContain('the provider removed this model');
    expect(status.detail).toContain('last usable measurement');
  });

  it('shows a permanent failure on a row with no measurement as unable to serve', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [
          {
            variant: null,
            status: 'failed',
            failureReason: 'not in the catalog',
            linked: false,
            availability: 'permanent_failure',
          },
        ],
      })
    );
    expect(status.kind).toBe('permanently-failed');
    expect(status.detail).toContain('not in the catalog');
    expect(status.detail).toContain('replace it or choose another model');
  });

  it('separates serving on an old pinned alias from being unavailable', () => {
    const pinned = entryRoutingStatus(
      aliasEntry({
        servingPin: { model: 'vendor/model-2', pinnedAt: '2026-11-19T00:00:00.000Z' },
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            servingModel: 'vendor/model-2',
          },
        ],
      }),
      { aliasTargets: new Map([['~vendor/model-latest', 'vendor/model-3']]) }
    );
    expect(pinned.kind).toBe('active-old-target');
    expect(pinned.detail).toContain('vendor/model-2');
    expect(pinned.detail).toContain('vendor/model-3');
  });

  it('prefers the status-resolved alias target over the catalog map without scanning the map', () => {
    const aliasTargets = {
      get() {
        throw new Error('catalog alias map must not be consulted');
      },
    } as unknown as ReadonlyMap<string, string>;
    const pinned = entryRoutingStatus(
      aliasEntry({
        aliasTarget: 'vendor/model-4',
        servingPin: { model: 'vendor/model-2', pinnedAt: '2026-11-19T00:00:00.000Z' },
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            servingModel: 'vendor/model-2',
          },
        ],
      }),
      { aliasTargets }
    );
    expect(pinned.kind).toBe('active-old-target');
    expect(pinned.detail).toContain('vendor/model-4');
  });

  it('treats an explicit null alias target as resolved and skips the catalog map', () => {
    const aliasTargets = {
      get() {
        throw new Error('catalog alias map must not be consulted');
      },
    } as unknown as ReadonlyMap<string, string>;
    const pinned = entryRoutingStatus(
      aliasEntry({
        aliasTarget: null,
        servingPin: { model: 'vendor/model-2', pinnedAt: '2026-11-19T00:00:00.000Z' },
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            servingModel: 'vendor/model-2',
          },
        ],
      }),
      { aliasTargets }
    );
    expect(pinned.kind).toBe('active');
    expect(pinned.detail).not.toContain('vendor/model-4');
  });

  it('shows a pinned target that is gone with an unmeasured fallback as unavailable', () => {
    const status = entryRoutingStatus(
      aliasEntry({
        servingPin: { model: 'vendor/model-2', pinnedAt: '2026-11-19T00:00:00.000Z' },
        variants: [
          {
            variant: null,
            status: 'missing',
            failureReason: null,
            linked: false,
            servingFallback: true,
            servingModel: 'vendor/model-3',
          },
        ],
      }),
      { aliasTargets: new Map([['~vendor/model-latest', 'vendor/model-3']]) }
    );
    expect(status.kind).toBe('unavailable');
    expect(status.label).toBe('Benchmarked target no longer served');
    expect(status.detail).toContain('vendor/model-2 is no longer served');
    expect(status.detail).toContain(
      'Requests go to vendor/model-3, which has no measurement in this pool.'
    );
  });

  it('shows a dead pin whose live target is measured as still serving', () => {
    const status = entryRoutingStatus(
      aliasEntry({
        servingPin: { model: 'vendor/model-2', pinnedAt: '2026-11-19T00:00:00.000Z' },
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            servingFallback: true,
            servingModel: 'vendor/model-3',
          },
        ],
      }),
      { aliasTargets: new Map([['~vendor/model-latest', 'vendor/model-3']]) }
    );
    expect(status.kind).toBe('unavailable');
    expect(status.label).toBe('Serving new alias target');
    expect(status.detail).toContain('which is measured in this pool');
  });

  it('marks an older measurement active with a re-benchmark hint', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [{ variant: null, status: 'stale', failureReason: null, linked: false }],
      })
    );
    expect(status.kind).toBe('active-older-benchmark');
  });

  it('treats no status rows as unknown rather than ready', () => {
    const status = entryRoutingStatus(entry({ variants: [] }));
    expect(status.kind).toBe('unknown');
  });
});

describe('entryRoutingStatus paused scope', () => {
  it('marks only the affected model paused and leaves a ready model active', () => {
    const pausedInfo = {
      reason: 'No current payer could be charged.',
      models: ['vendor/b'],
    };
    const measured = entry();
    const missing = entry({
      key: 'gateway:vendor/b',
      entry: { kind: 'gateway', model: 'vendor/b' },
      variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
    });
    expect(entryRoutingStatus(measured, { paused: pausedInfo }).kind).toBe('active');
    expect(entryRoutingStatus(missing, { paused: pausedInfo }).kind).toBe('paused');
  });

  it('does not mark a missing row paused when the summary omits its model', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
      }),
      { paused: { reason: 'No payer.', models: ['vendor/other'] } }
    );
    expect(status.kind).toBe('not-benchmarked');
  });

  it('marks a named model paused even when it has no status rows', () => {
    const status = entryRoutingStatus(entry({ variants: [] }), {
      paused: { reason: 'No payer.', models: ['vendor/a'] },
    });
    expect(status.kind).toBe('paused');
  });

  it('keeps an unnamed model with no status rows unknown', () => {
    const status = entryRoutingStatus(entry({ variants: [] }), {
      paused: { reason: 'No payer.', models: ['vendor/other'] },
    });
    expect(status.kind).toBe('unknown');
  });

  it('keeps rows neutral when an older Worker omits paused models', () => {
    const status = entryRoutingStatus(
      entry({
        variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
      }),
      { paused: { reason: 'No payer.', models: undefined } }
    );
    expect(status.kind).toBe('not-benchmarked');
    expect(status.label).not.toContain('Paused');
  });

  it('covers a large paused pool from the summary alone', () => {
    const models = Array.from({ length: 40 }, (_unused, index) => `vendor/model-${index}`);
    const info = { reason: 'No current payer could be charged.', models };
    const rows = models.map(model =>
      entry({
        key: `gateway:${model}`,
        entry: { kind: 'gateway', model },
        variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
      })
    );
    expect(
      rows.filter(row => entryRoutingStatus(row, { paused: info }).kind === 'paused')
    ).toHaveLength(models.length);
  });
});

describe('hasUnsettledEntries', () => {
  it('polls while an entry has a pending or running measurement', () => {
    for (const status of ['pending', 'running'] as const) {
      const router = {
        entries: [
          entry({
            variants: [{ variant: null, status, failureReason: null, linked: false }],
          }),
        ],
      } as Parameters<typeof hasUnsettledEntries>[0][number];
      expect(hasUnsettledEntries([router])).toBe(true);
    }
  });

  it('keeps polling when a pending measurement sits beside a ready one', () => {
    const router = {
      entries: [
        entry({
          variants: [
            { variant: null, status: 'ready', failureReason: null, linked: false },
            { variant: null, status: 'pending', failureReason: null, linked: false },
          ],
        }),
      ],
    } as Parameters<typeof hasUnsettledEntries>[0][number];
    expect(hasUnsettledEntries([router])).toBe(true);
  });

  it('keeps polling while the pool has a preparing or active benchmark request', () => {
    for (const status of ['preparing', 'active'] as const) {
      const router = {
        entries: [
          entry({
            variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
          }),
        ],
        activeBenchmark: { status },
      } as Parameters<typeof hasUnsettledEntries>[0][number];
      expect(hasUnsettledEntries([router])).toBe(true);
    }
  });

  it('stops polling for idle pools with missing or failed rows', () => {
    const router = {
      entries: [
        entry(),
        entry({
          key: 'gateway:vendor/b',
          entry: { kind: 'gateway', model: 'vendor/b' },
          variants: [{ variant: null, status: 'missing', failureReason: null, linked: false }],
        }),
        entry({
          key: 'gateway:vendor/c',
          entry: { kind: 'gateway', model: 'vendor/c' },
          variants: [{ variant: null, status: 'failed', failureReason: 'boom', linked: false }],
        }),
      ],
    } as Parameters<typeof hasUnsettledEntries>[0][number];
    expect(hasUnsettledEntries([router])).toBe(false);
  });

  it('does not poll when an entry has no status rows', () => {
    const router = {
      entries: [
        entry({
          key: 'gateway:vendor/a',
          entry: { kind: 'gateway', model: 'vendor/a' },
          variants: [],
        }),
      ],
    } as Parameters<typeof hasUnsettledEntries>[0][number];
    expect(hasUnsettledEntries([router])).toBe(false);
  });

  it('does not poll a paused pool for pending rows covered by its paused request', () => {
    const router = {
      entries: [
        entry({
          variants: [{ variant: null, status: 'pending', failureReason: null, linked: false }],
        }),
      ],
      pausedBenchmark: { reason: 'insufficient funds', pausedModels: ['vendor/a'] },
    } as Parameters<typeof hasUnsettledEntries>[0][number];
    expect(hasUnsettledEntries([router])).toBe(false);
  });

  it('keeps polling a paused pool for pending rows outside its paused request', () => {
    const router = {
      entries: [
        entry({
          variants: [{ variant: null, status: 'pending', failureReason: null, linked: false }],
        }),
        entry({
          key: 'gateway:vendor/b',
          entry: { kind: 'gateway', model: 'vendor/b' },
          variants: [{ variant: null, status: 'running', failureReason: null, linked: false }],
        }),
      ],
      pausedBenchmark: { reason: 'insufficient funds', pausedModels: ['vendor/a'] },
    } as Parameters<typeof hasUnsettledEntries>[0][number];
    expect(hasUnsettledEntries([router])).toBe(true);
  });

  it('does not poll a paused unpinned alias pool whose alias target is paused', () => {
    const router = {
      entries: [
        aliasEntry({
          aliasTarget: 'vendor/paused',
          variants: [
            { variant: null, status: 'pending', failureReason: null, linked: false },
            { variant: 'high', status: 'running', failureReason: null, linked: false },
          ],
        }),
      ],
      pausedBenchmark: { reason: 'insufficient funds', pausedModels: ['vendor/paused'] },
    } as Parameters<typeof hasUnsettledEntries>[0][number];
    expect(hasUnsettledEntries([router])).toBe(false);
  });

  it('keeps polling a paused unpinned alias pool whose alias target is unpaused', () => {
    const router = {
      entries: [
        aliasEntry({
          aliasTarget: 'vendor/unpaused',
          variants: [
            { variant: null, status: 'pending', failureReason: null, linked: false },
            { variant: 'high', status: 'running', failureReason: null, linked: false },
          ],
        }),
      ],
      pausedBenchmark: { reason: 'insufficient funds', pausedModels: ['vendor/paused'] },
    } as Parameters<typeof hasUnsettledEntries>[0][number];
    expect(hasUnsettledEntries([router])).toBe(true);
  });
});

describe('aliasTargetsFromModels', () => {
  it('returns an empty map when the catalog is absent or empty', () => {
    expect(aliasTargetsFromModels(undefined).size).toBe(0);
    expect(aliasTargetsFromModels([]).size).toBe(0);
  });

  it('keeps only models that define an alias target', () => {
    const targets = aliasTargetsFromModels([
      { id: '~vendor/model-latest', alias_target: 'vendor/model-3' },
      { id: 'vendor/model-3' },
      { id: '~vendor/other-latest', alias_target: 'vendor/model-4' },
      { id: '~vendor/missing-target' },
    ]);
    expect(targets).toEqual(
      new Map([
        ['~vendor/model-latest', 'vendor/model-3'],
        ['~vendor/other-latest', 'vendor/model-4'],
      ])
    );
  });
});
