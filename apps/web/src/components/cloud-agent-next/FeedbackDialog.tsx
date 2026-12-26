'use client';

import { useState, useCallback, useId, type ComponentProps } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { Loader2, Check, History } from 'lucide-react';
import { getQueryErrorCode } from '@/lib/trpc/query-error';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useManager } from './CloudAgentProvider';
import type { ResolvedSession } from '@kilocode/cloud-agent-sdk';
import type { StoredMessage } from './types';
import { isTextPart } from './types';
import { formatFeedbackTimestamp } from './feedback-history';

/** How many prior submissions the dialog shows. */
const FEEDBACK_HISTORY_LIMIT = 5;

type FeedbackDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: ComponentProps<typeof DialogContent>['onCloseAutoFocus'];
  currentUserId: string;
  organizationId?: string;
  kiloSessionId?: string;
};

type FeedbackQueryKey = readonly [string[], { input?: unknown; type?: 'query' | 'infinite' }?];

export function feedbackHistoryQueryKey(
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

export function FeedbackDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  currentUserId,
  organizationId,
  kiloSessionId,
}: FeedbackDialogProps) {
  const [feedbackText, setFeedbackText] = useState('');
  const [showSuccess, setShowSuccess] = useState(false);

  const manager = useManager();
  const messages = useAtomValue(manager.atoms.messagesList);
  const isStreaming = useAtomValue(manager.atoms.isStreaming);
  const currentSessionId = useAtomValue(manager.atoms.sessionId);
  const activeSessionType = useAtomValue(manager.atoms.activeSessionType);
  const sessionConfig = useAtomValue(manager.atoms.sessionConfig);

  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const historyHeadingId = useId();

  // Prior submissions from this account, so the dialog can show that feedback
  // was already sent instead of starting blank every time. Only fetched while
  // the dialog is open.
  const historyQueryOptions = trpc.cloudAgentNextFeedback.list.queryOptions({
    limit: FEEDBACK_HISTORY_LIMIT,
  });
  const historyQueryKey = feedbackHistoryQueryKey(historyQueryOptions.queryKey, {
    userId: currentUserId,
    organizationId,
  });
  const historyQuery = useQuery({
    queryKey: historyQueryKey,
    queryFn: historyQueryOptions.queryFn,
    enabled: open,
  });
  const history = historyQuery.data ?? [];
  const historyError = historyQuery.isError;
  const historyLoading = historyQuery.isPending;
  const showHistorySection = historyLoading || historyError || history.length > 0;

  const {
    mutate,
    isPending,
    error,
    reset: resetMutation,
  } = useMutation(
    trpc.cloudAgentNextFeedback.create.mutationOptions({
      onSuccess: () => {
        setShowSuccess(true);
        setFeedbackText('');
        void queryClient.invalidateQueries({ queryKey: historyQueryKey, exact: true });
      },
    })
  );

  const handleOpenChange = useCallback(
    (open: boolean) => {
      onOpenChange(open);
      setFeedbackText('');
      setShowSuccess(false);
      resetMutation();
    },
    [onOpenChange, resetMutation]
  );

  const handleSubmit = useCallback(() => {
    if (!feedbackText.trim()) return;
    setShowSuccess(false);

    mutate({
      cloud_agent_session_id: currentSessionId ?? undefined,
      kilo_session_id: kiloSessionId ?? undefined,
      organization_id: organizationId ?? undefined,
      feedback_text: feedbackText.trim(),
      session_type: activeSessionType ?? undefined,
      model: feedbackModelForSession(activeSessionType, sessionConfig?.model),
      repository: sessionConfig?.repository || undefined,
      is_streaming: isStreaming,
      message_count: messages.length,
      recent_messages: buildRecentMessages(messages),
    });
  }, [
    feedbackText,
    currentSessionId,
    kiloSessionId,
    organizationId,
    activeSessionType,
    sessionConfig,
    isStreaming,
    messages,
    mutate,
  ]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="flex max-h-[85vh] flex-col sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Send Feedback</DialogTitle>
          <DialogDescription>
            Let us know how your Cloud Agent experience is going. Your current session context will
            be included automatically.
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
          <Textarea
            placeholder="What's on your mind?"
            value={feedbackText}
            onChange={e => setFeedbackText(e.target.value)}
            rows={4}
            disabled={isPending}
            autoFocus
          />

          {error && (
            <div className="rounded-md bg-red-500/10 p-3 text-sm text-red-400" role="alert">
              {getQueryErrorCode(error) === 'TOO_MANY_REQUESTS'
                ? error.message
                : 'Failed to send feedback. Please try again.'}
            </div>
          )}

          {showSuccess && (
            <div className="flex items-center gap-2" role="status" aria-live="polite">
              <Check className="h-4 w-4 text-green-500" />
              <span className="text-sm text-green-500">Thank you for your feedback!</span>
            </div>
          )}

          <div className="flex justify-end">
            <Button onClick={handleSubmit} disabled={isPending || !feedbackText.trim()} size="sm">
              {isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Sending...
                </>
              ) : (
                'Send Feedback'
              )}
            </Button>
          </div>

          {showHistorySection && (
            <div className="border-t pt-4">
              <div className="text-muted-foreground mb-2 flex items-center gap-1.5">
                <History className="h-3.5 w-3.5" aria-hidden="true" />
                <h3 id={historyHeadingId} className="text-xs font-medium">
                  Your recent feedback
                </h3>
              </div>
              {history.length > 0 ? (
                <ul aria-labelledby={historyHeadingId} className="space-y-2 pr-1">
                  {history.map(item => {
                    const timestamp = formatFeedbackTimestamp(item.created_at);
                    return (
                      <li key={item.id} className="bg-muted/50 rounded-md px-3 py-2">
                        <p className="text-foreground line-clamp-2 text-sm break-words">
                          {item.feedback_text}
                        </p>
                        {timestamp && (
                          <p className="text-muted-foreground mt-0.5 text-xs">{timestamp}</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : historyLoading ? (
                <p className="text-muted-foreground text-xs">Loading recent feedback...</p>
              ) : historyError ? (
                <p className="text-muted-foreground text-xs" role="status">
                  Could not load recent feedback. Close and reopen the dialog to try again.
                </p>
              ) : null}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function feedbackModelForSession(
  sessionType: ResolvedSession['type'] | null,
  model: string | null | undefined
): string | undefined {
  return sessionType === 'cloud-agent' ? model || undefined : undefined;
}

function buildRecentMessages(
  messages: StoredMessage[]
): { role: string; text: string; ts: number }[] {
  return messages.slice(-5).map(msg => {
    const textContent = msg.parts
      .filter(isTextPart)
      .map(p => p.text)
      .join('')
      .slice(0, 10_000);

    return {
      role: msg.info.role,
      text: textContent,
      ts: msg.info.time.created,
    };
  });
}
