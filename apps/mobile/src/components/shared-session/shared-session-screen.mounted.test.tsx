/* eslint-disable max-lines -- one mounted harness covers the header, failure and pagination contracts of the shared session screen. */
// The shared session header always names the session on its eyebrow line: the
// repository when the payload has one, and otherwise the time the session
// started, so a link without a repository never centres a title over a line it
// dropped. That time is the payload's `createdAt`, never a snapshot time, so
// the copy says the session started. Only a read that is still running paints
// the placeholder bar; a failed read and a payload with no usable timestamp
// keep the reserved line blank.

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
import { act, TestRenderer } from '@/test/renderer';

import { SharedSessionScreen } from './shared-session-screen';

const query = vi.hoisted(() => ({
  data: undefined as unknown,
  isPending: false,
  isError: false,
  isFetching: false,
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  error: null as unknown,
  refetch: vi.fn(),
  hasNextPage: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  fetchNextPage: vi.fn(),
}));

/** The options the screen handed `useInfiniteQuery`, one entry per render. */
const queryOptions = vi.hoisted(() => ({ seen: [] as unknown[] }));

// The read settles offline (`SETTLE_WHILE_OFFLINE`), so the failure's wording
// reads the committed connectivity state; this harness carries it.
const connectivity = vi.hoisted(() => ({ value: 'unknown' as 'online' | 'offline' | 'unknown' }));

type HeaderProps = {
  eyebrow?: string;
  reserveEyebrow?: boolean;
  eyebrowPlaceholder?: unknown;
  subtitle?: string;
};

const headers = vi.hoisted(() => ({
  rendered: [] as HeaderProps[],
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  View: 'View',
}));
vi.mock('@/components/agents/session-preview-transcript', () => ({
  SessionPreviewTranscript: 'SessionPreviewTranscript',
}));
// The `owner/repo` pin is covered by its own suite; here it only has to reach
// the eyebrow line.
vi.mock('@kilocode/app-shared/git-url-project', () => ({
  formatGitUrlProject: (gitUrl: string) => gitUrl,
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: HeaderProps) => {
    headers.rendered.push(props);
    return null;
  },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      getSharedSession: {
        infiniteQueryOptions: (_input: unknown, options: object) => ({
          queryKey: ['cliSessionsV2.getSharedSession'],
          ...options,
        }),
      },
    },
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => connectivity.value,
}));
vi.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: (options: unknown) => {
    queryOptions.seen.push(options);
    return query;
  },
}));

const CREATED_AT = '2026-11-17T15:52:00.000Z';

const ISOLATE_OPEN = '\u2068';
const ISOLATE_CLOSE = '\u2069';

// The subtitle wraps each segment in the first-strong isolate pair itself, so
// the expected line spells the marks out rather than reusing the helper.
function isolated(text: string): string {
  return `${ISOLATE_OPEN}${text}${ISOLATE_CLOSE}`;
}

function sharedByLabel(ownerName: string): string {
  // The screen isolates the interpolated owner inside the sentence, so a
  // catalog that puts the placeholder first keeps the sentence's direction.
  return i18n.t('sharedSession.sharedBy', { owner: isolated(ownerName) });
}

function sharedSession(metadata: Record<string, unknown>): Record<string, unknown> {
  return {
    pages: [
      {
        metadata,
        messages: [],
        transcriptUnavailable: false,
        nextCursor: null,
        hasMore: false,
      },
    ],
    pageParams: [undefined],
  };
}

/** A payload that names a repository, which most of these cases watch. */
function repoSession(gitBranch: string | null, createdAt: string | null = CREATED_AT) {
  return sharedSession({
    title: 'Fix login',
    ownerName: 'alice',
    gitUrl: 'Kilo-Org/cloud',
    gitBranch,
    createdAt,
  });
}

/** A payload with no repository, so the eyebrow falls back to the start time. */
function repoLessSession(createdAt: string | null = CREATED_AT) {
  return sharedSession({
    title: 'Fix login',
    ownerName: 'alice',
    gitUrl: null,
    gitBranch: null,
    createdAt,
  });
}

function renderScreen(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SharedSessionScreen, { shareToken: 'share-token' })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function startedAtLabel(createdAt: string): string {
  return i18n.t('sharedSession.startedAt', {
    time: formatDate(new Date(createdAt), i18n.language, { timeStyle: 'short' }),
  });
}

/** The read's failure face; the stub keeps the props the screen passed it. */
function queryErrors(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => Object.is(node.type, 'QueryError'));
}

