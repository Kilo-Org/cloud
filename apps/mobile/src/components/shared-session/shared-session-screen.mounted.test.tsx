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
  data: undefined as { pages: unknown[]; pageParams: unknown[] } | undefined,
  isPending: false,
  isError: false,
  isFetching: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  hasNextPage: false,
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  error: null as unknown,
  refetch: vi.fn(),
  fetchNextPage: vi.fn(),
}));

/** The options the screen handed `useInfiniteQuery`, one entry per render. */
const queryOptions = vi.hoisted(() => ({ seen: [] as unknown[] }));

/** The inputs and options the screen handed `infiniteQueryOptions`. */
const infinite = vi.hoisted(() => ({
  inputs: [] as unknown[],
  options: [] as unknown[],
}));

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
        infiniteQueryOptions: (input: unknown, options: Record<string, unknown>) => {
          infinite.inputs.push(input);
          infinite.options.push(options);
          return { queryKey: ['cliSessionsV2.getSharedSession', input], ...options };
        },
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
  return { metadata, messages: [], transcriptUnavailable: false };
}

/** Wrap response pages in the shape `useInfiniteQuery` exposes as `data`. */
function infiniteData(...pages: Record<string, unknown>[]) {
  return { pages, pageParams: pages.map(() => undefined) };
}

function sessionPage(messages: unknown[]): Record<string, unknown> {
  return { ...repoSession('main'), messages };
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

type TranscriptProps = {
  hasOlderMessages: boolean;
  isLoadingOlderMessages: boolean;
  olderMessagesError: unknown;
  olderMessagesOmittedItemCount: number;
  messages: { info: { id: string } }[];
  onLoadOlderMessages: () => void;
};

function transcriptProps(renderer: TestRenderer.ReactTestRenderer): TranscriptProps | undefined {
  const [transcript] = renderer.root.findAll(node =>
    Object.is(node.type, 'SessionPreviewTranscript')
  );
  return (transcript as unknown as { props: TranscriptProps } | undefined)?.props;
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
  query.isFetchingNextPage = false;
  query.isFetchNextPageError = false;
  query.hasNextPage = false;
  query.fetchStatus = 'idle';
  query.error = null;
  query.refetch.mockClear();
  query.fetchNextPage.mockClear();
  queryOptions.seen = [];
  infinite.inputs = [];
  infinite.options = [];
  connectivity.value = 'unknown';
  headers.rendered = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shared session header eyebrow', () => {
  it('paints the repository when the payload has one', () => {
    query.data = infiniteData(repoSession('main'));
    const renderer = renderScreen();

    expect(headers.rendered).toHaveLength(1);
    expect(headers.rendered[0]?.eyebrow).toBe('Kilo-Org/cloud');
    expect(headers.rendered[0]?.reserveEyebrow).toBe(false);
    renderer.unmount();
  });

  it('names the session time when the payload has no repository', () => {
    query.data = infiniteData(repoLessSession());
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
    query.data = infiniteData(repoLessSession(null));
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
    });
    renderer.unmount();
  });

  it('pages the transcript with a 50-message limit, stale cache and bounded retention', () => {
    const renderer = renderScreen();

    expect(infinite.inputs[0]).toMatchObject({ share_token: 'share-token', limit: 50 });
    expect(queryOptions.seen[0]).toMatchObject({
      staleTime: 60_000,
      gcTime: 300_000,
      maxPages: 5,
    });
    const options = queryOptions.seen[0] as {
      getNextPageParam: (lastPage: { nextCursor: string | null }, pages: unknown[]) => unknown;
    };
    expect(options.getNextPageParam({ nextCursor: 'msg_older' }, [{}])).toBe('msg_older');
    expect(
      options.getNextPageParam({ nextCursor: 'msg_older' }, [{}, {}, {}, {}, {}])
    ).toBeUndefined();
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

  it('classifies a failed Retry after an unavailable transcript instead of replaying server copy', () => {
    query.data = infiniteData({ ...repoSession('main'), transcriptUnavailable: true });
    query.isError = true;
    query.error = { data: { code: 'NOT_FOUND' } };
    connectivity.value = 'online';
    const renderer = renderScreen();

    const [failure] = queryErrors(renderer);
    expect(failure?.props.variant).toBe('not-found');
    expect(failure?.props.onRetry).toBeUndefined();
    renderer.unmount();
  });

  it('shows the offline face when a loaded transcript fails to refetch offline', () => {
    query.data = infiniteData(repoSession('main'));
    query.isError = true;
    query.error = { message: 'Network request failed' };
    connectivity.value = 'offline';
    const renderer = renderScreen();

    const [failure] = queryErrors(renderer);
    expect(failure?.props.variant).toBe('offline');
    expect(failure?.props.onRetry).toBeTypeOf('function');
    renderer.unmount();
  });
});

