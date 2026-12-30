import { z } from 'zod';
import { worktreeChangesScopeSchema } from '@kilocode/worker-utils/cloud-agent-worktree-changes';

export const CHAT_TAB_ID = 'chat' as const;

export type TerminalTabId = `terminal:${string}`;
export type FileTabId = `file:${string}`;
export type WorkspaceTabId = typeof CHAT_TAB_ID | TerminalTabId | FileTabId;
export const WORKTREE_FILE_VIEW_MODES = ['diff', 'expanded', 'preview'] as const;
export type WorktreeFileViewMode = (typeof WORKTREE_FILE_VIEW_MODES)[number];

export const WORKSPACE_TAB_SCOPE_KINDS = ['worktree', 'session'] as const;
export type WorkspaceTabScopeKind = (typeof WORKSPACE_TAB_SCOPE_KINDS)[number];
export const workspaceTabScopeSchema = z
  .string()
  .regex(new RegExp(`^(?:${WORKSPACE_TAB_SCOPE_KINDS.join('|')}):.+$`));
export const fileModeSchema = z.enum(WORKTREE_FILE_VIEW_MODES);
export const terminalTabSchema = z.object({
  id: z.string(),
  title: z.string(),
  cloudAgentSessionId: z.string(),
  /** The PTY the tab shows, so that a page load attaches to it again. */
  ptyId: z.string().optional(),
});
export const fileTabSchema = z.object({
  path: z.string(),
  scope: worktreeChangesScopeSchema.optional(),
  mode: fileModeSchema.optional(),
});
export const workspaceTabsStateSchema = z.object({
  activeTabId: z.string(),
  terminals: z.array(terminalTabSchema),
  files: z.array(fileTabSchema),
  nextTerminalNumber: z.number(),
});

export type TerminalWorkspaceTab = z.infer<typeof terminalTabSchema>;
export type FileWorkspaceTab = z.infer<typeof fileTabSchema>;
export type StoredWorkspaceTabsState = z.infer<typeof workspaceTabsStateSchema>;
export type WorkspaceTabsState = Omit<StoredWorkspaceTabsState, 'activeTabId'> & {
  activeTabId: WorkspaceTabId;
};

export function terminalTabId(terminalId: string): TerminalTabId {
  return `terminal:${terminalId}`;
}

export function fileTabId(path: string, scope?: FileWorkspaceTab['scope']): FileTabId {
  return scope === undefined
    ? `file:${encodeURIComponent(path)}`
    : `file:${scope}:${encodeURIComponent(path)}`;
}

export function terminalIdFromTabId(tabId: WorkspaceTabId): string | null {
  if (!tabId.startsWith('terminal:')) return null;
  return tabId.slice('terminal:'.length);
}

function workspaceTabScope(kind: WorkspaceTabScopeKind, id: string): string {
  return `${kind}:${id}`;
}

export function getWorkspaceTabScope(
  worktreeId: string | null | undefined,
  kiloSessionId: string | null | undefined
): string | null {
  if (worktreeId) return workspaceTabScope(WORKSPACE_TAB_SCOPE_KINDS[0], worktreeId);
  if (kiloSessionId) return workspaceTabScope(WORKSPACE_TAB_SCOPE_KINDS[1], kiloSessionId);
  return null;
}

export function createWorkspaceTabsState(): WorkspaceTabsState {
  return {
    activeTabId: CHAT_TAB_ID,
    terminals: [],
    files: [],
    nextTerminalNumber: 1,
  };
}

export function resetWorkspaceTabs(_state: WorkspaceTabsState): WorkspaceTabsState {
  return createWorkspaceTabsState();
}

export function addTerminalTab(
  state: WorkspaceTabsState,
  terminalId: string,
  cloudAgentSessionId: string
): WorkspaceTabsState {
  const title = `Terminal ${state.nextTerminalNumber}`;

  return {
    ...state,
    activeTabId: terminalTabId(terminalId),
    terminals: [...state.terminals, { id: terminalId, title, cloudAgentSessionId }],
    nextTerminalNumber: state.nextTerminalNumber + 1,
  };
}