function propOf(instance: TestRenderer.ReactTestInstance, key: string): unknown {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props[key];
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function transcriptProps(renderer: TestRenderer.ReactTestRenderer) {
  const [transcript] = renderer.root.findAll(node =>
    Object.is(node.type, 'SessionPreviewTranscript')
  );
  if (!transcript) {
    throw new Error('shared session did not render a transcript');
  }
  return {
    messageIds: (propOf(transcript, 'messages') as { info: { id: string } }[]).map(
      message => message.info.id
    ),
    hasOlderMessages: propOf(transcript, 'hasOlderMessages'),
    olderMessagesError: propOf(transcript, 'olderMessagesError'),
    olderMessagesOmittedItemCount: propOf(transcript, 'olderMessagesOmittedItemCount'),
    onLoadOlderMessages: propOf(transcript, 'onLoadOlderMessages') as () => void,
  };
}

// The date the subtitle prints for the same payload timestamp, in the language
// the screen formats with. The screen adds the year to a session from an
// earlier year and leaves it off one from the current year, comparing the
// years the locale itself prints, so the expectation reads the same clock and
// calendar.
function subtitleDateLabel(createdAt: string): string {
  const date = new Date(createdAt);
  const currentYear = formatDate(new Date(), i18n.language, { year: 'numeric' });
  const sessionYear = formatDate(date, i18n.language, { year: 'numeric' });
  return formatDate(date, i18n.language, {
    month: 'short',
    day: 'numeric',
    ...(sessionYear === currentYear ? {} : { year: 'numeric' }),
  });
}

// A fixed clock keeps both the current-year and the prior-year expectation
// deterministic: the payload year is compared with the reader's own year.
const NOW = new Date('2026-11-22T12:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  query.data = undefined;
  query.isPending = false;
  query.isError = false;
  query.isFetching = false;
  query.fetchStatus = 'idle';
  query.error = null;
  query.refetch.mockClear();
  query.hasNextPage = false;
  query.isFetchingNextPage = false;
  query.isFetchNextPageError = false;
  query.fetchNextPage.mockClear();
  queryOptions.seen = [];
  connectivity.value = 'unknown';
  headers.rendered = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shared session header eyebrow', () => {
  it('paints the repository when the payload has one', () => {
    query.data = repoSession('main');
    const renderer = renderScreen();

    expect(headers.rendered).toHaveLength(1);
    expect(headers.rendered[0]?.eyebrow).toBe('Kilo-Org/cloud');
    expect(headers.rendered[0]?.reserveEyebrow).toBe(false);
    renderer.unmount();
  });

  it('names the session time when the payload has no repository', () => {
    query.data = repoLessSession();
    const renderer = renderScreen();

    expect(headers.rendered).toHaveLength(1);
    // The payload carries the session's creation time, not the share time, so
    // the line says the session started then instead of claiming a snapshot.
    expect(headers.rendered[0]?.eyebrow).toBe(startedAtLabel(CREATED_AT));
    expect(headers.rendered[0]?.reserveEyebrow).toBe(false);
    renderer.unmount();
  });

  it('reserves the line while the read runs', () => {
    query.isPending = true;
    const renderer = renderScreen();

    expect(headers.rendered[0]?.eyebrow).toBeUndefined();
    expect(headers.rendered[0]?.reserveEyebrow).toBe(true);
    expect(headers.rendered[0]?.eyebrowPlaceholder).toBeTruthy();
    renderer.unmount();
  });

  it('keeps the reserved line when the read fails', () => {
    query.isError = true;
    query.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const renderer = renderScreen();

    // The line stays reserved so the title holds its place, but nothing paints
    // over it: the failed read is not loading, so the bar would pulse forever.
    expect(headers.rendered[0]?.eyebrow).toBeUndefined();
    expect(headers.rendered[0]?.reserveEyebrow).toBe(true);
    expect(headers.rendered[0]?.eyebrowPlaceholder).toBeUndefined();
    renderer.unmount();
  });

  it('keeps the reserved line when the payload has no usable timestamp', () => {
    query.data = repoLessSession(null);
    const renderer = renderScreen();

    // A settled payload that names neither a repository nor a time is not a
    // pending read, so the line holds blank instead of loading.
    expect(headers.rendered[0]?.eyebrow).toBeUndefined();
    expect(headers.rendered[0]?.reserveEyebrow).toBe(true);
    expect(headers.rendered[0]?.eyebrowPlaceholder).toBeUndefined();
    renderer.unmount();
  });
});

