/**
 * @jest-environment node
 */

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@/lib/integrations/platforms/github/pr-observations', () => {
  const actual = jest.requireActual('@/lib/integrations/platforms/github/pr-observations');
  return {
    ...actual,
    compactPrObservationSummarySql: jest.fn(actual.compactPrObservationSummarySql),
  };
});

import { PgDialect } from 'drizzle-orm/pg-core';
import {
  compactPrObservationSummarySql,
  createEmptyPrObservations,
  getPrObservationSummary,
  withPrObservationSummary,
} from '@/lib/integrations/platforms/github/pr-observations';
import { formatAssociatedPr } from './session-associated-pr';

const head = 'a'.repeat(40);
const dialect = new PgDialect();
const compactMock = compactPrObservationSummarySql as jest.Mock;

describe('session associated PR observation projection', () => {
  it('strips large observation arrays in SQL when a compact summary exists', () => {
    expect(compactMock).toHaveBeenCalled();
    const query = dialect.sqlToQuery(compactMock.mock.results[0].value);
    expect(query.sql).toContain('jsonb_typeof');
    expect(query.sql).toContain('jsonb_exists');
    expect(query.sql).toContain("- 'checks' - 'threads'");
  });

  it('formats compact projected observations identically to the full payload', () => {
    const full = withPrObservationSummary({
      ...createEmptyPrObservations(),
      headSha: head,
      checksObserved: true,
      checksComplete: true,
      checks: [
        {
          key: 'check:1:test',
          id: '1',
          attempt: 1,
          at: null,
          phase: 2,
          failed: false,
          outcome: 'passed',
        },
      ],
      threadsObserved: true,
      threadsComplete: true,
      threads: [{ rootId: '2', threadId: 'thread-1', state: 'unresolved' }],
    });
    const { checks: _checks, threads: _threads, ...projected } = full;
    const session = {
      platform: 'github',
      pr_url: 'https://github.com/o/r/pull/1',
      pr_number: 1,
      updated_at: '2026-01-01T00:00:00.000Z',
      git_url: 'https://github.com/o/r',
      pr_link_verified_at: '2026-01-01T00:00:00.000Z',
    };
    const cacheRow = {
      pr_url: session.pr_url,
      pr_number: 1,
      pr_state: 'open',
      pr_title: 'PR',
      pr_head_sha: head,
      pr_last_synced_at: '2026-01-01T00:00:00.000Z',
      pr_review_decision: null,
      review_decision_pending: false,
    };
    expect(formatAssociatedPr(session, { ...cacheRow, pr_observations: projected })).toEqual(
      formatAssociatedPr(session, { ...cacheRow, pr_observations: full })
    );
    expect(getPrObservationSummary(projected, head)).toEqual(getPrObservationSummary(full, head));
  });
});
