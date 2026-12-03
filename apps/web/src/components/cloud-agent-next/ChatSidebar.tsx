'use client';

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import {
  SquarePen,
  Search,
  SlidersHorizontal,
  MoreHorizontal,
  Trash2,
  X,
  Pencil,
  LoaderCircle,
  Plus,
  FolderInput,
  FolderPlus,
  Layers,
} from 'lucide-react';
import { useSetAtom } from 'jotai';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { TimeAgo } from '@/components/shared/TimeAgo';
import {
  getSessionActivityIndicatorKind,
  SessionStatusIndicator,
} from '@/components/shared/SessionStatusIndicator';
import { usePathname, useRouter } from 'next/navigation';
import type { StoredSession } from './types';
import {
  getRunningSessionSortTime,
  getSidebarSessionStatus,
  getSidebarWorktreeActivity,
  getSidebarWorktreeLabel,
  getSidebarWorktreePrSession,
  getStoredSessionActivityTime,
  groupSidebarItemsByDate,
  groupSidebarSessionsByDate,
  type SidebarForegroundSessionStatus,
  type SidebarSortPins,
  type SidebarWorktreeActivity,
  type SidebarWorktreeDetails,
  type SidebarWorktreeGroup,
} from './hooks/useSidebarSessions';
import { SessionPrIndicator } from './SessionPrIndicator';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { WorkspaceFolder } from '@/lib/cloud-agent/workspace-folders';
import type { WorkspaceFolderController } from './hooks/useWorkspaceFolders';
import { useStackedWorkspaceSource } from './hooks/useStackedWorkspaceSource';
import { WorkspaceFolderSection } from './WorkspaceFolderSection';
import { WorkspaceFolderDialog } from './WorkspaceFolderDialog';
import { SidebarListSkeleton } from './SidebarListSkeleton';
import { stackedWorkspaceTargetAtom } from './store/stacked-workspace-atoms';
import { getMostUrgentStackStatus } from './workspace-stacks';
import {
  WorkspaceStackGroup,
  type StackBaseRowSlots,
  type WorktreeFolderControls,
} from './WorkspaceStackGroup';
import {
  getPositionBetween,
  groupWorkspaceGroupsByDestination,
  isValidPositionKey,
  sortSmartFolderGroups,
  sortWorkspaceGroups,
  type SidebarWorkspaceGroup,
  type SidebarWorkspaceRow,
  type WorkspaceOrder,
} from './sidebar-ordering';
import {
  controlPlaneSessionIdSchema,
  getWorkspaceFolderColor,
  getWorkspaceFolderDropAction,
  getWorkspaceFolderId,
  groupWorkspacesByFolder,
  isFolderWorkspace,
  type WorkspaceFolderDragItem,
  type WorkspaceFolderDropTarget,
} from './workspace-folders';
import { filterLiveSidebarSessions } from './live-sidebar-sessions';
import type { ActiveSession } from './hooks/useActiveSessions';
import { sidebarUpdatedSince } from './hooks/sidebar-queries';
import { MaintenanceBadge } from './MaintenanceBadge';

type ChatSidebarProps = {
  sessions: StoredSession[];
  currentSessionId?: string;
  selectedWorktreeId?: string | null;
  organizationId?: string;
  onOpenSession?: (sessionId: string) => void;
  /** Opens a worktree; its chats are listed most recently updated first. */
  onOpenWorktree?: (worktreeId: string, sessionIdsByRecency: readonly string[]) => void;
  onDeleteSession?: (sessionId: string) => void;
  deletingSessionIds?: string[];
  onRenameSession?: (sessionId: string, title: string) => Promise<void>;
  onCreateWorktreeChat?: (sourceKiloSessionId: string) => void;
  isLoading?: boolean;
  worktreeDetails?: Record<string, SidebarWorktreeDetails>;
  loadingWorktreeIds?: readonly string[];
  /** Phase 4 workspace rows, already grouped into stacks by the hook. */
  workspaceGroups?: SidebarWorktreeGroup[];
  workspaceOrder?: WorkspaceOrder;
  workspaceRowsTruncated?: boolean;
  onRenameWorktree?: (worktreeId: string, name: string) => Promise<void>;
  onDeleteWorktree?: (worktreeId: string, name: string) => void;
  deletingWorktreeIds?: readonly string[];
  isDeletionInProgress?: boolean;
  isInSheet?: boolean;
  activeSessions?: ActiveSession[];
  rosterLoading?: boolean;
  rosterError?: 'retryable' | 'refused';
  onRetryRoster?: () => void;
  onInterruptSession?: (sessionId: string) => void;
  isInterruptingSession?: boolean;
  foregroundSession?: SidebarForegroundSessionStatus | null;
  searchQuery?: string;
  onSearchChange?: (query: string) => void;
  platformFilter?: string[];
  onPlatformChange?: (platforms: string[]) => void;
  onMobileSheetOpenChange?: (open: boolean) => void;
  projectFilter?: string[];
  onProjectChange?: (gitUrls: string[]) => void;
  recentProjects?: Array<{ gitUrl: string; displayName: string }>;
  workspaceFolders?: WorkspaceFolderController;
};

function sidebarWorkspaceRow(
  group: SidebarWorktreeGroup,
  activity: SidebarWorktreeActivity,
  sortPins: SidebarSortPins
): SidebarWorkspaceRow {
  const prSession = getSidebarWorktreePrSession(group);
  return {
    worktreeId: group.worktreeId,
    createdAt: group.details?.createdAt ?? group.latestSession.createdAt,
    lastActivityAt: new Date(
      Math.max(
        ...group.sessions.map(
          session => sortPins.get(session.sessionId) ?? getStoredSessionActivityTime(session)
        )
      )
    ).toISOString(),
    sidebarPosition: group.details?.sidebarPosition ?? null,
    folderId: group.details?.folderId ?? null,
    parentWorktreeId: group.details?.parentWorktreeId ?? null,
    prState: prSession?.associatedPr?.state ?? null,
    status: activity.status,
    statusUpdatedAt: activity.statusUpdatedAt,
    hasPendingQuestion: activity.status === 'question' || activity.status === 'permission',
    lastTurnFailed: activity.status === 'failed' || activity.status === 'system_interrupted',
  };
}

function sidebarWorkspaceGroup(
  group: SidebarWorktreeGroup,
  activities: ReadonlyMap<string, SidebarWorktreeActivity>,
  sortPins: SidebarSortPins
): SidebarWorkspaceGroup {
  const activity = (item: SidebarWorktreeGroup) =>
    activities.get(item.worktreeId) ?? { status: null, statusUpdatedAt: null, isLive: false };
  return {
    root: sidebarWorkspaceRow(group, activity(group), sortPins),
    layers: (group.stackLayers ?? []).map(layer =>
      sidebarWorkspaceRow(layer, activity(layer), sortPins)
    ),
  };
}

