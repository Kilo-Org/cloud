import {
  canReuseDownloadCodeChallenge,
  DOWNLOAD_CODE_LENGTH,
  DOWNLOAD_CODE_PATTERN,
  findActiveExport,
  findReadyExport,
  getDisplayStatus,
  getRefetchInterval,
  hasActiveExports,
  isActiveUserExportStatus,
  isFreshPolledExports,
  MAX_ACTIVE_EXPORT_SCAN_PAGES,
  mergePolledExportsPage,
  pollActiveExports,
  USER_EXPORTS_POLL_INTERVAL_MS,
  USER_EXPORT_STATUSES,
  type UserExport,
  type UserExportsList,
} from './data-export-contract';

describe('shared user data export contract', () => {
  it('keeps the canonical ordered status list', () => {
    expect(USER_EXPORT_STATUSES).toEqual([
      'queued',
      'processing',
      'finalizing',
      'ready',
      'failed',
      'expired',
    ]);
  });

  it('derives download-code validation from the shared length', () => {
    expect(DOWNLOAD_CODE_LENGTH).toBe(8);
    expect(DOWNLOAD_CODE_PATTERN.source).toBe(`^\\d{${DOWNLOAD_CODE_LENGTH}}$`);
    expect(DOWNLOAD_CODE_PATTERN.test('12345678')).toBe(true);
    expect(DOWNLOAD_CODE_PATTERN.test('1234567')).toBe(false);
    expect(DOWNLOAD_CODE_PATTERN.test('123456789')).toBe(false);
  });
});

describe('canReuseDownloadCodeChallenge', () => {
  const challenge = {
    exportId: 'export-1',
    challengeId: 'challenge-1',
    expiresAt: 60_000,
  };

  it('reuses a challenge for the same export with more than 30 seconds remaining', () => {
    expect(canReuseDownloadCodeChallenge(challenge, 'export-1', 29_999)).toBe(true);
  });

  it('requests a new challenge for another export or with 30 seconds or less remaining', () => {
    expect(canReuseDownloadCodeChallenge(challenge, 'export-2', 29_999)).toBe(false);
    expect(canReuseDownloadCodeChallenge(challenge, 'export-1', 30_000)).toBe(false);
    expect(canReuseDownloadCodeChallenge(challenge, 'export-1', 60_000)).toBe(false);
    expect(canReuseDownloadCodeChallenge(null, 'export-1', 29_999)).toBe(false);
  });
});

function makeUserExport(overrides: Partial<UserExport> = {}): UserExport {
  return {
    id: 'export-1',
    subjectType: 'user',
    organizationId: null,
    organizationName: null,
    status: 'queued',
    requestedAt: '2026-08-01T12:00:00.000Z',
    startedAt: null,
    completedAt: null,
    expiresAt: null,
    sizeBytes: null,
    rowCount: null,
    failureMessage: null,
    ...overrides,
  };
}

describe('getDisplayStatus', () => {
  const now = new Date('2026-08-05T12:00:00.000Z');

  it.each([
    ['queued', 'queued'],
    ['processing', 'processing'],
    ['finalizing', 'processing'],
    ['failed', 'failed'],
    ['expired', 'expired'],
  ] as const)('maps %s to %s', (status, expected) => {
    expect(getDisplayStatus(makeUserExport({ status }), now)).toBe(expected);
  });

  it('keeps a ready export with a future expiry as ready', () => {
    expect(
      getDisplayStatus(
        makeUserExport({ status: 'ready', expiresAt: '2026-08-08T12:00:00.000Z' }),
        now
      )
    ).toBe('ready');
  });

  it('shows a ready export at or past its expiry as expired', () => {
    expect(
      getDisplayStatus(
        makeUserExport({ status: 'ready', expiresAt: '2026-08-05T12:00:00.000Z' }),
        now
      )
    ).toBe('expired');
    expect(
      getDisplayStatus(
        makeUserExport({ status: 'ready', expiresAt: '2026-08-01T12:00:00.000Z' }),
        now
      )
    ).toBe('expired');
  });

  it('keeps a ready export without an expiry timestamp as ready', () => {
    expect(getDisplayStatus(makeUserExport({ status: 'ready' }), now)).toBe('ready');
  });
});

