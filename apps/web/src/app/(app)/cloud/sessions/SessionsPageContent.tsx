'use client';

import { useCallback, useState, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Search,
  Cloud,
  Terminal,
  Puzzle,
  Bot,
  Monitor,
  Workflow,
  Loader2,
  Trash2,
} from 'lucide-react';
import { SetPageTitle } from '@/components/SetPageTitle';
import type { SessionsListItem } from '@/components/cloud-agent/SessionsList';
import { SessionsList } from '@/components/cloud-agent/SessionsList';
import { extractRepoFromGitUrl } from '@/components/cloud-agent-next/utils/git-utils';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { OpenInEditorButton } from '@/app/share/[shareId]/open-in-editor-button';
import { CopyableCommand } from '@/components/CopyableCommand';
import { CloudForkCliHint } from '@/components/cloud-agent-next/CloudForkCliHint';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { PageContainer } from '@/components/layouts/PageContainer';
import { toast } from 'sonner';
import { useConfirm } from '@/components/ui/confirm';
import { useCloudSessionFork } from '@/components/cloud-agent-next/use-cloud-session-fork';
import { ShareSessionDialog } from '@/components/cloud-agent-next/ShareSessionDialog';
import { useSessionDeletion } from '@/components/cloud-agent-next/hooks/useSessionDeletion';
import { expandPlatformFilter } from '@kilocode/app-shared/platforms';
import type { SessionDeletionEvent } from '@/components/cloud-agent-next/session-deletion';

/** Platform filter options matching the badge logic in SessionsList */
const PLATFORM_OPTIONS: readonly {
  value: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
}[] = [
  { value: 'all', label: 'All Platforms' },
  { value: 'cloud-agent', label: 'Cloud', icon: Cloud },
  { value: 'cli', label: 'CLI', icon: Terminal },
  { value: 'agent-manager', label: 'Agent Manager', icon: Bot },
  { value: 'desktop', label: 'Desktop', icon: Monitor },
  { value: 'gastown', label: 'Gastown', icon: Workflow },
  { value: 'other', label: 'Other', icon: Puzzle },
];

type PlatformFilterValue =
  | 'all'
  | 'cloud-agent'
  | 'cli'
  | 'agent-manager'
  | 'desktop'
  | 'gastown'
  | 'other';
type SessionFilterValue = 'all' | 'shared';

