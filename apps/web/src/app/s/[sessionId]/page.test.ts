import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { notFound } from 'next/navigation';
import { fetchSharedSession } from '@/lib/session-ingest-client';
import SharedSessionPage from './page';
import { INSTALL_URLS } from '@kilocode/app-shared/support';

const mockFetchSharedSession = jest.mocked(fetchSharedSession);
const mockNotFound = jest.mocked(notFound);

jest.mock('next/navigation', () => ({
  notFound: jest.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  APP_URL: 'https://app.test.example.com',
}));
jest.mock('@/lib/session-ingest-client', () => ({
  DEFAULT_SHARED_SESSION_PAGE_LIMIT: 50,
  fetchSharedSession: jest.fn(),
}));
jest.mock('@/components/AnimatedLogo', () => ({ AnimatedLogo: () => null }));
jest.mock('@/app/share/[shareId]/open-in-cli-button', () => ({
  OpenInCliButton: ({ command }: { command: string }) =>
    React.createElement('button', null, command),
}));
jest.mock('@/app/share/[shareId]/open-in-editor-button', () => ({
  OpenInEditorButton: ({ sessionId, pathOverride }: { sessionId: string; pathOverride: string }) =>
    React.createElement('button', { 'data-session-id': sessionId, 'data-path': pathOverride }),
}));
jest.mock('./shared-session-transcript', () => ({
  SharedSessionTranscript: ({
    messages,
    unavailable,
  }: {
    messages: Array<{ info: { id: string } }>;
    unavailable?: boolean;
  }) =>
    React.createElement('div', {
      'data-message-count': messages.length,
      'data-unavailable': unavailable ? 'true' : 'false',
    }),
}));
jest.mock('./shared-session-date', () => ({
  SharedSessionDate: ({ isoDate }: { isoDate: string | null }) =>
    isoDate ? React.createElement('span', null, 'formatted-date') : null,
}));

