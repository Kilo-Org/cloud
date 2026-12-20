import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type AgentMode } from '@/components/agents/mode-selector';
import { type ModeOption } from '@/components/agents/mode-normalize';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

export type ModelPickerSelection = {
  option: SessionModelOption;
  variant: string;
};

export type ModelPickerSelectionScope = {
  sessionId: string;
  ownerConnectionId: string | null;
  protocol: 'unknown' | 'legacy' | 'v1';
  catalogGenerationIdentity: object | null;
};

export type ModelPickerBridge = {
  options: SessionModelOption[];
  currentValue: string;
  currentVariant: string;
  /**
   * Whether the caller keeps the thinking effort it picks. A caller that stores
   * only the model id cannot, so the picker leaves the effort chips out for it
   * and treats a model tap as the whole selection: offering a choice the caller
   * must drop would discard the user's pick without saying so.
   */
  acceptsVariant: boolean;
  selectionScope: ModelPickerSelectionScope;
  isSelectionCurrent: (scope: ModelPickerSelectionScope) => boolean;
  onSelect: (selection: ModelPickerSelection) => void;
  /** Refetches the catalog the picker lists; the zero-row state offers it as Retry. */
  retryCatalog?: () => void;
};

export function areModelPickerSelectionScopesEqual(
  left: ModelPickerSelectionScope,
  right: ModelPickerSelectionScope
): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.ownerConnectionId === right.ownerConnectionId &&
    left.protocol === right.protocol &&
    left.catalogGenerationIdentity === right.catalogGenerationIdentity
  );
}

export type ModePickerBridge = {
  currentValue: AgentMode;
  onSelect: (mode: AgentMode) => void;
  customOptions?: ModeOption[];
};

export type RepoPlatform = 'github' | 'gitlab' | 'bitbucket';

/** i18n key for each repository provider's display name (rows, closed selector, and group headers). */
export const REPO_PLATFORM_LABEL_KEYS = {
  github: 'common.github',
  gitlab: 'common.gitlab',
  bitbucket: 'agentChat.repoPicker.platformBitbucket',
} satisfies Record<RepoPlatform, string>;

export type RepoOption = {
  platform: RepoPlatform;
  fullName: string;
  isPrivate: boolean;
  workspaceUuid?: string;
  repositoryUuid?: string;
};

export type RepoPickerSection = {
  key: 'recents' | RepoPlatform;
  /** i18n key the picker resolves for the section header. */
  titleKey: string;
  repos: RepoOption[];
};

export type RepoPickerBridge = {
  repositories: RepoOption[];
  /** Grouped sections (recents, then providers) shown when the search box is empty. */
  sections: RepoPickerSection[];
  /**
   * The organization scope the rows were loaded under; `null` is personal.
   * The picker keys its Bitbucket organization-only note on THIS, not on the
   * app's globally selected organization: a Continue screen opened with a
   * session's organization must not be described by the global selection.
   */
  organizationId: string | null;
  currentValue: string;
  onSelect: (repo: string) => void;
};

/**
 * Bridge for the new-session branch picker. `onSelect` receives the picked
 * branch NAME; the trigger's closure decides default-vs-override, so the
 * route stays display-only.
 */
export type BranchPickerBridge = {
  branches: string[];
  /** The provider's default branch; its row carries the "Default" label. */
  defaultBranch: string | null;
  /** The branch the trigger row shows as selected (override or default). */
  selectedBranch: string | null;
  /** The provider holds more branches than `branches` includes. */
  truncated: boolean;
  onSelect: (branch: string) => void;
};

/** The complete normalized router row, including all advertised capabilities. */
export type InstancePickerInstance =
  inferRouterOutputs<MobileRouter>['activeSessions']['listInstances']['instances'][number];

export type InstancePickerBridge = {
  instances: InstancePickerInstance[];
  currentValue: InstancePickerInstance | null;
  /**
   * The computer target is selected with no computer bound yet (the tour's
   * computer path with zero connected computers): the picker shows neither
   * row checked, since the Cloud Agent default is not the current target.
   */
  pendingComputer?: boolean;
  onSelect: (instance: InstancePickerInstance | null) => void;
};

