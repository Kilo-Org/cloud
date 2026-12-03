'use client';

import { ComposerPrimitive, useAui, useAuiState } from '@assistant-ui/react';
import {
  ownsSubmittedDraft,
  canRestoreSubmittedDraft,
  canRestoreFailedPrompt,
  type SubmittedDraft,
} from './composer-bridge';
import type { KeyboardEvent } from 'react';
import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { toast } from 'sonner';
import { Button as UIButton } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverAnchor } from '@/components/ui/popover';
import { Command, CommandList, CommandItem, CommandEmpty } from '@/components/ui/command';
import { Send, Square, Paperclip, Upload, LoaderCircle } from 'lucide-react';
import type { SlashCommand } from '@/lib/cloud-agent/slash-commands';
import { cn } from '@/lib/utils';
import { Skeleton } from '@/components/ui/skeleton';
import { useSlashCommandAutocomplete } from '@/hooks/useSlashCommandAutocomplete';
import { BrowseCommandsDialog } from '../BrowseCommandsDialog';
import type { ModeOption } from '@/components/shared/ModeCombobox';
import { CloudAgentModeCombobox } from '../CloudAgentModeCombobox';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { formatShortModelDisplayName } from '@/lib/format-model-name';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { VariantCombobox } from '@/components/shared/VariantCombobox';
import { thinkingEffortLabel } from '@/lib/code-reviews/core/model-variants';
import { Brain } from 'lucide-react';
import { MobileToolbarPopover } from '../MobileToolbarPopover';
import { AttachmentPreviewStrip } from '../AttachmentPreviewStrip';
import {
  AutoModelPreviewButton,
  AutoModelPreviewDock,
} from '../auto-model-preview/AutoModelPreview';
import { useAutoModelPreview } from '../auto-model-preview/useAutoModelPreview';
import {
  useCloudAgentAttachmentUpload,
  type CloudAgentAttachmentFile,
  type UseCloudAgentAttachmentUploadOptions,
} from '@/hooks/useCloudAgentAttachmentUpload';
import {
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_PROMPT_MAX_LENGTH,
  type CloudAgentAttachments,
} from '@/lib/cloud-agent/constants';
import type { AgentMode } from '../types';
import {
  acceptedSubmissionAttachmentIdsToRemove,
  getChatInputPresentationCommands,
  isWorktreeNewChatCommand,
  shouldRejectAttachedSlashCommand,
} from '../chat-input-attachments';
import {
  revokeComposerSnapshotPreviews,
  saveComposerSnapshot,
  takeComposerSnapshot,
  COMPOSER_SNAPSHOT_LIMIT,
  type ComposerSnapshot,
} from '../composer-snapshots';

const DEFAULT_CONVERSATION_KEY = 'default';

/**
 * A restored attachment whose upload was interrupted by a conversation switch
 * cannot be resumed without a new object key, so surface it as an error the
 * user can remove or re-add instead of a silently stuck "uploading" row.
 */
function normalizeRestoredAttachments(
  attachments: readonly CloudAgentAttachmentFile[]
): CloudAgentAttachmentFile[] {
  return attachments.map(attachment =>
    attachment.status === 'processing' ||
    attachment.status === 'pending' ||
    attachment.status === 'uploading'
      ? { ...attachment, status: 'error', error: 'Upload interrupted' }
      : attachment
  );
}

