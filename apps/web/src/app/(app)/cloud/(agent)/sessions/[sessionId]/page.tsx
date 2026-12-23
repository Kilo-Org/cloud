import React from 'react';
import { redirect } from 'next/navigation';
import { TRPCError } from '@trpc/server';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { AuthContextError } from '@kilocode/web-shared/lib/trpc/transport';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import {
  sessionResumeHref,
  sessionResumeRefusal,
  sessionResumeSignInPath,
} from '@/lib/cloud-agent/session-resume-target';
import { resolveCliSessionResumeTarget } from '@/routers/cli-sessions-v2-router';
import { LegacySessionViewer } from '@/components/cloud-agent-next/LegacySessionViewer';
import { ResumeRefusalPanel } from './ResumeRefusalPanel';
import { SessionResumeGate } from './SessionResumeGate';

type PageProps = {
  params: Promise<{ sessionId: string }>;
  searchParams: Promise<{ at?: string }>;
};

/**
 * Universal session link target. Lives in the `(agent)` group so it inherits
 * the Cloud Agent provider and sidebar while keeping the `/cloud/sessions/<id>`
 * URL the link already carries. Legacy transcripts have no portable position,
 * so they keep the existing viewer unchanged.
 */
export default async function SessionResumePage({ params, searchParams }: PageProps) {
  const { sessionId } = await params;
  // Read the anchor before the auth redirect so a signed-out visitor keeps the
  // position across sign-in and does not land on the session top.
  const { at } = await searchParams;
  const anchorMessageId = at ?? null;
  await getUserFromAuthOrRedirect(sessionResumeSignInPath(sessionId, anchorMessageId));

  if (!isNewSession(sessionId)) {
    return <LegacySessionViewer sessionId={sessionId} />;
  }

  let target;
  try {
    const ctx = await createTRPCContext();
    target = await resolveCliSessionResumeTarget(ctx, sessionId);
  } catch (error) {
    // An expired sign-in fails the context auth. That is recoverable through
    // sign-in, so it must not render as a permanent denial.
    if (error instanceof TRPCError && error.cause instanceof AuthContextError) {
      redirect(sessionResumeSignInPath(sessionId, anchorMessageId));
    }
    if (error instanceof TRPCError) {
      const refusal = sessionResumeRefusal(error.code);
      if (refusal) {
        return <ResumeRefusalPanel refusal={refusal} />;
      }
    }
    return (
      <SessionResumeGate sessionId={sessionId} anchorMessageId={anchorMessageId} initialFailed />
    );
  }

  redirect(sessionResumeHref(target, anchorMessageId));
}
