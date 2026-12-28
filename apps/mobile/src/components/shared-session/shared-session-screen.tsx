import { useInfiniteQuery } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';
import { type OlderMessagesError, type StoredMessage } from '@kilocode/cloud-agent-sdk';

import { SessionPreviewTranscript } from '@/components/agents/session-preview-transcript';
import { QueryError } from '@/components/query-error';
import { type HeaderEyebrow, ScreenHeader } from '@/components/screen-header';
import { eyebrowHeaderProps } from '@/components/ui/eyebrow-placeholder';
import { i18n } from '@/i18n';
import { SESSION_TRANSCRIPT_STALE_TIME_MS } from '@/lib/agent-session-cache';
import { isolateBidiText } from '@/lib/bidi';
import { formatDate } from '@/lib/format';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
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
import { isRetryableTrpcError, readTrpcErrorField } from '@/lib/trpc-error';
import { parseTimestamp } from '@/lib/utils';

/**
 * Scroll identity for the shared transcript. The list only uses it to key its
 * own scroll state, and one shared session is on screen at a time, so a
 * constant keeps the read capability out of ids, test ids and scroll keys. A
 * different link mounts a new screen (`key` on the route's element).
 */
const SHARED_TRANSCRIPT_ID = 'shared-session';

/** Messages per shared-transcript page. */
const SHARED_TRANSCRIPT_PAGE_SIZE = 50;

/** How long an unobserved shared transcript stays in the query cache. */
const SHARED_TRANSCRIPT_GC_TIME_MS = 5 * 60_000;

type SharedTranscriptPage = {
  messages: readonly StoredMessage[];
  transcriptUnavailable?: boolean;
  hasMore?: boolean;
  nextCursor?: string | null;
  olderMessageCount?: number;
};

/**
 * Flatten pages into one oldest-first transcript, dropping duplicate message
 * ids. Pages arrive newest-first (page one holds the newest messages, and each
 * page is chronological), so walking them backwards restores display order.
 */
function dedupeSharedTranscriptPages(
  pages: readonly SharedTranscriptPage[] | undefined
): StoredMessage[] {
  if (!pages || pages.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const messages: StoredMessage[] = [];
  for (let index = pages.length - 1; index >= 0; index -= 1) {
    for (const message of pages[index]?.messages ?? []) {
      if (!seen.has(message.info.id)) {
        seen.add(message.info.id);
        messages.push(message);
      }
    }
  }
  return messages;
}

/**
 * A failed older-page read: only retryable causes invite another attempt. A
 * terminal code (a revoked share, a forbidden token) is shown as unavailable
 * without a Retry CTA, and the list will not auto-refire it.
 */
function sharedOlderMessagesError(
  isOlderPageError: boolean,
  error: unknown
): OlderMessagesError | null {
  if (!isOlderPageError) {
    return null;
  }
  return isRetryableTrpcError(error) ? { kind: 'retryable' } : { kind: 'invalid_data' };
}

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
          gcTime: SHARED_TRANSCRIPT_GC_TIME_MS,
          getNextPageParam: (lastPage, pages) =>
            hasRetentionBudget(pages.length, INFINITE_QUERY_MAX_PAGES)
              ? (lastPage.nextCursor ?? undefined)
              : undefined,
          // A dead link is decided by the server; one retry absorbs a transient
          // gateway failure without making a revoked link wait before it says so.
          retry: 1,
          // A paused first read leaves the skeleton on screen with no retry: the
          // read neither answers nor fails while the online manager holds the
          // device offline. It settles instead, and the reconnect refetch comes
          // with it.
          ...SETTLE_WHILE_OFFLINE,
        }
      ),
      INFINITE_QUERY_MAX_PAGES
    )
  );
  // Reactive: a connectivity commit re-picks the failure's variant.
  const committedConnectivity = useCommittedConnectivityStatus();

  const pages = query.data?.pages;
  const firstPage = pages?.[0];
  const metadata = firstPage?.metadata;
  // A later page can report the transcript unavailable when the snapshot read
  // fails after page one loaded; treat any unavailable page as the unavailable
  // state instead of appending an empty terminal page.
  const transcriptUnavailable = pages?.some(page => page.transcriptUnavailable) ?? false;
  const lastPage = pages?.at(-1);
  const retentionLimited = stoppedAtRetentionBound(
    pages?.length ?? 0,
    lastPage?.hasMore === true || lastPage?.nextCursor != null,
    INFINITE_QUERY_MAX_PAGES
  );
  const olderMessageCount = lastPage?.olderMessageCount;
  const olderMessagesOmittedItemCount = retentionLimited ? Math.max(1, olderMessageCount ?? 0) : 0;
  const isOlderPageError = query.isFetchNextPageError;
  const olderMessagesError = sharedOlderMessagesError(isOlderPageError, query.error);
  const hasFatalReadError = query.isError && !isOlderPageError;
  const messages = dedupeSharedTranscriptPages(pages);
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
  if (hasFatalReadError) {
    // A dead link is terminal: NOT_FOUND is the expired/revoked/rotated-out
    // answer, so the screen offers no retry that cannot succeed. A later-page
    // failure keeps the transcript below instead of replacing it.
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
  } else if (transcriptUnavailable) {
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
        hasOlderMessages={query.hasNextPage && !retentionLimited}
        isLoadingOlderMessages={query.isFetchingNextPage}
        olderMessagesError={olderMessagesError}
        olderMessagesOmittedItemCount={olderMessagesOmittedItemCount}
        onLoadOlderMessages={() => {
          void query.fetchNextPage();
        }}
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