describe('shared session read failure', () => {
  it('asks the read to settle while offline with one retry', () => {
    const renderer = renderScreen();

    // `SETTLE_WHILE_OFFLINE` is what keeps a paused first read from leaving the
    // skeleton on screen with no retry; `retry: 1` absorbs one gateway failure.
    expect(queryOptions.seen[0]).toMatchObject({
      networkMode: 'always',
      refetchOnReconnect: true,
      retry: 1,
      staleTime: 60_000,
      maxPages: 5,
    });
    renderer.unmount();
  });

  it('names the connection for a transport failure while offline, with a retry', () => {
    query.isError = true;
    query.error = { message: 'Network request failed' };
    connectivity.value = 'offline';
    const renderer = renderScreen();

    const [failure] = queryErrors(renderer);
    expect(failure?.props.variant).toBe('offline');
    expect(failure?.props.onRetry).toBeTypeOf('function');
    renderer.unmount();
  });

  it('keeps the dead-link state for a share the server no longer holds', () => {
    query.isError = true;
    query.error = { data: { code: 'NOT_FOUND' } };
    connectivity.value = 'online';
    const renderer = renderScreen();

    const [failure] = queryErrors(renderer);
    expect(failure?.props.variant).toBe('not-found');
    expect(failure?.props.onRetry).toBeUndefined();
    renderer.unmount();
  });

  it('keeps the server copy and the retry for an answered failure', () => {
    query.isError = true;
    query.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    connectivity.value = 'online';
    const renderer = renderScreen();

    const [failure] = queryErrors(renderer);
    expect(failure?.props.variant).toBe('server');
    expect(failure?.props.onRetry).toBeTypeOf('function');
    renderer.unmount();
  });
});

describe('shared session transcript boundary', () => {
  it('marks the public transcript untrusted', () => {
    query.data = repoSession('main');
    const renderer = renderScreen();

    const transcripts = renderer.root.findAll(node =>
      Object.is(node.type, 'SessionPreviewTranscript')
    );
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.props.untrusted).toBe(true);
    renderer.unmount();
  });

  it('flattens pages oldest-to-newest and deduplicates messages by id', () => {
    const page = (ids: string[], nextCursor: number | null, hasMore: boolean) => ({
      metadata: {
        title: 'Fix login',
        ownerName: 'alice',
        gitUrl: 'Kilo-Org/cloud',
        gitBranch: 'main',
        createdAt: CREATED_AT,
      },
      messages: ids.map(id => ({ info: { id }, parts: [] })),
      transcriptUnavailable: false,
      nextCursor,
      hasMore,
    });
    query.data = {
      pages: [page(['msg_2', 'msg_3'], 1, true), page(['msg_1', 'msg_2'], null, false)],
      pageParams: [undefined, 1],
    };
    const renderer = renderScreen();

    expect(transcriptProps(renderer).messageIds).toEqual(['msg_1', 'msg_2', 'msg_3']);
    renderer.unmount();
  });

  it('keeps loaded messages and offers inline retry when an older page fails', () => {
    query.data = {
      pages: [
        {
          metadata: {
            title: 'Fix login',
            ownerName: 'alice',
            gitUrl: 'Kilo-Org/cloud',
            gitBranch: 'main',
            createdAt: CREATED_AT,
          },
          messages: [{ info: { id: 'msg_2' }, parts: [] }],
          transcriptUnavailable: false,
          nextCursor: 1,
          hasMore: true,
        },
      ],
      pageParams: [undefined],
    };
    query.hasNextPage = true;
    query.isError = true;
    query.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    query.isFetchNextPageError = true;
    const renderer = renderScreen();

    const transcript = transcriptProps(renderer);
    expect(transcript.messageIds).toEqual(['msg_2']);
    expect(transcript.hasOlderMessages).toBe(true);
    expect(transcript.olderMessagesError).toEqual({ kind: 'retryable' });
    expect(queryErrors(renderer)).toHaveLength(0);

    transcript.onLoadOlderMessages();
    expect(query.fetchNextPage).toHaveBeenCalled();
    renderer.unmount();
  });

  it('reports the older messages left behind at the page-retention bound', () => {
    const page = (id: string, nextCursor: number | null, hasMore: boolean) => ({
      metadata: {
        title: 'Fix login',
        ownerName: 'alice',
        gitUrl: 'Kilo-Org/cloud',
        gitBranch: 'main',
        createdAt: CREATED_AT,
      },
      messages: [{ info: { id }, parts: [] }],
      transcriptUnavailable: false,
      nextCursor,
      hasMore,
    });
    query.data = {
      pages: [
        page('msg_50', 200, true),
        page('msg_49', 150, true),
        page('msg_48', 100, true),
        page('msg_47', 50, true),
        page('msg_46', 37, true),
      ],
      pageParams: [undefined, 200, 150, 100, 50],
    };
    // At five retained pages `getNextPageParam` withholds the cursor, so the
    // list stops paging and the omitted banner must name what is left.
    query.hasNextPage = false;
    const renderer = renderScreen();

    const transcript = transcriptProps(renderer);
    expect(transcript.hasOlderMessages).toBe(false);
    expect(transcript.olderMessagesOmittedItemCount).toBe(37);
    renderer.unmount();
  });

  it('does not report omitted messages while another page can still load', () => {
    query.data = {
      pages: [
        {
          metadata: {
            title: 'Fix login',
            ownerName: 'alice',
            gitUrl: 'Kilo-Org/cloud',
            gitBranch: 'main',
            createdAt: CREATED_AT,
          },
          messages: [{ info: { id: 'msg_50' }, parts: [] }],
          transcriptUnavailable: false,
          nextCursor: 37,
          hasMore: true,
        },
      ],
      pageParams: [undefined],
    };
    query.hasNextPage = true;
    const renderer = renderScreen();

    expect(transcriptProps(renderer).olderMessagesOmittedItemCount).toBe(0);
    renderer.unmount();
  });
});

