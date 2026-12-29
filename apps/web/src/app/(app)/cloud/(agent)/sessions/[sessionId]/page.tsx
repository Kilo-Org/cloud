import Link from 'next/link';
import { redirect } from 'next/navigation';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { Button } from '@/components/ui/button';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import {
  SESSION_RESUME_REFUSAL_HREF,
  sessionResumeHref,
  sessionResumeRefusal,
  sessionResumeSignInPath,
  type SessionResumeRefusal,
} from '@/lib/cloud-agent/session-resume-target';
import { LegacySessionViewer } from '@/components/cloud-agent-next/LegacySessionViewer';
import { cliSessionsV2Router } from '@/routers/cli-sessions-v2-router';
import { SessionResumeGate } from './SessionResumeGate';

type PageProps = {
  params: Promise<{ sessionId: string }>;
  searchParams: Promise<{ at?: string }>;
};

type SessionResumeOutcome =
  | { kind: 'redirect'; href: string }
  | { kind: 'refusal'; refusal: SessionResumeRefusal }
  | { kind: 'fallback' };

/**
 * Resolves a universal session link on the server using the request's already
 * resolved auth, so an accessible session redirects without waiting for client
 * hydration and a terminal denial renders in the first response.
 */
async function resolveSessionResume(
  auth: GetAuthResponse,
  sessionId: string,
  anchorMessageId: string | null
): Promise<SessionResumeOutcome> {
  try {
    const context = await createTRPCContext({ resolvedAuth: auth });
    const session = await cliSessionsV2Router
      .createCaller(context)
      .getResumeTarget({ session_id: sessionId });
    return { kind: 'redirect', href: sessionResumeHref(session, anchorMessageId) };
  } catch (error) {
    if (error instanceof TRPCError) {
      const refusal = sessionResumeRefusal(error.code);
      if (refusal) return { kind: 'refusal', refusal };
    }
    return { kind: 'fallback' };
  }
}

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
  const { auth } = await getServerComponentUserOrRedirect(
    sessionResumeSignInPath(sessionId, at ?? null)
  );

  if (!isNewSession(sessionId)) {
    return <LegacySessionViewer sessionId={sessionId} />;
  }

  const anchorMessageId = at ?? null;
  const outcome = await resolveSessionResume(auth, sessionId, anchorMessageId);

  if (outcome.kind === 'refusal') {
    return <SessionResumeRefusalPanel refusal={outcome.refusal} />;
  }
  if (outcome.kind === 'fallback') {
    // Transient failures keep the client gate so the reader can retry.
    return <SessionResumeGate sessionId={sessionId} anchorMessageId={anchorMessageId} />;
  }

  // Kept outside the lookup's try/catch: `redirect` signals navigation by throwing.
  redirect(outcome.href);
}

/** Terminal denial: the link points at a session this account may not open. */
function SessionResumeRefusalPanel({ refusal }: { refusal: SessionResumeRefusal }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="space-y-1">
        <h1 className="text-base font-medium">{refusal.heading}</h1>
        <p className="text-muted-foreground text-sm">{refusal.message}</p>
      </div>
      <Button variant="secondary" size="sm" asChild>
        <Link href={SESSION_RESUME_REFUSAL_HREF}>Back to sessions</Link>
      </Button>
    </div>
  );
}
