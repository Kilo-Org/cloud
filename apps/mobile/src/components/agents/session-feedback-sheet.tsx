/* eslint-disable max-lines -- the sheet, its pure payload helpers, and its four history states live together. */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ResolvedSession, type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { containedKiloSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, type TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState, StateAction } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { AlertCircle, Check, MessageSquare, RefreshCw } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useTRPC } from '@/lib/trpc';
import { readTrpcErrorField } from '@/lib/trpc-error';
import { cn, parseTimestamp, timeAgo } from '@/lib/utils';

import { isTextPart } from './part-types';
import { SessionPageSheet } from './session-page-sheet';

/** How many prior submissions the sheet shows. */
const FEEDBACK_HISTORY_LIMIT = 5;
const FEEDBACK_HISTORY_SKELETON_ROWS = 3;

const CLOUD_AGENT_SESSION_ID_PATTERN =
  /^(agent|workspace)_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const LEGACY_KILO_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type FeedbackHistoryItem = Readonly<{
  id: string;
  feedback_text: string;
  created_at: string | null;
}>;

type FeedbackHistoryState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'empty' }>
  | Readonly<{ status: 'error'; onRetry: () => void }>
  | Readonly<{ status: 'happy'; items: readonly FeedbackHistoryItem[] }>;

type SessionFeedbackSheetBodyProps = {
  resetToken: number;
  isPending: boolean;
  errorMessage: string | null;
  showSuccess: boolean;
  history: FeedbackHistoryState;
  onSubmit: (feedbackText: string) => void;
};

type SessionFeedbackSheetProps = {
  visible: boolean;
  onClose: () => void;
  sessionId: string;
  cloudAgentSessionId: string | null;
  organizationId: string | undefined;
  activeSessionType: ResolvedSession['type'] | null;
  model: string | undefined;
  repository: string | undefined;
  isStreaming: boolean;
  messages: StoredMessage[];
};

type FeedbackQueryKey = readonly [string[], { input?: unknown; type?: 'query' | 'infinite' }?];

function feedbackHistoryQueryKey(
  baseKey: FeedbackQueryKey,
  scope: { userId: string; organizationId?: string | null }
): [string[], { input?: unknown; type?: 'query' | 'infinite'; feedbackScope: object }] {
  const [path, queryOptions] = baseKey;
  return [
    path,
    {
      ...queryOptions,
      feedbackScope: { userId: scope.userId, organizationId: scope.organizationId ?? null },
    },
  ];
}

function validCloudAgentSessionId(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined || !CLOUD_AGENT_SESSION_ID_PATTERN.test(value)) {
    return undefined;
  }
  return value;
}

function validKiloSessionId(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }
  return containedKiloSessionIdSchema.safeParse(value).success ||
    LEGACY_KILO_SESSION_ID_PATTERN.test(value)
    ? value
    : undefined;
}

function validOrganizationId(value: string | undefined): string | undefined {
  if (value === undefined || !LEGACY_KILO_SESSION_ID_PATTERN.test(value)) {
    return undefined;
  }
  return value;
}

