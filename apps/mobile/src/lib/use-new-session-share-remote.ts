import { type RefObject, useCallback, useRef } from 'react';
import { type ModelSelection } from '@kilocode/cloud-agent-sdk';

import { type AgentMode } from '@/components/agents/mode-selector';
import { useRemoteSpawnDispatch } from '@/components/agents/use-remote-spawn-dispatch';
import { type AgentAttachment } from '@/lib/agent-attachments/agent-attachment-types';
import { type InstancePickerInstance } from '@/lib/picker-bridge';
import { buildComposerSharePayload } from '@/lib/share-submit-params';

type InstancesRefetch = () => Promise<{
  data: { instances: InstancePickerInstance[] } | undefined;
}>;

type UseNewSessionShareRemoteArgs = {
  organizationId: string | undefined;
  mode: AgentMode;
  runOnInstance: InstancePickerInstance | null;
  setRunOnInstance: (next: InstancePickerInstance | null) => void;
  refetchInstances: InstancesRefetch;
  instanceList: InstancePickerInstance[];
  /**
   * When the cached `instanceList` was last fetched, forwarded to
   * `useRemoteSpawnDispatch` so a fresh list can skip the pre-spawn refetch.
   */
  instancesDataUpdatedAt?: number;
  /** Relative launch folder from the folder picker (`""` = launch directory). */
  folderPath: string;
  /** Live composer draft owned by `useNewSessionCreator`. */
  promptRef: RefObject<string>;
  /** Live attachment list owned by `useAgentAttachmentUpload`. */
  attachments: AgentAttachment[];
  selection?: ModelSelection;
  /**
   * Invoked when a remote spawn passes voice settlement and admission and
   * commits to a spawn attempt; forwarded to `useRemoteSpawnDispatch`. The
   * route uses it to arm draft clearing.
   */
  onSpawnAdmitted?: () => void;
  /**
   * Invoked when a committed spawn settles without navigating (retryable or
   * non-retryable); forwarded to `useRemoteSpawnDispatch`. The route uses it
   * to re-arm the discard confirm after a failed spawn.
   */
  onSpawnFailed?: () => void;
  /**
   * Kilo session id the continue form clones from. Forwarded to
   * `useRemoteSpawnDispatch` so the CLI import carries it on the wire.
   */
  cloneFromKiloSessionId?: string | null;
  /** Inclusive fork cut; forwarded to `useRemoteSpawnDispatch`. */
  cloneUpToMessageId?: string | null;
  /** A forked user message's text for the new composer; forwarded to `useRemoteSpawnDispatch`. */
  forkPrefillText?: string | null;
  /**
   * Invoked with an inline failure i18n key when a clone/import spawn fails
   * non-retryably. Forwarded to `useRemoteSpawnDispatch`.
   */
  onCloneImportFailure?: (key: string) => void;
  /**
   * Invoked right before a clone/import spawn navigates on success. Forwarded
   * to `useRemoteSpawnDispatch`; the route arms its busy leave-lock bypass here.
   */
  onSpawnReady?: () => void;
  /**
   * Invoked with the spawned session id on a `ready` spawn. Forwarded to
   * `useRemoteSpawnDispatch`; the new-session screen links a to-do start.
   */
  onSpawnSucceeded?: (sessionId: string) => void;
};

/**
 * Wires remote spawn dispatch for the new-session screen and gives it a
 * press-time snapshot of the composer, so a spawned CLI session receives the
 * same text and files through the existing share prefill path.
 */
export function useNewSessionShareRemote({
  organizationId,
  mode,
  runOnInstance,
  setRunOnInstance,
  refetchInstances,
  instanceList,
  instancesDataUpdatedAt,
  folderPath,
  promptRef,
  attachments,
  selection,
  onSpawnAdmitted,
  onSpawnFailed,
  cloneFromKiloSessionId,
  cloneUpToMessageId,
  forkPrefillText,
  onCloneImportFailure,
  onSpawnReady,
  onSpawnSucceeded,
}: UseNewSessionShareRemoteArgs) {
  // Render-time ref assignment, the same pattern `share-prefill.ts:80` and
  // `share-gate-sheet.tsx:91` use, so the snapshot callback stays stable
  // while always reading the current list.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  const getSubmitPayload = useCallback(
    () =>
      // Clone entry (a Continue form) has no composer: the submit payload must
      // be null so the CLI import's success navigation carries no shareId or
      // autoSend. The ordinary remote spawn keeps the composer snapshot.
      cloneFromKiloSessionId
        ? null
        : buildComposerSharePayload({
            text: promptRef.current,
            attachments: attachmentsRef.current,
          }),
    [promptRef, cloneFromKiloSessionId]
  );

  const remoteSpawn = useRemoteSpawnDispatch({
    organizationId,
    mode,
    selection,
    runOnInstance,
    setRunOnInstance,
    refetchInstances,
    instanceList,
    instancesDataUpdatedAt,
    directory: folderPath || undefined,
    getSubmitPayload,
    onSpawnAdmitted,
    onSpawnFailed,
    cloneFromKiloSessionId,
    cloneUpToMessageId,
    forkPrefillText,
    onCloneImportFailure,
    onSpawnReady,
    onSpawnSucceeded,
  });

  return { remoteSpawn, handleRunOnInstanceChange: remoteSpawn.onChangeRunOnInstance };
}