describe('active export detection and polling', () => {
  it.each([
    ['queued', true],
    ['processing', true],
    ['finalizing', true],
    ['ready', false],
    ['failed', false],
    ['expired', false],
  ] as const)('treats %s as active=%s', (status, expected) => {
    expect(isActiveUserExportStatus(status)).toBe(expected);
  });

  it('detects any active export in the visible list', () => {
    expect(hasActiveExports([makeUserExport({ status: 'ready' })])).toBe(false);
    expect(
      hasActiveExports([
        makeUserExport({ status: 'ready' }),
        makeUserExport({ id: 'export-2', status: 'processing' }),
      ])
    ).toBe(true);
    expect(hasActiveExports([])).toBe(false);
    expect(hasActiveExports(undefined)).toBe(false);
  });

  it('polls every 5 seconds only while an export is active', () => {
    expect(
      getRefetchInterval({
        exports: [makeUserExport({ status: 'queued' })],
        nextCursor: null,
      })
    ).toBe(USER_EXPORTS_POLL_INTERVAL_MS);
    expect(USER_EXPORTS_POLL_INTERVAL_MS).toBe(5000);
    expect(
      getRefetchInterval({
        exports: [makeUserExport({ status: 'failed' })],
        nextCursor: null,
      })
    ).toBe(false);
    expect(getRefetchInterval(undefined)).toBe(false);
  });
});

describe('pollActiveExports', () => {
  const page = (exports: UserExport[], nextCursor: string | null = null): UserExportsList => ({
    exports,
    nextCursor,
  });
  const makeFetch = (responses: Map<string | null, UserExportsList>) => {
    const calls: Array<string | null> = [];
    const fetchPage = async (cursor: string | null) => {
      calls.push(cursor);
      const response = responses.get(cursor);
      if (!response) throw new Error(`unexpected cursor ${String(cursor)}`);
      return response;
    };
    return { calls, fetchPage };
  };

  it('finds an active export pushed past page one by scanning later pages', async () => {
    const freshActive = makeUserExport({ id: 'active', status: 'ready' });
    const other = makeUserExport({ id: 'other', status: 'ready' });
    const { calls, fetchPage } = makeFetch(
      new Map([
        [null, page([other], 'cursor-page-2')],
        ['cursor-page-2', page([freshActive], 'cursor-page-3')],
      ])
    );

    const polled = await pollActiveExports(['active', 'other'], fetchPage);

    expect(polled.reconciliation.records).toEqual([freshActive]);
    expect(polled.reconciliation.missingIds).toEqual([]);
    expect(calls).toEqual([null, 'cursor-page-2']);
  });

  it('reports tracked active exports missing after scanning the whole list', async () => {
    const { calls, fetchPage } = makeFetch(
      new Map([
        [null, page([makeUserExport({ id: 'newer' })], 'cursor-page-2')],
        ['cursor-page-2', page([makeUserExport({ id: 'older' })])],
      ])
    );

    const polled = await pollActiveExports(['hidden'], fetchPage);

    expect(polled.reconciliation.missingIds).toEqual(['hidden']);
    expect(calls).toEqual([null, 'cursor-page-2']);
  });

  it('stops on a repeated cursor without deleting unvisited active exports', async () => {
    const { calls, fetchPage } = makeFetch(
      new Map([
        [null, page([makeUserExport({ id: 'newer' })], 'cursor-a')],
        ['cursor-a', page([], 'cursor-b')],
        ['cursor-b', page([], 'cursor-a')],
      ])
    );

    const polled = await pollActiveExports(['unvisited'], fetchPage);

    expect(polled.reconciliation.missingIds).toEqual([]);
    expect(calls).toEqual([null, 'cursor-a', 'cursor-b']);
  });

  it('does not treat an export added while page one is in flight as missing', async () => {
    const activeIds = ['existing'];

    const polled = await pollActiveExports(activeIds, async cursor => {
      if (cursor === null) {
        // Simulates React committing a new active export before page 1 resolves.
        activeIds.push('newly-added');
        return page([makeUserExport({ id: 'existing', status: 'ready' })]);
      }
      throw new Error('should not fetch later pages');
    });

    expect(polled.reconciliation.missingIds).toEqual([]);
    expect(polled.reconciliation.records).toEqual([]);
  });

  it('bounds the later-page scan and treats unvisited ids as unknown', async () => {
    const { calls, fetchPage } = makeFetch(
      new Map([
        [null, page([makeUserExport({ id: 'newer' })], 'cursor-page-2')],
        ['cursor-page-2', page([], 'cursor-page-3')],
        ['cursor-page-3', page([makeUserExport({ id: 'deep', status: 'ready' })])],
      ])
    );

    const polled = await pollActiveExports(['deep'], fetchPage, 1);

    expect(MAX_ACTIVE_EXPORT_SCAN_PAGES).toBeGreaterThan(0);
    expect(calls).toEqual([null, 'cursor-page-2']);
    expect(polled.reconciliation).toEqual({ records: [], missingIds: [] });
  });

  it('deduplicates tracked ids and reconciles each found record once', async () => {
    const completed = makeUserExport({ id: 'active', status: 'ready' });
    const { calls, fetchPage } = makeFetch(
      new Map([
        [null, page([makeUserExport({ id: 'newer' })], 'cursor-page-2')],
        ['cursor-page-2', page([completed])],
      ])
    );

    const polled = await pollActiveExports(['active', 'active'], fetchPage);

    expect(polled.reconciliation.records).toEqual([completed]);
    expect(polled.reconciliation.missingIds).toEqual([]);
    expect(calls).toEqual([null, 'cursor-page-2']);
  });

  it('reports a duplicated missing id only once', async () => {
    const { fetchPage } = makeFetch(new Map([[null, page([])]]));

    const polled = await pollActiveExports(['hidden', 'hidden'], fetchPage);

    expect(polled.reconciliation.missingIds).toEqual(['hidden']);
  });
});