function formatFeedbackTimestamp(value: string | null): string | null {
  if (value === null || value === '') {
    return null;
  }
  const date = parseTimestamp(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return timeAgo(date);
}

export function feedbackModelForSession(
  sessionType: ResolvedSession['type'] | null,
  model: string | null | undefined
): string | undefined {
  if (sessionType !== 'cloud-agent') {
    return undefined;
  }
  return model === null || model === undefined || model === '' ? undefined : model;
}

export function buildRecentMessages(
  messages: StoredMessage[]
): { role: string; text: string; ts: number }[] {
  return messages.slice(-5).map(msg => {
    const textContent = msg.parts
      .filter(isTextPart)
      .map(part => part.text)
      .join('')
      .slice(0, 10_000);

    return {
      role: msg.info.role,
      text: textContent,
      ts: msg.info.time.created,
    };
  });
}

export function formatFeedbackError(error: unknown, t: (key: string) => string): string {
  if (readTrpcErrorField(error, 'code') === 'TOO_MANY_REQUESTS') {
    const message = readTrpcErrorField(error, 'message');
    if (message !== undefined && message !== '') {
      return message;
    }
  }
  return t('agentChat.feedback.sendFailed');
}

function FeedbackHistoryRows({ history }: Readonly<{ history: FeedbackHistoryState }>) {
  const { t } = useTranslation();

  if (history.status === 'loading') {
    return (
      <RowGroup>
        {Array.from({ length: FEEDBACK_HISTORY_SKELETON_ROWS }, (_, index) => (
          <RowSkeleton key={index} subtitle />
        ))}
      </RowGroup>
    );
  }

  if (history.status === 'error') {
    return (
      <EmptyState
        icon={AlertCircle}
        title={t('agentChat.feedback.historyErrorTitle')}
        description={t('agentChat.feedback.historyErrorDescription')}
        placement="top"
        compact
        action={
          <StateAction
            label={t('common.retry')}
            icon={RefreshCw}
            emphasis="quiet"
            onPress={() => {
              history.onRetry();
            }}
          />
        }
      />
    );
  }

  if (history.status === 'empty') {
    return (
      <EmptyState
        icon={MessageSquare}
        title={t('agentChat.feedback.historyEmptyTitle')}
        description={t('agentChat.feedback.historyEmptyDescription')}
        placement="top"
        compact
      />
    );
  }

  return (
    <RowGroup>
      {history.items.map(item => {
        const timestamp = formatFeedbackTimestamp(item.created_at);
        return (
          <View key={item.id} className="gap-1 px-4 py-3">
            <Text className="text-sm text-foreground" numberOfLines={2}>
              {item.feedback_text}
            </Text>
            {timestamp === null ? null : <Text variant="caption">{timestamp}</Text>}
          </View>
        );
      })}
    </RowGroup>
  );
}

/**
 * The feedback form and recent-submission history. The field stays
 * uncontrolled on iOS: the text lives in a ref, only its non-empty state is
 * React state, and `resetToken` remounts the field on submit or close.
 */
export function SessionFeedbackSheetBody({
  resetToken,
  isPending,
  errorMessage,
  showSuccess,
  history,
  onSubmit,
}: Readonly<SessionFeedbackSheetBodyProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const textRef = useRef('');
  const inputRef: RefObject<TextInput | null> = useRef<TextInput | null>(null);
  const [hasDraft, setHasDraft] = useState(false);

  useEffect(() => {
    textRef.current = '';
    setHasDraft(false);
  }, [resetToken]);

  const submitDraft = () => {
    const draft = textRef.current.trim();
    if (draft === '') {
      return;
    }
    onSubmit(draft);
  };

  return (
    <ScrollView
      className="flex-1"
      contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-8')}
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
      showsVerticalScrollIndicator={false}
    >
      <Text variant="muted">{t('agentChat.feedback.description')}</Text>

      <FormField
        key={resetToken}
        ref={inputRef}
        label={t('agentChat.feedback.label')}
        placeholder={t('agentChat.feedback.placeholder')}
        defaultValue=""
        multiline
        textAlignVertical="top"
        disabled={isPending}
        autoCorrect
        className="min-h-24"
        onChangeText={value => {
          textRef.current = value;
          setHasDraft(value.trim().length > 0);
        }}
      />

      {errorMessage === null ? null : (
        <View className="rounded-md border border-danger-tile-border bg-danger-tile-bg p-3">
          <AccessibleStatus message={errorMessage} tone="error" className="text-sm" />
        </View>
      )}

      {showSuccess ? (
        <View
          className="flex-row items-center gap-2 rounded-md border border-good-tile-border bg-good-tile-bg px-3 py-2"
          accessibilityRole="alert"
        >
          <Check size={16} color={colors.good} />
          <Text className="text-sm font-medium text-good">{t('agentChat.feedback.thankYou')}</Text>
        </View>
      ) : null}

      <Button
        size="default"
        disabled={isPending || !hasDraft}
        loading={isPending}
        className={isPending || !hasDraft ? 'shadow-none' : undefined}
        onPress={submitDraft}
        testID="session-feedback-submit"
      >
        {isPending ? t('agentChat.feedback.sending') : t('feedback.sendFeedback')}
      </Button>

      <Section label={t('agentChat.feedback.recentHistory')}>
        <FeedbackHistoryRows history={history} />
      </Section>
    </ScrollView>
  );
}

/**
 * Cloud Agent session feedback: sends the active session context with the
 * draft and lists the caller's recent submissions, scoped to the signed-in
 * account and active organization.
 */
export function SessionFeedbackSheet({
  visible,
  onClose,
  sessionId,
  cloudAgentSessionId,
  organizationId,
  activeSessionType,
  model,
  repository,
  isStreaming,
  messages,
}: Readonly<SessionFeedbackSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { utsUserId } = useAuth();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [resetToken, setResetToken] = useState(0);
  const [showSuccess, setShowSuccess] = useState(false);
  const wasVisibleRef = useRef(visible);
  const scopeRef = useRef({ sessionId, cloudAgentSessionId, organizationId });

  const historyQueryOptions = trpc.cloudAgentNextFeedback.list.queryOptions({
    limit: FEEDBACK_HISTORY_LIMIT,
  });
  const historyQueryKey = feedbackHistoryQueryKey(historyQueryOptions.queryKey, {
    userId: utsUserId ?? '',
    organizationId,
  });
  const signedIn = utsUserId !== undefined;
  const historyQuery = useQuery({
    queryKey: historyQueryKey,
    queryFn: historyQueryOptions.queryFn,
    enabled: visible && signedIn,
  });

  const mutation = useMutation(
    trpc.cloudAgentNextFeedback.create.mutationOptions({
      onSuccess: () => {
        setShowSuccess(true);
        setResetToken(token => token + 1);
        void queryClient.invalidateQueries({ queryKey: historyQueryKey, exact: true });
      },
    })
  );

  useEffect(() => {
    if (wasVisibleRef.current && !visible) {
      setShowSuccess(false);
      setResetToken(token => token + 1);
    }
    wasVisibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    const previous = scopeRef.current;
    if (
      previous.sessionId !== sessionId ||
      previous.cloudAgentSessionId !== cloudAgentSessionId ||
      previous.organizationId !== organizationId
    ) {
      scopeRef.current = { sessionId, cloudAgentSessionId, organizationId };
      setShowSuccess(false);
      setResetToken(token => token + 1);
    }
  }, [sessionId, cloudAgentSessionId, organizationId]);

  const handleClose = () => {
    setShowSuccess(false);
    setResetToken(token => token + 1);
    mutation.reset();
    onClose();
  };

  let history: FeedbackHistoryState = { status: 'empty' };
  if (!signedIn) {
    history = { status: 'empty' };
  } else if (historyQuery.isError) {
    history = {
      status: 'error',
      onRetry: () => {
        void historyQuery.refetch();
      },
    };
  } else if (historyQuery.isPending) {
    history = { status: 'loading' };
  } else if (historyQuery.data.length === 0) {
    history = { status: 'empty' };
  } else {
    history = { status: 'happy', items: historyQuery.data };
  }

  const errorMessage = mutation.error ? formatFeedbackError(mutation.error, t) : null;

  return (
    <SessionPageSheet visible={visible} onClose={handleClose} dismissible={false}>
      <SheetHeader
        title={t('feedback.sendFeedback')}
        variant="close"
        onDone={handleClose}
        topInset="ios-page-sheet"
      />
      <SessionFeedbackSheetBody
        resetToken={resetToken}
        isPending={mutation.isPending}
        errorMessage={errorMessage}
        showSuccess={showSuccess}
        history={history}
        onSubmit={feedbackText => {
          setShowSuccess(false);
          mutation.mutate({
            cloud_agent_session_id: validCloudAgentSessionId(cloudAgentSessionId),
            kilo_session_id: validKiloSessionId(sessionId),
            organization_id: validOrganizationId(organizationId),
            feedback_text: feedbackText.trim(),
            session_type: activeSessionType ?? undefined,
            model: feedbackModelForSession(activeSessionType, model),
            repository: repository === '' ? undefined : repository,
            is_streaming: isStreaming,
            message_count: messages.length,
            recent_messages: buildRecentMessages(messages),
          });
        }}
      />
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