type CloudComposerProps = {
  onSend: (message: string, attachments?: CloudAgentAttachments) => Promise<boolean>;
  /**
   * Invoked when the user submits a slash command (input starts with `/<name>`
   * and `<name>` matches a known entry in `slashCommands`). When omitted or
   * the input doesn't match a known command, the input is forwarded to
   * `onSend` as plain text instead.
   */
  onSendCommand?: (
    command: string,
    args: string,
    attachments?: CloudAgentAttachments
  ) => Promise<boolean>;
  onNewChat?: () => boolean;
  onStop?: () => void;
  canInterrupt?: boolean;
  canRetryStop?: boolean;
  disabled?: boolean;
  textareaDisabled?: boolean;
  toolbarDisabled?: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  isStreaming?: boolean;
  /** Environment preparation runs without an agent turn; Stop still applies. */
  isPreparing?: boolean;
  placeholder?: string;
  /** Why sending waits while typing is open, such as a chat that still loads; shown on the send button. */
  sendUnavailableReason?: string;
  slashCommands?: SlashCommand[];
  /** Options passed to the Cloud Agent attachment uploader. */
  attachmentUploadOptions: UseCloudAgentAttachmentUploadOptions;
  /** Whether this composer can submit file attachments through its active transport. */
  attachmentsEnabled?: boolean;
  /** Current mode for the toolbar */
  mode?: AgentMode;
  /** Current model for the toolbar */
  model?: string;
  /** Available model options for the toolbar */
  modelOptions?: ModelOption[];
  /** Optional model option pinned above regular gateway models. */
  pinnedModelOption?: ModelOption;
  /** Whether models are loading */
  isLoadingModels?: boolean;
  onModelPickerIntent?: () => void;
  /** Callback when mode changes */
  onModeChange?: (mode: AgentMode) => void;
  /** Callback when model changes */
  onModelChange?: (model: string) => void;
  /** Current variant for the toolbar */
  variant?: string;
  /** Callback when variant changes */
  onVariantChange?: (variant: string) => void;
  /** Available variant keys for the current model */
  availableVariants?: string[];
  /** Whether to show the toolbar (hide when no active session) */
  showToolbar?: boolean;
  /** Restore a failed prompt only when this composer owns the submitted draft. */
  initialValue?: string;
  /**
   * A failed send the server accepted after all. The composer restored the text
   * from `initialValue`/its own failed submission; the confirmed message is now
   * in the transcript, so that restored text must leave the input — otherwise it
   * sits in two places and the next Send posts it twice. An edit the reader made
   * after the restore keeps the text as their next message. `sequence` counts
   * deliveries so one record is applied once.
   */
  withdrawnFailedPrompt?: { text: string; sequence: number } | null;
  /** Custom modes exposed by the session's profile stack (shown in picker) */
  customModeOptions?: ModeOption<AgentMode>[];
  /** When true, the model picker is rendered read-only (e.g. agent has a model override). */
  modelPickerDisabled?: boolean;
  /** Explanatory tooltip shown alongside the locked model picker. */
  modelPickerTooltip?: string;
  /** When true, the variant picker is rendered read-only (e.g. agent has a thinking-effort override). */
  variantPickerDisabled?: boolean;
  /** Explanatory tooltip shown alongside the locked variant picker. */
  variantPickerTooltip?: string;
  /**
   * Identity of the conversation this composer edits. A send that settles after
   * the user switched away must not restore its draft or focus into the newly
   * selected chat, so completion is scoped to this key.
   */
  conversationKey?: string;
  /** Enables favorite stars in the model picker. */
  favorites?: boolean;
};