describe('isFreshPolledExports', () => {
  it('accepts poll data newer than the loaded list', () => {
    expect(isFreshPolledExports(200, 100)).toBe(true);
  });

  it('rejects cached poll data matching or older than the loaded list after remount', () => {
    expect(isFreshPolledExports(100, 100)).toBe(false);
    expect(isFreshPolledExports(90, 100)).toBe(false);
  });
});

describe('mergePolledExportsPage', () => {
  const page = (exports: UserExport[], nextCursor: string | null = null): UserExportsList => ({
    exports,
    nextCursor,
  });

  it('updates an active export on page one while preserving every later page', () => {
    const staleActive = makeUserExport({ id: 'active', status: 'processing' });
    const pageOne = page(
      [staleActive, makeUserExport({ id: 'ready-1', status: 'ready' })],
      'cursor-page-2'
    );
    const pageTwo = page(
      [
        makeUserExport({ id: 'old-2', status: 'failed' }),
        makeUserExport({ id: 'old-3', status: 'expired' }),
      ],
      'cursor-page-3'
    );
    const pageThree = page([makeUserExport({ id: 'old-4', status: 'expired' })], 'cursor-page-4');

    const completed = makeUserExport({ id: 'active', status: 'ready' });
    const merged = mergePolledExportsPage(
      [pageOne, pageTwo, pageThree],
      page([completed, makeUserExport({ id: 'ready-1', status: 'ready' })])
    );

    expect(merged).toHaveLength(3);
    expect(merged[0]).toEqual({
      exports: [completed, makeUserExport({ id: 'ready-1', status: 'ready' })],
      nextCursor: 'cursor-page-2',
    });
    expect(merged[1]).toEqual(pageTwo);
    expect(merged[2]).toEqual(pageThree);
  });

  it('prepends new polled records without duplicating records already loaded', () => {
    const existing = makeUserExport({ id: 'export-1', status: 'processing' });
    const polledExisting = makeUserExport({ id: 'export-1', status: 'ready' });
    const newExport = makeUserExport({ id: 'export-new', status: 'queued' });

    const merged = mergePolledExportsPage(
      [page([existing], 'cursor-page-2'), page([makeUserExport({ id: 'export-2' })])],
      page([newExport, polledExisting], 'cursor-page-2')
    );

    expect(merged[0].exports.map(record => record.id)).toEqual(['export-new', 'export-1']);
    expect(merged[0].exports[0]).toEqual(newExport);
    expect(merged[0].exports[1]).toEqual(polledExisting);
    expect(merged[1].exports.map(record => record.id)).toEqual(['export-2']);
    expect(
      merged.flatMap(loadedPage => loadedPage.exports).filter(record => record.id === 'export-1')
    ).toHaveLength(1);
  });

  it('updates a matching record in place even when it is loaded on a later page', () => {
    const stale = makeUserExport({ id: 'export-2', status: 'processing' });
    const fresh = makeUserExport({ id: 'export-2', status: 'ready' });
    const pageOne = page([makeUserExport({ id: 'export-1', status: 'ready' })], 'cursor-page-2');
    const pageTwo = page([stale, makeUserExport({ id: 'export-3', status: 'expired' })]);

    const merged = mergePolledExportsPage(
      [pageOne, pageTwo],
      page([fresh, makeUserExport({ id: 'export-1', status: 'ready' })])
    );

    expect(merged).toHaveLength(2);
    expect(merged[1].exports[0]).toEqual(fresh);
    expect(merged[1].exports[1]).toEqual(makeUserExport({ id: 'export-3', status: 'expired' }));
  });

  it('uses the polled page as-is when no pages are loaded', () => {
    const polled = page([makeUserExport()], 'cursor-page-2');

    expect(mergePolledExportsPage(undefined, polled)).toEqual([polled]);
    expect(mergePolledExportsPage([], polled)).toEqual([polled]);
  });

  it('returns the loaded pages untouched when every polled record is identical', () => {
    const record = makeUserExport({ id: 'export-1', status: 'ready' });
    const pages = [page([record], 'cursor-page-2'), page([makeUserExport({ id: 'export-2' })])];

    const merged = mergePolledExportsPage(pages, page([record], 'cursor-page-2'));

    expect(merged).toBe(pages);
    expect(merged[0].exports[0]).toBe(record);
  });

  it('updates an active export pushed off page one without prepending it again', () => {
    const staleActive = makeUserExport({ id: 'active', status: 'processing' });
    const completed = makeUserExport({ id: 'active', status: 'ready' });
    const pages = [
      page([staleActive, makeUserExport({ id: 'newer' })], 'cursor-page-2'),
      page([makeUserExport({ id: 'older' })]),
    ];

    const merged = mergePolledExportsPage(pages, page([makeUserExport({ id: 'newer' })]), {
      records: [completed],
      missingIds: [],
    });

    expect(merged[0].exports.map(record => record.id)).toEqual(['active', 'newer']);
    expect(merged[0].exports[0]).toEqual(completed);
    expect(merged[1].exports.map(record => record.id)).toEqual(['older']);
  });

  it('removes active exports that are no longer visible in any polled page', () => {
    const hiddenActive = makeUserExport({ id: 'hidden', status: 'processing' });
    const remaining = makeUserExport({ id: 'visible', status: 'ready' });
    const pages = [page([hiddenActive, remaining], 'cursor-page-2')];

    const merged = mergePolledExportsPage(pages, page([remaining], 'cursor-page-2'), {
      records: [],
      missingIds: ['hidden'],
    });

    expect(merged[0].exports).toEqual([remaining]);
    expect(merged[0].nextCursor).toBe('cursor-page-2');
  });
});

