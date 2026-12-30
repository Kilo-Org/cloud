'use client';

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent,
  type RefObject,
} from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import {
  ArrowLeft,
  ChevronRight,
  FileDiff,
  GitBranch,
  List,
  ListTree,
  MessageSquareText,
  RefreshCw,
} from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { useResizableSidebar } from '@/hooks/useResizableSidebar';
import { useRawTRPCClient } from '@/lib/trpc/utils';
import { useManager } from './CloudAgentProvider';
import { WorktreeFilePane } from './WorktreeFilePane';
import { useSavedWorktreeChanges } from './useSavedWorktreeChanges';
import { readWorktreeSnapshotMeta } from './worktree-meta';
import type { WorktreeFileReviewBindings } from './worktree-review-bindings';
import type { WorktreeFileViewMode } from './workspace-tabs';
import {
  buildWorktreeChangesTree,
  createWorktreeChangesRefresher,
  deserializeWorktreeChangesViewMode,
  formatWorktreeChangesBaseBranch,
  getWorktreeChangesTotals,
  getWorktreeChangesFileKey,
  groupWorktreeChangesByDirectory,
  groupWorktreeChangesByScope,
  groupWorktreeChangesByRepository,
  preserveNewerWorktreeChanges,
  resolveWorktreeChangesSelection,
  shouldRefreshWorktreeChangesOnOpen,
  worktreeChangesMessages,
  type WorktreeChangesFile,
  type WorktreeChangesTreeNode,
  type WorktreeChangesViewMode,
} from './worktree-changes';

const fileStatusStyles = {
  added: { label: 'Added', dot: 'bg-diff-add-text' },
  modified: { label: 'Modified', dot: 'bg-(--status-orange-400)' },
  deleted: { label: 'Deleted', dot: 'bg-diff-delete-text' },
};
function ChangeLineCounts({
  additions,
  deletions,
  countsComplete,
}: Pick<WorktreeChangesFile, 'additions' | 'deletions' | 'countsComplete'>) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums"
      title={countsComplete ? undefined : 'Partial line counts'}
    >
      <span className="text-diff-add-text" aria-label={`${additions} additions`}>
        +{additions}
      </span>
      <span className="text-diff-delete-text" aria-label={`${deletions} deletions`}>
        −{deletions}
      </span>
      {!countsComplete && (
        <span className="text-muted-foreground" aria-label="Partial line counts">
          *
        </span>
      )}
    </span>
  );
}

