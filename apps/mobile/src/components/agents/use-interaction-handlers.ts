import { useCallback, useState } from 'react';
import { toast } from 'sonner-native';

import { type PermissionResponse } from '@kilocode/cloud-agent-sdk';

import { announceForA11y } from '@/lib/a11y/announce';
import {
  type BlockingCardSubmissionError,
  classifyBlockingSubmissionError,
  classifyPermissionSubmissionError,
} from '@/components/agents/blocking-card-state';
import {
  type AnalyticsSurface,
  captureEvent,
  PERMISSION_RESPONDED_EVENT,
  QUESTION_ANSWERED_EVENT,
} from '@/lib/analytics/posthog';
import { ackSessionAttention } from '@/lib/session-attention';
import { type ObservedSessionRaise } from '@/lib/hooks/use-session-raise-reader';

import { type useSessionManager } from './session-provider';

type InteractionHandlersArgs = {
  manager: Pick<
    ReturnType<typeof useSessionManager>,
    'answerQuestion' | 'rejectQuestion' | 'respondToPermission'
  >;
  /**
   * Kilo session id (route `session-id` / list `session.id`). Keys the
   * attention ack store. Must not be the cloud-agent session id.
   */
  kiloSessionId: string;
  activeQuestion: { requestId: string; questions?: unknown[] } | null;
  activePermission: { requestId: string } | null;
  surface: AnalyticsSurface;
  /**
   * The raise the app last observed for a session, read before submitting.
   * The ack names that raise so it suppresses only the one the user answered;
   * null when the session has no live row, and the ack then carries the status
   * alone.
   */
  readObservedRaise: (sessionId: string) => ObservedSessionRaise | null;
};

export function useInteractionHandlers({
  manager,
  kiloSessionId,
  activeQuestion,
  activePermission,
  surface,
  readObservedRaise,
}: InteractionHandlersArgs) {
  const readAnsweredRaiseTime = useCallback(
    (status: 'question' | 'permission') => {
      const observed = readObservedRaise(kiloSessionId);
      return observed?.status === status ? observed.statusUpdatedAt : undefined;
    },
    [readObservedRaise, kiloSessionId]
  );
  const [answeringRequestId, setAnsweringRequestId] = useState<string | null>(null);
  const [respondingRequestId, setRespondingRequestId] = useState<string | null>(null);
  const [questionSubmissionError, setQuestionSubmissionError] = useState<{
    requestId: string;
    error: BlockingCardSubmissionError;
  } | null>(null);
  const [permissionSubmissionError, setPermissionSubmissionError] = useState<{
    requestId: string;
    error: BlockingCardSubmissionError;
  } | null>(null);

  const handleAnswerQuestion = useCallback(
    async (answers: string[][]): Promise<boolean> => {
      if (!activeQuestion) {
        return false;
      }
      const requestId = activeQuestion.requestId;
      const statusUpdatedAt = readAnsweredRaiseTime('question');
      setQuestionSubmissionError(null);
      setAnsweringRequestId(requestId);
      try {
        await manager.answerQuestion(requestId, answers);
        ackSessionAttention(kiloSessionId, 'question', statusUpdatedAt);
        captureEvent(QUESTION_ANSWERED_EVENT, { surface, skipped: false });
        return true;
      } catch (error) {
        const submissionError = classifyBlockingSubmissionError(error, 'question', 'answer');
        setQuestionSubmissionError({ requestId, error: submissionError });
        announceForA11y(submissionError.message);
        toast.error(submissionError.message);
        return false;
      } finally {
        // Guarded clear. The head can advance mid-flight, the user can submit the
        // next request, and this late `finally` must not drop that newer spinner.
        setAnsweringRequestId(current => (current === requestId ? null : current));
      }
    },
    [manager, kiloSessionId, readAnsweredRaiseTime, activeQuestion, surface]
  );

  const handleRejectQuestion = useCallback(async (): Promise<boolean> => {
    if (!activeQuestion) {
      return false;
    }
    const requestId = activeQuestion.requestId;
    const statusUpdatedAt = readAnsweredRaiseTime('question');
    setQuestionSubmissionError(null);
    setAnsweringRequestId(requestId);
    try {
      await manager.rejectQuestion(requestId);
      ackSessionAttention(kiloSessionId, 'question', statusUpdatedAt);
      captureEvent(QUESTION_ANSWERED_EVENT, { surface, skipped: true });
      return true;
    } catch (error) {
      const submissionError = classifyBlockingSubmissionError(error, 'question', 'reject');
      setQuestionSubmissionError({ requestId, error: submissionError });
      announceForA11y(submissionError.message);
      toast.error(submissionError.message);
      return false;
    } finally {
      setAnsweringRequestId(current => (current === requestId ? null : current));
    }
  }, [manager, kiloSessionId, readAnsweredRaiseTime, activeQuestion, surface]);

  const handleRespondToPermission = useCallback(
    async (response: PermissionResponse): Promise<'ok' | 'retryable' | 'terminal'> => {
      if (!activePermission) {
        // Nothing to answer: treat it as handled so a caller cannot retry a
        // request that is no longer on screen.
        return 'ok';
      }
      const requestId = activePermission.requestId;
      const statusUpdatedAt = readAnsweredRaiseTime('permission');
      setPermissionSubmissionError(null);
      setRespondingRequestId(requestId);
      try {
        await manager.respondToPermission(requestId, response);
        ackSessionAttention(kiloSessionId, 'permission', statusUpdatedAt);
        captureEvent(PERMISSION_RESPONDED_EVENT, { surface, response });
        return 'ok';
      } catch (error) {
        const submissionError = classifyPermissionSubmissionError(error, response);
        setPermissionSubmissionError({
          requestId,
          error: submissionError,
        });
        announceForA11y(submissionError.message);
        toast.error(submissionError.message);
        return submissionError.kind === 'non-retryable' ? 'terminal' : 'retryable';
      } finally {
        setRespondingRequestId(current => (current === requestId ? null : current));
      }
    },
    [manager, kiloSessionId, readAnsweredRaiseTime, activePermission, surface]
  );

  return {
    // Scoped to the request in flight. When the queue head advances
    // mid-flight, the next card must mount interactive, not wearing the
    // previous request's spinner.
    isAnswering: answeringRequestId != null && answeringRequestId === activeQuestion?.requestId,
    isRespondingToPermission:
      respondingRequestId != null && respondingRequestId === activePermission?.requestId,
    questionSubmissionError:
      questionSubmissionError != null &&
      questionSubmissionError.requestId === activeQuestion?.requestId
        ? questionSubmissionError.error
        : null,
    permissionSubmissionError:
      permissionSubmissionError != null &&
      permissionSubmissionError.requestId === activePermission?.requestId
        ? permissionSubmissionError.error
        : null,
    handleAnswerQuestion,
    handleRejectQuestion,
    handleRespondToPermission,
  };
}