const SessionRow = memo(function SessionRow({
  session,
  isActive,
  isLive,
  onDeleteSession,
  onInterruptSession,
  isInterruptingSession,
  isDeleting,
  isDeletionInProgress,
  onStartRename,
  isEditing,
  editTitle,
  onEditTitleChange,
  onSaveRename,
  onCancelRename,
  onClick,
  draggable,
  onDragStart,
  onDragEnd,
  isDragging,
}: {
  session: StoredSession;
  isActive: boolean;
  isLive: boolean;
  onDeleteSession?: (sessionId: string) => void;
  onInterruptSession?: (sessionId: string) => void;
  isInterruptingSession?: boolean;
  isDeleting: boolean;
  isDeletionInProgress: boolean;
  onStartRename?: (session: StoredSession) => void;
  isEditing: boolean;
  editTitle: string;
  onEditTitleChange: (value: string) => void;
  onSaveRename?: () => void;
  onCancelRename: () => void;
  onClick: (sessionId: string) => void;
  draggable?: boolean;
  onDragStart?: (event: DragEvent<HTMLDivElement>, session: StoredSession) => void;
  onDragEnd?: () => void;
  isDragging?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const showActions = hovered || menuOpen;
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isEditing) {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    }
  }, [isEditing]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onSaveRename?.();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancelRename();
    }
  };

  const isV2 = session.sessionId.startsWith('ses_');
  const sidebarStatus = getSidebarSessionStatus(session);
  const sessionActivityIndicatorKind = getSessionActivityIndicatorKind(
    sidebarStatus,
    session.sessionStatusUpdatedAt ?? null
  );
  const shouldReplaceTime = isLive || sessionActivityIndicatorKind !== null;

  return (
    <div
      onClick={isEditing || isDeleting ? undefined : () => onClick(session.sessionId)}
      draggable={draggable}
      onDragStart={onDragStart ? event => onDragStart(event, session) : undefined}
      onDragEnd={onDragEnd}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={cn(
        'hover:bg-accent cursor-pointer rounded-lg text-sm transition-colors',
        isDeleting && 'cursor-wait opacity-60',
        isDragging && 'opacity-50',
        isActive && 'bg-accent font-medium'
      )}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        {isEditing ? (
          <input
            ref={inputRef}
            value={editTitle}
            onChange={e => onEditTitleChange(e.target.value)}
            onKeyDown={handleKeyDown}
            onBlur={onSaveRename}
            className="bg-muted min-w-0 flex-1 rounded px-1 py-0.5 text-sm leading-snug outline-none select-text focus:ring-1 focus:ring-ring"
          />
        ) : (
          <>
            <span className="line-clamp-1 min-w-0 flex-1 leading-snug" title={session.prompt}>
              {session.prompt}
            </span>
            {session.chatKind === 'maintenance' && (
              <MaintenanceBadge pinned={session.isMaintenancePinned} />
            )}
            {session.chatKind !== 'maintenance' && <SessionPrIndicator session={session} />}
            <span className="group/session-actions relative flex h-5 w-8 shrink-0 items-center justify-center">
              {isDeleting ? (
                <LoaderCircle
                  className="text-muted-foreground h-4 w-4 animate-spin"
                  aria-label="Deleting session"
                />
              ) : shouldReplaceTime ? (
                <span
                  className={cn(
                    'flex h-4 w-4 items-center justify-center group-focus-within/session-actions:invisible',
                    showActions && 'invisible',
                    (onDeleteSession || onStartRename) &&
                      '[@media(any-pointer:coarse)]:invisible [@media(hover:none)]:invisible'
                  )}
                >
                  {sessionActivityIndicatorKind ? (
                    <SessionStatusIndicator
                      status={sidebarStatus}
                      statusUpdatedAt={session.sessionStatusUpdatedAt ?? null}
                    />
                  ) : null}
                </span>
              ) : (
                <span
                  className={cn(
                    'text-muted-foreground w-full text-center text-xs whitespace-nowrap tabular-nums group-focus-within/session-actions:invisible',
                    showActions && 'invisible',
                    (onDeleteSession || onStartRename) &&
                      '[@media(any-pointer:coarse)]:invisible [@media(hover:none)]:invisible'
                  )}
                >
                  <TimeAgo timestamp={session.updatedAt} compact />
                </span>
              )}
              {!isDeleting && (onDeleteSession || onStartRename || onInterruptSession) && (
                <span
                  className={cn(
                    'absolute inset-0 flex items-center justify-center opacity-0 transition-opacity focus-within:opacity-100 [@media(any-pointer:coarse)]:opacity-100 [@media(hover:none)]:opacity-100',
                    showActions && 'opacity-100'
                  )}
                >
                  <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        aria-label={`Session actions for ${session.prompt}`}
                        onClick={e => e.stopPropagation()}
                        className="hover:bg-muted focus-visible:ring-ring relative rounded-md p-0.5 before:absolute before:-inset-3 focus-visible:ring-2 focus-visible:outline-none"
                      >
                        <MoreHorizontal className="text-muted-foreground h-4 w-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {onInterruptSession && (
                        <DropdownMenuItem
                          disabled={isInterruptingSession}
                          onClick={event => {
                            event.stopPropagation();
                            onInterruptSession(session.sessionId);
                          }}
                        >
                          Interrupt session
                        </DropdownMenuItem>
                      )}
                      {onStartRename && isV2 && (
                        <DropdownMenuItem
                          onClick={e => {
                            e.stopPropagation();
                            onStartRename(session);
                          }}
                        >
                          <Pencil className="h-4 w-4" />
                          Rename
                        </DropdownMenuItem>
                      )}
                      {onDeleteSession && (
                        <DropdownMenuItem
                          variant="destructive"
                          disabled={isDeletionInProgress}
                          onClick={e => {
                            e.stopPropagation();
                            onDeleteSession(session.sessionId);
                          }}
                        >
                          <Trash2 className="h-4 w-4" />
                          Delete session
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </span>
              )}
            </span>
          </>
        )}
      </div>
    </div>
  );
});

