import { type RefObject } from 'react';

import {
  type NewSessionRepository,
  type RepositoryGroup,
  type RepositoryPlatform,
} from '@/components/agents/new-session-repository-state';
import { type StackedRepositorySelection } from '@/components/agents/new-session-repository-section';
import { type CloudCreateFailure } from '@/components/agents/use-new-session-creator';
import { type NewSessionEligibilityNoticeProps } from '@/components/agents/new-session-eligibility-notice';
import { type RemoteSpawnFailure } from '@/components/agents/use-remote-spawn-dispatch';
import { type AgentMode } from '@/components/agents/mode-selector';
import { type ModelSelectionFailure } from '@/components/agents/new-session-prompt-types';
import { type EffectiveAgentProfile } from '@/components/agents/use-effective-agent-profile';
import { type ModeOption } from '@/components/agents/mode-normalize';
import {
  type AgentAttachment,
  type AgentAttachmentCandidate,
  type AttachmentMoveDirection,
} from '@/lib/agent-attachments/use-agent-attachment-upload';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { type InstancePickerInstance, type ModelPickerSelection } from '@/lib/picker-bridge';
import { type TrialRefusalAction } from '@/lib/trial-refusal';

/**
 * The New session screen body's contract, extracted beside the component so the
 * form file stays under the repo's max-lines cap; the shape is unchanged.
 */