describe('per-subject export lookup', () => {
  const now = new Date('2026-08-05T12:00:00.000Z');

  const personal = (overrides: Partial<UserExport> = {}) =>
    makeUserExport({ id: 'personal', subjectType: 'user', organizationId: null, ...overrides });
  const organization = (organizationId: string, overrides: Partial<UserExport> = {}) =>
    makeUserExport({
      id: `org-${organizationId}`,
      subjectType: 'organization',
      organizationId,
      ...overrides,
    });

  // One subject rule decides both lookups, so an active export of one subject
  // must never disable or hide the other.
  it('matches an active export only for its own subject', () => {
    const records = [
      organization('org-a', { status: 'processing' }),
      personal({ status: 'queued' }),
    ];

    expect(findActiveExport(records, null)?.id).toBe('personal');
    expect(findActiveExport(records, 'org-a')?.id).toBe('org-org-a');
    expect(findActiveExport(records, 'org-b')).toBeUndefined();
  });

  it('matches a ready export only for its own subject', () => {
    const records = [
      organization('org-a', { status: 'ready', expiresAt: '2026-09-01T00:00:00.000Z' }),
      personal({ status: 'ready', expiresAt: '2026-09-01T00:00:00.000Z' }),
    ];

    expect(findReadyExport(records, null, now)?.id).toBe('personal');
    expect(findReadyExport(records, 'org-a', now)?.id).toBe('org-org-a');
    expect(findReadyExport(records, 'org-b', now)).toBeUndefined();
  });

  it('does not treat a personal export as an organization export', () => {
    const records = [personal({ status: 'processing' })];

    expect(findActiveExport(records, 'org-a')).toBeUndefined();
    expect(findReadyExport(records, 'org-a', now)).toBeUndefined();
  });

  it('applies its own status test for each subject', () => {
    const records = [
      organization('org-a', { status: 'ready', expiresAt: '2026-09-01T00:00:00.000Z' }),
      personal({ status: 'processing' }),
    ];

    // The organization export is ready but not active; the personal one is
    // active but not ready. Neither finder may borrow the other's status.
    expect(findActiveExport(records, 'org-a')).toBeUndefined();
    expect(findReadyExport(records, null, now)).toBeUndefined();
    expect(findActiveExport(records, null)?.id).toBe('personal');
    expect(findReadyExport(records, 'org-a', now)?.id).toBe('org-org-a');
  });

  it('returns undefined for an empty or missing list', () => {
    expect(findActiveExport([], null)).toBeUndefined();
    expect(findReadyExport([], null, now)).toBeUndefined();
    expect(findActiveExport(null, 'org-a')).toBeUndefined();
    expect(findReadyExport(undefined, null, now)).toBeUndefined();
  });
});
