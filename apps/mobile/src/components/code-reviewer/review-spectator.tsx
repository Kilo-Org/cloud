/* eslint-disable max-lines -- the spectator keeps the attempt selector and keyed transcript body together so switching attempts tears down the stream and resets live state. */
import { type ListRenderItem } from '@shopify/flash-list';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getCodeReviewTranscriptPollInterval } from '@kilocode/app-shared/code-review';

import { SessionMessageList } from '@/components/agents/session-message-list';
import { SessionSkeletonMessages } from '@/components/agents/session-detail-skeleton';
import { ReviewAttemptPicker } from '@/components/code-reviewer/review-attempt-picker';
import {
  formatReviewAttemptStatusLabel,
  mergeSessionMessages,
  mergeSpectatorRows,
  orderReviewAttempts,
  readSessionMessagesCursor,
  readSessionMessagesStreamInfo,
  resolveEffectiveReviewAttemptId,
  resolveReviewSpectatorMode,
  retainPolledSpectatorRows,
  type ReviewAttemptSummary,
  reviewSpectatorStreamInfoInterval,
} from '@/components/code-reviewer/review-spectator-behavior';
import { useReviewSpectatorLiveStream } from '@/components/code-reviewer/review-spectator-live';
import { CompactRetry } from '@/components/code-reviewer/review-spectator-retry';
import {
  formatSpectatorTime,
  type GetSessionMessagesResult,
  type SpectatorRow,
  spectatorRowsFromEntries,
} from '@/components/code-reviewer/review-spectator-rows';
import { useRefetchSessionMessagesOnTerminal } from '@/components/code-reviewer/review-spectator-terminal-refetch';
import { CenteredState } from '@/components/centered-state';
import { QueryError } from '@/components/query-error';
import { Text } from '@/components/ui/text';
import { SCREEN_GUTTER_CLASS } from '@/lib/layout';
import { useTRPC } from '@/lib/trpc';

const renderSpectatorRow: ListRenderItem<SpectatorRow> = ({ item }) => (
  <View className="gap-1 px-4 py-1">
    <Text variant="muted" className="text-xs">
      {formatSpectatorTime(item.timestamp)}
    </Text>
    <Text className="text-xs">{item.message}</Text>
    {item.content ? (
      <Text variant="muted" className="text-xs">
        {item.content}
      </Text>
    ) : null}
  </View>
);

function SpectatorCopy({ message }: Readonly<{ message: string }>) {
  return (
    <CenteredState contentContainerClassName={SCREEN_GUTTER_CLASS}>
      <Text variant="muted" className="text-center text-xs">
        {message}
      </Text>
    </CenteredState>
  );
}

// oxlint-disable-next-line no-empty-function -- SessionMessageList requires an older-messages handler; the spectator never paginates
function onLoadOlderMessagesNoop(): void {}

type ReviewSpectatorProps = Readonly<{
  reviewId: string;
  status: string;
  prTitle: string;
  statusLabel: string;
  attempts?: readonly ReviewAttemptSummary[];
}>;

export function ReviewSpectator({
  reviewId,
  status,
  prTitle,
  statusLabel,
  attempts = [],
}: ReviewSpectatorProps) {
  const { t } = useTranslation();
  const orderedAttempts = useMemo(() => orderReviewAttempts(attempts), [attempts]);
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | undefined>(undefined);
  const effectiveAttemptId = resolveEffectiveReviewAttemptId(orderedAttempts, selectedAttemptId);
  const selectedAttempt = orderedAttempts.find(attempt => attempt.id === effectiveAttemptId);
  const effectiveStatus = selectedAttempt?.status ?? status;
  const effectiveStatusLabel = selectedAttempt
    ? formatReviewAttemptStatusLabel(effectiveStatus, t)
    : statusLabel;

  return (
    <View className="flex-1 gap-2">
      <View className="flex-row items-center gap-2 px-4 pt-2">
        <Text className="flex-1 text-base font-medium" numberOfLines={1}>
          {prTitle}
        </Text>
        <Text variant="muted" className="text-xs">
          {effectiveStatusLabel}
        </Text>
      </View>
      {orderedAttempts.length > 1 ? (
        <View className="px-4">
          <ReviewAttemptPicker
            attempts={orderedAttempts}
            selectedAttemptId={effectiveAttemptId}
            onSelect={setSelectedAttemptId}
          />
        </View>
      ) : null}
      <ReviewSpectatorBody
        key={`${reviewId}:${effectiveAttemptId ?? ''}`}
        reviewId={reviewId}
        status={effectiveStatus}
        attemptId={effectiveAttemptId}
      />
    </View>
  );
}

