import { describe, expect, it, jest } from '@jest/globals';
import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import {
  collectSessionSummaryPages,
  type HostedListPage,
  type HostedSummaryRead,
} from './session-sync-summaries';

function summary(sessionID: string): SessionSummary {
  return {
    sessionID,
    tenant: { type: 'user', id: 'user-1' },
    title: `title ${sessionID}`,
    status: 'idle',
    statusUpdatedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    cloudAgentSessionId: `workspace-${sessionID}`,
    createdOnPlatform: 'cloud-agent-web',
  };
}

describe('collectSessionSummaryPages', () => {
  it('follows nextCursor so a match on a later page is not dropped', async () => {
    const pages: HostedListPage[] = [
      { summaries: [summary('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa')], nextCursor: 'page-2' },
      { summaries: [summary('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb')], nextCursor: null },
    ];
    const fetchPage = jest.fn(
      async (cursor: string | undefined): Promise<HostedSummaryRead<HostedListPage>> => ({
        ok: true,
        value: pages[cursor === 'page-2' ? 1 : 0] as HostedListPage,
      })
    );

    const result = await collectSessionSummaryPages(fetchPage);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected summaries');
    expect(result.value.map(entry => entry.sessionID)).toEqual([
      'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
    ]);
    expect(fetchPage.mock.calls.map(call => call[0])).toEqual([undefined, 'page-2']);
  });

  it('deduplicates a session the index answers on two pages', async () => {
    const duplicate = summary('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa');
    const fetchPage = jest
      .fn<(cursor: string | undefined) => Promise<HostedSummaryRead<HostedListPage>>>()
      .mockResolvedValueOnce({ ok: true, value: { summaries: [duplicate], nextCursor: 'next' } })
      .mockResolvedValueOnce({ ok: true, value: { summaries: [duplicate], nextCursor: null } });

    const result = await collectSessionSummaryPages(fetchPage);
    expect(result.ok && result.value).toHaveLength(1);
  });

  it('fails the read when a page fails instead of returning a partial list', async () => {
    const fetchPage = jest
      .fn<(cursor: string | undefined) => Promise<HostedSummaryRead<HostedListPage>>>()
      .mockResolvedValueOnce({
        ok: true,
        value: { summaries: [summary('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa')], nextCursor: 'next' },
      })
      .mockResolvedValueOnce({ ok: false, failure: { reason: 'timeout', status: null } });

    const result = await collectSessionSummaryPages(fetchPage);
    expect(result).toEqual({ ok: false, failure: { reason: 'timeout', status: null } });
  });

  it('bounds a runaway page sequence', async () => {
    const fetchPage = jest.fn(async (): Promise<HostedSummaryRead<HostedListPage>> => ({
      ok: true,
      value: {
        summaries: [summary(`ses_${String(Math.random()).slice(2, 28)}`)],
        nextCursor: 'more',
      },
    }));

    const result = await collectSessionSummaryPages(fetchPage, { maxPages: 3 });
    expect(result.ok && result.value).toHaveLength(3);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });
});