export function setTerminalTabPty(
  state: WorkspaceTabsState,
  terminalId: string,
  ptyId: string | null
): WorkspaceTabsState {
  const terminal = state.terminals.find(tab => tab.id === terminalId);
  if (!terminal || terminal.ptyId === (ptyId ?? undefined)) return state;

  return {
    ...state,
    terminals: state.terminals.map(tab => {
      if (tab.id !== terminalId) return tab;
      const { ptyId: _previous, ...rest } = tab;
      return ptyId === null ? rest : { ...rest, ptyId };
    }),
  };
}

export function openFileTab(
  state: WorkspaceTabsState,
  path: string,
  scope?: FileWorkspaceTab['scope']
): WorkspaceTabsState {
  const activeTabId = fileTabId(path, scope);
  if (state.files.some(tab => tab.path === path && tab.scope === scope)) {
    return state.activeTabId === activeTabId ? state : { ...state, activeTabId };
  }

  return {
    ...state,
    activeTabId,
    files: [...state.files, { path, ...(scope === undefined ? {} : { scope }) }],
  };
}

export function setFileTabMode(
  state: WorkspaceTabsState,
  path: string,
  mode: WorktreeFileViewMode,
  scope?: FileWorkspaceTab['scope']
): WorkspaceTabsState {
  const file = state.files.find(tab => tab.path === path && tab.scope === scope);
  if (!file || file.mode === mode) return state;

  return {
    ...state,
    files: state.files.map(tab =>
      tab.path === path && tab.scope === scope ? { ...tab, mode } : tab
    ),
  };
}

export function selectWorkspaceTab(
  state: WorkspaceTabsState,
  activeTabId: string
): WorkspaceTabsState {
  if (state.activeTabId === activeTabId) return state;
  if (activeTabId === CHAT_TAB_ID) return { ...state, activeTabId };

  const terminal = state.terminals.find(tab => terminalTabId(tab.id) === activeTabId);
  if (terminal) return { ...state, activeTabId: terminalTabId(terminal.id) };

  const file = state.files.find(tab => fileTabId(tab.path, tab.scope) === activeTabId);
  return file ? { ...state, activeTabId: fileTabId(file.path, file.scope) } : state;
}

function activeTabAfterClose(
  state: WorkspaceTabsState,
  closedTabId: TerminalTabId | FileTabId
): WorkspaceTabId {
  if (state.activeTabId !== closedTabId) return state.activeTabId;

  const tabIds = [
    ...state.terminals.map(tab => terminalTabId(tab.id)),
    ...state.files.map(tab => fileTabId(tab.path, tab.scope)),
  ];
  const closedIndex = tabIds.indexOf(closedTabId);
  return tabIds[closedIndex - 1] ?? tabIds[closedIndex + 1] ?? CHAT_TAB_ID;
}

export function closeTerminalTab(
  state: WorkspaceTabsState,
  terminalId: string
): WorkspaceTabsState {
  if (!state.terminals.some(tab => tab.id === terminalId)) return state;

  const terminals = state.terminals.filter(tab => tab.id !== terminalId);
  return {
    ...state,
    activeTabId: activeTabAfterClose(state, terminalTabId(terminalId)),
    terminals,
    nextTerminalNumber:
      terminals.length === 0 && state.activeTabId !== CHAT_TAB_ID ? 1 : state.nextTerminalNumber,
  };
}

export function closeFileTab(
  state: WorkspaceTabsState,
  path: string,
  scope?: FileWorkspaceTab['scope']
): WorkspaceTabsState {
  if (!state.files.some(tab => tab.path === path && tab.scope === scope)) return state;

  return {
    ...state,
    activeTabId: activeTabAfterClose(state, fileTabId(path, scope)),
    files: state.files.filter(tab => tab.path !== path || tab.scope !== scope),
  };
}
