import {
  CONTAINER_USAGE_INTERVAL_STATUSES,
  CONTAINER_USAGE_SUBJECT_TYPES,
} from '@kilocode/db/schema-types';
import { MAX_USAGE_SEARCH_ID_LENGTH, MAX_USAGE_SUBJECT_ID_LENGTH } from '@/lib/cloud-billing-sku';
import {
  buildUsageSearchParams,
  clearUsageSearchParams,
  hasUsageSummaryWindow,
  isSessionUsageSearch,
  parseAppliedUsageSearch,
  usageSearchKey,
  usageSummaryRequestFromSearch,
  type UsageSearchRequest,
} from './usage-search-params';

const FALLBACK_WINDOW = {
  summaryStart: '2026-01-01T00:00:00.000Z',
  summaryEnd: '2026-01-02T00:00:00.000Z',
};

describe('parseAppliedUsageSearch', () => {
  it('derives status closed whenever closeReason is present, even when status is omitted', () => {
    const applied = parseAppliedUsageSearch(
      new URLSearchParams('closeReason=exit'),
      FALLBACK_WINDOW
    );
    expect(applied.kind).toBe('recent');
    expect(applied.closeReason).toBe('exit');
    expect(applied.status).toBe('closed');
  });

  it('derives status closed when closeReason conflicts with status=open', () => {
    const applied = parseAppliedUsageSearch(
      new URLSearchParams('closeReason=exit&status=open'),
      FALLBACK_WINDOW
    );
    expect(applied.closeReason).toBe('exit');
    expect(applied.status).toBe('closed');
  });

  it('accepts exactly the shared container usage enum values from URL params', () => {
    expect(CONTAINER_USAGE_INTERVAL_STATUSES).toEqual(['open', 'closed']);
    expect(CONTAINER_USAGE_SUBJECT_TYPES).toEqual(['user', 'org']);
    for (const kind of CONTAINER_USAGE_SUBJECT_TYPES) {
      expect(
        parseAppliedUsageSearch(new URLSearchParams({ kind, value: 'subject-1' }), FALLBACK_WINDOW)
          .kind
      ).toBe(kind);
    }
    for (const status of CONTAINER_USAGE_INTERVAL_STATUSES) {
      expect(parseAppliedUsageSearch(new URLSearchParams({ status }), FALLBACK_WINDOW).status).toBe(
        status
      );
    }
    expect(
      parseAppliedUsageSearch(new URLSearchParams('status=archived'), FALLBACK_WINDOW).status
    ).toBeUndefined();
  });

  it('keeps an explicit status when no closeReason is present and ignores invalid values', () => {
    expect(
      parseAppliedUsageSearch(new URLSearchParams('status=open'), FALLBACK_WINDOW).status
    ).toBe('open');
    expect(
      parseAppliedUsageSearch(new URLSearchParams('status=closed'), FALLBACK_WINDOW).status
    ).toBe('closed');
    expect(
      parseAppliedUsageSearch(new URLSearchParams('status=bogus'), FALLBACK_WINDOW).status
    ).toBeUndefined();
    expect(
      parseAppliedUsageSearch(new URLSearchParams('closeReason=bogus'), FALLBACK_WINDOW).closeReason
    ).toBeUndefined();
  });

  it('parses legacy intervalId and sessionId deep links with a fallback summary window', () => {
    const interval = parseAppliedUsageSearch(
      new URLSearchParams('tab=usage-records&intervalId=service%3Ainstance%3A1&skuId=sku-1'),
      FALLBACK_WINDOW
    );
    expect(interval).toEqual({
      kind: 'interval',
      value: 'service:instance:1',
      status: undefined,
      closeReason: undefined,
      skuId: 'sku-1',
    });

    const session = parseAppliedUsageSearch(
      new URLSearchParams('sessionId=session-1'),
      FALLBACK_WINDOW
    );
    expect(session).toEqual({
      kind: 'session',
      value: 'session-1',
      summaryStart: FALLBACK_WINDOW.summaryStart,
      summaryEnd: FALLBACK_WINDOW.summaryEnd,
      status: undefined,
      closeReason: undefined,
      skuId: undefined,
    });
  });

  it('parses canonical user and org searches with their URL summary window', () => {
    const query =
      'kind=user&value=user-1&start=2026-02-01T00:00:00.000Z&end=2026-02-02T00:00:00.000Z&status=open';
    const applied = parseAppliedUsageSearch(new URLSearchParams(query), FALLBACK_WINDOW);
    expect(applied).toEqual({
      kind: 'user',
      value: 'user-1',
      summaryStart: '2026-02-01T00:00:00.000Z',
      summaryEnd: '2026-02-02T00:00:00.000Z',
      status: 'open',
      closeReason: undefined,
      skuId: undefined,
    });
    expect(hasUsageSummaryWindow(applied)).toBe(true);
  });

  it('falls back to the default window when URL start/end is missing or invalid', () => {
    const missing = parseAppliedUsageSearch(
      new URLSearchParams('kind=org&value=org-1'),
      FALLBACK_WINDOW
    );
    expect(missing).toMatchObject(FALLBACK_WINDOW);

    const invalid = parseAppliedUsageSearch(
      new URLSearchParams('kind=org&value=org-1&start=not-a-date&end=also-bad'),
      FALLBACK_WINDOW
    );
    expect(invalid).toMatchObject(FALLBACK_WINDOW);
  });

  it('falls back when the URL window exceeds 31 days or uses out-of-range dates', () => {
    const tooLong = parseAppliedUsageSearch(
      new URLSearchParams(
        'kind=user&value=user-1&start=2026-01-01T00:00:00.000Z&end=2026-02-15T00:00:00.000Z'
      ),
      FALLBACK_WINDOW
    );
    expect(tooLong).toMatchObject(FALLBACK_WINDOW);

    const extremeEnd = parseAppliedUsageSearch(
      new URLSearchParams({
        kind: 'user',
        value: 'user-1',
        start: '2026-01-01T00:00:00.000Z',
        end: '+275760-09-13T00:00:00.000Z',
      }),
      FALLBACK_WINDOW
    );
    expect(extremeEnd).toMatchObject(FALLBACK_WINDOW);

    const extremeStart = parseAppliedUsageSearch(
      new URLSearchParams({
        kind: 'user',
        value: 'user-1',
        start: '-271821-04-20T00:00:00.000Z',
        end: '2026-01-01T00:00:00.000Z',
      }),
      FALLBACK_WINDOW
    );
    expect(extremeStart).toMatchObject(FALLBACK_WINDOW);
  });

  it('trims search identifiers and drops values rejected by the router schema', () => {
    const session = parseAppliedUsageSearch(
      new URLSearchParams({
        kind: 'session',
        value: '  session-1  ',
        start: '2026-02-01T00:00:00.000Z',
        end: '2026-02-02T00:00:00.000Z',
      }),
      FALLBACK_WINDOW
    );
    expect(session).toMatchObject({ kind: 'session', value: 'session-1' });

    const legacy = parseAppliedUsageSearch(
      new URLSearchParams('sessionId=%20session-2%20'),
      FALLBACK_WINDOW
    );
    expect(legacy).toMatchObject({ kind: 'session', value: 'session-2' });

    const invalidSku = parseAppliedUsageSearch(
      new URLSearchParams('intervalId=service%3Ainstance%3A1&skuId=INVALID_SKU'),
      FALLBACK_WINDOW
    );
    expect(invalidSku.kind).toBe('interval');
    expect(invalidSku.skuId).toBeUndefined();

    const validSku = parseAppliedUsageSearch(
      new URLSearchParams('intervalId=service%3Ainstance%3A1&skuId=%20sku-1%20'),
      FALLBACK_WINDOW
    );
    expect(validSku.kind).toBe('interval');
    expect(validSku.skuId).toBe('sku-1');

    expect(
      parseAppliedUsageSearch(new URLSearchParams('sessionId=%20%20'), FALLBACK_WINDOW).kind
    ).toBe('recent');
    expect(
      parseAppliedUsageSearch(
        new URLSearchParams(`kind=user&value=${'a'.repeat(MAX_USAGE_SUBJECT_ID_LENGTH + 1)}`),
        FALLBACK_WINDOW
      ).kind
    ).toBe('recent');
    expect(
      parseAppliedUsageSearch(
        new URLSearchParams(`kind=interval&value=${'a'.repeat(MAX_USAGE_SEARCH_ID_LENGTH + 1)}`),
        FALLBACK_WINDOW
      ).kind
    ).toBe('recent');
    expect(
      parseAppliedUsageSearch(
        new URLSearchParams(`kind=user&value=${'a'.repeat(MAX_USAGE_SUBJECT_ID_LENGTH)}`),
        FALLBACK_WINDOW
      ).kind
    ).toBe('user');
    expect(
      parseAppliedUsageSearch(
        new URLSearchParams(`kind=interval&value=${'a'.repeat(MAX_USAGE_SEARCH_ID_LENGTH)}`),
        FALLBACK_WINDOW
      ).kind
    ).toBe('interval');
  });
});