describe('SharedSessionPage', () => {
  beforeEach(() => {
    mockFetchSharedSession.mockReset();
    mockNotFound.mockClear();
  });

  it('renders metadata, transcript, and keeps the share token in generated links', async () => {
    const shareToken = 'eyJhbGciOiJIUzI1NiJ9.share.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'A shared session',
        ownerName: 'Ada Lovelace',
        gitUrl: 'https://github.com/owner/repo.git',
        gitBranch: 'main',
        createdAt: '2026-08-19T12:00:00.000Z',
      },
      messages: [
        {
          info: {
            id: 'msg_1',
            sessionID: 'ses_1',
            role: 'user',
            time: { created: 1 },
            agent: 'build',
            model: { providerID: 'anthropic', modelID: 'claude' },
          },
          parts: [
            {
              id: 'prt_1',
              sessionID: 'ses_1',
              messageID: 'msg_1',
              type: 'text',
              text: 'hello',
            },
          ],
        },
      ],
      transcriptUnavailable: false,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    );

    expect(mockFetchSharedSession).toHaveBeenCalledTimes(1);
    expect(mockFetchSharedSession).toHaveBeenCalledWith(shareToken, { limit: 50 });
    expect(html).toContain('Shared by Ada Lovelace');
    expect(html).toContain('ph-no-capture');
    expect(html).toContain('A shared session');
    expect(html).toContain('owner/repo');
    expect(html).toContain('main');
    expect(html).toContain('formatted-date');
    expect(html).toContain('data-message-count="1"');
    expect(html).toContain('data-unavailable="false"');
    expect(html).toContain('kilo import https://app.test.example.com/s/' + shareToken);
    expect(html).toContain(`href="${INSTALL_URLS.all}"`);
    expect(html).toContain('Install Kilo');
    expect(html).toContain(`data-session-id="${shareToken}"`);
    expect(html).toContain(`data-path="/s/${shareToken}"`);
  });

  it('falls back to a shared-by heading when the session has no title', async () => {
    const shareToken = 'untitled.share.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: null,
        ownerName: 'Grace Hopper',
        gitUrl: null,
        gitBranch: null,
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: false,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    );

    expect(html).toContain('Grace Hopper shared a session');
    expect(html).not.toContain('Shared by Grace Hopper');
    expect(html).toContain('data-message-count="0"');
    expect(html).toContain('data-unavailable="false"');
  });

  it('marks the transcript unavailable when the snapshot cannot be read', async () => {
    const shareToken = 'snapshot.failure.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Still reachable',
        ownerName: 'Ada Lovelace',
        gitUrl: null,
        gitBranch: null,
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: true,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    );

    expect(html).toContain('Still reachable');
    expect(html).toContain('data-message-count="0"');
    expect(html).toContain('data-unavailable="true"');
  });

  it('decodes a percent-encoded stored branch in the header', async () => {
    const shareToken = 'encoded.branch.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Encoded branch',
        ownerName: 'Ada Lovelace',
        gitUrl: null,
        gitBranch: 'fix/%E8%AB%8B%E6%B1%82%E6%9B%B8',
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: false,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    );

    expect(html).toContain('fix/請求書');
    expect(html).not.toContain('%E8%AB%8B');
  });

  it('paints a plain branch unchanged', async () => {
    const shareToken = 'plain.branch.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Plain branch',
        ownerName: 'Ada Lovelace',
        gitUrl: null,
        gitBranch: 'fix/plain-branch',
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: false,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    );

    expect(html).toContain('fix/plain-branch');
  });

  it('paints a malformed branch verbatim without throwing', async () => {
    const shareToken = 'malformed.branch.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Malformed branch',
        ownerName: 'Ada Lovelace',
        gitUrl: null,
        gitBranch: 'fix/100%',
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: false,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    );

    expect(html).toContain('fix/100%');
  });

  it('renders the full nested repository path for GitLab subgroups', async () => {
    const shareToken = 'nested.repo.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Nested repository',
        ownerName: 'Ada Lovelace',
        gitUrl: 'https://gitlab.com/group/subgroup/repo.git',
        gitBranch: null,
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: false,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    );

    expect(html).toContain('group/subgroup/repo');
  });

  it('uses not-found behavior when the share cannot be resolved', async () => {
    const shareToken = 'rejected.share.token';
    mockFetchSharedSession.mockResolvedValue(null);

    await expect(
      SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    ).rejects.toThrow('NEXT_NOT_FOUND');

    expect(mockFetchSharedSession).toHaveBeenCalledWith(shareToken, { limit: 50 });
    expect(mockNotFound).toHaveBeenCalledTimes(1);
  });

  it('always requests a bounded page and renders only the returned messages', async () => {
    const shareToken = 'large.share.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Large session',
        ownerName: 'Ada Lovelace',
        gitUrl: null,
        gitBranch: null,
        createdAt: null,
      },
      messages: [
        {
          info: {
            id: 'msg_newest',
            sessionID: 'ses_1',
            role: 'user',
            time: { created: 2 },
            agent: 'build',
            model: { providerID: 'anthropic', modelID: 'claude' },
          },
          parts: [],
        },
      ],
      transcriptUnavailable: false,
      nextCursor: 'msg_oldest',
      hasMore: true,
      olderMessageCount: 950,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({ params: Promise.resolve({ sessionId: shareToken }) })
    );

    expect(mockFetchSharedSession).toHaveBeenCalledTimes(1);
    expect(mockFetchSharedSession).toHaveBeenCalledWith(shareToken, { limit: 50 });
    expect(html).toContain('data-message-count="1"');
    expect(html).toContain(`href="/s/${shareToken}?cursor=msg_oldest"`);
    expect(html).not.toContain('Newest messages');
  });

  it('forwards a cursor and links back to the newest page', async () => {
    const shareToken = 'paged.share.token';
    const cursor = 'msg_/old value';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Paged session',
        ownerName: 'Ada Lovelace',
        gitUrl: null,
        gitBranch: null,
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: false,
      nextCursor: 'msg_older',
      hasMore: true,
      olderMessageCount: 10,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({
        params: Promise.resolve({ sessionId: shareToken }),
        searchParams: Promise.resolve({ cursor }),
      })
    );

    expect(mockFetchSharedSession).toHaveBeenCalledWith(shareToken, { limit: 50, cursor });
    expect(html).toContain(`href="/s/${shareToken}"`);
    expect(html).toContain('Newest messages');
    expect(html).toContain(`href="/s/${shareToken}?cursor=msg_older"`);
    expect(html).toContain('Older messages');
  });

  it('ignores absent, empty, and non-string cursors without throwing', async () => {
    const shareToken = 'invalid.cursor.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Invalid cursor',
        ownerName: 'Ada Lovelace',
        gitUrl: null,
        gitBranch: null,
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: false,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    for (const searchParams of [
      undefined,
      Promise.resolve({}),
      Promise.resolve({ cursor: '' }),
      Promise.resolve({ cursor: ['msg_1', 'msg_2'] }),
    ]) {
      mockFetchSharedSession.mockClear();

      const html = renderToStaticMarkup(
        await SharedSessionPage({
          params: Promise.resolve({ sessionId: shareToken }),
          searchParams,
        })
      );

      expect(mockFetchSharedSession).toHaveBeenCalledWith(shareToken, { limit: 50 });
      expect(html).not.toContain('Newest messages');
      expect(html).not.toContain('Older messages');
    }
  });

  it('does not link to an older page when no further history exists', async () => {
    const shareToken = 'last.page.token';
    mockFetchSharedSession.mockResolvedValue({
      metadata: {
        title: 'Last page',
        ownerName: 'Ada Lovelace',
        gitUrl: null,
        gitBranch: null,
        createdAt: null,
      },
      messages: [],
      transcriptUnavailable: false,
      nextCursor: null,
      hasMore: false,
      olderMessageCount: 0,
    });

    const html = renderToStaticMarkup(
      await SharedSessionPage({
        params: Promise.resolve({ sessionId: shareToken }),
        searchParams: Promise.resolve({ cursor: 'msg_oldest' }),
      })
    );

    expect(mockFetchSharedSession).toHaveBeenCalledWith(shareToken, {
      limit: 50,
      cursor: 'msg_oldest',
    });
    expect(html).toContain(`href="/s/${shareToken}"`);
    expect(html).not.toContain('Older messages');
  });
});