export function WorktreeChangesButton({
  userId,
  cloudAgentSessionId,
  organizationId,
  worktreeId,
  open,
  onToggle,
}: {
  userId: string;
  cloudAgentSessionId: string;
  organizationId?: string;
  worktreeId?: string;
  open: boolean;
  onToggle: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const manager = useManager();
  const refreshSignal = useAtomValue(manager.atoms.worktreeChangesRefresh);
  const queryClient = useQueryClient();
  const { saved, queryKey } = useSavedWorktreeChanges({
    userId,
    cloudAgentSessionId,
    organizationId,
    worktreeId,
    enabled: false,
  });
  const handledSignal = useRef(refreshSignal);
  const refresher = useRef<ReturnType<typeof createWorktreeChangesRefresher> | null>(null);
  useEffect(() => {
    const current = createWorktreeChangesRefresher(queryClient, queryKey);
    refresher.current = current;
    return () => {
      current.dispose();
      refresher.current = null;
    };
  }, [queryClient, queryKey]);
  useEffect(() => {
    const previous = handledSignal.current;
    if (previous !== refreshSignal) {
      handledSignal.current = refreshSignal;
      if (refreshSignal?.cloudSessionId !== cloudAgentSessionId) return;
      const reconnected =
        previous?.cloudSessionId !== refreshSignal.cloudSessionId ||
        previous?.connectionVersion !== refreshSignal.connectionVersion;
      const cached = queryClient.getQueryData<typeof saved.data>(queryKey);
      if (
        !reconnected &&
        refreshSignal.revision !== undefined &&
        (cached?.snapshot?.revision ?? 0) >= refreshSignal.revision
      )
        return;
      void refresher.current?.request({
        revision: refreshSignal.revision ?? 0,
        force: reconnected,
      });
      return;
    }
    // On mount (or a query key change), invalidate a cached snapshot that a
    // refresh revision observed before this hook mounted has already superseded.
    if (refreshSignal?.cloudSessionId !== cloudAgentSessionId) return;
    const cached = queryClient.getQueryData<typeof saved.data>(queryKey);
    if (
      cached !== undefined &&
      refreshSignal.revision !== undefined &&
      (cached.snapshot?.revision ?? 0) < refreshSignal.revision
    ) {
      void refresher.current?.request({ revision: refreshSignal.revision, force: false });
    }
  }, [refreshSignal, cloudAgentSessionId, queryClient, queryKey]);

  const totals = getWorktreeChangesTotals(saved.data?.snapshot);
  const fileCount = totals?.fileCount ?? 0;
  const fileNoun = fileCount === 1 ? 'file' : 'files';
  const hasChanges = fileCount > 0;
  const description =
    totals && hasChanges
      ? `${fileCount} changed ${fileNoun}, ${totals.additions} additions, ${totals.deletions} deletions${totals.countsComplete ? '' : ' (partial summary)'}`
      : undefined;

  return (
    <Tooltip delayDuration={400}>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground aria-expanded:bg-secondary"
          aria-label="Changes"
          aria-description={description}
          aria-expanded={open}
          aria-controls={open ? 'worktree-changes-panel' : undefined}
          onClick={onToggle}
        >
          <span className="relative size-4">
            <FileDiff className="size-4" aria-hidden="true" />
            {hasChanges && (
              <span
                aria-hidden="true"
                className="bg-foreground ring-background absolute -top-0.5 -right-0.5 size-1.5 rounded-full ring-2"
              />
            )}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent sideOffset={4}>
        {hasChanges ? `Changes · ${fileCount} ${fileNoun}` : 'Changes'}
      </TooltipContent>
    </Tooltip>
  );
}

const NO_WORKTREE_CHANGES_FILES: readonly WorktreeChangesFile[] = [];
const DESKTOP_MEDIA_QUERY = '(min-width: 640px)';

function subscribeDesktopViewport(onStoreChange: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mediaQuery = window.matchMedia(DESKTOP_MEDIA_QUERY);
  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', onStoreChange);
    return () => mediaQuery.removeEventListener('change', onStoreChange);
  }
  if (typeof mediaQuery.addListener === 'function') {
    mediaQuery.addListener(onStoreChange);
    return () => mediaQuery.removeListener(onStoreChange);
  }
  return () => {};
}

function getDesktopViewportSnapshot() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia(DESKTOP_MEDIA_QUERY).matches;
}

function getServerDesktopViewportSnapshot() {
  return true;
}

function useIsDesktopViewport() {
  return useSyncExternalStore(
    subscribeDesktopViewport,
    getDesktopViewportSnapshot,
    getServerDesktopViewportSnapshot
  );
}