export type NewSessionConfigureFormProps = {
  // Prompt / model / attachments (Cloud Agent only).
  attachments: AgentAttachment[];
  attachmentMax: number;
  isCreating: boolean;
  isModelsError: boolean;
  isLoadingModels: boolean;
  mode: AgentMode;
  model: string;
  variant: string;
  modelOptions: (ModelOption | SessionModelOption)[];
  /** The organization-default read's failure while no model is selected, or null. */
  modelSelectionFailure?: ModelSelectionFailure | null;
  onChangeText: (text: string) => void;
  onModeChange: (mode: AgentMode) => void;
  onModelSelect: (modelId: string, variant: string, pickerSelection?: ModelPickerSelection) => void;
  /** Custom mode options shown under the built-ins in the mode picker. */
  customOptions?: ModeOption[];
  /** Locks the model picker to the pinned agent model (Cloud Agent only). */
  modelLocked?: boolean;
  /** Agent name shown in the locked model chip's accessibility label. */
  modelLockLabel?: string;
  onAddAttachment: () => void;
  onRemoveAttachment: (id: string) => void;
  onRetryAttachment: (id: string) => void;
  onMoveAttachment: (id: string, direction: AttachmentMoveDirection) => void;
  onReorderAttachments: (fromIndex: number, toIndex: number) => void;
  onRefetchModels: () => void;
  onPrefillAttachments: (candidates: AgentAttachmentCandidate[]) => Promise<void>;
  shareId: string | undefined;
  voiceInputSettlerRef: RefObject<(() => Promise<boolean>) | null>;
  initialPrompt?: string;
  // Run target.
  showRunOnSelector: boolean;
  runOnInstance: InstancePickerInstance | null;
  instanceList: InstancePickerInstance[];
  isLoadingInstances: boolean;
  isFetchingInstances: boolean;
  onRefreshInstances: () => void;
  onChangeRunOnInstance: (next: InstancePickerInstance | null) => void;
  /**
   * The computer target is selected with no computer bound yet (the tour's
   * computer path with zero connected computers): the selector shows the
   * no-computer copy instead of the Cloud Agent label until one connects.
   */
  pendingComputer?: boolean;
  showInstanceDisconnectedNote: boolean;
  // Launch folder (remote CLI only). `""` means the launch directory.
  folderPath: string;
  onChangeFolderPath: (path: string) => void;
  /** Continue-form inline reason shown under "Run on" (e.g. an incapable CLI or a failed clone/import). */
  runOnInlineNote?: string | null;
  /** True for the Continue clone entry: hides Changes and Environment. */
  isCloneEntry?: boolean;
  /**
   * Whether the composer takes focus when the screen opens. The screen body
   * resolves it from the run target and the current repository selection
   * (`shouldAutoFocusNewSessionPrompt`), so an entry that still needs a
   * repository keeps the keyboard down.
   */
  autoFocusPrompt?: boolean;
  // Repository (Cloud Agent only).
  groups: RepositoryGroup[];
  isRetrying: boolean;
  /**
   * Whether the repository section's final height is known: every provider query
   * has answered, the persisted connect-card collapse list and the repository
   * draft have loaded, and the selection the cards depend on is settled. The
   * provider cards and the rows below the section paint on this signal together,
   * because a card's height is data-dependent and would otherwise push the rows
   * below it after the form has settled.
   */
  repositoryRegionSettled: boolean;
  onChangeRepo: (fullName: string) => void;
  onConnectProvider: (platform: RepositoryPlatform) => void;
  /**
   * The provider whose connect flow is running, or null. Its own open control
   * stays busy from the tap until the flow ends: the flow's first step is a
   * network round trip, and a control with no busy state reads as inert there.
   */
  connectingProvider?: RepositoryPlatform | null;
  onRefreshRepos: () => void;
  repositories: NewSessionRepository[];
  /** Recently used rows, threaded to the picker's "Recently used" section. */
  recents: NewSessionRepository[];
  selectedRepo: string;
  /** The route's organization scope; `undefined` is a personal session. */
  organizationId: string | undefined;
  /** An active stacked target locks the repository to its parent workspace. */
  stackedRepository?: StackedRepositorySelection | null;
  // Environment profile (Cloud Agent only).
  profile: EffectiveAgentProfile | null;
  isProfileLoading: boolean;
  isProfileError: boolean;
  onRetryProfile: () => void;
  // Commit choice (Cloud Agent only).
  autoCommit: boolean;
  onAutoCommitChange: (next: boolean) => void;
  // Start.
  isSpawningRemote: boolean;
  isStartDisabled: boolean;
  /**
   * One line naming why Start is unavailable when the missing repository blocks
   * it (translated), or null when no such reason applies.
   */
  startBlockedReason?: string | null;
  /**
   * The footer recovery action for `startBlockedReason` — open the provider
   * connect flow, or force-refresh the repository lists — or null when the
   * reason needs no footer control.
   */
  startBlockedAction?: { label: string; onPress: () => void; isBusy?: boolean } | null;
  onStartSession: () => void;
  /** The last cloud-create rejection, or null before one. */
  cloudCreateError?: CloudCreateFailure | null;
  /** Re-runs the cloud create with the same draft (the retryable recovery). */
  onRetryCloudCreate?: () => void;
  /**
   * The organization subscription gate's refusal for a remote start under the
   * selected account (translated), or null when the account may start. The
   * form knows the verdict before the press, so it renders under the composer
   * instead of in the pinned footer: an explanation there never takes height
   * from the fields below it, and Start is disabled while it is shown.
   */
  planRefusal?: string | null;
  /**
   * The step the plan refusal offers, or omitted when its reader can only name
   * the person who can end the state. The caller owns the role read (the body
   * asks `useTrialRefusalAction`), so this form renders the reader it is handed
   * and a fixture can paint either one.
   */
  planRefusalAction?: TrialRefusalAction;
  /**
   * The Cloud Agent limited-access notice data, or null/omitted when the
   * balance is unknown, eligible, or the target is remote.
   */
  eligibilityNotice?: NewSessionEligibilityNoticeProps | null;
  /** The remote spawn's settled or timed-out failure, or null before one. */
  remoteSpawnFailure?: RemoteSpawnFailure | null;
  /** Re-runs the remote spawn with the same draft (the retryable recovery). */
  onRetryRemoteSpawn?: () => void;
};
