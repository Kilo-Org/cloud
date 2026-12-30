import {
  canReuseDownloadCodeChallenge,
  DOWNLOAD_CODE_LENGTH,
  DOWNLOAD_CODE_PATTERN,
  findActiveExport,
  findReadyExport,
  getActiveExportIds,
  getDisplayStatus,
  getNextReadyExpiryDelayMs,
  getRefetchInterval,
  hasActiveExports,
  hasActiveExportsOverStatusBatchLimit,
  isActiveUserExportStatus,
  mergeExportStatusUpdates,
  USER_EXPORTS_POLL_INTERVAL_MS,
  USER_EXPORTS_STATUS_BATCH_LIMIT,
  USER_EXPORT_STATUSES,
  type UserExport,
  type UserExportStatusUpdate,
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

describe('targeted status polling helpers', () => {
  it('collects deduplicated active export ids and skips inactive ones', () => {
    const records = [
      makeUserExport({ id: 'ready', status: 'ready' }),
      makeUserExport({ id: 'queued', status: 'queued' }),
      makeUserExport({ id: 'failed', status: 'failed' }),
      makeUserExport({ id: 'processing', status: 'processing' }),
      makeUserExport({ id: 'queued', status: 'processing' }),
      makeUserExport({ id: 'finalizing', status: 'finalizing' }),
    ];

    expect(getActiveExportIds(records)).toEqual(['queued', 'processing', 'finalizing']);
    expect(getActiveExportIds([])).toEqual([]);
    expect(getActiveExportIds(undefined)).toEqual([]);
  });

  it('caps active ids at the status batch limit', () => {
    const records = Array.from({ length: USER_EXPORTS_STATUS_BATCH_LIMIT + 5 }, (_, index) =>
      makeUserExport({ id: `export-${index}`, status: 'processing' })
    );

    const ids = getActiveExportIds(records);
    expect(ids).toHaveLength(USER_EXPORTS_STATUS_BATCH_LIMIT);
    expect(ids[0]).toBe('export-0');
    expect(ids.at(-1)).toBe(`export-${USER_EXPORTS_STATUS_BATCH_LIMIT - 1}`);
    expect(hasActiveExportsOverStatusBatchLimit(records)).toBe(true);
    expect(
      hasActiveExportsOverStatusBatchLimit(records.slice(0, USER_EXPORTS_STATUS_BATCH_LIMIT))
    ).toBe(false);
    expect(hasActiveExportsOverStatusBatchLimit(undefined)).toBe(false);
  });

  it('finds the next future ready expiry and ignores past or unrelated records', () => {
    const now = Date.parse('2026-08-05T12:00:00.000Z');
    const records = [
      makeUserExport({
        id: 'past',
        status: 'ready',
        expiresAt: '2026-08-01T12:00:00.000Z',
      }),
      makeUserExport({
        id: 'processing',
        status: 'processing',
        expiresAt: '2026-08-05T12:00:01.000Z',
      }),
      makeUserExport({
        id: 'later',
        status: 'ready',
        expiresAt: '2026-08-05T12:00:30.000Z',
      }),
      makeUserExport({
        id: 'sooner',
        status: 'ready',
        expiresAt: '2026-08-05T12:00:10.000Z',
      }),
      makeUserExport({ id: 'no-expiry', status: 'ready', expiresAt: null }),
      makeUserExport({ id: 'invalid', status: 'ready', expiresAt: 'not-a-date' }),
    ];

    expect(getNextReadyExpiryDelayMs(records, now)).toBe(10_000);
    expect(getNextReadyExpiryDelayMs([], now)).toBeNull();
    expect(
      getNextReadyExpiryDelayMs(
        [makeUserExport({ status: 'ready', expiresAt: '2026-08-01T12:00:00.000Z' })],
        now
      )
    ).toBeNull();
  });

  it('bounds delays for a local setTimeout', () => {
    const now = Date.parse('2026-08-05T12:00:00.000Z');
    expect(
      getNextReadyExpiryDelayMs(
        [makeUserExport({ status: 'ready', expiresAt: '2026-08-05T12:00:00.000Z' })],
        now
      )
    ).toBeNull();
    expect(
      getNextReadyExpiryDelayMs(
        [makeUserExport({ status: 'ready', expiresAt: '2099-08-05T12:00:00.000Z' })],
        now
      )
    ).toBe(2_147_483_647);
    expect(
      getNextReadyExpiryDelayMs(
        [makeUserExport({ status: 'ready', expiresAt: '2026-08-05T12:00:00.001Z' })],
        now
      )
    ).toBe(1);
  });

  it('merges status updates into loaded records without changing order or identity when unchanged', () => {
    const records = [
      makeUserExport({ id: 'one', status: 'processing' }),
      makeUserExport({ id: 'two', status: 'queued' }),
      makeUserExport({ id: 'three', status: 'ready', expiresAt: '2026-09-01T00:00:00.000Z' }),
    ];
    const update: UserExportStatusUpdate = {
      id: 'one',
      status: 'ready',
      startedAt: '2026-08-05T11:59:00.000Z',
      completedAt: '2026-08-05T12:00:00.000Z',
      expiresAt: '2026-09-01T12:00:00.000Z',
      sizeBytes: 1024,
      rowCount: 12,
      failureMessage: null,
    };

    const merged = mergeExportStatusUpdates(records, [update, { ...update, id: 'missing' }]);
    expect(merged.map(record => record.id)).toEqual(['one', 'two', 'three']);
    expect(merged[0]).toMatchObject(update);
    expect(merged[0]).not.toBe(records[0]);
    expect(merged[1]).toBe(records[1]);
    expect(merged[2]).toBe(records[2]);

    const unchanged = mergeExportStatusUpdates(records, [
      {
        id: 'two',
        status: 'queued',
        startedAt: records[1].startedAt,
        completedAt: records[1].completedAt,
        expiresAt: records[1].expiresAt,
        sizeBytes: records[1].sizeBytes,
        rowCount: records[1].rowCount,
        failureMessage: records[1].failureMessage,
      },
    ]);
    expect(unchanged).toBe(records);
    expect(mergeExportStatusUpdates(records, [])).toBe(records);
  });
});