export function WorktreeChangesView({
  userId,
  cloudAgentSessionId,
  organizationId,
  worktreeId,
  open,
  commentCounts,
  review,
  reviewScope,
}: {
  userId: string;
  cloudAgentSessionId: string;
  organizationId?: string;
  worktreeId?: string;
  open: boolean;
  commentCounts?: ReadonlyMap<string, number>;
  review?: WorktreeFileReviewBindings;
  reviewScope?: { userId: string; organizationId?: string; workspaceScope: string };
}) {
  const [viewMode, setViewMode] = useLocalStorage<WorktreeChangesViewMode>(
    'cloud-agent:worktree-changes-view-mode',
    'flat',
    { initializeWithValue: false, deserializer: deserializeWorktreeChangesViewMode }
  );
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const { saved } = useSavedWorktreeChanges({
    userId,
    cloudAgentSessionId,
    organizationId,
    worktreeId,
    enabled: open,
  });
  const snapshotFiles = saved.data?.snapshot?.files;
  const files = useMemo(() => snapshotFiles ?? NO_WORKTREE_CHANGES_FILES, [snapshotFiles]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const selected = useMemo(
    () => resolveWorktreeChangesSelection(selectedPath, files),
    [selectedPath, files]
  );
  const selectedFile = useMemo(
    () => files.find(file => getWorktreeChangesFileKey(file) === selected),
    [files, selected]
  );
  if (selected !== selectedPath) setSelectedPath(selected);
  const activeFileKey = selectedFile ? getWorktreeChangesFileKey(selectedFile) : null;
  const [modeState, setModeState] = useState<{
    fileKey: string | null;
    mode: WorktreeFileViewMode;
  }>({ fileKey: null, mode: 'diff' });
  if (modeState.fileKey !== activeFileKey) {
    setModeState({ fileKey: activeFileKey, mode: 'diff' });
  }
  const mode = modeState.fileKey === activeFileKey ? modeState.mode : 'diff';
  const handleModeChange = useCallback(
    (value: WorktreeFileViewMode) => setModeState({ fileKey: activeFileKey, mode: value }),
    [activeFileKey]
  );
  const [mobilePane, setMobilePane] = useState<'list' | 'diff'>('list');
  const isDesktopViewport = useIsDesktopViewport();
  const setViewModeRef = useRef(setViewMode);
  setViewModeRef.current = setViewMode;
  const handleViewModeChange = useCallback(
    (value: WorktreeChangesViewMode) => setViewModeRef.current(value),
    []
  );
  const handleSelectFile = useCallback((path: string) => {
    setSelectedPath(path);
    setMobilePane('diff');
  }, []);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const { width: listWidth, startDrag } = useResizableSidebar(
    448,
    200,
    640,
    'cloud-agent:worktree-changes-list-width',
    { ref: sidebarRef, property: '--worktree-list-width' }
  );

  useEffect(() => {
    if (!open) setMobilePane('list');
  }, [open]);

  useEffect(() => {
    if (open) activeTabRef.current?.focus({ preventScroll: true });
  }, [open]);

  if (!open) return null;

  const showDiff = mobilePane === 'diff' && selected !== null;
  const paneVisible = isDesktopViewport || showDiff;

  return (
    <div
      id="worktree-changes-panel"
      className="bg-background text-foreground flex min-h-0 min-w-0 flex-1"
    >
      <div
        ref={sidebarRef}
        className={`${showDiff ? 'hidden' : 'flex'} w-full min-h-0 flex-col sm:flex sm:w-(--worktree-list-width) sm:shrink-0`}
        style={{ '--worktree-list-width': `${listWidth}px` } as CSSProperties}
      >
        <WorktreeChanges
          userId={userId}
          cloudAgentSessionId={cloudAgentSessionId}
          organizationId={organizationId}
          worktreeId={worktreeId}
          open={open}
          viewMode={viewMode}
          onViewModeChange={handleViewModeChange}
          activePath={selected ?? undefined}
          onSelectFile={handleSelectFile}
          activeTabRef={activeTabRef}
          commentCounts={commentCounts}
        />
      </div>
      <div
        className="before:bg-border hover:before:bg-border relative hidden w-3 shrink-0 cursor-col-resize before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:content-[''] sm:block"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize file list"
        onMouseDown={startDrag}
      />
      <div className={`${showDiff ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-1 flex-col sm:flex`}>
        <div className="shrink-0 border-b p-1 sm:hidden">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Back to changed files"
            className="h-11 gap-1.5 px-2 text-xs"
            onClick={() => setMobilePane('list')}
          >
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            Back
          </Button>
        </div>
        <div className="min-h-0 flex-1">
          {!paneVisible ? null : selectedFile ? (
            <MemoizedWorktreeFilePane
              userId={userId}
              cloudAgentSessionId={cloudAgentSessionId}
              organizationId={organizationId}
              worktreeId={worktreeId}
              path={selectedFile.path}
              scope={selectedFile.scope}
              mode={mode}
              onModeChange={handleModeChange}
              review={review}
              reviewScope={reviewScope}
            />
          ) : (
            <p className="text-muted-foreground p-3 text-xs">No changed files.</p>
          )}
        </div>
      </div>
    </div>
  );
}

function ChangedFile({
  file,
  onSelectFile,
  commentCount = 0,
  active = false,
}: {
  file: WorktreeChangesFile;
  onSelectFile: (path: string) => void;
  commentCount?: number;
  active?: boolean;
}) {
  const status = fileStatusStyles[file.status];
  const name = file.path.slice(file.path.lastIndexOf('/') + 1);

  return (
    <li className="min-w-0">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={`h-11 w-full min-w-0 justify-start gap-2 rounded-sm px-2 py-0 text-xs font-normal sm:h-7 ${active ? 'bg-secondary' : ''}`}
        title={file.path}
        aria-current={active ? 'true' : undefined}
        onClick={() => onSelectFile(getWorktreeChangesFileKey(file))}
      >
        <span
          role="img"
          aria-label={`${status.label}${file.tracked ? '' : ', untracked'}`}
          className={`mx-1 size-1.5 shrink-0 rounded-full ${status.dot}`}
        />
        <span className="min-w-0 flex-1 truncate text-left font-mono" aria-hidden="true">
          {name}
        </span>
        <span className="sr-only">{file.path}</span>
        {commentCount > 0 && (
          <span
            className="text-muted-foreground inline-flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums"
            aria-label={`${commentCount} ${commentCount === 1 ? 'comment' : 'comments'}`}
          >
            <MessageSquareText className="size-3" aria-hidden="true" />
            {commentCount}
          </span>
        )}
        {file.binary ? (
          <span className="sr-only">Binary file; line counts unavailable.</span>
        ) : (
          <ChangeLineCounts
            additions={file.additions}
            deletions={file.deletions}
            countsComplete={file.countsComplete}
          />
        )}
      </Button>
    </li>
  );
}

const ChangedFileGroups = memo(function ChangedFileGroups({
  groups,
  onSelectFile,
  activePath,
  commentCounts,
}: {
  groups: { directory: string; files: WorktreeChangesFile[] }[];
  onSelectFile: (path: string) => void;
  activePath?: string;
  commentCounts?: ReadonlyMap<string, number>;
}) {
  if (groups.length === 0) return null;
  return (
    <ul aria-label="Changed files" className="space-y-2">
      {groups.map(({ directory, files }) => (
        <li key={directory}>
          <h3 className="text-muted-foreground flex min-w-0 items-center gap-2 px-2 py-1 text-xs font-normal">
            <span className="min-w-0 flex-1 truncate" title={directory || 'Repository root'}>
              {directory || 'Repository root'}
            </span>
            <span className="shrink-0 font-mono tabular-nums">{files.length}</span>
          </h3>
          <ul aria-label={`Files in ${directory || 'repository root'}`}>
            {files.map(file => (
              <ChangedFile
                key={file.path}
                file={file}
                onSelectFile={onSelectFile}
                active={getWorktreeChangesFileKey(file) === activePath}
                commentCount={commentCounts?.get(getWorktreeChangesFileKey(file)) ?? 0}
              />
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
});

const ChangedFileTree = memo(function ChangedFileTree({
  nodes,
  onSelectFile,
  activePath,
  commentCounts,
}: {
  nodes: WorktreeChangesTreeNode[];
  onSelectFile: (path: string) => void;
  activePath?: string;
  commentCounts?: ReadonlyMap<string, number>;
}) {
  return nodes.map(node =>
    node.kind === 'file' ? (
      <ChangedFile
        key={`file:${node.path}`}
        file={node.file}
        onSelectFile={onSelectFile}
        active={getWorktreeChangesFileKey(node.file) === activePath}
        commentCount={commentCounts?.get(getWorktreeChangesFileKey(node.file)) ?? 0}
      />
    ) : (
      <Collapsible key={`directory:${node.path}`} asChild defaultOpen>
        <li className="min-w-0">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="group h-11 w-full justify-start gap-2 rounded-sm px-2 py-0 font-mono text-xs font-normal sm:h-7"
              title={node.path}
            >
              <ChevronRight
                aria-hidden="true"
                className="text-muted-foreground size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none"
              />
              <span className="min-w-0 truncate">{node.name}</span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ul className="ml-4">
              <ChangedFileTree
                nodes={node.children}
                onSelectFile={onSelectFile}
                activePath={activePath}
                commentCounts={commentCounts}
              />
            </ul>
          </CollapsibleContent>
        </li>
      </Collapsible>
    )
  );
});

const MemoizedWorktreeFilePane = memo(WorktreeFilePane);

const WorktreeChanges = memo(function WorktreeChanges({
  userId,
  cloudAgentSessionId,
  organizationId,
  worktreeId,
  open,
  viewMode,
  onViewModeChange,
  onSelectFile,
  activePath,
  activeTabRef,
  commentCounts,
}: {
  userId: string;
  cloudAgentSessionId: string;
  organizationId?: string;
  worktreeId?: string;
  open: boolean;
  viewMode: WorktreeChangesViewMode;
  onViewModeChange: (value: WorktreeChangesViewMode) => void;
  onSelectFile: (path: string) => void;
  activePath?: string;
  activeTabRef: RefObject<HTMLButtonElement | null>;
  commentCounts?: ReadonlyMap<string, number>;
}) {
  const manager = useManager();
  const refreshSignal = useAtomValue(manager.atoms.worktreeChangesRefresh);
  const trpcClient = useRawTRPCClient();
  const queryClient = useQueryClient();
  const { saved, queryKey } = useSavedWorktreeChanges({
    userId,
    cloudAgentSessionId,
    organizationId,
    worktreeId,
    enabled: open,
  });
  const refresh = useMutation({
    mutationFn: () =>
      organizationId
        ? trpcClient.organizations.cloudAgentNext.refreshWorktreeChanges.mutate({
            organizationId,
            cloudAgentSessionId,
          })
        : trpcClient.cloudAgentNext.refreshWorktreeChanges.mutate({ cloudAgentSessionId }),
    onSuccess: result => {
      queryClient.setQueryData(queryKey, previous =>
        preserveNewerWorktreeChanges(previous, { snapshot: result.snapshot })
      );
    },
    retry: false,
  });
  const { mutate } = refresh;
  const attemptedOpeningRefresh = useRef(false);
  useEffect(() => {
    if (!open) {
      attemptedOpeningRefresh.current = false;
      return;
    }
    if (!saved.isFetchedAfterMount || saved.isFetching || attemptedOpeningRefresh.current) return;
    attemptedOpeningRefresh.current = true;
    if (
      shouldRefreshWorktreeChangesOnOpen({
        snapshot: saved.data?.snapshot,
        savedReadFailed: saved.isError,
        refreshSignal,
        cloudAgentSessionId,
      })
    ) {
      mutate();
    }
  }, [
    open,
    saved.isFetchedAfterMount,
    saved.isFetching,
    saved.data?.snapshot,
    saved.isError,
    refreshSignal,
    cloudAgentSessionId,
    mutate,
  ]);

  const snapshot = saved.data?.snapshot;
  const snapshotMeta = useMemo(() => readWorktreeSnapshotMeta(snapshot), [snapshot]);
  const files = useMemo(() => snapshot?.files ?? [], [snapshot]);
  const sections = useMemo(() => groupWorktreeChangesByScope(files), [files]);
  const messages = useMemo(
    () =>
      worktreeChangesMessages({
        snapshot,
        savedReadPending: saved.isPending,
        savedReadFailed: saved.isError,
        refreshPending: refresh.isPending,
        refreshFailed: refresh.isError,
        refreshStatus: refresh.data?.status,
      }),
    [
      snapshot,
      saved.isPending,
      saved.isError,
      refresh.isPending,
      refresh.isError,
      refresh.data?.status,
    ]
  );
  const layouts = useMemo(() => {
    if (!snapshot) return [];
    return sections.map(section => ({
      section,
      groups: viewMode === 'flat' ? groupWorktreeChangesByDirectory(section.files) : [],
      tree: viewMode === 'tree' ? buildWorktreeChangesTree(section.files) : [],
      repositoryGroups:
        viewMode === 'flat'
          ? (groupWorktreeChangesByRepository(snapshot, section.files)?.map(group => ({
              ...group,
              groups: groupWorktreeChangesByDirectory(group.files),
            })) ?? null)
          : null,
    }));
  }, [snapshot, sections, viewMode]);

  return (
    <Tabs
      value={viewMode}
      onValueChange={value => onViewModeChange(value === 'tree' ? 'tree' : 'flat')}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-2 py-1">
        <TabsList aria-label="File layout" className="h-auto p-0.5 sm:h-8">
          <TabsTrigger
            ref={viewMode === 'flat' ? activeTabRef : undefined}
            value="flat"
            className="h-11 gap-1.5 px-2 text-xs sm:h-7"
          >
            <List aria-hidden="true" className="size-3.5" />
            Flat
          </TabsTrigger>
          <TabsTrigger
            ref={viewMode === 'tree' ? activeTabRef : undefined}
            value="tree"
            className="h-11 gap-1.5 px-2 text-xs sm:h-7"
          >
            <ListTree aria-hidden="true" className="size-3.5" />
            Tree
          </TabsTrigger>
        </TabsList>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Refresh changes"
          title="Refresh changes"
          disabled={saved.isFetching || refresh.isPending}
          onClick={() => mutate()}
          className="h-11 w-11 shrink-0 sm:h-8 sm:w-8"
        >
          <RefreshCw
            aria-hidden="true"
            className={`size-3.5 ${refresh.isPending ? 'animate-spin motion-reduce:animate-none' : ''}`}
          />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {messages.empty && (
          <p role="status" className="text-muted-foreground px-2 py-3 text-xs">
            {messages.empty}
          </p>
        )}
        {(['flat', 'tree'] as const).map(layout => (
          <TabsContent key={layout} value={layout} className="m-0">
            {layout === viewMode &&
              snapshot &&
              layouts.map(({ section, groups, tree, repositoryGroups }) => (
                <section key={section.label} aria-label={section.label} className="mb-3">
                  <h2 className="flex items-center justify-between gap-2 px-2 py-2 text-xs font-medium">
                    {section.label}
                    <span className="text-muted-foreground font-mono tabular-nums">
                      {section.files.length}
                    </span>
                  </h2>
                  {section.files.length === 0 && snapshot.files.length > 0 && (
                    <p className="text-muted-foreground px-2 pb-2 text-xs">No changes.</p>
                  )}
                  {layout === 'flat' &&
                    (repositoryGroups ? (
                      <div className="space-y-3">
                        {repositoryGroups.map(group => (
                          <section key={group.repoFullName} aria-label={group.repoFullName}>
                            <h3
                              className="flex min-w-0 items-center gap-2 px-2 py-1 text-xs font-medium"
                              title={`Changes since the merge base with ${group.baseRef}`}
                            >
                              <GitBranch aria-hidden="true" className="size-3 shrink-0" />
                              <span className="min-w-0 flex-1 truncate">{group.repoFullName}</span>
                              <span className="text-muted-foreground shrink-0 font-mono font-normal tabular-nums">
                                {group.files.length}
                              </span>
                            </h3>
                            {group.truncated && (
                              <p className="text-muted-foreground px-2 text-xs">
                                Partial summary · some files omitted.
                              </p>
                            )}
                            <ChangedFileGroups
                              groups={group.groups}
                              onSelectFile={onSelectFile}
                              activePath={activePath}
                              commentCounts={commentCounts}
                            />
                          </section>
                        ))}
                      </div>
                    ) : (
                      <ChangedFileGroups
                        groups={groups}
                        onSelectFile={onSelectFile}
                        activePath={activePath}
                        commentCounts={commentCounts}
                      />
                    ))}
                  {layout === 'tree' && tree.length > 0 && (
                    <ul aria-label="Changed files">
                      <ChangedFileTree
                        nodes={tree}
                        onSelectFile={onSelectFile}
                        activePath={activePath}
                        commentCounts={commentCounts}
                      />
                    </ul>
                  )}
                </section>
              ))}
          </TabsContent>
        ))}
      </div>

      {(snapshot || messages.notice) && (
        <div className="text-muted-foreground shrink-0 space-y-1 border-t px-3 py-2 text-xs">
          {snapshot && (
            <div className="flex min-w-0 items-center gap-2">
              <GitBranch aria-hidden="true" className="size-3 shrink-0" />
              {snapshot.repositories && snapshot.repositories.length > 1 ? (
                <span className="min-w-0 flex-1 truncate">
                  {snapshot.repositories.length} repositories
                </span>
              ) : (
                <code
                  className="min-w-0 flex-1 truncate"
                  title={`Uncommitted changes against HEAD and committed changes since the merge base with ${snapshot.comparison.baseRef}.\nCaptured HEAD: ${snapshot.comparison.head}\nMerge base: ${snapshot.comparison.mergeBase}`}
                >
                  Base branch: {formatWorktreeChangesBaseBranch(snapshot.comparison.baseRef)}
                </code>
              )}
              <time
                className="shrink-0 whitespace-nowrap"
                dateTime={snapshot.capturedAt}
                title={`Last saved ${new Date(snapshot.capturedAt).toLocaleString()}`}
              >
                {formatDistanceToNow(new Date(snapshot.capturedAt), { addSuffix: true })}
              </time>
            </div>
          )}
          <div role="status" aria-live="polite">
            {snapshotMeta.baseRefFallback && (
              <p>
                Base branch <code>{snapshotMeta.baseRefFallback.requested}</code> no longer exists;
                comparing with <code>{snapshotMeta.baseRefFallback.used}</code>.
              </p>
            )}
            {messages.notice && <p>{messages.notice}</p>}
            {snapshot?.truncated && <p>Partial summary · some files omitted.</p>}
          </div>
        </div>
      )}
    </Tabs>
  );
});
