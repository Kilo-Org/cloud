'use client';

import React, { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import {
  sessionResumeHref,
  sessionResumeNeedsSignIn,
  sessionResumeRefusal,
  sessionResumeShouldRetry,
  sessionResumeSignInPath,
} from '@/lib/cloud-agent/session-resume-target';
import { ResumeRefusalPanel } from './ResumeRefusalPanel';

type SessionResumeGateProps = {
  sessionId: string;
  anchorMessageId: string | null;
  /** The server lookup already failed transiently; show the retry panel without a duplicate read. */
  initialFailed?: boolean;
};

/**
 * Turns a universal session link into the chat page that opens it, carrying the
 * recorded anchor. A denial (removed session, lost access) renders the refusal
 * in place; anything the account can see is redirected into the chat, which
 * restores the position from `?at=`.
 */
export function SessionResumeGate({
  sessionId,
  anchorMessageId,
  initialFailed = false,
}: SessionResumeGateProps) {
  const router = useRouter();
  const trpc = useTRPC();
  const sessionQuery = useQuery({
    ...trpc.cliSessionsV2.get.queryOptions({ session_id: sessionId }),
    enabled: !initialFailed,
    retry: sessionResumeShouldRetry,
  });

  const targetHref = sessionQuery.data
    ? sessionResumeHref(sessionQuery.data, anchorMessageId)
    : null;
  // An expired sign-in fails the context auth, not the session lookup. That is
  // recoverable through sign-in, so it must not render as a permanent denial.
  const needsSignIn = sessionResumeNeedsSignIn(sessionQuery.error);

  useEffect(() => {
    if (targetHref) router.replace(targetHref);
  }, [router, targetHref]);

  useEffect(() => {
    if (needsSignIn) {
      router.replace(sessionResumeSignInPath(sessionId, anchorMessageId));
    }
  }, [anchorMessageId, needsSignIn, router, sessionId]);

  if (targetHref || needsSignIn || sessionQuery.isLoading) {
    return <ResumePlaceholder />;
  }

  const refusal = sessionResumeRefusal(sessionQuery.error?.data?.code);
  if (refusal) {
    return <ResumeRefusalPanel refusal={refusal} />;
  }

  return (
    <ResumeRetryPanel
      retrying={sessionQuery.isFetching}
      onRetry={() => void sessionQuery.refetch()}
    />
  );
}

/** Same centred placeholder the chat page's route wrapper shows while it loads. */
function ResumePlaceholder() {
  return <div className="flex h-full items-center justify-center">Loading...</div>;
}

function ResumeRetryPanel({ retrying, onRetry }: { retrying: boolean; onRetry: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="space-y-1">
        <h1 className="text-base font-medium">Couldn&apos;t load session</h1>
        <p className="text-muted-foreground text-sm">Check your connection and try again.</p>
      </div>
      <Button variant="secondary" size="sm" disabled={retrying} onClick={onRetry}>
        {retrying ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  );
}
