import React from 'react';
import { notFound } from 'next/navigation';
import { GitBranch } from 'lucide-react';
import { AnimatedLogo } from '@/components/AnimatedLogo';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { decodePercentEncodedSegments } from '@kilocode/app-shared/percent-encoded-segments';
import { INSTALL_ALL_OPTIONS_URL } from '@kilocode/app-shared/support';
import { DEFAULT_SHARED_SESSION_PAGE_LIMIT, fetchSharedSession } from '@/lib/session-ingest-client';
import { OpenInCliButton } from '@/app/share/[shareId]/open-in-cli-button';
import { OpenInEditorButton } from '@/app/share/[shareId]/open-in-editor-button';
import { Button } from '@/components/ui/button';
import { SharedSessionDate } from './shared-session-date';
import { SharedSessionTranscript } from './shared-session-transcript';
import { extractRepoFromGitUrl } from '@/components/cloud-agent-next/utils/git-utils';

export const dynamic = 'force-dynamic';

type SharedSessionSearchParams = Record<string, string | string[] | undefined>;

export default async function SharedSessionPage({
  params,
  searchParams,
}: {
  params: Promise<{ sessionId: string }>;
  searchParams?: Promise<SharedSessionSearchParams>;
}) {
  const [{ sessionId: shareToken }, resolvedSearchParams] = await Promise.all([
    params,
    searchParams,
  ]);
  const rawCursor = resolvedSearchParams?.cursor;
  const cursor = typeof rawCursor === 'string' && rawCursor.length > 0 ? rawCursor : undefined;
  const shared = await fetchSharedSession(shareToken, {
    limit: DEFAULT_SHARED_SESSION_PAGE_LIMIT,
    ...(cursor !== undefined ? { cursor } : {}),
  });

  if (!shared) {
    return notFound();
  }

  const session = shared.metadata;
  const shareUrl = `${APP_URL}/s/${shareToken}`;
  const importCommand = `kilo import ${shareUrl}`;
  const messages = shared.messages;
  const transcriptUnavailable = shared.transcriptUnavailable;
  const nextCursor = shared.hasMore && shared.nextCursor ? shared.nextCursor : null;
  const olderHref = nextCursor ? `/s/${shareToken}?cursor=${encodeURIComponent(nextCursor)}` : null;
  const newestHref = cursor !== undefined ? `/s/${shareToken}` : null;
  const ownerName = session.ownerName ?? 'Someone';
  const repo = extractRepoFromGitUrl(session.gitUrl) ?? null;
  const branch = session.gitBranch ? decodePercentEncodedSegments(session.gitBranch) : null;

  return (
    <div className="ph-no-capture bg-background min-h-screen">
      <header className="border-border bg-background/80 sticky top-0 z-10 border-b backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-3xl items-center justify-between px-4 py-2">
          <AnimatedLogo />
          <Button asChild variant="ghost" size="sm">
            <a href={INSTALL_ALL_OPTIONS_URL} target="_blank" rel="noopener noreferrer">
              Install Kilo
            </a>
          </Button>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 py-8">
        <section className="border-border flex flex-col gap-4 border-b pb-8">
          <div className="flex flex-col gap-1.5">
            <h2 className="text-xl font-semibold tracking-tight">
              {session.title ?? `${ownerName} shared a session`}
            </h2>
            {session.title && (
              <p className="text-muted-foreground text-sm">Shared by {ownerName}</p>
            )}
            {(repo || branch || session.createdAt) && (
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                {repo && <span>{repo}</span>}
                {branch && (
                  <span className="inline-flex items-center gap-1">
                    <GitBranch className="size-3.5" aria-hidden />
                    {branch}
                  </span>
                )}
                <SharedSessionDate isoDate={session.createdAt} />
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <OpenInCliButton command={importCommand} variant="default" />
            <OpenInEditorButton sessionId={shareToken} pathOverride={`/s/${shareToken}`} />
          </div>
        </section>

        <SharedSessionTranscript messages={messages} unavailable={transcriptUnavailable} />

        {(olderHref || newestHref) && (
          <nav
            aria-label="Shared session pages"
            className="flex flex-wrap items-center gap-3 text-sm"
          >
            {newestHref && (
              <a className="text-primary underline-offset-4 hover:underline" href={newestHref}>
                Newest messages
              </a>
            )}
            {olderHref && (
              <a className="text-primary underline-offset-4 hover:underline" href={olderHref}>
                Older messages
              </a>
            )}
          </nav>
        )}
      </main>
    </div>
  );
}