/**
 * The workspace a new session can stack on. `worktreeId` is the server's
 * worktree identity; `name` is the row's display label and `branch` is the
 * parent branch the new session's base will follow.
 */
export type StackedWorkspaceTarget = {
  worktreeId: string;
  name: string;
  branch: string | null;
};

/** Bridge for the new-session workspace picker route. */
export type WorkspacePickerBridge = {
  organizationId: string | undefined;
  currentWorktreeId: string | null;
  onSelect: (target: StackedWorkspaceTarget) => void;
};

/**
 * Bridge for the new-session profile picker. `selectedOverrideProfileId` is the
 * pick the form already holds (null for the effective default), and
 * `repoBindingProfileId` is the base layer when the caller knows the target
 * repo. The picker re-queries its scope so the list is fresh and a failure can
 * offer Retry.
 */
export type ProfilePickerBridge = {
  organizationId: string | undefined;
  selectedOverrideProfileId: string | null;
  repoBindingProfileId: string | null;
  onSelect: (id: string | null) => void;
};

/**
 * Bridge for the new-session folder picker. `currentPath` is `""` at launch
 * (the CLI's launch directory) and a relative path once the user has drilled
 * into — and confirmed — a child directory. `onSelect` reports that path back
 * to the form, which passes it as `create_session.directory`.
 */
export type FolderPickerBridge = {
  connectionId: string;
  projectName: string;
  currentPath: string;
  onSelect: (path: string) => void;
};

/**
 * Bridge for the shared account picker route. The caller owns the membership
 * rows and the pick; the route only renders them, so every surface that opens
 * the account picker presents the same sheet with its own list.
 */
export type ContextPickerBridge = {
  /** Account labels in list order; a row's index is its selection index. */
  options: string[];
  /** The row that carries the check mark, or -1 when nothing is listed for it. */
  currentIndex: number;
  onSelect: (index: number) => void;
};

type LanguagePickerBridge = {
  beforeReload?: () => Promise<void>;
  onApplied?: () => void;
};

let languageBridge: LanguagePickerBridge | null = null;

export function resolveModelPickerSelection(
  bridge: Pick<ModelPickerBridge, 'options'>,
  value: string,
  variant: string
): ModelPickerSelection | null {
  const option = bridge.options.find(candidate => candidate.id === value);
  if (!option) {
    return null;
  }

  return {
    option,
    variant: option.variants.includes(variant) ? variant : (option.variants[0] ?? ''),
  };
}

/**
 * Commits a pick the caller already resolved. The picker resolves a row press
 * once, against the catalog it drew, so the commit does not look the model up
 * again in a bridge whose catalog may have changed under the open sheet. Only
 * the scope is checked again: a scope that moved on makes the answer belong to
 * a conversation this pick was not made for.
 */
export function commitResolvedModelPickerSelection(
  bridge: Pick<ModelPickerBridge, 'selectionScope' | 'isSelectionCurrent' | 'onSelect'>,
  selection: ModelPickerSelection
): boolean {
  if (!bridge.isSelectionCurrent(bridge.selectionScope)) {
    return false;
  }

  bridge.onSelect(selection);
  return true;
}

export function commitModelPickerSelection(
  bridge: Pick<ModelPickerBridge, 'options' | 'selectionScope' | 'isSelectionCurrent' | 'onSelect'>,
  value: string,
  variant: string
): boolean {
  const selection = resolveModelPickerSelection(bridge, value, variant);
  if (!selection) {
    return false;
  }

  return commitResolvedModelPickerSelection(bridge, selection);
}

export function setLanguagePickerBridge(bridge: LanguagePickerBridge) {
  languageBridge = bridge;
}

export function getLanguagePickerBridge() {
  return languageBridge;
}

export function clearLanguagePickerBridge() {
  languageBridge = null;
}