describe('isSessionUsageSearch', () => {
  it('recognizes legacy and canonical session search URLs', () => {
    expect(isSessionUsageSearch(new URLSearchParams('sessionId=session-1'))).toBe(true);
    expect(isSessionUsageSearch(new URLSearchParams('kind=session&value=session-1'))).toBe(true);
    expect(isSessionUsageSearch(new URLSearchParams('kind=user&value=user-1'))).toBe(false);
    expect(isSessionUsageSearch(new URLSearchParams('sessionId=%20'))).toBe(false);
    expect(
      isSessionUsageSearch(
        new URLSearchParams(`kind=session&value=${'a'.repeat(MAX_USAGE_SEARCH_ID_LENGTH + 1)}`)
      )
    ).toBe(false);
  });
});

describe('buildUsageSearchParams', () => {
  it('preserves unrelated params such as tab while replacing managed filters', () => {
    const current = new URLSearchParams(
      'tab=usage-records&intervalId=old&closeReason=exit&status=open&skuId=old-sku&foo=bar'
    );
    const next: UsageSearchRequest = {
      kind: 'user',
      value: 'user-1',
      summaryStart: '2026-02-01T00:00:00.000Z',
      summaryEnd: '2026-02-02T00:00:00.000Z',
      status: 'closed',
      closeReason: 'reconciled',
      skuId: 'sku-2',
    };
    const params = buildUsageSearchParams(current, next);
    expect(params.get('tab')).toBe('usage-records');
    expect(params.get('foo')).toBe('bar');
    expect(params.get('kind')).toBe('user');
    expect(params.get('value')).toBe('user-1');
    expect(params.get('start')).toBe(next.summaryStart);
    expect(params.get('end')).toBe(next.summaryEnd);
    expect(params.get('status')).toBe('closed');
    expect(params.get('closeReason')).toBe('reconciled');
    expect(params.get('skuId')).toBe('sku-2');
    expect(params.has('intervalId')).toBe(false);
    expect(params.has('sessionId')).toBe(false);
  });

  it('round-trips an applied search through parseAppliedUsageSearch', () => {
    const next: UsageSearchRequest = {
      kind: 'session',
      value: 'session-1',
      summaryStart: '2026-03-01T00:00:00.000Z',
      summaryEnd: '2026-03-08T00:00:00.000Z',
    };
    const params = buildUsageSearchParams(new URLSearchParams('tab=usage-records'), next);
    expect(params.get('tab')).toBe('usage-records');
    expect(params.get('sessionId')).toBe('session-1');
    expect(parseAppliedUsageSearch(params, FALLBACK_WINDOW)).toEqual(next);
  });

  it('clearUsageSearchParams removes managed params and preserves unrelated ones', () => {
    const query =
      'tab=usage-records&kind=user&value=user-1&status=open&closeReason=exit&skuId=sku-1&start=a&end=b&intervalId=i&sessionId=s&keep=1';
    const cleared = clearUsageSearchParams(new URLSearchParams(query));
    expect(cleared.get('tab')).toBe('usage-records');
    expect(cleared.get('keep')).toBe('1');
    for (const key of [
      'kind',
      'value',
      'status',
      'closeReason',
      'skuId',
      'start',
      'end',
      'intervalId',
      'sessionId',
    ]) {
      expect(cleared.has(key)).toBe(false);
    }
  });
});