export function CloudComposer({
  onSend,
  onSendCommand,
  onNewChat,
  onStop,
  canInterrupt = false,
  canRetryStop = false,
  disabled = false,
  textareaDisabled = disabled,
  toolbarDisabled = disabled,
  inputRef,
  isStreaming = false,
  isPreparing = false,
  placeholder = 'Type your message...',
  sendUnavailableReason,
  slashCommands = [],
  mode,
  model,
  modelOptions = [],
  pinnedModelOption,
  isLoadingModels = false,
  onModelPickerIntent,
  onModeChange,
  onModelChange,
  variant,
  onVariantChange,
  availableVariants = [],
  showToolbar = false,
  initialValue,
  withdrawnFailedPrompt,
  attachmentUploadOptions,
  attachmentsEnabled = true,
  customModeOptions,
  modelPickerDisabled,
  modelPickerTooltip,
  variantPickerDisabled,
  variantPickerTooltip,
  conversationKey,
  favorites,
}: CloudComposerProps) {
  const aui = useAui();
  const value = useAuiState(state => state.composer.text);
  const revisionsRef = useRef(new Map<string, number>());
  const submissionsRef = useRef(new Map<string, SubmittedDraft>());
  const [pendingSubmissionKeys, setPendingSubmissionKeys] = useState<ReadonlySet<string>>(
    new Set()
  );
  const valueRef = useRef('');
  const attachmentSubmissionPendingRef = useRef<ReadonlySet<string>>(new Set());
  const conversationKeyRef = useRef(conversationKey);
  conversationKeyRef.current = conversationKey;
  const isAttachmentSubmissionPending = pendingSubmissionKeys.has(
    conversationKey ?? DEFAULT_CONVERSATION_KEY
  );
  const isNewChatDraft = isWorktreeNewChatCommand(value.trim(), onNewChat !== undefined);
  const previewModelOptions = useMemo(
    () => (pinnedModelOption ? [pinnedModelOption, ...modelOptions] : modelOptions),
    [modelOptions, pinnedModelOption]
  );
  const autoPreview = useAutoModelPreview({
    prompt: value,
    model,
    models: previewModelOptions,
    agent: mode,
    organizationId: attachmentUploadOptions.organizationId,
    disabled: textareaDisabled || value.length > CLOUD_AGENT_PROMPT_MAX_LENGTH || isNewChatDraft,
    surface: 'cloud_chat',
    draftKey: conversationKey ?? DEFAULT_CONVERSATION_KEY,
  });

  useEffect(() => {
    if (!autoPreview.open) return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      autoPreview.close();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [autoPreview.close, autoPreview.open]);

  const internalTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? internalTextareaRef;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const commandListRef = useRef<HTMLDivElement>(null);

  const writeInputValue = useCallback(
    (nextValue: string) => {
      valueRef.current = nextValue;
      aui.composer().setText(nextValue);
    },
    [aui]
  );
  const setInputValue = useCallback(
    (nextValue: string) => {
      const key = conversationKeyRef.current ?? DEFAULT_CONVERSATION_KEY;
      const revision = (revisionsRef.current.get(key) ?? 0) + 1;
      revisionsRef.current.delete(key);
      revisionsRef.current.set(key, revision);
      writeInputValue(nextValue);
    },
    [writeInputValue]
  );

  const setAttachmentSubmissionPending = useCallback((pending: boolean, key: string) => {
    const next = new Set(attachmentSubmissionPendingRef.current);
    if (pending) next.add(key);
    else next.delete(key);
    attachmentSubmissionPendingRef.current = next;
    setPendingSubmissionKeys(next);
  }, []);
  const hasPendingSubmission = useCallback(
    () =>
      attachmentSubmissionPendingRef.current.has(
        conversationKeyRef.current ?? DEFAULT_CONVERSATION_KEY
      ),
    []
  );

  const attachmentUpload = useCloudAgentAttachmentUpload(attachmentUploadOptions);
  const isAttachmentLimitReached =
    attachmentUpload.attachments.length >= CLOUD_AGENT_ATTACHMENT_MAX_COUNT;

  const composerSnapshotsRef = useRef(new Map<string, ComposerSnapshot>());
  const composerConversationRef = useRef(conversationKey ?? DEFAULT_CONVERSATION_KEY);
  const liveAttachmentsRef = useRef(attachmentUpload.attachments);
  liveAttachmentsRef.current = attachmentUpload.attachments;
  const { replaceAttachments } = attachmentUpload;

  const storeComposerSnapshot = useCallback((key: string, snapshot: ComposerSnapshot) => {
    const shownKey = conversationKeyRef.current ?? DEFAULT_CONVERSATION_KEY;
    const evicted = saveComposerSnapshot(
      composerSnapshotsRef.current,
      key,
      snapshot,
      candidate => candidate === shownKey || attachmentSubmissionPendingRef.current.has(candidate)
    );
    revokeComposerSnapshotPreviews(evicted);
    for (const candidate of revisionsRef.current.keys()) {
      if (
        revisionsRef.current.size > COMPOSER_SNAPSHOT_LIMIT &&
        candidate !== shownKey &&
        !composerSnapshotsRef.current.has(candidate) &&
        !attachmentSubmissionPendingRef.current.has(candidate)
      ) {
        revisionsRef.current.delete(candidate);
        submissionsRef.current.delete(candidate);
      }
    }
  }, []);

  useEffect(() => {
    const snapshots = composerSnapshotsRef.current;
    return () => revokeComposerSnapshotPreviews(snapshots.values());
  }, []);

  // Each conversation keeps its own draft and attachments. Switching away saves
  // them and switching back restores them, so a failed send in one chat is
  // recoverable after visiting another — and a transient `attachmentsEnabled`
  // false never releases a submitted upload's pending-ledger key.
  useEffect(() => {
    const previous = composerConversationRef.current;
    const next = conversationKey ?? DEFAULT_CONVERSATION_KEY;
    if (previous === next) return;
    composerConversationRef.current = next;
    storeComposerSnapshot(previous, {
      text: valueRef.current,
      attachments: liveAttachmentsRef.current,
    });
    const snapshot = takeComposerSnapshot(composerSnapshotsRef.current, next);
    writeInputValue(snapshot?.text ?? '');
    replaceAttachments(normalizeRestoredAttachments(snapshot?.attachments ?? []));
  }, [conversationKey, replaceAttachments, writeInputValue, storeComposerSnapshot]);

  // SDK failure notifications and send settlement share the same revision owner.
  useEffect(() => {
    if (initialValue === undefined) return;
    const key = conversationKey ?? DEFAULT_CONVERSATION_KEY;
    if (
      !canRestoreFailedPrompt(
        submissionsRef.current.get(key),
        key,
        revisionsRef.current.get(key) ?? 0,
        valueRef.current,
        initialValue
      )
    )
      return;
    writeInputValue(initialValue);
    textareaRef.current?.focus();
  }, [initialValue, conversationKey, writeInputValue]);

  // The send turned out to be delivered: withdraw the text this composer put
  // back for it. Only the untouched restore goes — a draft the reader typed
  // after the restore is the next message — and the conversation-scoped
  // snapshot of that failed send goes with it, so switching chats cannot bring
  // the duplicate back.
  const appliedWithdrawnSequenceRef = useRef(0);
  useEffect(() => {
    if (withdrawnFailedPrompt === null || withdrawnFailedPrompt === undefined) return;
    if (withdrawnFailedPrompt.sequence <= appliedWithdrawnSequenceRef.current) return;
    appliedWithdrawnSequenceRef.current = withdrawnFailedPrompt.sequence;
    const key = conversationKey ?? DEFAULT_CONVERSATION_KEY;
    const submission = submissionsRef.current.get(key);
    // The record carries the prompt as it was sent, which is trimmed; the
    // composer may hold it with trailing whitespace from a paste or an IME.
    const restoredText = withdrawnFailedPrompt.text.trim();
    const sameText = (value: string | undefined) =>
      value !== undefined && value.trim() === restoredText;
    const showsRestoredText = sameText(valueRef.current);
    const snapshot = composerSnapshotsRef.current.get(key);
    const snapshotHoldsRestored =
      snapshot !== undefined && sameText(snapshot.text) ? snapshot : undefined;
    if (snapshotHoldsRestored !== undefined) {
      // The snapshot's own previews are revoked by the removal below; deleting
      // it first would only leak the URLs it held.
      composerSnapshotsRef.current.delete(key);
    }
    if (!showsRestoredText) return;
    writeInputValue('');
    // The delivered send owns the files it carried, so the chips this restore
    // put back are removed through the upload hook: that path revokes each
    // preview and releases its pending key, and it leaves chips the reader
    // added afterwards alone.
    if (snapshotHoldsRestored !== undefined) {
      for (const attachment of snapshotHoldsRestored.attachments) {
        attachmentUpload.removeAttachment(attachment.id);
      }
    }
    if (sameText(submission?.text)) {
      submissionsRef.current.delete(key);
    }
  }, [withdrawnFailedPrompt, conversationKey, writeInputValue, attachmentUpload]);

  // Resolve the pinned model's display name from the allowed models list, so the
  // locked-read-only toolbar shows the same label as the ModelCombobox. Falls
  // back to the raw id when the model isn't in the org's allowed list (e.g. an
  // agent pinned a model that was later restricted).
  const lockedModelOption = useMemo(
    () => [pinnedModelOption, ...modelOptions].find(m => m?.id === model),
    [pinnedModelOption, modelOptions, model]
  );
  const lockedModelLabel = lockedModelOption
    ? formatShortModelDisplayName(lockedModelOption.name)
    : model;

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const resize = () => {
      if (textarea.clientWidth === 0) return;
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight, 200)}px`;
    };
    resize();

    if (typeof ResizeObserver === 'undefined') return;
    let previousWidth = textarea.clientWidth;
    const observer = new ResizeObserver(() => {
      const width = textarea.clientWidth;
      if (width === previousWidth) return;
      previousWidth = width;
      resize();
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [value, textareaRef]);

  const sendMessage = useCallback(
    async (message: string) => {
      const trimmed = message.trim();
      if (!trimmed) return false;

      const conversationAtSend = conversationKeyRef.current ?? DEFAULT_CONVERSATION_KEY;
      const submission: SubmittedDraft = {
        conversationKey: conversationAtSend,
        revision: revisionsRef.current.get(conversationAtSend) ?? 0,
        text: message,
        attachmentIds: attachmentUpload.attachments.map(attachment => attachment.id),
      };
      submissionsRef.current.set(conversationAtSend, submission);
      const submittedAttachments = attachmentsEnabled ? [...attachmentUpload.attachments] : [];
      const createsWorktreeChat = isWorktreeNewChatCommand(trimmed, onNewChat !== undefined);

      // `/new` is navigation, not an ordinary send: a temporary send
      // unavailability (busy session, unsaved draft) must not block starting a
      // chat. Its own creation guard dedupes doubles, and the shared checks for
      // read-only/unresolved transports still apply because `onNewChat` is only
      // provided for an eligible worktree session.
      if (!createsWorktreeChat) {
        if (disabled) return false;
        if (trimmed.length > CLOUD_AGENT_PROMPT_MAX_LENGTH) return false;
        if (attachmentSubmissionPendingRef.current.has(conversationAtSend)) return false;
        if (attachmentsEnabled && attachmentUpload.hasUploadingAttachments) return false;
      }

      // Re-match against the trimmed value at submit time, and reject a slash
      // command carrying files BEFORE finalizing the attachment ledger: a
      // client-rejected send must leave its rows pending so the reaper can
      // delete the orphaned objects.
      let accepted = false;
      const slashMatch = onSendCommand
        ? /^\s*\/([\w.-]+)(?:\s+([\s\S]*))?\s*$/.exec(trimmed)
        : null;
      const slashCommand =
        slashMatch && slashCommands?.some(c => c.trigger === slashMatch[1])
          ? { command: slashMatch[1], args: slashMatch[2]?.trim() ?? '' }
          : null;

      if (
        shouldRejectAttachedSlashCommand(
          trimmed,
          slashCommands,
          attachmentsEnabled && attachmentUpload.attachments.length > 0,
          createsWorktreeChat
        )
      ) {
        toast.error('Files cannot be attached to slash commands', {
          description: 'Remove the files or type a plain prompt instead.',
        });
        return false;
      }

      let attachmentsData: CloudAgentAttachments | undefined;
      const hasAttachments = attachmentsEnabled && attachmentUpload.attachments.length > 0;
      // Take the in-flight guard for the whole submission — the link RPC and,
      // for a plain prompt, the send itself. While either is in flight the send
      // button stays disabled and Enter is refused, so a second submit cannot
      // start its own finalize + send. A plain prompt has nothing to finalize:
      // skipping the await lets onSend insert its optimistic row in the same
      // tick as the keypress.
      if (!createsWorktreeChat) setAttachmentSubmissionPending(true, conversationAtSend);
      if (hasAttachments) {
        try {
          attachmentsData = await attachmentUpload.finalizeAttachments();
        } catch (error) {
          setAttachmentSubmissionPending(false, conversationAtSend);
          toast.error('Failed to attach files. Please try again.', {
            description: String(error instanceof Error ? error.message : ''),
          });
          return false;
        }
      }
      // Upload finalization may finish after navigation. Never send into the newly selected session.
      if ((conversationKeyRef.current ?? DEFAULT_CONVERSATION_KEY) !== conversationAtSend) {
        setAttachmentSubmissionPending(false, conversationAtSend);
        return false;
      }
      if (
        ownsSubmittedDraft(
          submission,
          conversationAtSend,
          revisionsRef.current.get(conversationAtSend) ?? 0
        )
      )
        writeInputValue('');
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }

      try {
        if (createsWorktreeChat && onNewChat) {
          accepted = onNewChat();
        } else if (slashCommand && onSendCommand) {
          accepted = await onSendCommand(slashCommand.command, slashCommand.args, attachmentsData);
        } else {
          accepted = await onSend(trimmed, attachmentsData);
        }
        return accepted;
      } finally {
        if (!createsWorktreeChat) setAttachmentSubmissionPending(false, conversationAtSend);
        const currentKey = conversationKeyRef.current ?? DEFAULT_CONVERSATION_KEY;
        if (accepted) {
          if (!createsWorktreeChat) {
            autoPreview.recordPromptSubmitted(model);
          }
          const removeIds = acceptedSubmissionAttachmentIdsToRemove(submittedAttachments, accepted);
          if (removeIds.length > 0) {
            if (currentKey === conversationAtSend) {
              removeIds.forEach(attachmentUpload.removeAttachment);
            } else {
              revokeComposerSnapshotPreviews([
                {
                  text: '',
                  attachments: submittedAttachments.filter(attachment =>
                    removeIds.includes(attachment.id)
                  ),
                },
              ]);
              const existing = composerSnapshotsRef.current.get(conversationAtSend);
              storeComposerSnapshot(conversationAtSend, {
                text: existing?.text ?? '',
                attachments: (existing?.attachments ?? []).filter(
                  attachment => !removeIds.includes(attachment.id)
                ),
              });
            }
          }
        } else {
          // The failed submission's inputs belong to its own conversation: keep
          // them there so returning recovers the original text and files.
          const existing = composerSnapshotsRef.current.get(conversationAtSend);
          const currentText =
            currentKey === conversationAtSend ? valueRef.current : (existing?.text ?? '');
          if (
            canRestoreSubmittedDraft(
              submission,
              revisionsRef.current.get(conversationAtSend) ?? 0,
              currentText
            )
          ) {
            storeComposerSnapshot(conversationAtSend, {
              text: submission.text,
              attachments:
                currentKey === conversationAtSend
                  ? liveAttachmentsRef.current
                  : (existing?.attachments ?? submittedAttachments),
            });
          }
          if (
            currentKey === conversationAtSend &&
            canRestoreSubmittedDraft(
              submission,
              revisionsRef.current.get(conversationAtSend) ?? 0,
              valueRef.current
            )
          ) {
            writeInputValue(submission.text);
            textareaRef.current?.focus();
          }
        }
      }
    },
    [
      attachmentUpload,
      attachmentsEnabled,
      autoPreview,
      disabled,
      model,
      onSend,
      onSendCommand,
      onNewChat,
      setAttachmentSubmissionPending,
      writeInputValue,
      slashCommands,
      storeComposerSnapshot,
    ]
  );

  const handleSend = () => {
    void sendMessage(value);
  };

  const handleStop = () => {
    if (canInterrupt && onStop) {
      onStop();
    }
  };

  const handleSelectCommand = useCallback(
    (command: SlashCommand, autoSend = false) => {
      if (autoSend) {
        void sendMessage(`/${command.trigger}`);
      } else {
        const inserted = `/${command.trigger} `;
        setInputValue(inserted);
        if (textareaRef.current) {
          const end = inserted.length;
          textareaRef.current.setSelectionRange(end, end);
        }
      }

      textareaRef.current?.focus();
    },
    [sendMessage, setInputValue]
  );

  const presentationSlashCommands = useMemo(
    () => getChatInputPresentationCommands(slashCommands, onNewChat !== undefined),
    [slashCommands, onNewChat]
  );

  const {
    showAutocomplete,
    selectedIndex,
    setSelectedIndex,
    filteredCommands,
    handleKeyDown: handleAutocompleteKeyDown,
    setShowAutocomplete,
  } = useSlashCommandAutocomplete({
    value,
    slashCommands: presentationSlashCommands,
    onSelect: handleSelectCommand,
    listRef: commandListRef,
  });

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;

    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      isWorktreeNewChatCommand(valueRef.current, onNewChat !== undefined)
    ) {
      e.preventDefault();
      handleSend();
      return;
    }

    if (handleAutocompleteKeyDown(e)) return;

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleOpenChange = (open: boolean) => {
    // Only allow closing, not opening through Popover's internal logic
    if (!open) {
      setShowAutocomplete(false);
    }
  };

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      if (!attachmentsEnabled || hasPendingSubmission()) return;

      const files = Array.from(e.clipboardData.items)
        .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
        .map(item => item.getAsFile())
        .filter((f): f is File => f !== null);
      if (files.length > 0) {
        attachmentUpload.addFiles(files);
      }
    },
    [attachmentUpload, attachmentsEnabled, hasPendingSubmission]
  );

  const dragHandlers = attachmentsEnabled
    ? {
        onDragEnter: (event: React.DragEvent) => {
          if (hasPendingSubmission()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          attachmentUpload.dragHandlers.onDragEnter(event);
        },
        onDragOver: (event: React.DragEvent) => {
          if (hasPendingSubmission()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          attachmentUpload.dragHandlers.onDragOver(event);
        },
        onDragLeave: attachmentUpload.dragHandlers.onDragLeave,
        onDrop: (event: React.DragEvent) => {
          if (hasPendingSubmission()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          attachmentUpload.dragHandlers.onDrop(event);
        },
      }
    : undefined;

  const hasToolbar =
    showToolbar &&
    onModeChange &&
    onModelChange &&
    (modelOptions.length > 0 || pinnedModelOption || isLoadingModels);

  return (
    <ComposerPrimitive.Root
      onSubmit={event => {
        event.preventDefault();
        handleSend();
      }}
      className="px-[max(1rem,calc(50%_-_27rem))] py-2"
    >
      <AutoModelPreviewDock controller={autoPreview} className="mb-2" />
      <div
        className={cn(
          'relative overflow-hidden bg-muted/30 focus-within:ring-ring rounded-lg border focus-within:ring-2',
          textareaDisabled && !isStreaming && 'opacity-60',
          attachmentsEnabled &&
            !isAttachmentSubmissionPending &&
            attachmentUpload.isDragging &&
            'border-transparent focus-within:ring-0'
        )}
        {...dragHandlers}
      >
        {attachmentsEnabled && !isAttachmentSubmissionPending && attachmentUpload.isDragging && (
          <div
            className={cn(
              'absolute inset-0 z-10 flex items-center justify-center rounded-lg border-2 border-dashed backdrop-blur-[2px]',
              isAttachmentLimitReached
                ? 'border-amber-500/60 bg-amber-500/10'
                : 'border-primary/60 bg-primary/5'
            )}
          >
            <div
              className={cn(
                'flex items-center gap-2 text-sm font-medium',
                isAttachmentLimitReached ? 'text-amber-400' : 'text-primary'
              )}
            >
              <Upload className="h-4 w-4" />
              {isAttachmentLimitReached
                ? `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} files attached`
                : 'Drop files here'}
            </div>
          </div>
        )}
        {attachmentsEnabled && (
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,.txt,.md,.csv"
            multiple
            className="hidden"
            onChange={e => {
              if (e.target.files && !hasPendingSubmission()) {
                attachmentUpload.addFiles(e.target.files);
              }
              e.target.value = '';
            }}
          />
        )}
        {/* Textarea with slash command autocomplete */}
        <Popover open={showAutocomplete} onOpenChange={handleOpenChange}>
          <PopoverAnchor asChild>
            <ComposerPrimitive.Input
              asChild
              submitMode="none"
              addAttachmentOnPaste={false}
              cancelOnEscape={false}
              unstable_focusOnRunStart={false}
              unstable_focusOnScrollToBottom={false}
              unstable_focusOnThreadSwitched={false}
            >
              <textarea
                ref={textareaRef}
                onChange={e => setInputValue(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                placeholder={placeholder}
                disabled={textareaDisabled}
                maxLength={CLOUD_AGENT_PROMPT_MAX_LENGTH}
                className="min-h-10 max-h-[200px] w-full resize-none overflow-y-auto border-0 bg-transparent px-3 pt-3 pb-1 text-base focus:ring-0 focus:outline-none md:text-sm"
                rows={1}
                role="combobox"
                aria-expanded={showAutocomplete}
                aria-autocomplete="list"
                aria-controls="slash-command-list"
              />
            </ComposerPrimitive.Input>
          </PopoverAnchor>
          <PopoverContent
            className="w-[var(--radix-popover-trigger-width)] min-w-[min(300px,calc(100vw-2rem))] p-0"
            side="top"
            align="start"
            sideOffset={4}
            onOpenAutoFocus={e => e.preventDefault()}
          >
            <Command shouldFilter={false} value={filteredCommands[selectedIndex]?.trigger ?? ''}>
              <CommandList
                ref={commandListRef}
                id="slash-command-list"
                role="listbox"
                className="max-h-64 overflow-auto"
              >
                <CommandEmpty>No matching commands</CommandEmpty>
                {filteredCommands.map((cmd, index) => (
                  <CommandItem
                    key={cmd.trigger}
                    value={cmd.trigger}
                    onSelect={() => handleSelectCommand(cmd)}
                    className="flex cursor-pointer flex-col items-start gap-1 px-3 py-2"
                    onMouseEnter={() => setSelectedIndex(index)}
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-medium text-blue-400">
                        /{cmd.trigger}
                      </span>
                      <span className="text-muted-foreground text-sm">{cmd.label}</span>
                    </div>
                    <span className="text-muted-foreground text-xs">{cmd.description}</span>
                  </CommandItem>
                ))}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>

        {value.length >= CLOUD_AGENT_PROMPT_MAX_LENGTH * 0.9 && (
          <p
            className={cn(
              'px-4 pb-1 text-xs',
              value.length >= CLOUD_AGENT_PROMPT_MAX_LENGTH
                ? 'text-red-400'
                : 'text-muted-foreground'
            )}
          >
            {value.length.toLocaleString()} / {CLOUD_AGENT_PROMPT_MAX_LENGTH.toLocaleString()}{' '}
            characters
          </p>
        )}

        {attachmentsEnabled && attachmentUpload.attachments.length > 0 && (
          <div className="px-3 pb-1">
            <AttachmentPreviewStrip
              attachments={attachmentUpload.attachments}
              onRemove={attachmentUpload.removeAttachment}
            />
          </div>
        )}

        {/* Toolbar below textarea; sized for the pickers so they can load in without a shift */}
        <div className="flex min-h-12 min-w-0 items-center gap-2 overflow-hidden px-3 py-1.5">
          {hasToolbar && (
            <>
              {/* Mobile: single trigger that opens Mode + Model + Variant */}
              <MobileToolbarPopover
                mode={mode}
                onModeChange={onModeChange}
                model={model}
                modelOptions={modelOptions}
                pinnedModelOption={pinnedModelOption}
                onModelChange={onModelChange}
                isLoadingModels={isLoadingModels}
                onModelPickerIntent={onModelPickerIntent}
                variant={variant}
                availableVariants={availableVariants}
                onVariantChange={onVariantChange}
                disabled={toolbarDisabled || isStreaming}
                modelPickerDisabled={modelPickerDisabled}
                modelPickerTooltip={modelPickerTooltip}
                variantPickerDisabled={variantPickerDisabled}
                variantPickerTooltip={variantPickerTooltip}
                className="md:hidden"
                customModeOptions={customModeOptions}
                favorites={favorites}
              />
              {/* Desktop: individual pickers */}
              <div className="hidden md:contents">
                {/* The mode arrives with the session; until then hold the default
                    Code picker's width instead of a wider "Select mode" label. */}
                {!mode && isLoadingModels ? (
                  <Skeleton className="h-9 w-[77px] shrink-0 motion-reduce:animate-none" />
                ) : (
                  <CloudAgentModeCombobox
                    value={mode}
                    onValueChange={onModeChange}
                    customOptions={customModeOptions}
                    variant="compact"
                    disabled={toolbarDisabled || isStreaming}
                    className="min-w-0"
                  />
                )}
                {modelPickerDisabled ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <div className="text-muted-foreground flex h-9 min-w-0 items-center rounded-md border border-dashed px-2 text-xs">
                        <span className={cn('truncate', !lockedModelOption && 'font-mono')}>
                          {lockedModelLabel}
                        </span>
                      </div>
                    </TooltipTrigger>
                    {modelPickerTooltip && (
                      <TooltipContent side="top" className="text-xs">
                        {modelPickerTooltip}
                      </TooltipContent>
                    )}
                  </Tooltip>
                ) : (
                  <ModelCombobox
                    onLoadModels={onModelPickerIntent}
                    models={modelOptions}
                    pinnedModel={pinnedModelOption}
                    value={model}
                    onValueChange={onModelChange}
                    variant="compact"
                    isLoading={isLoadingModels}
                    disabled={toolbarDisabled || isStreaming}
                    className="min-w-0"
                    favorites={favorites}
                  />
                )}
                {variantPickerDisabled
                  ? variant && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div className="text-muted-foreground flex h-9 min-w-0 items-center gap-1.5 rounded-md border border-dashed px-2 text-xs">
                            <Brain className="h-3.5 w-3.5 shrink-0 opacity-70" />
                            <span className="truncate">{thinkingEffortLabel(variant)}</span>
                          </div>
                        </TooltipTrigger>
                        {variantPickerTooltip && (
                          <TooltipContent side="top" className="text-xs">
                            {variantPickerTooltip}
                          </TooltipContent>
                        )}
                      </Tooltip>
                    )
                  : availableVariants.length > 0 &&
                    onVariantChange && (
                      <VariantCombobox
                        variants={availableVariants}
                        value={variant}
                        onValueChange={onVariantChange}
                        disabled={toolbarDisabled || isStreaming}
                        className="min-w-0"
                      />
                    )}
              </div>
            </>
          )}
          {presentationSlashCommands.length > 0 && (
            <div className="hidden xl:block">
              <BrowseCommandsDialog commands={presentationSlashCommands} />
            </div>
          )}
          <div className="flex-1" />
          <AutoModelPreviewButton controller={autoPreview} />
          {!isStreaming && attachmentsEnabled && (
            <UIButton
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => {
                if (!hasPendingSubmission()) {
                  fileInputRef.current?.click();
                }
              }}
              disabled={disabled || isAttachmentSubmissionPending}
              className="relative h-8 w-8 rounded-lg before:absolute before:-inset-1.5"
              title="Attach files"
              aria-label="Attach files"
            >
              <Paperclip className="h-4 w-4" />
            </UIButton>
          )}
          {(isStreaming || isPreparing || canRetryStop) && (
            <UIButton
              type="button"
              variant="destructive"
              size="icon"
              onClick={handleStop}
              disabled={!canInterrupt || !onStop}
              className="relative h-8 w-8 rounded-lg before:absolute before:-inset-1.5"
              aria-label={
                isPreparing
                  ? 'Stop workspace preparation'
                  : 'Stop response or workspace preparation'
              }
              title={
                isPreparing
                  ? 'Stop preparation and all chats in this workspace'
                  : 'Stop this response. If any chat is preparing, stop all chats in this workspace.'
              }
            >
              <Square className="h-4 w-4" />
            </UIButton>
          )}
          {/* A disabled button gets no hover events, so the span carries the hint. */}
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex">
                <UIButton
                  type="button"
                  variant="primary"
                  size="icon"
                  onClick={handleSend}
                  disabled={
                    (!isNewChatDraft && (disabled || isAttachmentSubmissionPending)) ||
                    !value.trim() ||
                    value.length > CLOUD_AGENT_PROMPT_MAX_LENGTH ||
                    (attachmentsEnabled && attachmentUpload.hasUploadingAttachments)
                  }
                  className="relative h-8 w-8 rounded-lg before:absolute before:-inset-1.5"
                  aria-label={
                    isNewChatDraft
                      ? 'New chat'
                      : isAttachmentSubmissionPending
                        ? 'Sending message'
                        : 'Send message'
                  }
                  aria-description={sendUnavailableReason}
                  aria-busy={(!isNewChatDraft && isAttachmentSubmissionPending) || undefined}
                >
                  {isAttachmentSubmissionPending && !isNewChatDraft ? (
                    <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                </UIButton>
              </span>
            </TooltipTrigger>
            {sendUnavailableReason && (
              <TooltipContent side="top" className="text-xs">
                {sendUnavailableReason}
              </TooltipContent>
            )}
          </Tooltip>
        </div>
      </div>
    </ComposerPrimitive.Root>
  );
}
