'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Bot, Clock, Cloud, GitBranch, Monitor, Puzzle, Terminal } from 'lucide-react';
import type { StoredSession } from './types';
import { formatDistanceToNow } from 'date-fns';
import Link from 'next/link';
import { MaintenanceBadge } from '@/components/cloud-agent-next/MaintenanceBadge';

export type SessionsListItem = Pick<
  StoredSession,
  'sessionId' | 'createdAt' | 'createdOnPlatform' | 'prompt' | 'mode'
> & { repository: string | null; chatKind?: 'user' | 'maintenance'; isMaintenancePinned?: boolean };

export type SessionsListProps<T extends SessionsListItem = SessionsListItem> = {
  sessions: T[];
  organizationId?: string;
  onSessionClick?: (session: T) => void;
  rowActions?: (session: T) => React.ReactNode;
};

export function SessionsList<T extends SessionsListItem>({
  sessions,
  organizationId,
  onSessionClick,
  rowActions,
}: SessionsListProps<T>) {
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
        const createdDate = new Date(session.createdAt);
        const timeAgo = formatDistanceToNow(createdDate, { addSuffix: true });

        // Determine badge based on created_on_platform field
        const platform = session.createdOnPlatform;
        let badge: React.ReactNode;

        if (platform === 'cloud-agent' || platform === 'cloud-agent-web') {
          badge = (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-blue-500/20 px-2 py-0.5 text-xs font-medium text-blue-400">
              <Cloud className="h-3 w-3" />
              Cloud
            </span>
          );
        } else if (platform === 'cli') {
          badge = (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-zinc-500/20 px-2 py-0.5 text-xs font-medium text-zinc-400">
              <Terminal className="h-3 w-3" />
              CLI
            </span>
          );
        } else if (platform === 'agent-manager') {
          badge = (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-orange-500/20 px-2 py-0.5 text-xs font-medium text-orange-400">
              <Bot className="h-3 w-3" />
              Agent Manager
            </span>
          );
        } else if (platform === 'desktop') {
          badge = (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-cyan-500/20 px-2 py-0.5 text-xs font-medium text-cyan-400">
              <Monitor className="h-3 w-3" />
              Desktop
            </span>
          );
        } else if (platform === 'slack') {
          badge = (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-500/20 px-2 py-0.5 text-xs font-medium text-emerald-400">
              <Bot className="h-3 w-3" />
              Slack
            </span>
          );
        } else if (platform === 'github') {
          badge = (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-zinc-500/20 px-2 py-0.5 text-xs font-medium text-zinc-400">
              <Bot className="h-3 w-3" />
              GitHub
            </span>
          );
        } else if (platform === 'linear') {
          badge = (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-indigo-500/20 px-2 py-0.5 text-xs font-medium text-indigo-400">
              <Bot className="h-3 w-3" />
              Linear
            </span>
          );
        } else {
          // Default to Extension badge for unknown, vscode, etc.
          badge = (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-purple-500/20 px-2 py-0.5 text-xs font-medium text-purple-400">
              <Puzzle className="h-3 w-3" />
              Extension
            </span>
          );
        }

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
                    {session.chatKind === 'maintenance' && (
                      <MaintenanceBadge pinned={session.isMaintenancePinned} />
                    )}
                  </div>
                  {session.repository && (
                    <CardDescription className="mt-1 flex items-center gap-2">
                      <GitBranch className="h-3 w-3" />
                      <span className="truncate">{session.repository}</span>
                    </CardDescription>
                  )}
                </div>
                {rowActions ? (
                  <div
                    className="flex shrink-0 items-center gap-2"
                    onClick={event => event.stopPropagation()}
                    onKeyDown={event => event.stopPropagation()}
                  >
                    {rowActions(session)}
                  </div>
                ) : null}
              </div>
            </CardHeader>
            <CardContent className="pt-0">
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                <div className="flex items-center gap-1" title={createdDate.toLocaleString()}>
                  <Clock className="h-3 w-3" />
                  <span>{timeAgo}</span>
                </div>
                <div className="truncate font-mono">ID: {session.sessionId}</div>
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