function ReviewSpectatorBody({
  reviewId,
  status,
  attemptId,
}: Readonly<{ reviewId: string; status: string; attemptId: string | undefined }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();

  const streamInfo = useQuery({
    ...trpc.codeReviews.getReviewStreamInfo.queryOptions({
      reviewId,
      ...(attemptId === undefined ? {} : { attemptId }),
    }),
    refetchInterval: query => reviewSpectatorStreamInfoInterval(query.state.data),
  });

  const [liveRows, setLiveRows] = useState<SpectatorRow[]>([]);
  const [liveError, setLiveError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const baseInfo = streamInfo.data?.success ? streamInfo.data : null;
  const includeStreamInfo = Boolean(baseInfo?.organizationId);
  const baseMode = resolveReviewSpectatorMode(baseInfo, status, liveRows.length);

  const sessionMessagesQueryOptions = trpc.codeReviews.getSessionMessages.queryOptions({
    reviewId,
    ...(attemptId === undefined ? {} : { attemptId }),
    ...(includeStreamInfo ? { includeStreamInfo: true } : {}),
  });
  const sessionMessages = useQuery({
    ...sessionMessagesQueryOptions,
    enabled: Boolean(baseInfo) && baseMode.shouldLoadHistory,
    refetchInterval: query => {
      const transcriptInfo = readSessionMessagesStreamInfo(
        query.state.data as GetSessionMessagesResult | undefined
      );
      const queryMode = resolveReviewSpectatorMode(
        transcriptInfo ?? baseInfo,
        status,
        liveRows.length
      );
      return queryMode.shouldPollMessages ? getCodeReviewTranscriptPollInterval(0) : false;
    },
    queryFn: async context => {
      const cached = queryClient.getQueryData<GetSessionMessagesResult>(
        sessionMessagesQueryOptions.queryKey
      );
      const cursor = readSessionMessagesCursor(cached);
      const requestOptions =
        cursor === undefined
          ? sessionMessagesQueryOptions
          : trpc.codeReviews.getSessionMessages.queryOptions({
              reviewId,
              ...(attemptId === undefined ? {} : { attemptId }),
              cursor,
              ...(includeStreamInfo ? { includeStreamInfo: true } : {}),
            });
      const queryFn = requestOptions.queryFn;
      if (queryFn === undefined) {
        throw new Error('getSessionMessages query options are missing a query function');
      }
      const requestContext: Parameters<typeof queryFn>[0] = {
        ...context,
        queryKey: requestOptions.queryKey,
      };
      const response = await queryFn(requestContext);
      return mergeSessionMessages(cached, response);
    },
  });

  const info = readSessionMessagesStreamInfo(sessionMessages.data) ?? baseInfo;
  const { isTerminal, shouldPollMessages, shouldLoadHistory, liveCloudId } =
    resolveReviewSpectatorMode(info, status, liveRows.length);
  const isLiveCloud = liveCloudId !== null;

  useRefetchSessionMessagesOnTerminal(isTerminal, shouldLoadHistory, sessionMessages.refetch);
  useReviewSpectatorLiveStream({
    liveCloudId,
    organizationId: info?.organizationId,
    retryNonce,
    t,
    setLiveRows,
    setLiveError,
  });

  const transcriptRowsCacheRef = useRef<{
    reviewId: string;
    data: Extract<GetSessionMessagesResult, { success: true }>;
    rows: SpectatorRow[];
  } | null>(null);
  const historicalRows = useMemo(() => {
    const data = sessionMessages.data;
    if (!data?.success) {
      transcriptRowsCacheRef.current = null;
      return [];
    }
    const cached = transcriptRowsCacheRef.current;
    if (cached?.reviewId === reviewId && cached.data === data) {
      return cached.rows;
    }
    const rows =
      cached?.reviewId === reviewId
        ? mergeSpectatorRows(cached.rows, cached.data, data)
        : spectatorRowsFromEntries(data.entries);
    transcriptRowsCacheRef.current = { reviewId, data, rows };
    return rows;
  }, [reviewId, sessionMessages.data]);
  const retainedHistoryRef = useRef<{ reviewId: string; rows: readonly SpectatorRow[] }>({
    reviewId,
    rows: [],
  });
  if (retainedHistoryRef.current.reviewId !== reviewId) {
    retainedHistoryRef.current = { reviewId, rows: [] };
  }
  const displayHistory = retainPolledSpectatorRows(
    historicalRows,
    retainedHistoryRef.current.rows,
    shouldPollMessages
  );
  if (historicalRows.length > 0) {
    retainedHistoryRef.current = { reviewId, rows: historicalRows };
  }

  const transcriptRows =
    shouldLoadHistory || (info === null && liveRows.length === 0) ? displayHistory : liveRows;

  function renderRowsWithRetry(onRetry: () => void) {
    return (
      <View className="flex-1 pb-4">
        {renderRowsSlot()}
        <CompactRetry onPress={onRetry} />
      </View>
    );
  }

  function renderRowsSlot() {
    const isLive = isLiveCloud && !liveError;
    return (
      <View className="flex-1">
        {isLive ? (
          <View className="px-4 pt-2">
            <Text variant="muted" className="text-xs">
              {t('codeReviewer.reviewDetail.transcriptLive')}
            </Text>
          </View>
        ) : null}
        {liveError && isLiveCloud ? (
          <CompactRetry
            onPress={() => {
              setLiveError(false);
              setRetryNonce(count => count + 1);
            }}
          />
        ) : null}
        <SessionMessageList<SpectatorRow>
          sessionId={reviewId}
          items={transcriptRows}
          keyExtractor={row => row.key ?? row.timestamp}
          getMessageId={row => row.key ?? null}
          hasOlderMessages={false}
          isLoadingOlderMessages={false}
          olderMessagesError={null}
          olderMessagesOmittedItemCount={0}
          onLoadOlderMessages={onLoadOlderMessagesNoop}
          renderItem={renderSpectatorRow}
          contentBottomInset={Math.max(insets.bottom, 16)}
        />
      </View>
    );
  }

  function renderTranscriptSlot() {
    if (streamInfo.isLoading) {
      return <SessionSkeletonMessages />;
    }
    if (streamInfo.isError || (streamInfo.data && !streamInfo.data.success)) {
      if (transcriptRows.length > 0) {
        return renderRowsWithRetry(() => {
          void streamInfo.refetch();
        });
      }
      return (
        <QueryError
          variant="server"
          title={t('codeReviewer.reviewDetail.transcriptRetry')}
          onRetry={() => {
            void streamInfo.refetch();
          }}
        />
      );
    }

    if (shouldLoadHistory) {
      if (sessionMessages.isLoading) {
        return <SessionSkeletonMessages />;
      }
      if (sessionMessages.isError || !sessionMessages.data?.success) {
        if (historicalRows.length > 0) {
          return renderRowsWithRetry(() => {
            void sessionMessages.refetch();
          });
        }
        return (
          <QueryError
            variant="server"
            title={t('codeReviewer.reviewDetail.transcriptRetry')}
            onRetry={() => {
              void sessionMessages.refetch();
            }}
          />
        );
      }
      if (transcriptRows.length > 0) {
        return renderRowsSlot();
      }
      return (
        <SpectatorCopy
          message={
            isTerminal
              ? t('codeReviewer.reviewDetail.transcriptEmpty')
              : t('codeReviewer.reviewDetail.transcriptWaiting')
          }
        />
      );
    }

    // Not terminal v2: either a live stream or still waiting for a session.
    if (transcriptRows.length > 0) {
      return renderRowsSlot();
    }
    if (liveError) {
      return (
        <QueryError
          variant="server"
          title={t('codeReviewer.reviewDetail.transcriptRetry')}
          onRetry={() => {
            setLiveError(false);
            setRetryNonce(count => count + 1);
          }}
        />
      );
    }
    return <SpectatorCopy message={t('codeReviewer.reviewDetail.transcriptWaiting')} />;
  }

  return <View className="flex-1">{renderTranscriptSlot()}</View>;
}