export function SessionsPageContent({
  organizationId: organizationIdProp,
}: { organizationId?: string } = {}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const pathname = usePathname();
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [platformFilter, setPlatformFilter] = useState<PlatformFilterValue>('all');
  const [sessionFilter, setSessionFilter] = useState<SessionFilterValue>('all');
  const [pendingSessionIds, setPendingSessionIds] = useState(() => new Set<string>());
  type SessionWithSource = SessionsListItem & {
    source: 'v2';
    cloudAgentSessionId?: string | null;
    worktreeId: string | null;
  };
  const [selectedSession, setSelectedSession] = useState<SessionWithSource | null>(null);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [sharingSession, setSharingSession] = useState<SessionWithSource | null>(null);

  // Debounce search query (300ms delay)
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Determine if we're in an organization context; the server-passed prop wins so
  // the client query key matches the prefetched `organization.id`.
  const organizationId = organizationIdProp ?? pathname.match(/^\/organizations\/([^/]+)/)?.[1];

  const handleSessionsDeleted = useCallback(
    (event: SessionDeletionEvent) => {
      if (!selectedSession || !event.deletedSessionIds.includes(selectedSession.sessionId)) return;
      setIsDialogOpen(false);
      setSelectedSession(null);
      setSharingSession(null);
    },
    [selectedSession]
  );

  const {
    deleteSession,
    deletingSessionIds,
    isDeleting: deletionInProgress,
  } = useSessionDeletion({
    organizationId,
    onDeleted: handleSessionsDeleted,
  });

  const { forkSessionToNewCloudSession, forkingSessionId } = useCloudSessionFork(organizationId);

  // When in organization context, OrganizationTrialWrapper already provides PageContainer
  const shouldUsePageContainer = !organizationId;

  const isSearching = debouncedSearchQuery.trim().length > 0;
  const sharedOnly = sessionFilter === 'shared';
  const createdOnPlatform =
    platformFilter === 'all' ? undefined : expandPlatformFilter([platformFilter]);

  const { data: listData, isLoading: isListLoading } = useQuery(
    trpc.cliSessionsV2.list.queryOptions({
      limit: 50,
      orderBy: 'updated_at',
      organizationId: organizationId ?? null,
      createdOnPlatform,
      includeChildren: false,
      sharedOnly,
    })
  );

  const { data: searchData, isLoading: isSearchLoading } = useQuery({
    ...trpc.cliSessionsV2.search.queryOptions({
      search_string: debouncedSearchQuery.trim(),
      limit: 50,
      offset: 0,
      organizationId: organizationId ?? null,
      createdOnPlatform,
      includeChildren: false,
      sharedOnly,
    }),
    enabled: isSearching,
  });

  const unshareMutation = useMutation(
    trpc.cliSessionsV2.unshare.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: trpc.cliSessionsV2.list.queryKey() });
        void queryClient.invalidateQueries({ queryKey: trpc.cliSessionsV2.search.queryKey() });
      },
    })
  );

  const setSessionPending = (sessionId: string, pending: boolean) => {
    setPendingSessionIds(prev => {
      const next = new Set(prev);
      if (pending) {
        next.add(sessionId);
      } else {
        next.delete(sessionId);
      }
      return next;
    });
  };

  const handleUnshare = async (sessionId: string) => {
    const confirmed = await confirm({
      title: 'Unshare session',
      description: 'Anyone with the link will lose access.',
      confirmLabel: 'Unshare',
      destructive: true,
    });
    if (!confirmed) {
      return;
    }

    setSessionPending(sessionId, true);
    try {
      await unshareMutation.mutateAsync({ session_id: sessionId });
    } catch {
      toast.error('Could not unshare the session');
    } finally {
      setSessionPending(sessionId, false);
    }
  };

  // Convert API session to StoredSession format
  const convertToStoredSession = (session: {
    session_id: string;
    title: string | null;
    git_url: string | null;
    created_at: string;
    updated_at: string;
    created_on_platform: string;
    cloud_agent_session_id: string | null;
    cloud_agent_worktree_id: string | null;
  }): SessionWithSource => {
    const repository = extractRepoFromGitUrl(session.git_url) ?? null;
    const prompt = session.title || 'Untitled';

    return {
      createdAt: session.created_at,
      createdOnPlatform: session.created_on_platform,
      cloudAgentSessionId: session.cloud_agent_session_id,
      worktreeId: session.cloud_agent_worktree_id,
      prompt,
      repository,
      sessionId: session.session_id,
      mode: '',
      source: 'v2' as const,
    };
  };

  // Get sessions based on search state
  const sessions = isSearching
    ? (searchData?.results || []).map(convertToStoredSession)
    : (listData?.cliSessions || []).map(convertToStoredSession);

  const isLoading = isSearching ? isSearchLoading : isListLoading;

  const handleSessionClick = (session: SessionWithSource) => {
    setSelectedSession(session);
    setIsDialogOpen(true);
  };

  const handleForkToCloud = async () => {
    if (!selectedSession) return;
    const forked = await forkSessionToNewCloudSession(selectedSession.sessionId);
    if (forked) {
      setIsDialogOpen(false);
    }
  };

  const handleDeleteSession = (session: SessionWithSource) => {
    void deleteSession({
      sessionId: session.sessionId,
      title: session.prompt,
      worktreeId: session.worktreeId,
    });
  };

  const content = (
    <>
      <SetPageTitle title="Sessions" />
      {/* Header */}
      <div className="mb-6">
        <div className="flex gap-3">
          <div className="relative flex-1">
            <Search className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
            <Input
              type="text"
              placeholder="Search sessions by title or ID..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="pl-10"
            />
          </div>
          <Select
            value={platformFilter}
            onValueChange={value => setPlatformFilter(value as PlatformFilterValue)}
          >
            <SelectTrigger className="w-[180px]">
              <SelectValue placeholder="All Platforms" />
            </SelectTrigger>
            <SelectContent>
              {PLATFORM_OPTIONS.map(option => {
                const Icon = option.icon;
                return (
                  <SelectItem key={option.value} value={option.value}>
                    <span className="flex items-center gap-2">
                      {Icon && <Icon className="h-4 w-4" />}
                      {option.label}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
          <Select
            value={sessionFilter}
            onValueChange={value => setSessionFilter(value as SessionFilterValue)}
          >
            <SelectTrigger className="w-[180px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="shared">Shared</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Sessions List */}
      {isLoading ? (
        <div className="py-12 text-center">
          <p className="text-muted-foreground">Loading sessions...</p>
        </div>
      ) : sessions.length === 0 ? (
        <div className="py-12 text-center">
          <p className="text-muted-foreground">
            {isSearching
              ? 'No sessions found matching your search.'
              : sharedOnly
                ? 'No shared sessions.'
                : 'No sessions yet.'}
          </p>
        </div>
      ) : (
        <SessionsList
          sessions={sessions}
          onSessionClick={handleSessionClick}
          rowActions={session => {
            const isUnsharing = pendingSessionIds.has(session.sessionId);
            const isDeleting = deletingSessionIds.has(session.sessionId);
            const isPending = isUnsharing || isDeleting;
            return (
              <>
                {sharedOnly && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isPending}
                      onClick={() => setSharingSession(session)}
                    >
                      Create new link
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isPending}
                      onClick={() => void handleUnshare(session.sessionId)}
                    >
                      Unshare
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isPending || deletionInProgress}
                  onClick={event => {
                    event.stopPropagation();
                    event.preventDefault();
                    handleDeleteSession(session);
                  }}
                >
                  {isDeleting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Trash2 className="h-4 w-4" />
                  )}
                  {isDeleting ? 'Deleting...' : 'Delete'}
                </Button>
              </>
            );
          }}
        />
      )}

      {sharingSession && (
        <ShareSessionDialog
          key={sharingSession.sessionId}
          open
          onOpenChange={open => {
            if (!open) setSharingSession(null);
          }}
          kiloSessionId={sharingSession.sessionId}
          cloudAgentSessionId={sharingSession.cloudAgentSessionId}
          organizationId={organizationId}
        />
      )}

      {/* Open In Dialog */}
      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Open Session</DialogTitle>
            <DialogDescription>Choose how you want to open this session.</DialogDescription>
          </DialogHeader>
          {selectedSession && (
            <div className="space-y-6">
              {/* Session Info */}
              <div className="bg-muted/50 space-y-2 rounded-lg p-4">
                <p className="text-sm">
                  <span className="font-medium">Session:</span> {selectedSession.prompt}
                </p>
                {selectedSession.repository && (
                  <p className="text-sm">
                    <span className="font-medium">Repository:</span> {selectedSession.repository}
                  </p>
                )}
                <p className="text-sm">
                  <span className="font-medium">ID:</span> {selectedSession.sessionId}
                </p>
              </div>

              {/* Open in Cloud Agent */}
              <div className="space-y-3">
                <h3 className="text-sm font-medium">Open in Cloud Agent</h3>
                <Button asChild variant="outline" className="w-full justify-start gap-2">
                  <Link
                    href={
                      organizationId
                        ? `/organizations/${organizationId}/cloud/chat?sessionId=${selectedSession.sessionId}`
                        : `/cloud/chat?sessionId=${selectedSession.sessionId}`
                    }
                    onClick={() => setIsDialogOpen(false)}
                  >
                    <Cloud className="h-4 w-4" />
                    Continue in Cloud Agent
                  </Link>
                </Button>
              </div>

              {/* Fork Options */}
              <div className="space-y-3">
                <h3 className="text-sm font-medium">Fork Session</h3>
                <p className="text-muted-foreground text-xs">
                  {selectedSession.cloudAgentSessionId
                    ? 'Fork this session to continue working on it in your editor, CLI, or a new Cloud Agent session'
                    : 'Fork this session to continue working on it in your editor or CLI'}
                </p>

                {/* Fork into a new Cloud Agent session */}
                {selectedSession.cloudAgentSessionId && (
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full gap-2"
                    disabled={forkingSessionId === selectedSession.sessionId}
                    onClick={() => void handleForkToCloud()}
                  >
                    {forkingSessionId === selectedSession.sessionId ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Cloud className="h-4 w-4" />
                    )}
                    {forkingSessionId === selectedSession.sessionId
                      ? 'Forking to a new Cloud Agent session...'
                      : 'Fork to a new Cloud Agent session'}
                  </Button>
                )}

                {/* Open in Editor */}
                <div className="flex justify-center">
                  <OpenInEditorButton
                    sessionId={selectedSession.sessionId}
                    pathOverride={`/s/${selectedSession.sessionId}`}
                  />
                </div>

                {/* Fork in CLI */}
                <div className="space-y-2">
                  <p className="text-muted-foreground text-xs">
                    Or use the CLI to fork this session:
                  </p>
                  <CopyableCommand
                    command={`kilo --session ${selectedSession.sessionId} --cloud-fork`}
                    className="bg-muted rounded-md px-3 py-2 text-sm"
                  />
                  <CloudForkCliHint organizationId={organizationId} />
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );

  // When in organization context, skip PageContainer (OrganizationTrialWrapper provides it)
  if (!shouldUsePageContainer) {
    return content;
  }

  return <PageContainer>{content}</PageContainer>;
}
