/* eslint-disable max-lines -- the loading, status-group and empty-state suites share one fixture and mock harness in this file. */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrReviewChecksSection } from './pr-review-checks-section';

import { ProviderPrWebUrlProvider } from '@/lib/pr-review/provider-pr-ref';

type Run = {
  name: string;
  status: string;
  conclusion: string | null;
  appName: string | null;
  detailsUrl: string | null;
};

type ChecksData = {
  checkRuns: Run[];
  rollup: { total: number; success: number; failure: number; pending: number; skipped: number };
  truncated: boolean | undefined;
};

const query = vi.hoisted(() => ({
  data: undefined as ChecksData | undefined,
  isError: false,
  isFetching: false,
  isLoading: false,
  error: undefined as unknown,
  refetch: vi.fn(),
}));

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View' }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: (ms: number) => ({ __fadeIn: ms }) },
  FadeOut: { duration: (ms: number) => ({ __fadeOut: ms }) },
  LinearTransition: { duration: (ms: number) => ({ __linearTransition: ms }) },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Mirror the real argument flow: a count-bearing key resolves to its
    // displayCount, so a test can tell the header total from a status label.
    // `count` rides along and is spelled out, so the test proves the call
    // hands i18next the number it needs to pick a plural form.
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'displayCount' in options
        ? `${key}=${String(options.displayCount)}${'count' in options ? `/${String(options.count)}` : ''}`
        : key,
  }),
}));
// The section is tested for which rows it renders and with what counts; the
// row component owns the collapsed/expanded interaction (its own suite).
vi.mock('@/components/pr-review/pr-review-checks-status-row', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    PrReviewChecksStatusRow: 'PrReviewChecksStatusRow',
    STATUS_COLOR: actual.STATUS_COLOR,
    STATUS_ICON: actual.STATUS_ICON,
  };
});
vi.mock('@/components/pr-review/pr-review-reconnect-notice', () => ({
  PrReviewReconnectNotice: 'PrReviewReconnectNotice',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/icons', () => ({
  CheckCircle2: 'CheckCircle2',
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  ExternalLink: 'ExternalLink',
  Loader2: 'Loader2',
  MinusCircle: 'MinusCircle',
  XCircle: 'XCircle',
}));
vi.mock('@/components/ui/spinning-icon', () => ({ SpinningIcon: 'SpinningIcon' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/i18n', () => ({ i18n: { language: 'en', t: (key: string) => key } }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/format', () => ({
  formatList: (parts: string[]) => parts.join(', '),
  formatNumber: String,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    destructive: 'red',
    foreground: 'black',
    good: 'green',
    mutedForeground: 'gray',
    warn: 'yellow',
  }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({ githubPrReview: { listChecks: { queryOptions: () => ({}) } } }),
}));
vi.mock('@/lib/utils', () => ({ cn: (...values: string[]) => values.filter(Boolean).join(' ') }));

function run(name: string, status: string, conclusion: string | null): Run {
  return { name, status, conclusion, appName: null, detailsUrl: null };
}

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

/** The URL the review screen publishes for this PR (the GitHub arm's host). */
const PR_WEB_URL = 'https://github.com/kilo/cloud/pull/7';

function mount(serverWebUrl: string | null = PR_WEB_URL) {
  act(() => {
    mounted = TestRenderer.create(
      <ProviderPrWebUrlProvider value={serverWebUrl}>
        {createElement(PrReviewChecksSection, {
          owner: 'kilo',
          repo: 'cloud',
          number: 7,
          checks: query,
        })}
      </ProviderPrWebUrlProvider>
    );
  });
  const renderer = mounted;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function statusRows(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => String(node.type) === 'PrReviewChecksStatusRow');
}

function textNodes(renderer: TestRenderer.ReactTestRenderer, children: string) {
  return renderer.root.findAll(
    node => String(node.type) === 'Text' && node.props.children === children
  );
}

function setRuns(runs: Run[], truncated?: boolean) {
  query.data = {
    checkRuns: runs,
    rollup: { total: runs.length, success: 0, failure: 0, pending: 0, skipped: 0 },
    truncated,
  };
}

beforeEach(() => {
  query.isError = false;
  query.isFetching = false;
  query.isLoading = false;
  query.error = undefined;
  query.refetch.mockClear();
  setRuns([]);
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

describe('PrReviewChecksSection status groups', () => {
  it('renders one row per present status, in summary order, each counting its own runs', () => {
    // `queued` and `in_progress` are both pending; the `error` conclusion is
    // failure, exactly as the server rollup counts it.
    setRuns([
      run('active', 'in_progress', null),
      run('queued', 'queued', null),
      run('passed', 'completed', 'success'),
      run('failed', 'completed', 'failure'),
      run('errored', 'completed', 'error'),
      run('skipped', 'completed', 'skipped'),
    ]);
    const renderer = mount();

    const rows = statusRows(renderer);
    expect(rows.map(row => [row.props.status, row.props.count])).toEqual([
      ['success', 1],
      ['failure', 2],
      ['pending', 2],
      ['skipped', 1],
    ]);
    // Each row's expanded detail is exactly the checks it counts.
    expect(rows.map(row => (row.props.children as unknown[]).length)).toEqual([1, 2, 2, 1]);
    // The groups sit in the shared group surface, which owns the hairlines.
    expect(renderer.root.findAll(node => String(node.type) === 'RowGroup')).toHaveLength(1);
  });

  it('buckets every run where the server rollup counts it, so no row contradicts the rollup', () => {
    // The reference is `rollupState` (apps/web/src/lib/github-pr-review/
    // mappers.ts): `cancelled` and `stale` are failures, `skipped` and
    // `neutral` are skipped, and a completed run with a null or unmapped
    // conclusion is pending — never skipped.
    setRuns([
      run('passed', 'completed', 'success'),
      run('failed', 'completed', 'failure'),
      run('errored', 'completed', 'error'),
      run('timed-out', 'completed', 'timed_out'),
      run('action-required', 'completed', 'action_required'),
      run('cancelled', 'completed', 'cancelled'),
      run('stale', 'completed', 'stale'),
      run('skipped', 'completed', 'skipped'),
      run('neutral', 'completed', 'neutral'),
      run('unmapped', 'completed', 'something-else'),
      run('no-conclusion', 'completed', null),
      run('running', 'in_progress', null),
      run('queued', 'queued', null),
    ]);
    const renderer = mount();

    const rows = statusRows(renderer);
    expect(rows.map(row => [row.props.status, row.props.count])).toEqual([
      ['success', 1],
      ['failure', 6],
      ['pending', 4],
      ['skipped', 2],
    ]);
    // Every run is in exactly one row: the counts sum to the card total.
    const counted = rows.reduce((sum, row) => sum + Number(row.props.count), 0);
    expect(counted).toBe(13);
  });

  it('renders exactly one row when only one status is present', () => {
    setRuns([run('passed', 'completed', 'success')]);
    const renderer = mount();

    const rows = statusRows(renderer);
    expect(rows.map(row => [row.props.status, row.props.count])).toEqual([['success', 1]]);
  });

  it('renders no row for a status the head commit has no checks for', () => {
    setRuns([run('active', 'in_progress', null), run('queued', 'queued', null)]);
    const renderer = mount();

    expect(statusRows(renderer).map(row => row.props.status)).toEqual(['pending']);
  });

  it('renders the card total through the checksCount key', () => {
    setRuns([
      run('passed', 'completed', 'success'),
      run('failed', 'completed', 'failure'),
      run('skipped', 'completed', 'skipped'),
    ]);
    const renderer = mount();

    // count picks the plural form; displayCount is the formatted total.
    expect(textNodes(renderer, 'prReview.checks.checksCount=3/3')).toHaveLength(1);
  });

  it('leaves the total out when one status row already states it', () => {
    // Design review at the PR review overview fixture: the card printed "1
    // check" directly above "1 passed", so the same number appeared twice.
    setRuns([run('passed', 'completed', 'success')]);
    const renderer = mount();

    expect(textNodes(renderer, 'prReview.checks.checksCount=1/1')).toHaveLength(0);
    // The one status row still carries the count the strip used to repeat.
    expect(statusRows(renderer).map(row => [row.props.status, row.props.count])).toEqual([
      ['success', 1],
    ]);
  });

  it('keeps the total when the listing was cut and one row would claim to be complete', () => {
    setRuns([run('passed', 'completed', 'success')], true);
    const renderer = mount();

    expect(textNodes(renderer, 'prReview.checks.checksCount=1+/1')).toHaveLength(1);
  });

  it('marks the header total as a lower bound when the server cut the listing', () => {
    // The server read the listing up to its page ceiling and said so, so the
    // rows are the entries it read rather than every entry the ref has; the
    // header count must not read as a total.
    setRuns([run('passed', 'completed', 'success'), run('failed', 'completed', 'failure')], true);
    const renderer = mount();

    expect(textNodes(renderer, 'prReview.checks.checksCount=2+/2')).toHaveLength(1);
  });

  it('leaves the header total unmarked when the listing was read in full', () => {
    setRuns([run('passed', 'completed', 'success'), run('failed', 'completed', 'failure')]);
    const renderer = mount();

    expect(textNodes(renderer, 'prReview.checks.checksCount=2/2')).toHaveLength(1);
  });
});

describe('PrReviewChecksSection loading state', () => {
  function progressCards(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root.findAll(
      node => String(node.type) === 'Card' && node.props.accessibilityRole === 'progressbar'
    );
  }

  it('shows a progress loading card instead of the empty state while checks load', () => {
    query.data = undefined;
    query.isLoading = true;
    query.isFetching = true;
    const renderer = mount();

    const [progress] = progressCards(renderer);
    if (!progress) {
      throw new Error('the loading card did not render');
    }
    expect(progress.props.accessibilityLabel).toBe('common.loading');
    expect(progress.props.accessibilityState).toEqual({ busy: true });
    // The placeholder reserves the no-checks card's text line and button frames.
    expect(
      renderer.root
        .findAll(node => String(node.type) === 'Skeleton')
        .map(node => node.props.className)
    ).toEqual(['h-5 w-24', 'min-h-[44px] w-full']);
    expect(textNodes(renderer, 'prReview.checks.noChecksReported')).toHaveLength(0);
  });

  it('shows the loading card for a pending read that is parked offline, not fetching', () => {
    // TanStack Query parks a fetch with no cached answer while offline:
    // `isPending` is true and `isFetching`/`isLoading` are false. The card has
    // no answer yet, so it must not fall through to "No checks reported".
    query.data = undefined;
    query.isError = false;
    query.isFetching = false;
    query.isLoading = false;
    const renderer = mount();

    expect(progressCards(renderer)).toHaveLength(1);
    expect(textNodes(renderer, 'prReview.checks.noChecksReported')).toHaveLength(0);
  });

  it('replaces the loading card with the settled card once the read answers', () => {
    query.data = undefined;
    query.isLoading = true;
    query.isFetching = true;
    const renderer = mount();
    expect(progressCards(renderer)).toHaveLength(1);

    setRuns([]);
    query.isLoading = false;
    query.isFetching = false;
    act(() => {
      renderer.update(
        <ProviderPrWebUrlProvider value={PR_WEB_URL}>
          {createElement(PrReviewChecksSection, {
            owner: 'kilo',
            repo: 'cloud',
            number: 7,
            checks: query,
          })}
        </ProviderPrWebUrlProvider>
      );
    });

    expect(progressCards(renderer)).toHaveLength(0);
    expect(textNodes(renderer, 'prReview.checks.noChecksReported')).toHaveLength(1);
  });
});

describe('PrReviewChecksSection empty state', () => {
  it('reports no checks and offers the view-on-provider button, with no rows', () => {
    setRuns([]);
    const renderer = mount();

    expect(textNodes(renderer, 'prReview.checks.noChecksReported')).toHaveLength(1);
    expect(statusRows(renderer)).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(1);
  });

  it('offers no link until the screen publishes the loaded PR URL', () => {
    setRuns([]);
    const renderer = mount(null);

    expect(textNodes(renderer, 'prReview.checks.noChecksReported')).toHaveLength(1);
    expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
  });
});

describe('PrReviewChecksSection error arms', () => {
  function mountError(code: string) {
    query.isError = true;
    query.error = { data: { code } };
    return mount();
  }

  it('shows the terminal not-found message with no button', () => {
    const renderer = mountError('NOT_FOUND');

    expect(textNodes(renderer, 'prReview.checks.notAvailable')).toHaveLength(1);
    expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
  });

  it('shows the terminal permission message with no button', () => {
    const renderer = mountError('FORBIDDEN');

    expect(textNodes(renderer, 'prReview.checks.noAccess')).toHaveLength(1);
    expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
  });

  it.each(['PRECONDITION_FAILED', 'UNAUTHORIZED'])(
    'shows the reconnect notice for %s with no button',
    code => {
      const renderer = mountError(code);

      expect(
        renderer.root.findAll(node => String(node.type) === 'PrReviewReconnectNotice')
      ).toHaveLength(1);
      expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
    }
  );

  it('shows the retryable message and retries the query on press', () => {
    const renderer = mountError('INTERNAL_SERVER_ERROR');

    expect(textNodes(renderer, 'prReview.checks.couldNotLoad')).toHaveLength(1);
    const buttons = renderer.root.findAll(node => String(node.type) === 'Button');
    expect(buttons).toHaveLength(1);
    const retry = buttons[0];
    if (!retry) {
      throw new Error('the retry button did not render');
    }
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(query.refetch).toHaveBeenCalledTimes(1);
  });
});
