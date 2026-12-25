'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Clock, GitBranch } from 'lucide-react';
import { PlatformBadge } from '@/components/shared/PlatformBadge';
import type { StoredSession } from './types';
import { TimeAgo } from '@/components/shared/TimeAgo';
import Link from 'next/link';

export type SessionsListItem = Pick<
  StoredSession,
  'sessionId' | 'createdAt' | 'createdOnPlatform' | 'prompt' | 'mode'
> & { repository: string | null };

export type SessionsListProps = {
  sessions: SessionsListItem[];
  organizationId?: string;
  onSessionClick?: (session: SessionsListItem) => void;
};

function truncateId(id: string, length: number = 8): string {
  return id.length > length ? `${id.slice(0, length)}...` : id;
}

export function SessionsList({ sessions, organizationId, onSessionClick }: SessionsListProps) {
  if (sessions.length === 0) {
    return (
      <Card>
        <CardContent className="py-12">
          <div className="text-center">
            <p className="text-lg text-gray-300">No sessions yet</p>
            <p className="mt-2 text-sm text-gray-500">
              Create your first cloud agent session above
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const basePath = organizationId ? `/organizations/${organizationId}/cloud` : '/cloud';

  return (
    <div className="space-y-3">
      {sessions.map(session => {
        const chatUrl = `${basePath}/chat?sessionId=${session.sessionId}`;

        const badge = <PlatformBadge platform={session.createdOnPlatform} />;

        const cardContent = (
          <Card className="hover:bg-accent cursor-pointer transition-colors">
            <CardHeader className="pb-3">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  {/* Stack vertically on mobile, horizontal on sm+ */}
                  <div className="flex flex-col items-start gap-1 sm:flex-row sm:items-center sm:gap-2">
                    <CardTitle className="text-base font-medium sm:truncate">
                      {session.prompt}
                    </CardTitle>
                    {badge}
                  </div>
                  {session.repository && (
                    <CardDescription className="mt-1 flex items-center gap-2">
                      <GitBranch className="h-3 w-3" />
                      <span className="truncate">{session.repository}</span>
                    </CardDescription>
                  )}
                </div>
              </div>
            </CardHeader>
            <CardContent className="pt-0">
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                <div className="flex items-center gap-1">
                  <Clock className="h-3 w-3" />
                  <TimeAgo timestamp={session.createdAt} />
                </div>
                <div className="font-mono">ID: {truncateId(session.sessionId)}</div>
                {session.mode && (
                  <div>
                    Mode: <span className="font-medium">{session.mode}</span>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        );

        return onSessionClick ? (
          <div key={session.sessionId} onClick={() => onSessionClick(session)} className="block">
            {cardContent}
          </div>
        ) : (
          <Link key={session.sessionId} href={chatUrl} className="block">
            {cardContent}
          </Link>
        );
      })}
    </div>
  );
}
