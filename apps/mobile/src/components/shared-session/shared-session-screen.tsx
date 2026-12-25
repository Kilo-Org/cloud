import { useInfiniteQuery } from '@tanstack/react-query';
import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';

import { SessionPreviewTranscript } from '@/components/agents/session-preview-transcript';
import { QueryError } from '@/components/query-error';
import { type HeaderEyebrow, ScreenHeader } from '@/components/screen-header';
import { eyebrowHeaderProps } from '@/components/ui/eyebrow-placeholder';
import { i18n } from '@/i18n';
import { SESSION_TRANSCRIPT_STALE_TIME_MS } from '@/lib/agent-session-cache';
import { isolateBidiText } from '@/lib/bidi';
import { formatDate } from '@/lib/format';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { dedupeBy } from '@/lib/query/dedupe-by-id';
import {
  hasRetentionBudget,
  INFINITE_QUERY_MAX_PAGES,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import {
  classifyReadFailureKind,
  readFailureKindIsRetryable,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { sessionBranchLabel } from '@/lib/session-branch-label';
import { useTRPC } from '@/lib/trpc';
import { readTrpcErrorField } from '@/lib/trpc-error';
import { parseTimestamp } from '@/lib/utils';

/**
 * Scroll identity for the shared transcript. The list only uses it to key its
 * own scroll state, and one shared session is on screen at a time, so a
 * constant keeps the read capability out of ids, test ids and scroll keys. A
 * different link mounts a new screen (`key` on the route's element).
 */
const SHARED_TRANSCRIPT_ID = 'shared-session';
const SHARED_TRANSCRIPT_PAGE_SIZE = 50;
const SHARED_TRANSCRIPT_MAX_PAGES = INFINITE_QUERY_MAX_PAGES;

function sharedCreatedDate(createdAt: string | null | undefined): Date | null {
  if (!createdAt) {
    return null;
  }
  const date = parseTimestamp(createdAt);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The day a shared session started, as the header subtitle prints it.
 *
 * A share can stay live for years, so a month and a day alone would date an
 * older session as this year's. The year joins the line whenever the session
 * did not start in the reader's current year. The comparison uses the years
 * the locale itself prints, not the Gregorian year: a Persian, Pashto or Thai
 * reader counts in another calendar, and the line must compare that reader's
 * own year. Every locale, non-Gregorian ones included, therefore keeps its
 * pattern from `formatDate`. A same-year session keeps the short form, where
 * the year carries nothing.
 */
function sharedStartDateLabel(date: Date): string {
  const currentYear = formatDate(new Date(), i18n.language, { year: 'numeric' });
  const sessionYear = formatDate(date, i18n.language, { year: 'numeric' });
  return formatDate(date, i18n.language, {
    month: 'short',
    day: 'numeric',
    ...(sessionYear === currentYear ? {} : { year: 'numeric' }),
  });
}

/**
 * Read-only view of a publicly shared session, opened from an `/s/<token>`
 * link.
 *
 * The token is the only thing the server needs: it resolves to the session's
 * identity and a frozen snapshot of its transcript. Three outcomes are
 * distinct on purpose:
 * - the link has no live share (expired, revoked, rotated out) — terminal, so
 *   the screen offers no retry that cannot succeed;
 * - the link is live but the read failed — the shared classifier names the
 *   cause, and the retry appears only when asking again can pass;
 * - the link is live and the snapshot has no messages — an empty transcript.
 */
export function SharedSessionScreen({ shareToken }: Readonly<{ shareToken: string }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const query = useInfiniteQuery(
    withInfiniteRetention(
      trpc.cliSessionsV2.getSharedSession.infiniteQueryOptions(
        { share_token: shareToken, limit: SHARED_TRANSCRIPT_PAGE_SIZE },
        {
          staleTime: SESSION_TRANSCRIPT_STALE_TIME_MS,
          // A dead link is decided by the server; one retry absorbs a transient
          // gateway failure without making a revoked link wait before it says so.
          retry: 1,
          // A newest-first list reaches its retention bound by refusing the
          // next page: `maxPages` alone would drop index 0, which is the newest
          // page.
          getNextPageParam: (lastPage, pages) =>
            hasRetentionBudget(pages.length, SHARED_TRANSCRIPT_MAX_PAGES)
              ? (lastPage.nextCursor ?? undefined)
              : undefined,
          // A paused first read leaves the skeleton on screen with no retry: the
          // read neither answers nor fails while the online manager holds the device
          // offline. It settles instead, and the reconnect refetch comes with it.
          ...SETTLE_WHILE_OFFLINE,
        }
      ),
      SHARED_TRANSCRIPT_MAX_PAGES
    )
  );
  // Reactive: a connectivity commit re-picks the failure's variant.
  const committedConnectivity = useCommittedConnectivityStatus();

  const pages = query.data?.pages;
  const firstPage = pages?.[0];
  const hasLoadedPage = firstPage !== undefined;
  const metadata = firstPage?.metadata;
  const lastPage = pages?.at(-1);
  const olderMessagesOmittedItemCount = stoppedAtRetentionBound(
    pages?.length ?? 0,
    lastPage?.hasMore ?? false,
    SHARED_TRANSCRIPT_MAX_PAGES
  )
    ? (lastPage?.nextCursor ?? 0)
    : 0;
  const messages = useMemo(
    () =>
      dedupeBy(
        pages ? pages.toReversed().flatMap(page => page.messages) : [],
        message => message.info.id
      ),
    [pages]
  );
  const ownerName = metadata?.ownerName ?? t('sharedSession.someone');
  const repoLabel = metadata?.gitUrl ? formatGitUrlProject(metadata.gitUrl) : null;
  const createdDate = sharedCreatedDate(metadata?.createdAt);
  const dateLabel = createdDate ? sharedStartDateLabel(createdDate) : null;
  // The share time is not part of the public read: the payload carries the
  // session's own `createdAt`, and the link's `shared_at` stays inside the
  // token the server resolves. So the line names the session start, and the
  // subtitle's date above gives it a day — this prints the time alone rather
  // than repeating that date under a "shared" label the payload cannot back.
  const startedAtLabel = createdDate
    ? t('sharedSession.startedAt', {
        time: formatDate(createdDate, i18n.language, { timeStyle: 'short' }),
      })
    : null;
  // Each kept segment is its own first-strong isolate, so the paragraph
  // direction cannot reorder one segment's text around a neighbour: without the
  // pair, a right-to-left screen splits the date between the day number, which
  // lands next to the sharer, and the month, which follows the branch.
  //
  // The owner is isolated inside the sharer sentence as well, because the
  // first-strong scan of that sentence skips a nested isolate: a catalog that
  // puts `{{owner}}` first (Urdu does) would otherwise take the sentence's
  // direction from a Latin name and paint the sentence from its wrong end.
  const subtitle = [
    t('sharedSession.sharedBy', { owner: isolateBidiText(ownerName) }),
    sessionBranchLabel(metadata?.gitBranch),
    dateLabel,
  ]
    .filter((value): value is string => value !== null && value !== '')
    .map(value => isolateBidiText(value))
    .join(' · ');

  const retry = () => {
    void query.refetch();
  };
  const loadOlderMessages = () => {
    void query.fetchNextPage();
  };

  // The eyebrow names the session: its repository, which the payload carries
  // only when the session had a git URL, and otherwise the time it started.
  // A read that is pending reserves the line with the placeholder bar; a read
  // that failed, and a payload with neither a repository nor a usable
  // timestamp, keep the same line blank — the title holds its place and
  // nothing pulses on a header whose label can no longer arrive.
  let eyebrow: HeaderEyebrow = { kind: 'held' };
  if (repoLabel !== null) {
    eyebrow = { kind: 'ready', text: repoLabel };
  } else if (startedAtLabel !== null) {
    eyebrow = { kind: 'ready', text: startedAtLabel };
  } else if (query.isPending) {
    eyebrow = { kind: 'loading' };
  }

  let body: ReactNode = null;
  if (query.isError && !hasLoadedPage) {
    // A dead link is terminal: NOT_FOUND is the expired/revoked/rotated-out
    // answer, so the screen offers no retry that cannot succeed.
    if (readTrpcErrorField(query.error, 'code') === 'NOT_FOUND') {
      body = (
        <QueryError
          variant="not-found"
          title={t('sharedSession.unavailableTitle')}
          message={t('sharedSession.unavailableDescription')}
          isRetrying={query.isFetching}
        />
      );
    } else {
      // The read settles offline (`SETTLE_WHILE_OFFLINE`), so a failure the
      // server never answered names the connection, and only a failure that can
      // pass on a second attempt offers the retry.
      const kind = classifyReadFailureKind({
        errors: [query.error],
        isPaused: query.fetchStatus === 'paused',
        connectivity: committedConnectivity,
      });
      body = (
        <QueryError
          variant={readFailureKindVariant(kind)}
          onRetry={readFailureKindIsRetryable(kind) ? retry : undefined}
          isRetrying={query.isFetching}
        />
      );
    }
  } else if (firstPage?.transcriptUnavailable) {
    // The link is live but its snapshot could not be read: not a dead link, so
    // this state keeps the retry the dead-link state omits.
    body = (
      <QueryError
        variant="server"
        title={t('sharedSession.transcriptUnavailableTitle')}
        message={t('sharedSession.transcriptUnavailableDescription')}
        onRetry={retry}
        isRetrying={query.isFetching}
      />
    );
  } else {
    body = (
      <SessionPreviewTranscript
        sessionId={SHARED_TRANSCRIPT_ID}
        messages={messages}
        untrusted
        isLoading={query.isPending}
        isError={false}
        error={undefined}
        onRetry={retry}
        // The transcript is this screen's whole body, so an empty one centres
        // in the band the header leaves instead of hugging the header.
        emptyPlacement="center"
        hasOlderMessages={query.hasNextPage}
        isLoadingOlderMessages={query.isFetchingNextPage}
        olderMessagesError={query.isFetchNextPageError ? { kind: 'retryable' } : null}
        olderMessagesOmittedItemCount={olderMessagesOmittedItemCount}
        onLoadOlderMessages={loadOlderMessages}
      />
    );
  }

  return (
    <View className="flex-1 bg-background" testID="shared-session-screen">
      <ScreenHeader
        title={metadata?.title ?? t('sharedSession.title')}
        {...eyebrowHeaderProps(eyebrow)}
        subtitle={query.data ? subtitle : undefined}
        reserveSubtitle
        titleNumberOfLines={2}
      />
      {body}
    </View>
  );
}