describe('usageSummaryRequestFromSearch', () => {
  it('returns a summary request only for user and org searches', () => {
    expect(
      usageSummaryRequestFromSearch({
        kind: 'org',
        value: 'org-1',
        summaryStart: '2026-02-01T00:00:00.000Z',
        summaryEnd: '2026-02-02T00:00:00.000Z',
      })
    ).toEqual({
      subjectType: 'org',
      subjectId: 'org-1',
      start: '2026-02-01T00:00:00.000Z',
      end: '2026-02-02T00:00:00.000Z',
    });
    expect(
      usageSummaryRequestFromSearch({
        kind: 'session',
        value: 'session-1',
        summaryStart: '2026-02-01T00:00:00.000Z',
        summaryEnd: '2026-02-02T00:00:00.000Z',
      })
    ).toBeNull();
    expect(usageSummaryRequestFromSearch({ kind: 'recent' })).toBeNull();
  });
});

describe('usageSearchKey', () => {
  it('changes when any applied filter changes so dependent UI state resets', () => {
    const base: UsageSearchRequest = {
      kind: 'user',
      value: 'user-1',
      summaryStart: '2026-02-01T00:00:00.000Z',
      summaryEnd: '2026-02-02T00:00:00.000Z',
      status: 'open',
      skuId: 'sku-1',
    };
    const variants: UsageSearchRequest[] = [
      { ...base, value: 'user-2' },
      { ...base, summaryStart: '2026-02-01T01:00:00.000Z' },
      { ...base, status: 'closed' },
      { ...base, closeReason: 'exit' },
      { ...base, skuId: 'sku-2' },
      { ...base, kind: 'org' },
    ];
    for (const variant of variants) {
      expect(usageSearchKey(variant)).not.toBe(usageSearchKey(base));
    }
    expect(usageSearchKey({ ...base })).toBe(usageSearchKey(base));
  });
});