describe('shared session transcript boundary', () => {
  it('marks the public transcript untrusted', () => {
    query.data = infiniteData(repoSession('main'));
    const renderer = renderScreen();

    const transcripts = renderer.root.findAll(node =>
      Object.is(node.type, 'SessionPreviewTranscript')
    );
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.props.untrusted).toBe(true);
    renderer.unmount();
  });

  it('treats an unavailable later page as unavailable instead of end-of-history', () => {
    query.data = infiniteData(sessionPage([{ info: { id: 'msg_1' }, parts: [] }]), {
      ...sessionPage([]),
      transcriptUnavailable: true,
    });
    const renderer = renderScreen();

    const [failure] = queryErrors(renderer);
    expect(failure?.props.variant).toBe('server');
    expect(failure?.props.onRetry).toBeTypeOf('function');
    expect(transcriptProps(renderer)).toBeUndefined();
    renderer.unmount();
  });

  it('classifies a terminal older-page failure as non-retryable', () => {
    query.data = infiniteData(sessionPage([{ info: { id: 'msg_1' }, parts: [] }]));
    query.hasNextPage = true;
    query.isFetchNextPageError = true;
    query.isError = true;
    query.error = { data: { code: 'NOT_FOUND' } };
    const renderer = renderScreen();

    const props = transcriptProps(renderer);
    expect(props?.hasOlderMessages).toBe(true);
    expect(props?.olderMessagesError).toEqual({ kind: 'invalid_data' });
    renderer.unmount();
  });

  it('surfaces messages omitted at the retention bound and stops paging', () => {
    const message = (id: string) => ({ info: { id }, parts: [] });
    const pages = Array.from({ length: 5 }, (_, index) => ({
      ...sessionPage([message(`msg_${index}`)]),
      hasMore: true,
      olderMessageCount: index === 4 ? 7 : 10,
    }));
    query.data = infiniteData(...pages);
    query.hasNextPage = false;
    const renderer = renderScreen();

    const props = transcriptProps(renderer);
    expect(props?.hasOlderMessages).toBe(false);
    expect(props?.olderMessagesOmittedItemCount).toBe(7);
    renderer.unmount();
  });

  it('deduplicates flattened pages and forwards the older-message controls', () => {
    const message = (id: string) => ({ info: { id }, parts: [] });
    query.data = infiniteData(
      sessionPage([message('msg_2'), message('msg_3')]),
      sessionPage([message('msg_0'), message('msg_1'), message('msg_2')])
    );
    query.hasNextPage = true;
    query.isFetchingNextPage = true;
    query.isFetchNextPageError = true;
    const renderer = renderScreen();

    const [transcript] = renderer.root.findAll(node =>
      Object.is(node.type, 'SessionPreviewTranscript')
    );
    const props = (
      transcript as unknown as
        | {
            props: {
              hasOlderMessages: boolean;
              isLoadingOlderMessages: boolean;
              olderMessagesError: unknown;
              messages: { info: { id: string } }[];
              onLoadOlderMessages: () => void;
            };
          }
        | undefined
    )?.props;
    expect(props?.hasOlderMessages).toBe(true);
    expect(props?.isLoadingOlderMessages).toBe(true);
    expect(props?.olderMessagesError).toEqual({ kind: 'retryable' });
    expect(props?.messages.map(item => item.info.id)).toEqual(['msg_0', 'msg_1', 'msg_2', 'msg_3']);
    props?.onLoadOlderMessages();
    expect(query.fetchNextPage).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });
});

describe('shared session subtitle', () => {
  it('shows the decoded branch, not the stored percent-encoded one', () => {
    query.data = infiniteData(repoSession('fix/%E8%AB%8B%E6%B1%82%E6%9B%B8'));
    const renderer = renderScreen();

    expect(headers.rendered).toHaveLength(1);
    expect(headers.rendered[0]?.subtitle).toContain('fix/請求書');
    expect(headers.rendered[0]?.subtitle).not.toContain('%E8%AB%8B');
    renderer.unmount();
  });

  it('isolates the sharer, the branch and the date so a right-to-left date cannot split', () => {
    query.data = infiniteData(repoSession('fix/%E8%AB%8B%E6%B1%82%E6%9B%B8'));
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
    query.data = infiniteData(repoSession(null));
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
    query.data = infiniteData(repoSession('main', priorYear));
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
    query.data = infiniteData(repoSession('main'));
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