describe('shared session subtitle', () => {
  it('shows the decoded branch, not the stored percent-encoded one', () => {
    query.data = repoSession('fix/%E8%AB%8B%E6%B1%82%E6%9B%B8');
    const renderer = renderScreen();

    expect(headers.rendered).toHaveLength(1);
    expect(headers.rendered[0]?.subtitle).toContain('fix/請求書');
    expect(headers.rendered[0]?.subtitle).not.toContain('%E8%AB%8B');
    renderer.unmount();
  });

  it('isolates the sharer, the branch and the date so a right-to-left date cannot split', () => {
    query.data = repoSession('fix/%E8%AB%8B%E6%B1%82%E6%9B%B8');
    const renderer = renderScreen();

    // Every segment carries its own isolate pair, so the paragraph direction
    // cannot move the date's day number next to the sharer or its month past
    // the branch: the three segments stay sharer, branch, date.
    const expected = [
      isolated(sharedByLabel('alice')),
      isolated('fix/請求書'),
      isolated(subtitleDateLabel(CREATED_AT)),
    ].join(' · ');
    expect(headers.rendered[0]?.subtitle).toBe(expected);
    renderer.unmount();
  });

  it('leaves no empty isolate pair when the payload has no branch', () => {
    query.data = repoSession(null);
    const renderer = renderScreen();

    const subtitle = headers.rendered[0]?.subtitle ?? '';
    // The dropped branch leaves two segments and no pair of marks with nothing
    // between them: each of the two carries its own outer pair, and the sharer's
    // inner pair holds the interpolated owner.
    expect(subtitle).toBe(
      [isolated(sharedByLabel('alice')), isolated(subtitleDateLabel(CREATED_AT))].join(' · ')
    );
    const segments = subtitle.split(' · ');
    expect(segments).toHaveLength(2);
    for (const segment of segments) {
      expect(segment.startsWith(ISOLATE_OPEN)).toBe(true);
      expect(segment.endsWith(ISOLATE_CLOSE)).toBe(true);
    }
    renderer.unmount();
  });

  it('shows the year when the session started before the current calendar year', () => {
    const priorYear = '2025-10-08T19:40:00.000Z';
    query.data = repoSession('main', priorYear);
    const renderer = renderScreen();

    // A permanent share outlives its year, so a month and a day alone would
    // read it as this year's date. The last segment carries the year.
    const dateLabel = subtitleDateLabel(priorYear);
    expect(dateLabel).toContain('2025');
    expect(headers.rendered[0]?.subtitle).toBe(
      [isolated(sharedByLabel('alice')), isolated('main'), isolated(dateLabel)].join(' · ')
    );
    renderer.unmount();
  });

  it('keeps the short date for a session from the current calendar year', () => {
    query.data = repoSession('main');
    const renderer = renderScreen();

    // The clock is pinned inside the current calendar year, so this date does
    // not need the year it would repeat.
    const dateLabel = subtitleDateLabel(CREATED_AT);
    expect(dateLabel).not.toContain('2026');
    expect(headers.rendered[0]?.subtitle).toBe(
      [isolated(sharedByLabel('alice')), isolated('main'), isolated(dateLabel)].join(' · ')
    );
    renderer.unmount();
  });
});