/** Keep folder choices and stacking queries behind Radix's open-content boundary. */
function WorktreeGroupMenuItems({
  group,
  organizationId,
  open,
  isDeleting,
  isDeletionInProgress,
  isLoadingDetails,
  folderControls,
  onCreateWorktreeChat,
  onRename,
  onDeleteWorktree,
  onNewStackedWorkspace,
}: {
  group: SidebarWorktreeGroup;
  organizationId?: string | null;
  open: boolean;
  isDeleting: boolean;
  isDeletionInProgress: boolean;
  isLoadingDetails: boolean;
  folderControls?: WorktreeFolderControls;
  onCreateWorktreeChat?: ChatSidebarProps['onCreateWorktreeChat'];
  onRename?: () => void;
  onDeleteWorktree?: ChatSidebarProps['onDeleteWorktree'];
  onNewStackedWorkspace?: (
    group: SidebarWorktreeGroup,
    source?: { branch: string; repository: string } | null
  ) => void;
}) {
  const worktreeLabel = getSidebarWorktreeLabel(group);
  const stackedBranch = group.details?.branch ?? group.latestSession.branch ?? null;
  const stackedSource = useStackedWorkspaceSource({
    worktreeId: group.worktreeId,
    organizationId,
    enabled: Boolean(open && onNewStackedWorkspace),
  });
  const sourceBranch = stackedSource.source?.branch ?? stackedBranch;
  const canStack =
    Boolean(sourceBranch) &&
    !isDeleting &&
    !stackedSource.isPending &&
    !stackedSource.ipAllowListMessage &&
    stackedSource.source?.basePushed !== false;
  const stackDisabledReason = stackedSource.isPending
    ? 'Checking whether the branch is pushed…'
    : stackedSource.ipAllowListMessage
      ? stackedSource.ipAllowListMessage
      : !sourceBranch
        ? 'Push this workspace branch first; it will be pushed after the next successful turn, or enable auto-commit.'
        : isDeleting
          ? 'This workspace is being deleted.'
          : stackedSource.source?.basePushed === false
            ? `Push \`${sourceBranch}\` first; it will be pushed after the next successful turn, or enable auto-commit`
            : undefined;
  const manualFolders = folderControls?.folders.filter(folder => folder.kind === 'manual') ?? [];

  return (
    <>
      {onCreateWorktreeChat && (
        <DropdownMenuItem onSelect={() => onCreateWorktreeChat(group.latestSession.sessionId)}>
          <Plus className="h-4 w-4" />
          New chat
        </DropdownMenuItem>
      )}
      {onNewStackedWorkspace && (
        <Tooltip delayDuration={300}>
          <TooltipTrigger asChild>
            <span tabIndex={canStack ? -1 : 0} className="block">
              <DropdownMenuItem
                disabled={!canStack}
                onSelect={() => onNewStackedWorkspace(group, stackedSource.source ?? null)}
              >
                <Layers className="h-4 w-4" />
                New stacked workspace
              </DropdownMenuItem>
            </span>
          </TooltipTrigger>
          {stackDisabledReason && (
            <TooltipContent side="left" className="max-w-xs break-words">
              {stackDisabledReason}
            </TooltipContent>
          )}
        </Tooltip>
      )}
      {onRename && (
        <DropdownMenuItem disabled={isLoadingDetails} onSelect={onRename}>
          <Pencil className="h-4 w-4" />
          Rename worktree
        </DropdownMenuItem>
      )}
      {folderControls && (manualFolders.length > 0 || folderControls.folderId !== null) && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={folderControls.disabled} className="gap-2">
            <FolderInput className="text-muted-foreground size-4" />
            Move to folder
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto">
            <DropdownMenuRadioGroup
              value={folderControls.folderId ?? 'ungrouped'}
              onValueChange={value => folderControls.onMove(value === 'ungrouped' ? null : value)}
            >
              <DropdownMenuRadioItem value="ungrouped">Ungrouped</DropdownMenuRadioItem>
              {manualFolders.map(folder => (
                <DropdownMenuRadioItem key={folder.id} value={folder.id}>
                  <span
                    aria-hidden="true"
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: getWorkspaceFolderColor(folder.color) }}
                  />
                  <span className="max-w-48 truncate">{folder.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {onDeleteWorktree && (
        <DropdownMenuItem
          variant="destructive"
          disabled={isDeletionInProgress}
          onSelect={() => onDeleteWorktree(group.worktreeId, worktreeLabel)}
        >
          <Trash2 className="h-4 w-4" />
          Delete worktree
        </DropdownMenuItem>
      )}
    </>
  );
}

type WorktreeGroupRowProps = Partial<StackBaseRowSlots> & {
  group: SidebarWorktreeGroup;
  currentSessionId?: string;
  selectedWorktreeId?: string | null;
  onOpenWorktree: (group: SidebarWorktreeGroup) => void;
  onCreateWorktreeChat?: (sourceKiloSessionId: string) => void;
  onRenameWorktree?: (worktreeId: string, name: string) => Promise<void>;
  onDeleteWorktree?: (worktreeId: string, name: string) => void;
  onNewStackedWorkspace?: (
    group: SidebarWorktreeGroup,
    source?: { branch: string; repository: string } | null
  ) => void;
  organizationId?: string | null;
  isDeleting: boolean;
  isDeletionInProgress: boolean;
  isLoadingDetails: boolean;
  activeSessionStatuses: ReadonlyMap<string, string>;
  foregroundSession?: SidebarForegroundSessionStatus | null;
  folderControls?: WorktreeFolderControls;
  onRowDragOver?: (event: DragEvent<HTMLDivElement>, worktreeId: string) => void;
  onRowDrop?: (event: DragEvent<HTMLDivElement>, worktreeId: string) => void;
  dropPlacement?: 'before' | 'after' | null;
};

/** Keep event handlers current without rerendering every row on chat navigation. */
function WorktreeGroupRow(props: WorktreeGroupRowProps) {
  const latest = useRef(props);
  latest.current = props;
  const handlers = useMemo(
    () => ({
      onOpenWorktree: (group: SidebarWorktreeGroup) => latest.current.onOpenWorktree(group),
      onCreateWorktreeChat: (sessionId: string) => latest.current.onCreateWorktreeChat?.(sessionId),
      onRenameWorktree: async (id: string, name: string) => {
        await latest.current.onRenameWorktree?.(id, name);
      },
      onDeleteWorktree: (id: string, name: string) => latest.current.onDeleteWorktree?.(id, name),
      onNewStackedWorkspace: (
        group: SidebarWorktreeGroup,
        source?: { branch: string; repository: string } | null
      ) => latest.current.onNewStackedWorkspace?.(group, source),
      onRowDragOver: (event: DragEvent<HTMLDivElement>, id: string) =>
        latest.current.onRowDragOver?.(event, id),
      onRowDrop: (event: DragEvent<HTMLDivElement>, id: string) =>
        latest.current.onRowDrop?.(event, id),
      onMove: (folderId: string | null) => latest.current.folderControls?.onMove(folderId),
      onDragStart: (event: DragEvent<HTMLDivElement>) =>
        latest.current.folderControls?.onDragStart(event),
      onDragEnd: () => latest.current.folderControls?.onDragEnd(),
    }),
    []
  );
  const folders = props.folderControls;
  const folderControls = useMemo(
    () =>
      folders
        ? {
            folders: folders.folders,
            folderId: folders.folderId,
            disabled: folders.disabled,
            isDragging: folders.isDragging,
            onMove: handlers.onMove,
            onDragStart: handlers.onDragStart,
            onDragEnd: handlers.onDragEnd,
          }
        : undefined,
    [folders?.folders, folders?.folderId, folders?.disabled, folders?.isDragging, handlers]
  );

  return (
    <MemoizedWorktreeGroupRow
      {...props}
      folderControls={folderControls}
      onOpenWorktree={handlers.onOpenWorktree}
      onCreateWorktreeChat={props.onCreateWorktreeChat ? handlers.onCreateWorktreeChat : undefined}
      onRenameWorktree={props.onRenameWorktree ? handlers.onRenameWorktree : undefined}
      onDeleteWorktree={props.onDeleteWorktree ? handlers.onDeleteWorktree : undefined}
      onNewStackedWorkspace={
        props.onNewStackedWorkspace ? handlers.onNewStackedWorkspace : undefined
      }
      onRowDragOver={props.onRowDragOver ? handlers.onRowDragOver : undefined}
      onRowDrop={props.onRowDrop ? handlers.onRowDrop : undefined}
    />
  );
}

function rowIsActive(props: WorktreeGroupRowProps): boolean {
  return (
    props.selectedWorktreeId === props.group.worktreeId ||
    props.group.sessions.some(session => session.sessionId === props.currentSessionId)
  );
}

function sameWorktreeRow(previous: WorktreeGroupRowProps, next: WorktreeGroupRowProps): boolean {
  if (
    previous.group.worktreeId !== next.group.worktreeId ||
    previous.group.latestSession !== next.group.latestSession ||
    previous.group.details !== next.group.details ||
    ((previous.group.stackLayers?.length || next.group.stackLayers?.length) &&
      previous.group.stackLayers !== next.group.stackLayers) ||
    previous.group.stackDepth !== next.group.stackDepth ||
    previous.group.sessions.length !== next.group.sessions.length ||
    !previous.group.sessions.every((session, index) => session === next.group.sessions[index]) ||
    rowIsActive(previous) !== rowIsActive(next)
  )
    return false;
  const before = getSidebarWorktreeActivity(
    previous.group.sessions,
    previous.activeSessionStatuses,
    previous.group.details?.sessions,
    previous.foregroundSession
  );
  const after = getSidebarWorktreeActivity(
    next.group.sessions,
    next.activeSessionStatuses,
    next.group.details?.sessions,
    next.foregroundSession
  );
  if (
    before.status !== after.status ||
    before.statusUpdatedAt !== after.statusUpdatedAt ||
    before.isLive !== after.isLive
  )
    return false;
  const keys = [
    'organizationId',
    'isDeleting',
    'isDeletionInProgress',
    'isLoadingDetails',
    'folderControls',
    'onOpenWorktree',
    'onCreateWorktreeChat',
    'onRenameWorktree',
    'onDeleteWorktree',
    'onNewStackedWorkspace',
    'onRowDragOver',
    'onRowDrop',
    'dropPlacement',
    'leading',
    'trailing',
    'statusOverride',
  ] as const;
  return keys.every(key => previous[key] === next[key]);
}

const MemoizedWorktreeGroupRow = memo(function WorktreeGroupRowContent({
  group,
  currentSessionId,
  selectedWorktreeId,
  onOpenWorktree,
  onCreateWorktreeChat,
  onRenameWorktree,
  onDeleteWorktree,
  onNewStackedWorkspace,
  organizationId,
  isDeleting,
  isDeletionInProgress,
  isLoadingDetails,
  activeSessionStatuses,
  foregroundSession,
  folderControls,
  onRowDragOver,
  onRowDrop,
  dropPlacement = null,
  leading,
  trailing,
  statusOverride,
}: WorktreeGroupRowProps) {
  const [hovered, setHovered] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [isSavingRename, setIsSavingRename] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const editingRef = useRef(false);
  const savingRenameRef = useRef(false);
  const restoreFocusRef = useRef(false);
  const renameErrorId = useId();
  const worktreeLabel = getSidebarWorktreeLabel(group);
  const label = isLoadingDetails ? 'Loading worktree…' : worktreeLabel;
  const prSession = getSidebarWorktreePrSession(group);
  const ownActivity = getSidebarWorktreeActivity(
    group.sessions,
    activeSessionStatuses,
    group.details?.sessions,
    foregroundSession
  );
  const activity = statusOverride
    ? { ...ownActivity, status: statusOverride, statusUpdatedAt: null }
    : ownActivity;
  const shouldReplaceTime = activity.isLive || activity.status !== null;
  const hasActions = Boolean(
    onCreateWorktreeChat ||
    onRenameWorktree ||
    onDeleteWorktree ||
    folderControls ||
    onNewStackedWorkspace
  );
  const isActive =
    selectedWorktreeId === group.worktreeId ||
    group.sessions.some(session => session.sessionId === currentSessionId);
  const showActions = hasActions && (hovered || menuOpen);

  useEffect(() => {
    if (isEditing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      openButtonRef.current?.focus({ preventScroll: true });
    }
  }, [isEditing]);

  useEffect(() => {
    if (renameError) inputRef.current?.focus();
  }, [renameError]);

  const finishRename = () => {
    editingRef.current = false;
    restoreFocusRef.current = document.activeElement === inputRef.current;
    setIsEditing(false);
    setRenameError(null);
  };

  const saveRename = async () => {
    if (!editingRef.current || !onRenameWorktree || savingRenameRef.current || isDeleting) return;
    const name = editName.trim();
    if (isLoadingDetails || !name || name === worktreeLabel) {
      finishRename();
      return;
    }

    savingRenameRef.current = true;
    setIsSavingRename(true);
    setRenameError(null);
    try {
      await onRenameWorktree(group.worktreeId, name);
      finishRename();
    } catch {
      setRenameError('Failed to rename worktree. Please try again.');
    } finally {
      savingRenameRef.current = false;
      setIsSavingRename(false);
    }
  };

  return (
    <div
      data-worktree-id={group.worktreeId}
      draggable={Boolean(folderControls && !folderControls.disabled && !isEditing && !isDeleting)}
      onDragStart={folderControls?.onDragStart}
      onDragEnd={folderControls?.onDragEnd}
      onDragOver={onRowDragOver ? event => onRowDragOver(event, group.worktreeId) : undefined}
      onDrop={onRowDrop ? event => onRowDrop(event, group.worktreeId) : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      aria-busy={isDeleting || isSavingRename || undefined}
      className={cn(
        'hover:bg-accent rounded-lg text-sm transition-colors',
        dropPlacement === 'before' && 'border-primary border-t-2',
        dropPlacement === 'after' && 'border-primary border-b-2',
        isDeleting && 'cursor-wait opacity-60',
        folderControls?.isDragging && 'opacity-50',
        isActive && 'bg-accent font-medium'
      )}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        {leading}
        {isEditing ? (
          <>
            <input
              ref={inputRef}
              aria-label={`Rename worktree ${label}`}
              aria-invalid={Boolean(renameError)}
              aria-describedby={renameError ? renameErrorId : undefined}
              disabled={isDeleting}
              readOnly={isSavingRename}
              value={editName}
              onChange={event => {
                setEditName(event.target.value);
                setRenameError(null);
              }}
              onBlur={() => void saveRename()}
              onKeyDown={event => {
                event.stopPropagation();
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void saveRename();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  if (!savingRenameRef.current) finishRename();
                }
              }}
              className="bg-muted focus:ring-ring min-w-0 flex-1 rounded px-1 py-0.5 text-sm leading-snug outline-none select-text focus:ring-1"
            />
            {(isSavingRename || isDeleting) && (
              <LoaderCircle
                className="text-muted-foreground h-4 w-4 shrink-0 animate-spin"
                aria-label={isDeleting ? 'Deleting worktree' : 'Renaming worktree'}
              />
            )}
          </>
        ) : (
          <>
            <Tooltip delayDuration={400}>
              <TooltipTrigger asChild>
                <button
                  ref={openButtonRef}
                  type="button"
                  disabled={isDeleting}
                  onClick={() => onOpenWorktree(group)}
                  aria-label={`Open worktree ${label}`}
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(
                    'focus-visible:ring-ring -my-2 flex min-w-0 flex-1 items-center rounded-md py-2 text-left focus-visible:ring-2 focus-visible:outline-none disabled:cursor-wait',
                    !leading && '-ml-3 pl-3'
                  )}
                >
                  {isLoadingDetails ? (
                    <span
                      className="bg-muted line-clamp-1 w-32 min-w-0 max-w-full rounded leading-snug text-transparent"
                      aria-hidden="true"
                    >
                      Loading worktree…
                    </span>
                  ) : (
                    <span className="line-clamp-1 min-w-0 leading-snug">{label}</span>
                  )}
                </button>
              </TooltipTrigger>
              {!isLoadingDetails && (
                <TooltipContent
                  side="top"
                  align="start"
                  sideOffset={8}
                  className="max-w-xs break-words"
                >
                  {label}
                </TooltipContent>
              )}
            </Tooltip>
            {prSession && <SessionPrIndicator session={prSession} />}
            {trailing}
            <span className="group/session-actions relative flex h-5 w-8 shrink-0 items-center justify-center">
              {isDeleting ? (
                <LoaderCircle
                  className="text-muted-foreground h-4 w-4 animate-spin"
                  aria-label="Deleting worktree"
                />
              ) : shouldReplaceTime ? (
                <span
                  className={cn(
                    'flex h-4 w-4 items-center justify-center group-focus-within/session-actions:invisible',
                    showActions && 'invisible',
                    hasActions &&
                      '[@media(any-pointer:coarse)]:invisible [@media(hover:none)]:invisible'
                  )}
                >
                  {activity.status && (
                    <SessionStatusIndicator
                      status={activity.status}
                      statusUpdatedAt={activity.statusUpdatedAt}
                    />
                  )}
                </span>
              ) : (
                <span
                  className={cn(
                    'text-muted-foreground w-full text-center text-xs whitespace-nowrap tabular-nums group-focus-within/session-actions:invisible',
                    showActions && 'invisible',
                    hasActions &&
                      '[@media(any-pointer:coarse)]:invisible [@media(hover:none)]:invisible'
                  )}
                >
                  <TimeAgo
                    timestamp={group.latestSession.lastActivityAt ?? group.latestSession.createdAt}
                    compact
                  />
                </span>
              )}
              {!isDeleting && hasActions && (
                <span
                  className={cn(
                    'absolute inset-0 flex items-center justify-center opacity-0 transition-opacity focus-within:opacity-100 [@media(any-pointer:coarse)]:opacity-100 [@media(hover:none)]:opacity-100',
                    showActions && 'opacity-100'
                  )}
                >
                  <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        aria-label={`Worktree actions for ${label}`}
                        onClick={event => event.stopPropagation()}
                        className="hover:bg-muted focus-visible:ring-ring relative rounded-md p-0.5 before:absolute before:-inset-3 focus-visible:ring-2 focus-visible:outline-none"
                      >
                        <MoreHorizontal className="text-muted-foreground h-4 w-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      align="end"
                      onCloseAutoFocus={event => {
                        if (editingRef.current) event.preventDefault();
                      }}
                    >
                      <WorktreeGroupMenuItems
                        group={group}
                        organizationId={organizationId}
                        open={menuOpen}
                        isDeleting={isDeleting}
                        isDeletionInProgress={isDeletionInProgress}
                        isLoadingDetails={isLoadingDetails}
                        folderControls={folderControls}
                        onCreateWorktreeChat={onCreateWorktreeChat}
                        onNewStackedWorkspace={onNewStackedWorkspace}
                        onDeleteWorktree={onDeleteWorktree}
                        onRename={
                          onRenameWorktree
                            ? () => {
                                editingRef.current = true;
                                setEditName(worktreeLabel);
                                setRenameError(null);
                                setIsEditing(true);
                                setMenuOpen(false);
                              }
                            : undefined
                        }
                      />
                    </DropdownMenuContent>
                  </DropdownMenu>
                </span>
              )}
            </span>
          </>
        )}
      </div>
      {isEditing && renameError && (
        <p id={renameErrorId} role="alert" className="text-destructive px-3 pb-2 text-xs">
          {renameError}
        </p>
      )}
    </div>
  );
}, sameWorktreeRow);

const PLATFORM_FILTERS = [
  'cloud-agent',
  'extension',
  'desktop',
  'cli',
  'slack',
  'github',
  'linear',
  'other',
] as const;

function platformFilterLabel(p: string): string {
  switch (p) {
    case 'cloud-agent':
      return 'Cloud';
    case 'extension':
      return 'Extension';
    case 'desktop':
      return 'Desktop';
    case 'cli':
      return 'CLI';
    case 'slack':
      return 'Slack';
    case 'github':
      return 'GitHub';
    case 'linear':
      return 'Linear';
    case 'other':
      return 'Other';
    default:
      return p;
  }
}

export function ChatSidebar({
  sessions,
  currentSessionId,
  selectedWorktreeId,
  organizationId,
  onOpenSession,
  onOpenWorktree,
  onDeleteSession,
  deletingSessionIds,
  onRenameSession,
  onCreateWorktreeChat,
  isLoading = false,
  worktreeDetails = {},
  loadingWorktreeIds = [],
  workspaceGroups,
  workspaceOrder = 'manual',
  workspaceRowsTruncated = false,
  onRenameWorktree,
  onDeleteWorktree,
  deletingWorktreeIds = [],
  isDeletionInProgress = false,
  isInSheet = false,
  activeSessions = [],
  rosterLoading,
  rosterError,
  onRetryRoster,
  onInterruptSession,
  isInterruptingSession,
  foregroundSession,
  searchQuery = '',
  onSearchChange,
  platformFilter,
  onPlatformChange,
  onMobileSheetOpenChange,
  projectFilter,
  onProjectChange,
  recentProjects = [],
  workspaceFolders,
}: ChatSidebarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [showSearch, setShowSearch] = useState(false);
  const [folderEditor, setFolderEditor] = useState<WorkspaceFolder | 'new' | null>(null);
  const [dragItem, setDragItem] = useState<WorkspaceFolderDragItem | null>(null);
  const [dropTarget, setDropTarget] = useState<WorkspaceFolderDropTarget | null>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const newFolderButtonRef = useRef<HTMLButtonElement>(null);
  const [shouldFocusNewFolder, setShouldFocusNewFolder] = useState(false);
  const canEditFolders = Boolean(
    workspaceFolders &&
    !workspaceFolders.isLoading &&
    !workspaceFolders.isError &&
    !workspaceFolders.isSaving
  );

  useEffect(() => {
    if (!shouldFocusNewFolder || !canEditFolders) return;
    newFolderButtonRef.current?.focus();
    setShouldFocusNewFolder(false);
  }, [shouldFocusNewFolder, canEditFolders]);

  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');

  const handleStartRename = useCallback((session: StoredSession) => {
    setEditingSessionId(session.sessionId);
    setEditTitle(session.prompt);
  }, []);

  const handleSaveRename = useCallback(async () => {
    if (!editingSessionId || !onRenameSession) return;
    const trimmed = editTitle.trim();
    if (!trimmed) {
      setEditingSessionId(null);
      return;
    }
    try {
      await onRenameSession(editingSessionId, trimmed);
    } finally {
      setEditingSessionId(null);
    }
  }, [editingSessionId, editTitle, onRenameSession]);

  const handleCancelRename = useCallback(() => {
    setEditingSessionId(null);
  }, []);

  const basePath = organizationId ? `/organizations/${organizationId}/cloud` : '/cloud';
  const chatPath = `${basePath}/chat`;

  const handleNewSession = useCallback(() => {
    router.push(basePath);
    onMobileSheetOpenChange?.(false);
  }, [router, basePath, onMobileSheetOpenChange]);

  const setStackedWorkspaceTarget = useSetAtom(stackedWorkspaceTargetAtom);
  const handleNewStackedWorkspace = useCallback(
    (group: SidebarWorktreeGroup, source?: { branch: string; repository: string } | null) => {
      const branch = source?.branch ?? group.details?.branch ?? group.latestSession.branch ?? null;
      if (!branch) return;
      const prSession = getSidebarWorktreePrSession(group);
      setStackedWorkspaceTarget({
        worktreeId: group.worktreeId,
        branch,
        repository: source?.repository || prSession?.repository || group.latestSession.repository,
        prNumber: prSession?.associatedPr?.number ?? null,
        organizationId: organizationId ?? null,
      });
      router.push(basePath);
      onMobileSheetOpenChange?.(false);
    },
    [basePath, onMobileSheetOpenChange, organizationId, router, setStackedWorkspaceTarget]
  );

  const handleSessionClick = useCallback(
    (sessionId: string) => {
      if (onOpenSession) {
        onOpenSession(sessionId);
        onMobileSheetOpenChange?.(false);
        return;
      }

      const targetUrl = `${chatPath}?sessionId=${sessionId}`;
      // When already on the chat page viewing a new-format session, update the
      // URL via pushState to avoid a full server-component re-execution which
      // would unmount CloudAgentProvider and flash a blank screen.
      const usePushState = pathname === chatPath && isNewSession(sessionId);
      if (usePushState) {
        window.history.pushState(null, '', targetUrl);
      } else {
        router.push(targetUrl);
      }
      onMobileSheetOpenChange?.(false);
    },
    [chatPath, pathname, router, onOpenSession, onMobileSheetOpenChange]
  );

  const handleWorktreeClick = useCallback(
    (group: SidebarWorktreeGroup) => {
      if (!onOpenWorktree) {
        handleSessionClick(group.latestSession.sessionId);
        return;
      }
      onOpenWorktree(
        group.worktreeId,
        group.sessions.map(session => session.sessionId)
      );
      onMobileSheetOpenChange?.(false);
    },
    [handleSessionClick, onMobileSheetOpenChange, onOpenWorktree]
  );

  const toggleSearch = useCallback(() => {
    setShowSearch(prev => {
      if (prev) {
        onSearchChange?.('');
      }
      return !prev;
    });
  }, [onSearchChange]);

  const activeSessionIds = useMemo(
    () => new Set(activeSessions.map(session => session.id)),
    [activeSessions]
  );
  const activeSessionStatuses = useMemo(
    () => new Map(activeSessions.map(session => [session.id, session.status])),
    [activeSessions]
  );

  // Live sessions the stored list does not carry. The live rows bypass the
  // server-side filter the stored list gets, so they have to honor the same
  // selections here or the sidebar shows rows the filters exclude.
  const liveOnlySessions = useMemo(() => {
    // The merge order is per-connection and changes on every heartbeat, so the
    // rendered order is decided here: attention first, then working, id last.
    const remotePriority = (status: string) =>
      status === 'question' || status === 'permission'
        ? 2
        : status === 'busy' || status === 'retry'
          ? 1
          : 0;
    return filterLiveSidebarSessions(
      activeSessions.filter(activeS => !sessions.some(s => s.sessionId === activeS.id)),
      {
        platformFilter: platformFilter ?? [],
        projectFilter: projectFilter ?? [],
        searchQuery,
        // The stored list is queried with `organizationId ?? null`, where
        // `null` means personal. Match it, or the personal view keeps org rows.
        organizationId: organizationId ?? null,
      }
    ).sort(
      (a, b) => remotePriority(b.status) - remotePriority(a.status) || a.id.localeCompare(b.id)
    );
  }, [activeSessions, sessions, platformFilter, projectFilter, searchQuery, organizationId]);

  const hasActiveFilter = (platformFilter?.length ?? 0) > 0 || (projectFilter?.length ?? 0) > 0;

  // Pin running sessions to a coarse sort time so status updates cannot
  // reshuffle the list; idle sessions keep raw recency.
  const sortPins = useMemo(() => {
    const pins = new Map<string, number>();
    for (const session of sessions) {
      const liveStatus = activeSessionStatuses.get(session.sessionId) ?? null;
      const isRunning = [liveStatus, getSidebarSessionStatus(session)].some(status => {
        const kind = getSessionActivityIndicatorKind(status, null);
        return kind === 'working' || kind === 'attention';
      });
      if (isRunning) pins.set(session.sessionId, getRunningSessionSortTime(session, true));
    }
    return pins;
  }, [sessions, activeSessionStatuses]);

  const dateGroups = useMemo(
    () => groupSidebarSessionsByDate(sessions, undefined, worktreeDetails, sortPins),
    [sessions, worktreeDetails, sortPins]
  );
  const { folderGroups, ungrouped } = useMemo(
    () =>
      groupWorkspacesByFolder(
        dateGroups,
        (workspaceFolders?.folders ?? []).filter(folder => folder.kind !== 'smart')
      ),
    [dateGroups, workspaceFolders?.folders]
  );
  const folderWorkspaceIds = useMemo(
    () =>
      new Set(
        dateGroups.flatMap(group =>
          group.items.flatMap(item =>
            item.type === 'worktree' && isFolderWorkspace(item) ? [item.worktreeId] : []
          )
        )
      ),
    [dateGroups]
  );

  const hasWorkspaceGroups = workspaceGroups !== undefined;

  const workspaceActivities = useMemo(() => {
    const activities = new Map<string, SidebarWorktreeActivity>();
    for (const group of workspaceGroups ?? []) {
      activities.set(
        group.worktreeId,
        getSidebarWorktreeActivity(
          group.sessions,
          activeSessionStatuses,
          group.details?.sessions,
          foregroundSession
        )
      );
      for (const layer of group.stackLayers ?? []) {
        activities.set(
          layer.worktreeId,
          getSidebarWorktreeActivity(
            layer.sessions,
            activeSessionStatuses,
            layer.details?.sessions,
            foregroundSession
          )
        );
      }
    }
    return activities;
  }, [activeSessionStatuses, foregroundSession, workspaceGroups]);

  const workspaceGroupsById = useMemo(
    () => new Map((workspaceGroups ?? []).map(group => [group.worktreeId, group])),
    [workspaceGroups]
  );
  const orderedWorkspaceGroups = useMemo(
    () =>
      hasWorkspaceGroups
        ? sortWorkspaceGroups(
            (workspaceGroups ?? []).map(group =>
              sidebarWorkspaceGroup(group, workspaceActivities, sortPins)
            ),
            workspaceOrder
          )
        : [],
    [sortPins, workspaceActivities, workspaceGroups, workspaceOrder, hasWorkspaceGroups]
  );
  const workspaceDestinations = useMemo(
    () =>
      groupWorkspaceGroupsByDestination(orderedWorkspaceGroups, workspaceFolders?.folders ?? []),
    [orderedWorkspaceGroups, workspaceFolders?.folders]
  );
  const phase4FolderSections = useMemo(
    () =>
      (workspaceFolders?.folders ?? []).map(folder => {
        if (folder.kind === 'smart' && folder.smartPreset) {
          const groups = sortSmartFolderGroups(
            workspaceDestinations.smart.get(folder.smartPreset) ?? [],
            workspaceOrder,
            folder.manualWorktreeOrder
          );
          return { folder, groups };
        }
        // Regular folders preserve the user's global workspace order.
        const groups = workspaceDestinations.manual.get(folder.id) ?? [];
        return { folder, groups };
      }),
    [workspaceDestinations, workspaceFolders?.folders, workspaceOrder]
  );
  const phase4Ungrouped = useMemo(() => {
    if (searchQuery.trim()) return workspaceDestinations.unfiled;
    const cutoff = new Date(sidebarUpdatedSince(new Date())).getTime();
    return workspaceDestinations.unfiled.filter(group =>
      [group.root, ...group.layers].some(row => new Date(row.lastActivityAt).getTime() >= cutoff)
    );
  }, [searchQuery, workspaceDestinations.unfiled]);
  const phase4SessionGroups = useMemo(
    () =>
      groupSidebarSessionsByDate(
        sessions.filter(session => !session.worktreeId),
        undefined,
        {},
        sortPins
      ),
    [sessions, sortPins]
  );
  const phase4DateGroups = useMemo(() => {
    const worktrees = phase4Ungrouped.flatMap(group => {
      const worktree = workspaceGroupsById.get(group.root.worktreeId);
      return worktree ? [worktree] : [];
    });
    return groupSidebarItemsByDate(
      [...worktrees, ...phase4SessionGroups.flatMap(group => group.items)],
      undefined,
      sortPins
    );
  }, [phase4SessionGroups, phase4Ungrouped, sortPins, workspaceGroupsById]);
  const hasStoredRows = hasWorkspaceGroups
    ? phase4Ungrouped.length > 0 ||
      phase4SessionGroups.length > 0 ||
      phase4FolderSections.length > 0
    : sessions.length > 0 || folderGroups.length > 0;
  const workspaceRootIds = useMemo(
    () => new Set(orderedWorkspaceGroups.map(group => group.root.worktreeId)),
    [orderedWorkspaceGroups]
  );
  const workspaceContainerIds = useMemo(() => {
    if (!hasWorkspaceGroups) return folderWorkspaceIds;
    return new Set([...folderWorkspaceIds, ...workspaceRootIds]);
  }, [folderWorkspaceIds, workspaceRootIds, hasWorkspaceGroups]);
  const [rowDropTarget, setRowDropTarget] = useState<{
    worktreeId: string;
    placement: 'before' | 'after';
  } | null>(null);

  const getReorderContainer = useCallback(
    (worktreeId: string) => {
      if (!hasWorkspaceGroups || !canEditFolders || workspaceOrder !== 'manual') return undefined;
      if (phase4Ungrouped.some(group => group.root.worktreeId === worktreeId)) {
        return { folderId: null, groups: workspaceDestinations.unfiled };
      }
      const section = phase4FolderSections.find(({ groups }) =>
        groups.some(group => group.root.worktreeId === worktreeId)
      );
      if (section)
        return { folderId: section.folder.id, groups: section.groups, folder: section.folder };
      return undefined;
    },
    [
      canEditFolders,
      hasWorkspaceGroups,
      phase4FolderSections,
      phase4Ungrouped,
      workspaceDestinations.unfiled,
      workspaceOrder,
    ]
  );

  const rowDropPlacement = useCallback((event: DragEvent<HTMLDivElement>): 'before' | 'after' => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
  }, []);

  const rowDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>, worktreeId: string) => {
      const container = getReorderContainer(worktreeId);
      if (
        dragItem?.type !== 'worktree' ||
        dragItem.id === worktreeId ||
        !container?.groups.some(group => group.root.worktreeId === dragItem.id)
      ) {
        setRowDropTarget(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      setDropTarget(null);
      setRowDropTarget({ worktreeId, placement: rowDropPlacement(event) });
    },
    [dragItem, getReorderContainer, rowDropPlacement]
  );

  const rowDrop = useCallback(
    (event: DragEvent<HTMLDivElement>, worktreeId: string) => {
      setRowDropTarget(null);
      if (dragItem?.type !== 'worktree' || dragItem.id === worktreeId) return;
      const draggedId = dragItem.id;
      const reorderContainer = getReorderContainer(worktreeId);
      const dragged = reorderContainer?.groups.find(group => group.root.worktreeId === draggedId);
      if (!reorderContainer || !dragged) return;
      const { folderId } = reorderContainer;
      const placement = rowDropPlacement(event);
      const container = reorderContainer.groups.filter(
        group => group.root.worktreeId !== draggedId
      );
      const targetIndex = container.findIndex(group => group.root.worktreeId === worktreeId);
      if (targetIndex < 0) return;
      const insertIndex = targetIndex + (placement === 'after' ? 1 : 0);
      const desired = [...container];
      desired.splice(insertIndex, 0, dragged);
      const previous = desired[insertIndex - 1]?.root.sidebarPosition ?? null;
      const next = desired[insertIndex + 1]?.root.sidebarPosition ?? null;
      const needsRebalance =
        desired.some(group => !isValidPositionKey(group.root.sidebarPosition)) ||
        (previous !== null && next !== null && previous >= next);
      event.preventDefault();
      event.stopPropagation();
      if (reorderContainer.folder?.kind === 'smart') {
        void workspaceFolders?.reorderSmartFolderWorktrees(
          reorderContainer.folder.id,
          desired.map(group => group.root.worktreeId)
        );
      } else if (needsRebalance) {
        void workspaceFolders?.initializeWorktreePositions(
          desired.map(group => group.root.worktreeId),
          folderId
        );
      } else {
        void workspaceFolders?.moveWorktree(
          draggedId,
          folderId,
          getPositionBetween(previous, next)
        );
      }
      setDragItem(null);
      setDropTarget(null);
    },
    [dragItem, getReorderContainer, rowDropPlacement, workspaceFolders]
  );

  const clearDrag = useCallback(() => {
    setDragItem(null);
    setDropTarget(null);
    setRowDropTarget(null);
  }, []);

  const startDrag = useCallback(
    (event: DragEvent<HTMLDivElement>, item: WorkspaceFolderDragItem) => {
      if (!canEditFolders) {
        event.preventDefault();
        return;
      }
      event.stopPropagation();
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-kilo-workspace-folder', JSON.stringify(item));
      const bounds = event.currentTarget.getBoundingClientRect();
      event.dataTransfer.setDragImage(
        event.currentTarget,
        event.clientX - bounds.left,
        event.clientY - bounds.top
      );
      setDragItem(item);
      setDropTarget(null);
    },
    [canEditFolders]
  );

  const startSessionDrag = useCallback(
    (event: DragEvent<HTMLDivElement>, session: StoredSession) => {
      const parsed = controlPlaneSessionIdSchema.safeParse(session.cloudAgentSessionId);
      if (parsed.success) startDrag(event, { type: 'session', id: parsed.data });
    },
    [startDrag]
  );

  const folderTarget = (
    event: DragEvent<HTMLElement>,
    folderId: string
  ): WorkspaceFolderDropTarget => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      type: 'folder',
      id: folderId,
      placement: event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after',
    };
  };

  const dragOver = (event: DragEvent<HTMLElement>, target: WorkspaceFolderDropTarget) => {
    setRowDropTarget(null);
    if (
      !canEditFolders ||
      !getWorkspaceFolderDropAction(
        dragItem,
        target,
        workspaceFolders?.folders ?? [],
        workspaceContainerIds
      )
    ) {
      setDropTarget(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget(target);
  };

  const dragLeave = (event: DragEvent<HTMLElement>) => {
    if (
      !(event.relatedTarget instanceof Node) ||
      !event.currentTarget.contains(event.relatedTarget)
    ) {
      setDropTarget(null);
    }
  };

  const moveWorktree = async (worktreeId: string, folderId: string | null) => {
    if (await workspaceFolders?.moveWorktree(worktreeId, folderId)) {
      requestAnimationFrame(() =>
        sidebarRef.current
          ?.querySelector<HTMLButtonElement>(
            `[data-worktree-id="${CSS.escape(worktreeId)}"] button`
          )
          ?.focus({ preventScroll: true })
      );
    }
  };

  const drop = (event: DragEvent<HTMLElement>, target: WorkspaceFolderDropTarget) => {
    const action = canEditFolders
      ? getWorkspaceFolderDropAction(
          dragItem,
          target,
          workspaceFolders?.folders ?? [],
          workspaceContainerIds
        )
      : null;
    clearDrag();
    if (!action || !workspaceFolders) return;
    event.preventDefault();
    event.stopPropagation();
    if (action.type === 'move-worktree') {
      void moveWorktree(action.worktreeId, action.folderId);
    } else if (action.type === 'move-session') {
      void workspaceFolders.moveSession(action.sessionId, action.folderId);
    } else {
      void workspaceFolders.reorderFolders(action.folderIds);
    }
  };

  const moveFolder = (folderId: string, direction: 'up' | 'down') => {
    if (!workspaceFolders || !canEditFolders) return;
    const index = workspaceFolders.folders.findIndex(folder => folder.id === folderId);
    const neighbor = workspaceFolders.folders[index + (direction === 'up' ? -1 : 1)];
    if (!neighbor) return;
    const action = getWorkspaceFolderDropAction(
      { type: 'folder', id: folderId },
      { type: 'folder', id: neighbor.id, placement: direction === 'up' ? 'before' : 'after' },
      workspaceFolders.folders,
      workspaceContainerIds
    );
    if (action?.type === 'reorder-folders') void workspaceFolders.reorderFolders(action.folderIds);
  };

  const renderWorktree = (group: SidebarWorktreeGroup) => {
    const layers = group.stackLayers ?? [];
    const members = [group, ...layers];
    const folderControls: WorktreeFolderControls | undefined =
      workspaceFolders && (isFolderWorkspace(group) || hasWorkspaceGroups)
        ? {
            folders: workspaceFolders.folders,
            folderId:
              (hasWorkspaceGroups ? group.details?.folderId : null) ??
              getWorkspaceFolderId(workspaceFolders.folders, group.worktreeId),
            disabled: !canEditFolders || deletingWorktreeIds.includes(group.worktreeId),
            isDragging: dragItem?.type === 'worktree' && dragItem.id === group.worktreeId,
            onMove: folderId => void moveWorktree(group.worktreeId, folderId),
            onDragStart: event => startDrag(event, { type: 'worktree', id: group.worktreeId }),
            onDragEnd: clearDrag,
          }
        : undefined;
    const dropPlacement =
      rowDropTarget?.worktreeId === group.worktreeId && getReorderContainer(group.worktreeId)
        ? rowDropTarget.placement
        : null;
    const renderRow = (member: SidebarWorktreeGroup, slots?: StackBaseRowSlots) => (
      <WorktreeGroupRow
        {...slots}
        key={member.worktreeId}
        group={member}
        isLoadingDetails={loadingWorktreeIds.includes(member.worktreeId)}
        currentSessionId={currentSessionId}
        selectedWorktreeId={selectedWorktreeId}
        onOpenWorktree={handleWorktreeClick}
        onCreateWorktreeChat={onCreateWorktreeChat}
        onRenameWorktree={onRenameWorktree}
        onDeleteWorktree={onDeleteWorktree}
        onNewStackedWorkspace={handleNewStackedWorkspace}
        organizationId={organizationId}
        isDeleting={deletingWorktreeIds.includes(member.worktreeId)}
        isDeletionInProgress={isDeletionInProgress}
        activeSessionStatuses={activeSessionStatuses}
        foregroundSession={foregroundSession}
        onRowDragOver={member === group ? rowDragOver : undefined}
        onRowDrop={member === group ? rowDrop : undefined}
        dropPlacement={member === group ? dropPlacement : null}
        folderControls={member === group ? folderControls : undefined}
      />
    );
    if (layers.length === 0) return renderRow(group);

    return (
      <WorkspaceStackGroup
        key={group.worktreeId}
        worktreeId={group.worktreeId}
        title={getSidebarWorktreeLabel(group)}
        urgency={getMostUrgentStackStatus(
          members.map(
            member =>
              getSidebarWorktreeActivity(
                member.sessions,
                activeSessionStatuses,
                member.details?.sessions,
                foregroundSession
              ).status
          )
        )}
        renderBase={slots => renderRow(group, slots)}
        layers={layers.map(layer => ({
          worktreeId: layer.worktreeId,
          depth: layer.stackDepth ?? 1,
          row: renderRow(layer),
        }))}
      />
    );
  };

  const renderWorkspaceGroup = (group: SidebarWorkspaceGroup) => {
    const root = workspaceGroupsById.get(group.root.worktreeId);
    return root ? renderWorktree(root) : null;
  };

  const onStartRenameSession = useCallback(
    (session: StoredSession) => handleStartRename(session),
    [handleStartRename]
  );

  const renderSession = useCallback(
    (session: StoredSession) => {
      const parsedSessionId = controlPlaneSessionIdSchema.safeParse(session.cloudAgentSessionId);
      const sessionId = parsedSessionId.success ? parsedSessionId.data : null;
      const isDeleting = deletingSessionIds?.includes(session.sessionId) ?? false;
      return (
        <SessionRow
          key={session.sessionId}
          session={session}
          isActive={session.sessionId === currentSessionId}
          isLive={activeSessionIds.has(session.sessionId)}
          onInterruptSession={
            activeSessionIds.has(session.sessionId) ? onInterruptSession : undefined
          }
          isInterruptingSession={isInterruptingSession}
          onDeleteSession={onDeleteSession}
          onStartRename={onRenameSession ? onStartRenameSession : undefined}
          isDeleting={isDeleting}
          isDeletionInProgress={isDeletionInProgress}
          isEditing={editingSessionId === session.sessionId}
          editTitle={editingSessionId === session.sessionId ? editTitle : ''}
          onEditTitleChange={setEditTitle}
          onSaveRename={editingSessionId === session.sessionId ? handleSaveRename : undefined}
          onCancelRename={handleCancelRename}
          onClick={handleSessionClick}
          draggable={
            sessionId !== null &&
            canEditFolders &&
            editingSessionId !== session.sessionId &&
            !isDeleting
          }
          onDragStart={sessionId ? startSessionDrag : undefined}
          onDragEnd={sessionId ? clearDrag : undefined}
          isDragging={
            sessionId !== null && dragItem?.type === 'session' && dragItem.id === sessionId
          }
        />
      );
    },
    [
      activeSessionIds,
      canEditFolders,
      clearDrag,
      currentSessionId,
      deletingSessionIds,
      dragItem,
      editingSessionId,
      editTitle,
      handleCancelRename,
      handleSaveRename,
      handleSessionClick,
      isDeletionInProgress,
      isInterruptingSession,
      onInterruptSession,
      onDeleteSession,
      onRenameSession,
      onStartRenameSession,
      startSessionDrag,
    ]
  );

  return (
    <div ref={sidebarRef} className="flex h-full flex-col">
      {/* Header */}
      <div className={cn('flex items-center gap-2 border-b px-3 py-2.5', isInSheet && 'pt-14')}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={handleNewSession}
              className="hover:bg-accent rounded-md p-1.5 transition-colors"
              aria-label="New session"
            >
              <SquarePen className="text-muted-foreground h-4 w-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">New session</TooltipContent>
        </Tooltip>
        {workspaceFolders && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                ref={newFolderButtonRef}
                type="button"
                aria-label="New folder"
                disabled={!canEditFolders}
                onClick={() => setFolderEditor('new')}
                className="hover:bg-accent focus-visible:ring-ring rounded-md p-1.5 transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:opacity-50 [@media(any-pointer:coarse)]:min-h-11 [@media(any-pointer:coarse)]:min-w-11"
              >
                {workspaceFolders.isSaving ? (
                  <LoaderCircle
                    className="text-muted-foreground size-4 animate-spin"
                    aria-label="Saving folders"
                  />
                ) : (
                  <FolderPlus className="text-muted-foreground size-4" />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">New folder</TooltipContent>
          </Tooltip>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            aria-label="Search sessions"
            onClick={toggleSearch}
            className={cn(
              'hover:bg-accent rounded-md p-1.5 transition-colors',
              showSearch && 'bg-accent'
            )}
          >
            <Search className="text-muted-foreground h-4 w-4" />
          </button>
          {(onPlatformChange || onProjectChange) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  aria-label="Filter sessions"
                  className={cn(
                    'hover:bg-accent rounded-md p-1.5 transition-colors',
                    hasActiveFilter && 'bg-accent'
                  )}
                >
                  <SlidersHorizontal className="text-muted-foreground h-4 w-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {onProjectChange && recentProjects.length > 0 && (
                  <>
                    <DropdownMenuLabel>Project</DropdownMenuLabel>
                    {recentProjects.map(project => {
                      const isChecked = projectFilter?.includes(project.gitUrl) ?? false;
                      return (
                        <DropdownMenuCheckboxItem
                          key={project.gitUrl}
                          checked={isChecked}
                          onSelect={e => e.preventDefault()}
                          onCheckedChange={() => {
                            const current = projectFilter ?? [];
                            onProjectChange(
                              isChecked
                                ? current.filter(u => u !== project.gitUrl)
                                : [...current, project.gitUrl]
                            );
                          }}
                        >
                          {project.displayName}
                        </DropdownMenuCheckboxItem>
                      );
                    })}
                  </>
                )}
                {onPlatformChange && (
                  <>
                    {onProjectChange && recentProjects.length > 0 && <DropdownMenuSeparator />}
                    <DropdownMenuLabel>Platform</DropdownMenuLabel>
                    {PLATFORM_FILTERS.map(p => {
                      const isChecked = platformFilter?.includes(p) ?? false;
                      return (
                        <DropdownMenuCheckboxItem
                          key={p}
                          checked={isChecked}
                          onSelect={e => e.preventDefault()}
                          onCheckedChange={() => {
                            const current = platformFilter ?? [];
                            onPlatformChange(
                              isChecked ? current.filter(f => f !== p) : [...current, p]
                            );
                          }}
                        >
                          {platformFilterLabel(p)}
                        </DropdownMenuCheckboxItem>
                      );
                    })}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {/* Collapsible search */}
      {showSearch && (
        <div className="border-b px-3 py-2">
          <div className="relative">
            <Search className="text-muted-foreground absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search sessions..."
              value={searchQuery}
              onChange={e => onSearchChange?.(e.target.value)}
              autoFocus
              className="bg-muted/50 placeholder:text-muted-foreground focus:ring-ring h-7 w-full rounded-md pr-2 pl-7 text-xs focus:ring-1 focus:outline-none"
            />
          </div>
        </div>
      )}

      {/* Active filter chips */}
      {hasActiveFilter && (
        <div className="flex flex-wrap gap-1.5 border-b px-3 py-2">
          {projectFilter?.map(gitUrl => (
            <button
              key={gitUrl}
              onClick={() => onProjectChange?.(projectFilter.filter(u => u !== gitUrl))}
              className="bg-muted text-foreground hover:bg-muted/70 inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs transition-colors"
            >
              {recentProjects.find(p => p.gitUrl === gitUrl)?.displayName ?? 'Project'}
              <X className="h-3 w-3 opacity-60" />
            </button>
          ))}
          {platformFilter?.map(p => (
            <button
              key={p}
              onClick={() => onPlatformChange?.(platformFilter.filter(f => f !== p))}
              className="bg-muted text-foreground hover:bg-muted/70 inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs transition-colors"
            >
              {platformFilterLabel(p)}
              <X className="h-3 w-3 opacity-60" />
            </button>
          ))}
        </div>
      )}

      {/* Session list */}
      <div
        className="flex-1 space-y-px overflow-y-auto p-2 select-none"
        aria-busy={workspaceFolders?.isSaving || undefined}
      >
        {workspaceFolders?.isError && (
          <div
            role="alert"
            className="text-muted-foreground flex items-center justify-between gap-2 px-2 py-2 text-xs"
          >
            <span>Could not load folders.</span>
            <button
              type="button"
              onClick={() => void workspaceFolders.refresh()}
              className="focus-visible:ring-ring rounded px-2 py-1 underline focus-visible:ring-2"
            >
              Retry
            </button>
          </div>
        )}
        {rosterError && (
          <div
            role="alert"
            className="text-muted-foreground flex items-center justify-between gap-2 px-2 py-2 text-xs"
          >
            <span>
              {rosterError === 'retryable'
                ? 'Could not load live CLI sessions. Try again.'
                : 'Live CLI sessions are not available for this selection.'}
            </span>
            {rosterError === 'retryable' && (
              <button
                type="button"
                onClick={onRetryRoster}
                className="focus-visible:ring-ring rounded px-2 py-1 underline focus-visible:ring-2"
              >
                Retry
              </button>
            )}
          </div>
        )}
        {isLoading || workspaceFolders?.isFirstLoadPending ? (
          <SidebarListSkeleton />
        ) : !hasStoredRows && liveOnlySessions.length === 0 ? (
          rosterLoading ? (
            <SidebarListSkeleton />
          ) : (
            !rosterError && (
              <div className="text-muted-foreground py-8 text-center text-sm">
                {workspaceGroups?.length
                  ? 'No recent sessions. Use search to find older sessions.'
                  : 'No sessions yet'}
              </div>
            )
          )
        ) : (
          <>
            {hasWorkspaceGroups && workspaceFolders
              ? phase4FolderSections.map(({ folder, groups }, index) => (
                  <WorkspaceFolderSection
                    key={folder.id}
                    folder={folder}
                    controller={workspaceFolders}
                    isFirst={index === 0}
                    isLast={index === phase4FolderSections.length - 1}
                    isDragging={dragItem?.type === 'folder' && dragItem.id === folder.id}
                    dropPlacement={
                      dropTarget?.type === 'folder' && dropTarget.id === folder.id
                        ? dragItem?.type === 'worktree'
                          ? 'inside'
                          : dropTarget.placement
                        : null
                    }
                    visibleCount={groups.length}
                    totalCount={folder.kind === 'smart' ? groups.length : folder.worktreeIds.length}
                    workspaceRowsTruncated={workspaceRowsTruncated}
                    onEdit={() => setFolderEditor(folder)}
                    onDelete={() => {
                      void workspaceFolders.deleteFolder(folder.id).then(deleted => {
                        if (deleted) setShouldFocusNewFolder(true);
                      });
                    }}
                    onMove={direction => moveFolder(folder.id, direction)}
                    onDragStart={event => startDrag(event, { type: 'folder', id: folder.id })}
                    onDragEnd={clearDrag}
                    onDragOver={event => dragOver(event, folderTarget(event, folder.id))}
                    onDragLeave={dragLeave}
                    onDrop={event => drop(event, folderTarget(event, folder.id))}
                  >
                    {groups.map(renderWorkspaceGroup)}
                  </WorkspaceFolderSection>
                ))
              : workspaceFolders &&
                folderGroups.map(({ folder, worktrees }, index) => (
                  <WorkspaceFolderSection
                    key={folder.id}
                    folder={folder}
                    controller={workspaceFolders}
                    isFirst={index === 0}
                    isLast={index === folderGroups.length - 1}
                    isDragging={dragItem?.type === 'folder' && dragItem.id === folder.id}
                    dropPlacement={
                      dropTarget?.type === 'folder' && dropTarget.id === folder.id
                        ? dragItem?.type === 'worktree'
                          ? 'inside'
                          : dropTarget.placement
                        : null
                    }
                    visibleCount={worktrees.length}
                    totalCount={folder.worktreeIds.length}
                    onEdit={() => setFolderEditor(folder)}
                    onDelete={() => {
                      void workspaceFolders.deleteFolder(folder.id).then(deleted => {
                        if (deleted) setShouldFocusNewFolder(true);
                      });
                    }}
                    onMove={direction => moveFolder(folder.id, direction)}
                    onDragStart={event => startDrag(event, { type: 'folder', id: folder.id })}
                    onDragEnd={clearDrag}
                    onDragOver={event => dragOver(event, folderTarget(event, folder.id))}
                    onDragLeave={dragLeave}
                    onDrop={event => drop(event, folderTarget(event, folder.id))}
                  >
                    {worktrees.map(renderWorktree)}
                  </WorkspaceFolderSection>
                ))}

            {/* Live-only sessions (not in stored list) */}
            {liveOnlySessions.length > 0 && (
              <>
                <div className="text-muted-foreground px-2 pt-3 pb-1 text-[11px] font-semibold tracking-wider uppercase">
                  Remote
                </div>
                {liveOnlySessions.map(activeS => {
                  const activityIndicatorKind = getSessionActivityIndicatorKind(
                    activeS.status,
                    null
                  );

                  return (
                    <div
                      key={activeS.id}
                      onClick={() => handleSessionClick(activeS.id)}
                      className={cn(
                        'group hover:bg-accent flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors',
                        activeS.id === currentSessionId && 'bg-accent font-medium'
                      )}
                    >
                      <span
                        className="line-clamp-1 min-w-0 flex-1 leading-snug"
                        title={activeS.title}
                      >
                        {activeS.title}
                      </span>
                      {onInterruptSession && (
                        <button
                          type="button"
                          className="text-muted-foreground hover:text-foreground shrink-0"
                          disabled={isInterruptingSession}
                          onClick={event => {
                            event.stopPropagation();
                            onInterruptSession(activeS.id);
                          }}
                        >
                          Interrupt
                        </button>
                      )}
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                        {activityIndicatorKind ? (
                          <SessionStatusIndicator status={activeS.status} statusUpdatedAt={null} />
                        ) : null}
                      </span>
                    </div>
                  );
                })}
              </>
            )}

            <div
              role="region"
              aria-label="Ungrouped workspaces"
              data-folder-drop="ungrouped"
              onDragEnter={event => dragOver(event, { type: 'ungrouped' })}
              onDragOver={event => dragOver(event, { type: 'ungrouped' })}
              onDragLeave={dragLeave}
              onDrop={event => drop(event, { type: 'ungrouped' })}
              className={cn(
                'rounded-md',
                (hasWorkspaceGroups ? phase4FolderSections.length : folderGroups.length) > 0 &&
                  'min-h-16',
                dropTarget?.type === 'ungrouped' && 'bg-accent/50 ring-ring ring-1'
              )}
            >
              {hasWorkspaceGroups ? (
                <>
                  {(phase4FolderSections.length > 0 || phase4Ungrouped.length > 0) && (
                    <div className="text-muted-foreground px-2 pt-3 pb-1 text-[11px] font-semibold tracking-wider uppercase">
                      {phase4FolderSections.length > 0 ? 'Ungrouped' : 'Workspaces'}
                    </div>
                  )}
                  {phase4FolderSections.length > 0 && phase4Ungrouped.length === 0 && (
                    <p className="text-muted-foreground px-3 py-3 text-xs">Drop workspaces here</p>
                  )}
                  {workspaceOrder !== 'activity' && phase4Ungrouped.map(renderWorkspaceGroup)}
                  {workspaceRowsTruncated && (
                    <p className="text-muted-foreground px-3 py-2 text-xs">
                      Workspace list limited to 200. Use search to find more workspaces.
                    </p>
                  )}
                  {workspaceOrder !== 'activity' &&
                    phase4Ungrouped.length > 0 &&
                    phase4SessionGroups.length > 0 && (
                      <div className="text-muted-foreground px-2 pt-3 pb-1 text-[11px] font-semibold tracking-wider uppercase">
                        Sessions
                      </div>
                    )}
                  {(workspaceOrder === 'activity' ? phase4DateGroups : phase4SessionGroups).map(
                    (group, groupIdx) => (
                      <div key={group.label}>
                        <div
                          className={cn(
                            'text-muted-foreground px-2 pb-1 text-[11px] font-semibold tracking-wider uppercase',
                            groupIdx === 0 ? 'pt-4' : 'pt-3'
                          )}
                        >
                          {group.label}
                        </div>
                        {group.items.map(item =>
                          item.type === 'session'
                            ? renderSession(item.session)
                            : renderWorktree(item)
                        )}
                      </div>
                    )
                  )}
                </>
              ) : (
                <>
                  {folderGroups.length > 0 && (
                    <div className="text-muted-foreground px-2 pt-3 pb-1 text-[11px] font-semibold tracking-wider uppercase">
                      Ungrouped
                    </div>
                  )}
                  {folderGroups.length > 0 && ungrouped.length === 0 && (
                    <p className="text-muted-foreground px-3 py-3 text-xs">Drop workspaces here</p>
                  )}
                  {ungrouped.map((group, groupIdx) => (
                    <div key={group.label}>
                      <div
                        className={cn(
                          'text-muted-foreground px-2 pb-1 text-[11px] font-semibold tracking-wider uppercase',
                          groupIdx === 0 && liveOnlySessions.length === 0 ? 'pt-2' : 'pt-4'
                        )}
                      >
                        {group.label}
                      </div>
                      {group.items.map(item =>
                        item.type === 'session' ? renderSession(item.session) : renderWorktree(item)
                      )}
                    </div>
                  ))}
                </>
              )}
            </div>
          </>
        )}
      </div>
      {folderEditor !== null && workspaceFolders && (
        <WorkspaceFolderDialog
          key={folderEditor === 'new' ? 'new' : folderEditor.id}
          folder={folderEditor === 'new' ? null : folderEditor}
          isSaving={workspaceFolders.isSaving}
          onSave={values =>
            workspaceFolders.saveFolder(folderEditor === 'new' ? null : folderEditor.id, values)
          }
          onClose={() => {
            setFolderEditor(null);
            if (folderEditor === 'new') {
              setShouldFocusNewFolder(true);
            } else {
              requestAnimationFrame(() => {
                sidebarRef.current
                  ?.querySelector<HTMLButtonElement>(
                    `[data-folder-id="${CSS.escape(folderEditor.id)}"] button`
                  )
                  ?.focus();
              });
            }
          }}
        />
      )}
    </div>
  );
}
