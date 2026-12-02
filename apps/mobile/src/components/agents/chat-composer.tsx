/* eslint-disable max-lines -- Composer owns its uncontrolled input, slash suggestions, and submission flow end-to-end.
 * The wiring between the TextInput and SlashCommandSuggestions is covered by
 * Appium E2E; this app has no @testing-library/react-native dependency, so it
 * is not expressed as a unit test.
 */
import * as Haptics from 'expo-haptics';
import { impactHaptic } from '@/lib/haptics';
import { captureTelemetry } from '@/lib/telemetry/error-sink';
import { useActionSheet } from '@expo/react-native-action-sheet';
import {
  type SlashCommandCatalogStatus,
  type SlashCommandInfo,
  type StandaloneSuggestion,
} from '@kilocode/cloud-agent-sdk';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
import { type RemoteCommandState } from '@kilocode/cloud-agent-sdk/remote-command-catalog';
import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  AppState,
  type GestureResponderEvent,
  Keyboard,
  type LayoutChangeEvent,
  Platform,
  type TextInput,
  type TextInputSelectionChangeEvent,
  type TextStyle,
  useWindowDimensions,
  View,
} from 'react-native';
import { Gesture } from 'react-native-gesture-handler';
import { useKeyboardState } from 'react-native-keyboard-controller';
import Animated, {
  FadeIn,
  FadeOut,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { usePreventRemove } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { toast } from 'sonner-native';

import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { i18n } from '@/i18n';
import { AttachmentPreviewStrip } from '@/components/agents/attachment-preview-strip';
import { SharePrefillFailure } from '@/components/agents/share-prefill-failure';
import { ChatToolbar, type ChatToolbarModeControl } from '@/components/agents/chat-toolbar';
import { useInsideKeyboardFollowPane } from '@/components/keyboard-follow-pane';
import { useKeyboardMotionProgress } from '@/components/keyboard-motion-provider';
import { pickAgentAttachments, pickAgentImages } from '@/components/agents/attachment-picker';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { useConfirmDialog } from '@/components/ui/dialog';
import { RemainingCharactersCounter } from '@/components/ui/remaining-characters-counter';
import {
  createMobileSlashCommandList,
  getSlashCommandCandidate,
  getSlashCommandCatalogNotice,
  getSlashCommandSuggestions,
  isGoalCommandDraft,
  parseChatComposerSubmission,
} from '@/components/agents/chat-composer-slash-commands';
import { executeChatComposerSubmission } from '@/components/agents/chat-composer-submission';
import { clearComposerInput } from '@/components/agents/composer-input-clear';
import {
  type ComposerSelection,
  pasteTextIntoComposer,
} from '@/components/agents/composer-paste-text';
import {
  COMPOSER_CHROME_HEIGHT,
  COMPOSER_INPUT_MAX_HEIGHT,
  COMPOSER_INPUT_PADDING_HORIZONTAL,
  resolveComposerMaxHeight,
  resolveComposerTextContentWidth,
  SESSION_HEADER_HEIGHT,
  shouldEnableComposerInputScroll,
} from '@/components/agents/chat-composer-input-height';
import { useRemoteSessionExitConfirmation } from '@/components/agents/remote-session-exit-alert';
import { SlashCommandSuggestions } from '@/components/agents/slash-command-suggestions';
import { SuggestionCard } from '@/components/agents/suggestion-card';
import {
  ChatComposerMeasure,
  type ChatComposerMeasureHandle,
} from '@/components/agents/chat-composer-measure';
import { resolveChatComposerControlState } from '@/components/agents/chat-composer-input-state';
import { useReturnSendsMessagePreference } from '@/lib/hooks/use-return-sends-message-preference';
import { selectReducedMotionEntrance, useMotionPolicy } from '@/lib/a11y/motion';
import {
  nextStopRemountPhase,
  type StopRemountPhase,
} from '@/components/agents/chat-composer-stop-remount';
import { ChatComposerInputRow } from '@/components/agents/chat-composer-input-row';
import { BlurBar } from '@/components/ui/blur-bar';
import {
  AGENT_ATTACHMENT_MAX_BYTES,
  AGENT_ATTACHMENT_MAX_FILES,
} from '@/lib/agent-attachments/constants';
import {
  type AgentAttachmentSubmissionPayload,
  type AgentAttachmentWire,
  type UploadPendingResult,
  useAgentAttachmentUpload,
} from '@/lib/agent-attachments/use-agent-attachment-upload';
import { type LocalImage } from '@/lib/agent-attachments/local-image';
import { describeClassificationFailure } from '@/lib/agent-attachments/validate';
import { useAndroidPendingPickerRecovery } from '@/lib/agent-attachments/use-android-pending-picker-recovery';
import { composerPromptText, hasVisibleComposerText } from '@/lib/composer-text';
import {
  clipboardPasteFailureMessage,
  useClipboardPaste,
} from '@/lib/agent-attachments/use-clipboard-paste';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useStyleSideInsets } from '@/lib/screen-insets';
import { useThemedActionSheetOptions } from '@/lib/hooks/use-themed-action-sheet';
import { resolveMessageInputAppStateTransition } from '@/lib/message-input-app-state';
import { createFrameCoalescer, type FrameCoalescer } from '@/lib/coalesce-frame';
import { clearDraft as clearStoredDraft, saveDraft } from '@/lib/persist/drafts';
import { useDraftFlushOnBackground } from '@/lib/persist/use-draft-flush';
import { useSharePrefill } from '@/lib/share-prefill';
import {
  shouldArmAutoSendOnDelivery,
  shouldAutoSendPrefilledShare,
} from '@/lib/composer-auto-send';
import { createSubmitLock, type SubmitLock } from '@/lib/submit-lock';
import { useVoiceInput } from '@/lib/voice-input/use-voice-input';
import {
  applyVoiceDraftAtSelection,
  type VoiceInputSelection,
} from '@/lib/voice-input/voice-input-draft';
import { settleVoiceInputBeforeSubmit } from '@/lib/voice-input/voice-input-submit';

const TEXT_INPUT_LINE_HEIGHT = 20;
const TEXT_INPUT_VERTICAL_PADDING = 24;
const TEXT_INPUT_FONT_SIZE = 16;
const COMPOSER_FOCUS_RESTORE_DELAY_MS = 100;
/** Match RNGH pan activeOffsetY / failOffsetX so Android JS path and iOS pan agree. */
const DISMISS_KEYBOARD_ACTIVE_OFFSET_Y = 24;
const DISMISS_KEYBOARD_FAIL_OFFSET_X = 16;
/** Hide the remaining-characters counter until the draft nears the limit. */
const COMPOSER_COUNTER_VISIBLE_REMAINING = 1000;
/** A shown toolbar row is never clamped; any real row is far below this. */
const TOOLBAR_ROW_UNCLAMPED_HEIGHT = 10_000;

type AndroidDismissKeyboardGesture = {
  identifier: GestureResponderEvent['nativeEvent']['identifier'];
  startPageX: number;
  startPageY: number;
  dismissed: boolean;
  failed: boolean;
};

/** Imperative handle the host uses to set composer text (Retry / Copy to composer). */
export type ChatComposerControl = {
  setText: (text: string) => void;
  hasContent: () => boolean;
  restoreAttachments: (parts: readonly { filename?: string; mime: string; url: string }[]) => void;
  /**
   * Withdraw a draft this composer restored after a failed send, once the server
   * turns out to have accepted that send: the confirmed message is in the
   * transcript, so the same text must leave the input. The withdrawal names the
   * message id the settled send carried, so another send with the same words is
   * never withdrawn. Only the untouched restore is withdrawn — a draft the
   * reader edited stays, because that is the next message — and only the
   * attachments that restore put back are removed.
   *
   * Returns `true` when it withdrew the restore, and `false` otherwise. An
   * unmatched withdrawal releases a draft load that already settled, so its
   * suppression cannot outlive the load it was published for.
   */
  withdrawRestoredSend: (text: string, messageId: string) => boolean;
};

/** The id one send carried, as the host's `onOptimisticSend` reported it. */
type SentMessageId = { messageId?: string };

/** Optional send extras the composer threads through to the host's `onSend`. */
export type ChatComposerSendOptions = {
  attachments?: AgentAttachmentWire;
  submission?: AgentAttachmentSubmissionPayload;
  /** The images read for `local` attachment delivery. */
  images?: readonly LocalImage[];
  /**
   * Fired once this send's optimistic row exists. The argument is the message
   * id the transport carried, which the composer keeps for its own failure
   * handling. A host with no transport id for the send — the model chat asks
   * immediately and mints its id further in — calls it without one.
   */
  onOptimisticSend?: (messageId?: string) => void;
};

type ChatComposerProps = {
  onSend: (text: string, options?: ChatComposerSendOptions) => void | Promise<void>;
  onSendCommand: (command: string, argumentsText: string) => Promise<boolean>;
  onCreateSession: () => Promise<boolean>;
  onRestartSession: () => Promise<boolean>;
  onExitSession: (
    onAccepted: () => void,
    lock: { current: boolean },
    settleVoiceInput: () => Promise<boolean>
  ) => Promise<void>;
  onStop?: () => void | Promise<void>;
  disabled?: boolean;
  /**
   * Session-level send gate, separate from `disabled`. True while the active
   * session cannot accept a message (a failed turn, a dropped remote owner, an
   * unresolved open). It locks sending, the toolbar and the attachment picker
   * exactly as `disabled` does, but keeps the text input editable, so a failed
   * turn leaves the reader able to type the next message beside the error's
   * Retry instead of only Retry.
   */
  sendDisabled?: boolean;
  /**
   * Why send is unavailable. The screen renders it in the fixed footer row
   * above this composer; the composer forwards it to the input row only as the
   * input's accessibility hint. Null/omitted while send can proceed or when the
   * host knows no reason — including while the session is still opening. Each
   * actionable cannot-send state supplies its own reason (the load-error state:
   * "The session could not be loaded. Retry first.").
   */
  sendDisabledReason?: string | null;
  isStreaming?: boolean;
  canRetryStop?: boolean;
  placeholder?: string;
  /** The toolbar's mode chip. Omit it where modes do not apply (Quick Chat). */
  modeControl?: ChatToolbarModeControl;
  /** Extra classes for the toolbar row; Quick Chat tightens the gap above the input. */
  toolbarClassName?: string;
  /** Extra classes for the composer's bar background; Quick Chat drops its top border. */
  barClassName?: string;
  model: string;
  variant: string;
  modelOptions: (ModelOption | SessionModelOption)[];
  onModelSelect: (modelId: string, variant: string) => void;
  /** Locks the model picker to the pinned agent model (Cloud Agent only). */
  modelLocked?: boolean;
  /** Agent name shown in the locked model chip's accessibility label. */
  modelLockLabel?: string;
  /** Whether the model catalog the toolbar lists is still loading. */
  isLoadingModels?: boolean;
  /** Refetches the model catalog; the model chip offers it when the catalog is empty. */
  onRetryModels?: () => void;
  organizationId?: string;
  /** Only Cloud Agent sessions and image-capable chat models can receive attachments. */
  attachmentsEnabled?: boolean;
  /**
   * `upload` sends files to Cloud Agent storage. `local` accepts images only,
   * keeps them on the device, and hands their bytes to `onSend`.
   */
  attachmentDelivery?: 'upload' | 'local';
  /** Active resolved session type — drives slash command selection. */
  activeSessionType?: 'cloud-agent' | 'remote' | 'read-only' | null;
  /** Wrapper commands; remote presentation adds /new and capability-gated /exit after stripping aliases. */
  commands?: SlashCommandInfo[];
  /**
   * Bound status the wrapper reported for `commands`. Present when the wrapper
   * bounded the catalog, so the open slash menu says that rows are missing or
   * that the catalog is over its size limit instead of looking complete.
   */
  commandCatalogStatus?: SlashCommandCatalogStatus | null;
  /** Remote command state — empty for non-remote sessions. */
  commandState?: RemoteCommandState | null;
  /** Share-gate delivery id; composer takes the payload and clears the route param. */
  shareId?: string;
  /** Remote-spawn auto-send flag; fires one submit after share delivery completes. */
  autoSend?: boolean;
  /**
   * Durable draft persistence key. When set (with a resolved identity), text
   * changes are saved debounced, flushed on background/unmount, and cleared
   * on successful send — the draft survives process kill, never navigation.
   */
  draftKey?: string;
  /**
   * Restored draft text, applied once into the input through the same restore
   * path the Stop remount uses. The host mounts the composer immediately, so
   * this arrives after mount on a cold start: `undefined` means the draft load
   * has not settled yet, `''` means it settled with nothing stored. A draft is
   * applied only while the input is still untouched, so it can never overwrite
   * text the user typed while identity and the draft were still loading.
   */
  initialDraft?: string;
  /**
   * A draft whose send the server turned out to accept. The stored draft is the
   * text of that delivered message, so it must not be applied: the transcript
   * owns it, and applying it would show the message twice. The host publishes
   * this when the confirmation arrives, which can be before or after the draft
   * load settles; the withdrawal path covers the case where the draft was
   * already applied.
   */
  deliveredDraft?: string | null;
  /**
   * The send the host attributed to the draft it loaded: the durable record of
   * unknown-outcome sends names the message id whose prompt text is that draft.
   * The composer arms the restore with it, so the host can withdraw exactly
   * this draft once the server confirms that send. `null` means no record
   * names the draft.
   */
  restoredSend?: { text: string; messageId: string } | null;
  /**
   * Whether the host finished attributing the loaded draft. `false` means the
   * answer is still being read, so a withdrawal for an unarmed draft must be
   * held instead of spending the load's suppression on a guess. Omit it when
   * the host does not attribute drafts: nothing is pending, so a withdrawal
   * whose restore it does not name is released rather than held forever.
   */
  restoredSendSettled?: boolean;
  /**
   * Asks the host whether THIS send — identified by its own message id — is
   * already confirmed in the transcript, asked before a failed send is
   * restored. A send the server confirmed resolves success and never reaches
   * the restore path; the check only exists for the ordering where the
   * confirmation is visible while the transport still reports failure. An
   * earlier delivery with the same words has a different id and must not
   * suppress the restore.
   */
  isPromptDelivered?: (text: string, messageId: string) => boolean;
  /**
   * Called once the composer has consumed `deliveredDraft`. The host clears the
   * record with it, so the suppression cannot outlive the load it was published
   * for and take a later draft with the same words.
   */
  onDeliveredDraftConsumed?: () => void;
  /** Active session id, used to scope the Android picker launch context. */
  sessionId?: string | null;
  /** Active Remote CLI `suggest` tool request. */
  suggestion?: StandaloneSuggestion | null;
  onAcceptSuggestion?: (requestId: string, index: number) => Promise<void>;
  onDismissSuggestion?: (requestId: string) => Promise<void>;
  /** Imperative handle the host binds to call `setText`. */
  controlRef?: Ref<ChatComposerControl>;
  /**
   * How far the input has grown past its one-line floor, in dp. The host reads
   * it to hold the transcript's bottom edge while this composer takes that
   * space: a scroll correction issued from the list's later `onLayout` is a
   * visible late jump of the whole transcript, so the space is reserved in the
   * same commit the input grows instead. Reported once per rendered line, not
   * per keystroke, and never for the chrome around the input.
   */
  onInputBottomInsetChange?: (insetDp: number) => void;
};

/**
 * Runs the send path the composer launches without awaiting it. A failure
 * escaping `submit` is reported, never left as an unhandled rejection.
 */
async function runSubmit(submit: () => Promise<void>): Promise<void> {
  try {
    await submit();
  } catch (error) {
    captureTelemetry({
      level: 'error',
      error,
      tags: { 'error.subsystem': 'agent-chat', 'error.operation': 'submit' },
    });
  }
}

export function ChatComposer({
  onSend,
  onSendCommand,
  onCreateSession,
  onRestartSession,
  onExitSession,
  onStop,
  disabled = false,
  sendDisabled = false,
  sendDisabledReason = null,
  isStreaming = false,
  canRetryStop = false,
  placeholder = i18n.t('common.sendMessage'),
  modeControl,
  toolbarClassName,
  barClassName,
  model,
  variant,
  modelOptions,
  onModelSelect,
  modelLocked = false,
  modelLockLabel,
  isLoadingModels,
  onRetryModels,
  organizationId,
  attachmentsEnabled = true,
  attachmentDelivery = 'upload',
  activeSessionType = null,
  commands = [],
  commandCatalogStatus = null,
  commandState = null,
  shareId,
  autoSend,
  draftKey,
  initialDraft,
  deliveredDraft = null,
  restoredSend = null,
  restoredSendSettled,
  isPromptDelivered,
  onDeliveredDraftConsumed,
  sessionId = null,
  suggestion = null,
  onAcceptSuggestion,
  onDismissSuggestion,
  controlRef,
  onInputBottomInsetChange,
}: Readonly<ChatComposerProps>) {
  const colors = useThemeColors();
  const themedSheet = useThemedActionSheetOptions();
  const { showActionSheetWithOptions } = useActionSheet();
  const { height: windowHeight } = useWindowDimensions();
  const fontScale = useLiveFontScale();
  const insets = useSafeAreaInsets();
  const sideInsets = useStyleSideInsets();
  const { reducedMotion } = useMotionPolicy();
  const { returnSendsMessage } = useReturnSendsMessagePreference();
  // Draft persistence is fenced on identity: while the user id is unknown,
  // drafts neither save nor flush (the drafts module no-ops on an empty id).
  const { userId } = useCurrentUserId();
  const textRef = useRef('');
  const inputRef = useRef<TextInput>(null);
  // Last caret the input reported. Paste inserts here so the button behaves
  // like the platform paste.
  const selectionRef = useRef<ComposerSelection | null>(null);
  // Selection-aware dictation state: the caret captured at session start, the
  // draft the last speech result produced, and the abort trigger. A user edit
  // (including an IME edit, which fires onChangeText) diverges the live draft
  // from the expected draft, so the next speech result aborts instead of
  // inserting into the edit.
  const voiceBaseDraftRef = useRef('');
  const voiceBaseSelectionRef = useRef<VoiceInputSelection | null>(null);
  const voiceExpectedDraftRef = useRef('');
  // RN 0.86 exposes no IME composition event, so this stays false; the draft
  // divergence above is what aborts dictation when an IME session edits text.
  const isComposingRef = useRef(false);
  const abortVoiceInputRef = useRef<(() => Promise<boolean>) | null>(null);
  const inputFocusedRef = useRef(false);
  const restoreFocusOnActiveRef = useRef(false);
  const restoreFocusTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hasText, setHasText] = useState(false);
  const keyboardHeight = useKeyboardState(state => state.height);
  // The provider's keyboard height caps the remaining space and keeps the
  // toolbar row in place while the IME still owns the bottom of the screen.
  const keyboardVisible = keyboardHeight > 0;
  const [slashCommandInput, setSlashCommandInput] = useState<string | null>(null);
  // Inline validation feedback for a rejected slash-command submission. A
  // transient toast (sonner-native) renders outside the accessibility /
  // automation tree and floats over the composer, so the reader cannot see
  // the message and a device round cannot assert it. Rendering the rejection
  // inline keeps it visible above the input row, announced, and out of the
  // send control's way.
  const [slashCommandFeedback, setSlashCommandFeedback] = useState<string | null>(null);
  // True after a bare `/goal` submission: the composer is collecting the goal
  // objective. Keeps the `/goal ` draft and surfaces the objective hint so the
  // next step is explicit instead of the send silently doing nothing.
  const [goalComposeActive, setGoalComposeActive] = useState(false);
  const [inputWidth, setInputWidth] = useState(0);
  const [isFocused, setIsFocused] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [autoSendArmed, setAutoSendArmed] = useState(false);
  const autoSendRef = useRef(autoSend === true);
  autoSendRef.current = autoSend === true;
  const [shareDelivered, setShareDelivered] = useState(false);
  // Ref copy of shareDelivered so handleChangeText (a regular function body)
  // always reads the current value without depending on a state variable that
  // React batches behind the render.
  const shareDeliveredRef = useRef(false);
  // Remount the input row after Stop. iOS leaves the multiline TextInput
  // non-interactive after the editable=false→true flip that happens when
  // the SDK unlocks the composer post-interrupt (Item 14 E2E gate). Defer
  // the remount until disabled transitions to false so the new TextInput
  // mounts with editable=true from the start. Draft text is restored after
  // remount.
  const [inputEpoch, setInputEpoch] = useState(0);
  // The restore this composer made, with the message id that send carried. A
  // send this composer saw fail arms it directly; a draft loaded from storage
  // arms it only when the host attributes the draft to a recorded send. The
  // server can accept a send whose response was lost, and the confirmed row
  // then makes this restore a duplicate, so the host withdraws exactly it. It
  // is dropped as soon as the reader edits the draft. That text is then their
  // next message, not the failed one.
  const restoredFailedSendRef = useRef<{
    text: string;
    messageId: string;
    attachmentIds: readonly string[];
  } | null>(null);
  // A withdrawal that arrived before the host attributed the loaded draft. The
  // answer decides whether it withdraws that draft, so it is held instead of
  // spending the load's suppression on a guess. It is resolved once, when the
  // attribution settles.
  const pendingWithdrawalRef = useRef<{ text: string; messageId: string } | null>(null);
  // Whether the host's attribution is final, as the latest render published it.
  // The imperative handle is created once, so it reads this ref. A host that
  // does not report attribution has nothing pending: only an explicit `false`
  // holds a withdrawal, so an omitted prop can never strand one forever.
  const restoredSendSettledRef = useRef(true);
  restoredSendSettledRef.current = restoredSendSettled !== false;
  // Armed by handleStop; the remount effect restores the live text once.
  const pendingDraftRestoreRef = useRef(false);
  const stopRemountPhaseRef = useRef<StopRemountPhase>('idle');
  const [stopCompleted, setStopCompleted] = useState(false);
  const stopGenerationRef = useRef(0);
  // Live gates for the AppState focus-restore timeout: read at fire time so a
  // disabled/isSending flip cannot re-run the subscription effect and cancel a
  // pending restore after the restore flag was already consumed.
  const disabledRef = useRef(disabled);
  const isSendingRef = useRef(isSending);
  disabledRef.current = disabled;
  isSendingRef.current = isSending;

  // Single send-admission authority. `settleVoiceInputBeforeSubmit` owns
  // this lock for the full voice-settle + asynchronous send sequence, and
  // `handleSelectSlashCommand` consults it synchronously so a suggestion tap
  // cannot mutate the draft while a send is in flight. A second submit can
  // never slip through the brief window where React has not yet committed
  // `isSending=true`.
  //
  // A press that arrives while this lock is held is dropped before it reaches
  // the host, and the press that holds it empties the draft (the host's
  // `onOptimisticSend`) before the chat sees the words. So one burst sends
  // once: a second tap finds the lock held, or an empty draft, and never adds
  // a second question to the chat behind the composer.
  const sendLockRef = useRef<SubmitLock>(createSubmitLock());
  // `settleVoiceInputBeforeSubmit` expects a `{ current: boolean }` ref-like
  // and writes through it during settle. The adapter routes every read and
  // write through the SubmitLock above, so the helper participates in the
  // same admission gate without introducing a second, racing authority.
  const submissionLockRef = {
    get current() {
      return sendLockRef.current.isLocked();
    },
    set current(next: boolean) {
      if (next) {
        sendLockRef.current.acquire();
      } else {
        sendLockRef.current.release();
      }
    },
  } satisfies { current: boolean };
  const upload = useAgentAttachmentUpload({ organizationId, delivery: attachmentDelivery });

  const [leaveAllowed, setLeaveAllowed] = useState(false);
  const { confirm, dialog } = useConfirmDialog();
  const { confirmExit, exitDialog } = useRemoteSessionExitConfirmation();
  const releaseUnclaimedRef = useRef(upload.releaseUnclaimedUploads);
  releaseUnclaimedRef.current = upload.releaseUnclaimedUploads;
  usePreventRemove(upload.hasUnclaimedAttachments && !leaveAllowed, ({ repeat }) => {
    confirm({
      title: i18n.t('agentChat.composer.discardAttachmentsTitle'),
      message: i18n.t('agentChat.composer.discardAttachmentsMessage'),
      confirmLabel: i18n.t('common.discard'),
      cancelLabel: i18n.t('common.keepEditing'),
      onConfirm: () => {
        releaseUnclaimedRef.current();
        setLeaveAllowed(true);
        repeat();
      },
    });
  });

  const fontSize = TEXT_INPUT_FONT_SIZE * fontScale;
  const lineHeight = TEXT_INPUT_LINE_HEIGHT * fontScale;
  const inputMinHeight = lineHeight + TEXT_INPUT_VERTICAL_PADDING;
  const rawInputMaxHeight = resolveComposerMaxHeight({
    windowHeight,
    safeAreaInsetTop: insets.top,
    safeAreaInsetBottom: insets.bottom,
    keyboardHeight,
    sessionHeaderHeight: SESSION_HEADER_HEIGHT * fontScale,
    composerChromeHeight: COMPOSER_CHROME_HEIGHT * fontScale,
    minHeight: inputMinHeight,
    absoluteMaxHeight: COMPOSER_INPUT_MAX_HEIGHT * fontScale,
  });

  // The mirror measurement lives in `ChatComposerMeasure`, a leaf that owns the
  // per-keystroke text state. It publishes the height and the line-snapped cap
  // back through `handleMeasureChange`, so this component re-renders only when
  // one of them changes — at most once per rendered line, never per keystroke.
  // Both seed at the one-line floor and the raw remaining-space cap until the
  // leaf's first measurement lands.
  const [measureHeight, setMeasureHeight] = useState(inputMinHeight);
  const [inputMaxHeight, setInputMaxHeight] = useState(rawInputMaxHeight);
  // The last reservation this composer published, so a repeated measurement
  // publishes nothing and the mount can publish the floor once.
  const reportedInputBottomInsetRef = useRef<number | null>(null);
  const handleMeasureChange = useCallback(
    (height: number, maxHeight: number) => {
      setMeasureHeight(height);
      setInputMaxHeight(maxHeight);
      // The transcript's reservation has to land in the same commit as the
      // height it reserves, so it is published here, beside that height, rather
      // than from an effect that would need a second commit.
      const nextInset = Math.max(0, height - inputMinHeight);
      if (reportedInputBottomInsetRef.current !== nextInset) {
        reportedInputBottomInsetRef.current = nextInset;
        onInputBottomInsetChange?.(nextInset);
      }
    },
    [inputMinHeight, onInputBottomInsetChange]
  );
  const measureHandleRef = useRef<ChatComposerMeasureHandle | null>(null);
  // The host reserves this in the transcript's layout. The measurement path
  // publishes it beside the height it reserves, so both land in one commit;
  // this effect covers the two cases that carry no measurement: the mount, and
  // a window or font-scale change that moves the one-line floor under a
  // standing height. The floor is the input's own one-line height, so a taller
  // window never reads as growth, and a cleared draft reports zero again.
  //
  // The mount reports the floor as well. A composer remounted under another
  // key starts on that floor and would otherwise publish nothing, leaving the
  // reservation of the instance it replaced in the transcript.
  //
  // This is a passive effect, not a layout one: the host state lives in the
  // screen that mounts this composer, so publishing from a layout effect
  // updated a component whose own mount commit was still running, and React
  // reported it as a state update on a component that has not mounted yet. The
  // mount carries no growth to anchor, one commit later is early enough, and
  // the growth path beside the height keeps the same-frame anchor.
  const inputBottomInset = Math.max(0, measureHeight - inputMinHeight);
  useEffect(() => {
    const previous = reportedInputBottomInsetRef.current;
    reportedInputBottomInsetRef.current = inputBottomInset;
    if (previous !== inputBottomInset) {
      onInputBottomInsetChange?.(inputBottomInset);
    }
  }, [inputBottomInset, onInputBottomInsetChange]);
  // The row reports the real input's content height (dp, padding included) on
  // every content change, and `useTextHeight` reads the line pitch that input
  // lays out at from it, so the capped height it publishes lands on a whole
  // rendered line. The report goes straight into the leaf: holding it here
  // re-rendered this composer — and so the input, which then reported again —
  // on every native content-size event, and the nested-update counter climbed
  // with each one.
  const handleInputContentSizeChange = useCallback((contentHeight: number) => {
    measureHandleRef.current?.setNativeContentHeight(contentHeight);
  }, []);
  // Derived values the composer renders, kept as guard refs so a keystroke that
  // does not change one publishes nothing. The raw character count is never
  // held here: only the counter's near-limit value (or null while hidden) and
  // the empty flag cross the leaf boundary, and each only when it flips.
  const [inputEmpty, setInputEmpty] = useState(true);
  const [counterRemaining, setCounterRemaining] = useState<number | null>(null);
  const publishedHasTextRef = useRef(false);
  const publishedSlashCommandRef = useRef<string | null>(null);
  const publishedInputEmptyRef = useRef(true);
  const publishedCounterRef = useRef<number | null>(null);

  // Single publication point for the values the composer derives from the
  // draft. Every writer (the per-frame coalescer and the restore/apply/clear
  // paths) goes through it, and each setter fires only when the value the
  // composer renders actually changed.
  const publishDerivedState = useCallback((value: string, slashCandidate: string | null) => {
    const hasVisible = hasVisibleComposerText(value);
    if (hasVisible !== publishedHasTextRef.current) {
      publishedHasTextRef.current = hasVisible;
      setHasText(hasVisible);
    }
    // The placeholder follows the same reading: a draft that draws nothing is
    // an empty composer to look at, so it must show the hint an empty one
    // shows. Deriving it from `value.length` left such a draft with no glyph,
    // no hint and a disabled Send — an empty state that reads as broken.
    const nextInputEmpty = !hasVisible;
    if (nextInputEmpty !== publishedInputEmptyRef.current) {
      publishedInputEmptyRef.current = nextInputEmpty;
      setInputEmpty(nextInputEmpty);
    }
    const remaining = CLOUD_AGENT_PROMPT_MAX_LENGTH - value.length;
    const nextCounter = remaining <= COMPOSER_COUNTER_VISIBLE_REMAINING ? remaining : null;
    if (nextCounter !== publishedCounterRef.current) {
      publishedCounterRef.current = nextCounter;
      setCounterRemaining(nextCounter);
    }
    if (slashCandidate !== publishedSlashCommandRef.current) {
      publishedSlashCommandRef.current = slashCandidate;
      setSlashCommandInput(slashCandidate);
    }
  }, []);

  // Coalesce the mirror text and the derived publications to at most one per
  // animation frame. Typing can fire many `onChangeText` calls in a single
  // frame. The text goes to the measure leaf (which alone re-renders); the
  // derived values publish only when they changed, so a keystroke mid-line
  // commits neither this component nor the mirror's layout host. The publish
  // closure reads the stable setters and refs, so it stays valid for the
  // lifetime of the component.
  const composerFrameCoalescerRef = useRef<FrameCoalescer<string> | null>(null);
  composerFrameCoalescerRef.current ??= createFrameCoalescer<string>(value => {
    measureHandleRef.current?.setText(value);
    publishDerivedState(value, getSlashCommandCandidate(value));
  });
  const composerFrameCoalescer = composerFrameCoalescerRef.current;

  // Flush the coalescer on unmount so a pending derived-state publication is
  // committed before teardown and the scheduled frame callback becomes a
  // no-op instead of firing setState after the component is gone.
  useEffect(
    () => () => {
      composerFrameCoalescer.flush();
    },
    [composerFrameCoalescer]
  );

  // Flush the debounced draft write when the app leaves `active` and on
  // unmount, so a backgrounded-then-killed app (or a navigation away) does
  // not lose the last keystrokes inside the 500 ms window.
  useDraftFlushOnBackground(userId, draftKey, true);

  // The one place text is written into the live input from outside a keystroke:
  // the Stop remount and the host-loaded draft both go through it, so both set
  // text, selection, hasText, slash-command state, and the measure node the
  // same way.
  const restoreTextIntoInput = useCallback(
    (draft: string) => {
      // Sync the live submit-time ref with the restored text: `handleSend`
      // reads `textRef.current`, so an immediate send (before any keystroke)
      // must see the restored draft, not the mount-time empty string.
      textRef.current = draft;
      inputRef.current?.setNativeProps({
        text: draft,
        selection: { start: draft.length, end: draft.length },
      });
      selectionRef.current = { start: draft.length, end: draft.length };
      publishDerivedState(draft, getSlashCommandCandidate(draft));
      if (!isGoalCommandDraft(draft)) {
        setGoalComposeActive(false);
      }
      measureHandleRef.current?.setText(draft);
    },
    [publishDerivedState]
  );

  useEffect(() => {
    if (!pendingDraftRestoreRef.current) {
      return;
    }
    pendingDraftRestoreRef.current = false;
    // Read the live text at remount time, never the stop-tap snapshot: the
    // gateway transcript lands after Stop (the upload resolves post-stop),
    // so a stop-time snapshot is the pre-transcript text. Restoring it — or
    // skipping the restore when it is empty — left the remounted row blank
    // while the live ref and the durable draft kept the transcript, and the
    // next dictation then appended to the hidden text: the draft showed the
    // same transcript twice (spot check e12-back).
    const draft = textRef.current;
    if (!draft) {
      return;
    }
    restoreTextIntoInput(draft);
  }, [inputEpoch, restoreTextIntoInput]);

  // Apply the host-loaded draft once, whenever it arrives. The host renders
  // the composer before identity and the draft load settle (typing must never
  // wait on a network query), so `initialDraft` is `undefined` until the load
  // settles. Nothing is applied once the input holds text: whatever the user
  // typed while the draft was loading wins, and the stale stored draft is
  // dropped rather than pasted over the typing.
  const initialDraftAppliedRef = useRef(false);
  // Whether this composer actually put the stored draft into the input. Only
  // that text can be the recorded send: text the reader typed is theirs.
  const initialDraftRestoredRef = useRef(false);
  useEffect(() => {
    if (initialDraftAppliedRef.current || initialDraft === undefined) {
      return;
    }
    initialDraftAppliedRef.current = true;
    // The stored draft is the text of a message the server accepted: applying it
    // would show that message twice, in the transcript and in the input. It is
    // consumed, not restored — and the durable draft goes with it. Only the one
    // load the record was published for is consumed: a draft the reader stored
    // afterwards may carry the same words and is theirs.
    if (deliveredDraft !== null && initialDraft === deliveredDraft) {
      if (draftKey && userId) {
        void clearStoredDraft(userId, draftKey);
      }
      onDeliveredDraftConsumed?.();
      return;
    }
    if (initialDraft === '' || textRef.current !== '') {
      return;
    }
    restoreTextIntoInput(initialDraft);
    initialDraftRestoredRef.current = true;
    // Withdrawal needs the send's message id, so a draft loaded from storage is
    // not armed here: the attribution effect below arms it once the host names
    // the send the draft came from.
  }, [
    initialDraft,
    deliveredDraft,
    draftKey,
    userId,
    onDeliveredDraftConsumed,
    restoreTextIntoInput,
  ]);

  // After Stop, remount the input row once the SDK has restored the composer
  // (Item 14 E2E gate).  The state machine is armed in handleStop and
  // progresses when onStop's promise settles (stopCompleted) and the parent's
  // disabled prop clears.  Tracking stop completion directly avoids the race
  // where React batches the SDK's false→true→false atom writes into a single
  // render that never commits disabled=true.
  useEffect(() => {
    const transition = nextStopRemountPhase(stopRemountPhaseRef.current, disabled, stopCompleted);
    stopRemountPhaseRef.current = transition.phase;
    if (transition.shouldRemount) {
      setInputEpoch(epoch => epoch + 1);
    }
  }, [disabled, stopCompleted]);

  // Compute base composer disabled before the voice hook so voice can react to it.
  // `isStreaming` is intentionally NOT a composer gate (see
  // `chat-composer-input-state.ts`); the user must remain able to type and
  // send while the agent runs.
  const toolbarDisabled = disabled || sendDisabled || isSending;
  const voiceDisabled = toolbarDisabled;

  // One place text is written into the live input from an external caller
  // (slash-command select, Retry / Copy to composer). Sets text, selection,
  // hasText, slash-command state, and the measure node, then persists the
  // durable draft exactly like a keystroke.
  function applyComposerText(value: string) {
    // Drain any pending coalesced typing so a stale value cannot overwrite the
    // copied prompt on the next frame. The direct setters below then land the
    // copied prompt in one commit.
    composerFrameCoalescer.flush();
    textRef.current = value;
    measureHandleRef.current?.setText(value);
    publishDerivedState(value, null);
    if (!isGoalCommandDraft(value)) {
      setGoalComposeActive(false);
    }
    inputRef.current?.setNativeProps({
      text: value,
      selection: { start: value.length, end: value.length },
    });
    selectionRef.current = { start: value.length, end: value.length };
    inputRef.current?.focus();
    if (draftKey && userId) {
      saveDraft(userId, draftKey, value);
    }
  }

  // Hold the latest applyComposerText so the imperative handle stays stable
  // while the composer does not remount when identity resolves.
  const applyComposerTextRef = useRef(applyComposerText);
  applyComposerTextRef.current = applyComposerText;

  // Imperative occupancy check: the host asks whether the composer holds any
  // text or attachment so a queued-message cancel can pick restore vs drop.
  const hasContentRef = useRef(
    () => hasVisibleComposerText(textRef.current) || upload.attachments.length > 0
  );
  hasContentRef.current = () =>
    hasVisibleComposerText(textRef.current) || upload.attachments.length > 0;

  const restoreFilePartsRef = useRef(upload.restoreFileParts);
  restoreFilePartsRef.current = upload.restoreFileParts;

  const removeAttachmentRef = useRef(upload.removeAttachment);
  removeAttachmentRef.current = upload.removeAttachment;
  const clearDraftRef = useRef<() => void>(() => undefined);
  const onDeliveredDraftConsumedRef = useRef<() => void>(() => undefined);

  // Withdraws one armed restore: its attachments leave, the draft is cleared,
  // and the host's record is consumed so it cannot hold the same words against
  // a later draft. Shared by the withdrawal path and the held request.
  const spendRestoredSend = useCallback(
    (restored: { text: string; messageId: string; attachmentIds: readonly string[] }) => {
      restoredFailedSendRef.current = null;
      for (const id of restored.attachmentIds) {
        removeAttachmentRef.current(id);
      }
      clearDraftRef.current();
      onDeliveredDraftConsumedRef.current();
    },
    []
  );

  // Arm a draft loaded from storage once the host names the send it came from,
  // and resolve a withdrawal that arrived before that answer. A draft the reader
  // edited no longer matches the attributed text, so it is never armed: it is
  // their next message.
  useEffect(() => {
    if (!initialDraftAppliedRef.current) {
      return;
    }
    const held = pendingWithdrawalRef.current;
    // Only a draft this composer put back can be the recorded send. Text the
    // reader typed while the draft loaded is theirs, even with the same words.
    const holdsAttributedDraft =
      initialDraftRestoredRef.current &&
      restoredSend !== null &&
      composerPromptText(textRef.current) === composerPromptText(restoredSend.text);
    // An arm this composer already made keeps its own id: it names a send whose
    // response was lost, which is not the stored draft the host attributed.
    if (holdsAttributedDraft && restoredFailedSendRef.current === null) {
      restoredFailedSendRef.current = {
        text: restoredSend.text,
        messageId: restoredSend.messageId,
        attachmentIds: [],
      };
    }
    if (held === null) {
      return;
    }
    // With no answer yet, the read may still name the send. Keep holding.
    if (restoredSendSettled === false && restoredSend === null) {
      return;
    }
    pendingWithdrawalRef.current = null;
    const armed = restoredFailedSendRef.current;
    if (armed !== null && armed.messageId === held.messageId) {
      // The held request named the very send this draft came from: the draft
      // is a duplicate of the delivered message, so it leaves the input.
      spendRestoredSend(armed);
      return;
    }
    // Any other answer leaves the text and spends the load's suppression, so it
    // cannot outlive the load it was published for.
    onDeliveredDraftConsumedRef.current();
  }, [initialDraft, restoredSend, restoredSendSettled, spendRestoredSend]);

  useImperativeHandle(
    controlRef,
    () => ({
      setText: (text: string) => {
        applyComposerTextRef.current(text);
      },
      hasContent: () => hasContentRef.current(),
      restoreAttachments: parts => {
        restoreFilePartsRef.current(parts);
      },
      withdrawRestoredSend: (text: string, messageId: string) => {
        // A load that already settled has nothing left to suppress, while a load
        // still pending keeps the suppression for the one load it was published
        // for.
        const releaseSettledDraftLoad = (): false => {
          if (initialDraftAppliedRef.current) {
            onDeliveredDraftConsumedRef.current();
          }
          return false;
        };
        const restored = restoredFailedSendRef.current;
        if (restored === null) {
          // The host has not answered yet which send the loaded draft came
          // from. Spending the suppression now would guess, and dropping the
          // request would leave the delivered text in the input. Hold it for
          // the one answer the load is waiting on.
          if (!restoredSendSettledRef.current) {
            pendingWithdrawalRef.current = { text, messageId };
            return false;
          }
          return releaseSettledDraftLoad();
        }
        if (restored.messageId !== messageId) {
          return releaseSettledDraftLoad();
        }
        // Both sides compare as the prompt a send carries: the record names the
        // text that was sent.
        if (composerPromptText(restored.text) !== composerPromptText(text)) {
          return releaseSettledDraftLoad();
        }
        // A draft the reader edited is their next message, not the send that
        // turned out to be delivered.
        if (composerPromptText(textRef.current) !== composerPromptText(restored.text)) {
          return releaseSettledDraftLoad();
        }
        // The restore this record was published for is spent: the host must not
        // keep holding the same words against a later draft.
        spendRestoredSend(restored);
        return true;
      },
    }),
    [spendRestoredSend]
  );
  onDeliveredDraftConsumedRef.current = onDeliveredDraftConsumed ?? (() => undefined);

  function handleChangeText(value: string) {
    // A keystroke makes the draft the reader's own: a restored failed send is
    // no longer that exact text, so the host must not withdraw it later.
    restoredFailedSendRef.current = null;
    textRef.current = value;
    // Any edit clears a stale slash-command rejection: the reader is fixing
    // the input the message is about.
    setSlashCommandFeedback(null);
    // A draft that is no longer the `/goal` command ends goal compose mode, so
    // the objective hint never outlives the text it describes. A no-op when the
    // mode is already off.
    if (!isGoalCommandDraft(value)) {
      setGoalComposeActive(false);
    }
    // Derived state (measure node, hasText, slash command) is coalesced to one
    // publication per frame; the live submit-time ref and the debounced draft
    // write stay synchronous so neither can lag a keystroke.
    composerFrameCoalescer.push(value);
    // Delivery applies text BEFORE onDelivered fires, so any
    // handleChangeText after shareDelivered is a user edit. Disarm
    // so a later gate resolution (upload completion) cannot
    // auto-send the user's modified draft.
    if (shareDeliveredRef.current) {
      setAutoSendArmed(false);
    }
    // Save boundary for the durable draft: every text change (typing, share
    // prefill, voice transcript) goes through here. Debounced 500 ms; a
    // background/unmount flush forces the pending write.
    if (draftKey && userId) {
      saveDraft(userId, draftKey, value);
    }
  }

  const { addCandidates, removeAttachment, retryAttachment, moveAttachment, reorderAttachments } =
    upload;

  useAndroidPendingPickerRecovery({
    surface: 'agent-chat',
    sessionId: sessionId ?? null,
    addCandidates,
  });

  const sharePrefill = useSharePrefill({
    shareId,
    inputRef,
    maxLength: CLOUD_AGENT_PROMPT_MAX_LENGTH,
    onChangeText: handleChangeText,
    addCandidates,
    onDelivered: () => {
      // Commit the coalesced `hasText` before the delivery check so the
      // auto-send effect sees the delivered text in the same commit, not on
      // the next frame.
      composerFrameCoalescer.flush();
      setAutoSendArmed(
        shouldArmAutoSendOnDelivery({
          autoSend: autoSendRef.current,
          deliveredText: textRef.current,
        })
      );
      setShareDelivered(true);
      shareDeliveredRef.current = true;
    },
  });

  const voiceInput = useVoiceInput({
    disabled: voiceDisabled,
    getDraft: () => {
      // The controller calls getDraft exactly once, at session start, to
      // snapshot the base draft. Capture the caret at the same instant so the
      // selection-aware insert path knows where to splice the transcript.
      voiceBaseDraftRef.current = textRef.current;
      voiceBaseSelectionRef.current = selectionRef.current;
      voiceExpectedDraftRef.current = textRef.current;
      return textRef.current;
    },
    onDraftChange: draft => {
      const result = applyVoiceDraftAtSelection({
        baseDraft: voiceBaseDraftRef.current,
        baseSelection: voiceBaseSelectionRef.current,
        currentDraft: textRef.current,
        expectedDraft: voiceExpectedDraftRef.current,
        mergedDraft: draft,
        isComposing: isComposingRef.current,
        input: inputRef.current,
        maxLength: CLOUD_AGENT_PROMPT_MAX_LENGTH,
        onChangeText: handleChangeText,
      });
      if (result.kind === 'aborted') {
        // The user edited the live speech range or an IME session is composing:
        // keep their text, stop recognition, and announce the stop once.
        AccessibilityInfo.announceForAccessibility(i18n.t('voiceInput.listeningStopped'));
        void abortVoiceInputRef.current?.();
        return;
      }
      voiceExpectedDraftRef.current = result.draft;
    },
  });
  abortVoiceInputRef.current = voiceInput.abort;
  // The voice status rides in the input's placeholder slot instead of a caption
  // row, so starting or stopping speech never changes the composer's height.
  const voiceTranscribing = voiceInput.status === 'transcribing';
  let voiceStatusMessage: string | null = null;
  if (voiceInput.status === 'listening') {
    voiceStatusMessage = i18n.t('voiceInput.listening');
  } else if (voiceTranscribing) {
    voiceStatusMessage = i18n.t('voiceInput.transcribing');
  }
  // Entering `listening` is announced by the voice controller; the placeholder
  // is not a live region, so `transcribing` is announced here.
  useEffect(() => {
    if (voiceTranscribing) {
      AccessibilityInfo.announceForAccessibility(i18n.t('voiceInput.transcribing'));
    }
  }, [voiceTranscribing]);

  const control = resolveChatComposerControlState({
    attachmentsCount: upload.attachments.length,
    sendableAttachmentsCount: upload.attachments.filter(
      attachment => !(attachment.status === 'error' && attachment.terminal === true)
    ).length,
    attachmentMax: AGENT_ATTACHMENT_MAX_FILES,
    disabled,
    sendDisabled,
    hasText,
    isFocused,
    isSending,
    isUploading: upload.isUploading,
    hasFailedAttachments: upload.hasFailedAttachments,
    voiceInputActive: voiceInput.isActive,
  });

  // The model chip's row and the input are separate rows, and the chip's row
  // keeps its space for as long as the keyboard has any claim on the composer:
  // losing it in the same frames the keyboard moved collapsed the chip through
  // the message field (video V1 ~4.5s and ~19s).
  //
  // Inside `KeyboardFollowPane` the transcript and the composer move with the
  // keyboard as one transform, so the row must NOT resize with it: a per-frame
  // height change resized the list on every keyboard frame, and the list
  // corrected its tail on each of those layout events. There the row's height is
  // a decision of the composer's own state, so the container never re-lays out
  // during the animation. Every other host still avoids its own keyboard, so it
  // keeps the collapse that moves with it.
  const insideKeyboardFollowPane = useInsideKeyboardFollowPane();
  // Inside the pane the row's presence follows the chip alone. A row that
  // waits for the JS keyboard flag appears only after the keyboard has landed,
  // and the composer would give that height back in one step right after the
  // animation; following the chip alone moves the composer at blur, before the
  // keyboard starts to move.
  const showToolbarRow = control.showToolbar || (!insideKeyboardFollowPane && keyboardVisible);

  // Once the chip is hidden, its row gives its height back in the same frames
  // as the keyboard. `keyboardVisible` reaches false only after the keyboard
  // has landed, so unmounting the row on that flag alone shifted the
  // transcript a second time, after the keyboard had finished moving. The
  // worklet reads only shared values and always writes `maxHeight`: Reanimated
  // keeps a style key a worklet stops returning, so a conditional key would
  // leave the row stuck at its collapsed height.
  const keyboardProgress = useKeyboardMotionProgress();
  const toolbarRowHeight = useSharedValue(0);
  const toolbarRowCollapsing = useSharedValue(false);
  useEffect(() => {
    toolbarRowCollapsing.value = !control.showToolbar;
  }, [control.showToolbar, toolbarRowCollapsing]);
  const collapsingRowStyle = useAnimatedStyle(() => ({
    maxHeight: toolbarRowCollapsing.value
      ? toolbarRowHeight.value * keyboardProgress.value
      : TOOLBAR_ROW_UNCLAMPED_HEIGHT,
    overflow: 'hidden',
  }));
  const constantRowStyle = useMemo(
    () => ({
      maxHeight: TOOLBAR_ROW_UNCLAMPED_HEIGHT,
      overflow: 'hidden' as const,
    }),
    []
  );
  const toolbarRowStyle = insideKeyboardFollowPane ? constantRowStyle : collapsingRowStyle;

  const { paste: pasteClipboard } = useClipboardPaste({
    addFile: async file => {
      await upload.addCandidates([file]);
    },
    addText: text => {
      // Same-render race guard, as in `handleSelectSlashCommand`: the button is
      // disabled while sending, but a press committed before that render — or
      // during the clipboard read — must not mutate a draft being submitted.
      // `inputEditable` adds the voice session, which the send lock does not
      // cover and whose next transcript would overwrite the pasted text.
      if (sendLockRef.current.isLocked() || !control.inputEditable) {
        return;
      }
      selectionRef.current = pasteTextIntoComposer(text, {
        input: inputRef.current,
        draft: textRef.current,
        selection: selectionRef.current,
        maxLength: CLOUD_AGENT_PROMPT_MAX_LENGTH,
        onChangeText: handleChangeText,
      });
    },
    onFailure: reason => {
      toast.error(clipboardPasteFailureMessage(reason) ?? describeClassificationFailure(reason));
    },
    maxBytes: AGENT_ATTACHMENT_MAX_BYTES,
  });

  const commandList = useMemo(
    () => createMobileSlashCommandList(activeSessionType, commands, commandState),
    [activeSessionType, commandState, commands]
  );
  const slashCommandSuggestions =
    slashCommandInput === null ? [] : getSlashCommandSuggestions(slashCommandInput, commandList);
  // The bound notice belongs beside the open slash menu: that is where the
  // reader expects to see every command, and a dropped row is otherwise
  // invisible.
  const slashCommandCatalogNotice = getSlashCommandCatalogNotice(commandCatalogStatus);

  // The strip must show share-prefilled files before the session resolves.
  const showAttachments = attachmentsEnabled || upload.attachments.length > 0;

  useEffect(() => {
    const clearRestoreFocusTimeout = () => {
      if (restoreFocusTimeoutRef.current !== null) {
        clearTimeout(restoreFocusTimeoutRef.current);
        restoreFocusTimeoutRef.current = null;
      }
    };

    const subscription = AppState.addEventListener('change', nextAppState => {
      const transition = resolveMessageInputAppStateTransition({
        nextAppState,
        restoreFocusOnActive: restoreFocusOnActiveRef.current,
        wasFocused: inputFocusedRef.current,
      });
      restoreFocusOnActiveRef.current = transition.restoreFocusOnActive;

      if (transition.shouldBlur) {
        clearRestoreFocusTimeout();
        inputRef.current?.blur();
      }

      // Schedule unconditionally when the transition asks for focus; gate at
      // fire time via refs so disabled/isSending flips never cancel a pending
      // restore after the flag was consumed.
      if (transition.shouldFocus) {
        clearRestoreFocusTimeout();
        restoreFocusTimeoutRef.current = setTimeout(() => {
          restoreFocusTimeoutRef.current = null;
          if (disabledRef.current || isSendingRef.current) {
            return;
          }
          inputRef.current?.focus();
        }, COMPOSER_FOCUS_RESTORE_DELAY_MS);
      }
    });

    return () => {
      subscription.remove();
      clearRestoreFocusTimeout();
    };
  }, []);

  const inputScrollable = shouldEnableComposerInputScroll(measureHeight, inputMaxHeight);
  // Swipe down on the message field to dismiss the keyboard. The detector is
  // attached to the field only (inside the row), never to the whole row: a pan
  // recognizer wrapped around the send control cancels its press whenever a
  // tap drifts down past the activation offset before release, so the tap
  // dismissed the keyboard instead of sending and the reader had to tap again.
  const dismissKeyboardPan = useMemo(
    () =>
      // eslint-disable-next-line new-cap -- RNGH's gesture builder API is Gesture.Pan().
      Gesture.Pan()
        .runOnJS(true)
        .activeOffsetY(DISMISS_KEYBOARD_ACTIVE_OFFSET_Y)
        .failOffsetX([-DISMISS_KEYBOARD_FAIL_OFFSET_X, DISMISS_KEYBOARD_FAIL_OFFSET_X])
        .enabled(!inputScrollable)
        .onStart(() => {
          Keyboard.dismiss();
        }),
    [inputScrollable]
  );

  // Android: ReactEditText.requestDisallowInterceptTouchEvent(true) on ACTION_DOWN
  // (ReactEditText.kt) blocks RNGH Pan from seeing the stream start when the drag
  // begins on the focused EditText. JS onTouch* still bubbles to this host View
  // (BaseViewConfig.android.js topTouchStart/Move), so track pageY here and dismiss
  // once dy crosses the same threshold as the pan. iOS keeps the RNGH path only.
  const androidDismissGestureRef = useRef<AndroidDismissKeyboardGesture | null>(null);

  const resetAndroidDismissGesture = useCallback((event: GestureResponderEvent) => {
    const gesture = androidDismissGestureRef.current;
    if (gesture && gesture.identifier !== event.nativeEvent.identifier) {
      return;
    }
    androidDismissGestureRef.current = null;
  }, []);

  const handleAndroidDismissTouchStart = useCallback((event: GestureResponderEvent) => {
    const gesture = androidDismissGestureRef.current;
    if (gesture && gesture.identifier !== event.nativeEvent.identifier) {
      return;
    }
    androidDismissGestureRef.current = {
      identifier: event.nativeEvent.identifier,
      startPageX: event.nativeEvent.pageX,
      startPageY: event.nativeEvent.pageY,
      dismissed: false,
      failed: false,
    };
  }, []);

  const tryAndroidDismissKeyboardFromTouchMove = useCallback(
    (event: GestureResponderEvent): boolean => {
      const gesture = androidDismissGestureRef.current;
      if (
        !gesture ||
        gesture.identifier !== event.nativeEvent.identifier ||
        gesture.dismissed ||
        gesture.failed ||
        inputScrollable
      ) {
        return false;
      }
      const dx = event.nativeEvent.pageX - gesture.startPageX;
      const dy = event.nativeEvent.pageY - gesture.startPageY;
      if (Math.abs(dx) > DISMISS_KEYBOARD_FAIL_OFFSET_X) {
        gesture.failed = true;
        return false;
      }
      if (dy < DISMISS_KEYBOARD_ACTIVE_OFFSET_Y) {
        return false;
      }
      gesture.dismissed = true;
      Keyboard.dismiss();
      return true;
    },
    [inputScrollable]
  );

  const handleAndroidDismissTouchMove = useCallback(
    (event: GestureResponderEvent) => {
      tryAndroidDismissKeyboardFromTouchMove(event);
    },
    [tryAndroidDismissKeyboardFromTouchMove]
  );

  const shouldCaptureAndroidDismissMove = useCallback(
    (event: GestureResponderEvent) => tryAndroidDismissKeyboardFromTouchMove(event),
    [tryAndroidDismissKeyboardFromTouchMove]
  );

  const androidDismissKeyboardTouchProps =
    Platform.OS === 'android'
      ? {
          onTouchStart: handleAndroidDismissTouchStart,
          onTouchMove: handleAndroidDismissTouchMove,
          onTouchEnd: resetAndroidDismissGesture,
          onTouchCancel: resetAndroidDismissGesture,
          onMoveShouldSetResponderCapture: shouldCaptureAndroidDismissMove,
        }
      : undefined;

  function clearDraft() {
    // Drain any pending coalesced value (a final voice transcript can `push`
    // after `submit`'s `flush`). Publishing it here clears `hasPending` so the
    // already-scheduled frame callback becomes a no-op; the direct setters
    // below then override the published value in the same batched commit.
    restoredFailedSendRef.current = null;
    composerFrameCoalescer.flush();
    textRef.current = '';
    publishDerivedState('', null);
    setGoalComposeActive(false);
    measureHandleRef.current?.reset();
    clearComposerInput(inputRef.current);
    // Clear the persisted draft only on successful send / explicit clear,
    // never on navigation-away, process kill, or sign-out.
    if (draftKey && userId) {
      void clearStoredDraft(userId, draftKey);
    }
  }
  clearDraftRef.current = clearDraft;

  async function handleSend() {
    // Trim alone keeps zero-width and control characters, which draw nothing:
    // a draft of them must send exactly what an empty one sends, so the prompt
    // below is empty even though the input still holds them.
    const trimmed = composerPromptText(textRef.current);
    // Decide admission from live values, not render-time `control.canSend`,
    // which can lag behind a same-frame edit. An empty prompt with no sendable
    // attachment is never sent. "Sendable" counts non-terminal chips: upload is
    // deferred to send, so chips are still `pending` (not `uploaded`) here.
    const sendableAttachmentsCount = upload.attachments.filter(
      attachment => !(attachment.status === 'error' && attachment.terminal === true)
    ).length;
    if (
      (trimmed.length === 0 && sendableAttachmentsCount === 0) ||
      disabled ||
      sendDisabled ||
      isSending
    ) {
      return;
    }
    if (upload.hasFailedAttachments) {
      toast.error(i18n.t('agentChat.composer.removeFailedAttachments'));
      return;
    }
    // The model changed after the images were attached, to one that reads none.
    if (!attachmentsEnabled && attachmentDelivery === 'local' && upload.attachments.length > 0) {
      toast.error(i18n.t('agentChat.composer.modelCannotReadImages'));
      return;
    }

    const submission = parseChatComposerSubmission(trimmed, commandList, {
      hasAttachments: upload.attachments.length > 0,
      sessionType: activeSessionType,
      remoteCommandState: commandState,
    });

    if (submission.type === 'attachment-error') {
      setSlashCommandFeedback(i18n.t('agentChat.composer.attachmentsWithSlashCommands'));
      return;
    }
    if (submission.type === 'argument-error') {
      setSlashCommandFeedback(submission.message);
      return;
    }
    if (submission.type === 'upgrade-required') {
      setSlashCommandFeedback(submission.message);
      return;
    }
    // Valid submission: drop a rejection left over from an earlier attempt.
    setSlashCommandFeedback(null);

    if (submission.type === 'goal-compose') {
      // Bare `/goal` is a compose mode: keep the draft, mark the composer so the
      // objective hint appears, and focus the input so the user can type the
      // objective. Normalize the retained draft to `/goal ` first — a bare
      // `/goal` with no separator would put the next keystroke directly after
      // `goal` (`/goalShip it`), which is no longer a goal command and would be
      // sent as an ordinary prompt. `applyComposerText` moves the caret to the
      // end and focuses the input. The next send parses as `/goal <objective>`
      // and forwards to the CLI.
      setGoalComposeActive(true);
      applyComposerText(`${trimmed} `);
      return;
    }
    // Any other submission leaves goal compose mode.
    setGoalComposeActive(false);

    // The admission lock is owned by `settleVoiceInputBeforeSubmit` for the
    // full settle + submit sequence, so `handleSend` performs validation and
    // executes the submission without re-acquiring/releasing the lock or
    // toggling pending state. That keeps one authority and lets the lock
    // protect the entire asynchronous send.
    impactHaptic(Haptics.ImpactFeedbackStyle.Light);
    try {
      // Upload pending attachments on the prompt branch only. Slash commands
      // and session controls never carry chips (`parseChatComposerSubmission`
      // rejects attachments plus a slash command with `attachment-error`).
      // `uploaded` is a plain object; `{ ok: false }` is truthy, so test `ok`.
      let uploaded: Extract<UploadPendingResult, { ok: true }> | undefined = undefined;
      if (submission.type === 'prompt') {
        const result = await upload.uploadPending();
        if (!result.ok) {
          // An in-flight retry blocks send; a terminal chip is already guarded
          // by `hasFailedAttachments`, and an upload failure already toasted in
          // `startUpload`.
          if (upload.isUploading) {
            toast.error(i18n.t('agentChat.composer.waitForUploads'));
          }
          return;
        }
        uploaded = result;
      }

      await executeChatComposerSubmission(
        submission,
        {
          onSendCommand,
          onCreateSession,
          onRestartSession,
          onExitSession: async onAccepted => {
            await onExitSession(onAccepted, submissionLockRef, voiceInput.settleBeforeSubmit);
          },
          confirmExitSession: confirmExit,
          onSendPrompt: async prompt => {
            const optimisticChips = upload.attachments;
            // The message id the transport carried for this send, captured as
            // the host reports it. Unset when the send failed before any
            // optimistic row existed: nothing was delivered under an id, so
            // nothing can suppress the restore. A holder rather than a local
            // keeps control-flow narrowing out of the read below, because the
            // write happens inside the callback.
            const sent: SentMessageId = {};
            try {
              await onSend(prompt, {
                attachments: uploaded?.wire,
                submission: uploaded?.submission,
                images: uploaded?.images,
                onOptimisticSend: messageId => {
                  sent.messageId = messageId;
                  // The optimistic row is already in the transcript. Clear the
                  // draft and chips (non-destructively) and stop the spinner so
                  // the prompt never renders in both the transcript and the input.
                  // Only the draft that was actually sent is cleared: text typed
                  // while the send was in flight is the next message, and the
                  // keyboard is left exactly where the person had it — dismissing
                  // it here took the focused input away on every send (video V1
                  // ~4.4s and ~18.9s).
                  if (composerPromptText(textRef.current) === trimmed) {
                    clearDraft();
                  }
                  upload.clearOptimistic();
                  setIsSending(false);
                },
              });
              // The optimistic clear keeps the path so a failed-send restore
              // can retry under it. Only a completed send rotates the upload
              // path and submission messageUuid for the next message.
              upload.commitSent();
            } catch (error) {
              // A send the server confirmed resolves success and never reaches
              // this catch. The check here only answers whether the send that
              // just failed is itself confirmed under its own id, so a
              // different, earlier message with the same words never suppresses
              // the restore.
              const { messageId: sentMessageId } = sent;
              const delivered =
                sentMessageId !== undefined && isPromptDelivered?.(prompt, sentMessageId) === true;
              // Transport failure: restore only when the composer is still
              // empty, so a newer draft is never overwritten.
              if (!delivered && !hasContentRef.current()) {
                if (prompt !== '') {
                  applyComposerText(prompt);
                }
                upload.restoreChips(optimisticChips);
                // The confirmed row makes this exact restore a duplicate. The
                // send's own id is what identifies it.
                if (sentMessageId !== undefined) {
                  restoredFailedSendRef.current = {
                    text: prompt,
                    messageId: sentMessageId,
                    attachmentIds: optimisticChips.map(chip => chip.id),
                  };
                }
              }
              throw error;
            }
          },
        },
        {
          clearDraft,
          dismiss: () => {
            Keyboard.dismiss();
          },
        }
      );
    } catch {
      // Draft preserved; error already surfaced by the caller. The helper
      // will release the lock and clear pending state in its finally block.
    }
  }

  function handleSelectionChange(event: TextInputSelectionChangeEvent) {
    selectionRef.current = event.nativeEvent.selection;
  }

  function handleSelectSlashCommand(command: SlashCommandInfo) {
    // Same-render race guard: a suggestion row rendered before the send started
    // can be tapped while the lock is held. Because the lock is the authority
    // for admission to any composer mutation, bail synchronously instead of
    // relying on a later render to hide the list.
    if (sendLockRef.current.isLocked()) {
      return;
    }
    applyComposerText(`/${command.name} `);
  }

  // Visible newline control for the Return-sends preference: inserts `\n` at
  // the caret the same way the platform paste does, without ever submitting.
  function handleInsertNewline() {
    if (sendLockRef.current.isLocked() || !control.inputEditable) {
      return;
    }
    selectionRef.current = pasteTextIntoComposer('\n', {
      input: inputRef.current,
      draft: textRef.current,
      selection: selectionRef.current,
      maxLength: CLOUD_AGENT_PROMPT_MAX_LENGTH,
      onChangeText: handleChangeText,
    });
  }

  async function submit() {
    // Commit any coalesced derived state (hasText, measure, slash command)
    // before the send decision, so a submit in the same frame as the last
    // keystroke never reads stale derived state.
    composerFrameCoalescer.flush();
    // `settleVoiceInputBeforeSubmit` is the sole admission owner for the
    // entire voice-settle + asynchronous send sequence. It acquires the
    // SubmitLock, sets pending state, waits for the final transcript, runs
    // `handleSend`, and releases the lock in its finally block. Because the
    // lock is held throughout, `handleSend` does not acquire or release it.
    await settleVoiceInputBeforeSubmit({
      lock: submissionLockRef,
      onPendingChange: setIsSending,
      settleVoiceInput: voiceInput.settleBeforeSubmit,
      submit: handleSend,
    });
  }

  const submitRef = useRef(submit);
  submitRef.current = submit;

  const autoSendFiredRef = useRef(false);
  useEffect(() => {
    if (
      !shouldAutoSendPrefilledShare({
        autoSend: autoSendArmed,
        alreadyFired: autoSendFiredRef.current,
        shareDelivered,
        hasText,
        hasAttachments: upload.attachments.length > 0,
        attachmentsEnabled,
        canSend: control.canSend,
        isUploading: upload.isUploading,
        hasFailedAttachments: upload.hasFailedAttachments,
      })
    ) {
      return;
    }
    autoSendFiredRef.current = true;
    void runSubmit(submitRef.current);
  }, [autoSendArmed, shareDelivered, hasText, attachmentsEnabled, control.canSend, upload]);

  function handleStop() {
    impactHaptic(Haptics.ImpactFeedbackStyle.Medium);
    // Arm the remount restore; the remount effect reads the live text, so
    // a transcript that lands between this tap and the remount is kept (the
    // gateway upload resolves after Stop).
    pendingDraftRestoreRef.current = true;
    Keyboard.dismiss();
    setIsFocused(false);
    // Arm the state machine and clear the completion flag.  The effect
    // watching [disabled, stopCompleted] transitions armed→settled→idle
    // after the interrupt round-trip finishes and the parent clears the
    // disabled lock.  A generation counter prevents a stale completion
    // from a superseded stop call from triggering a premature remount.
    stopRemountPhaseRef.current = 'armed';
    setStopCompleted(false);
    stopGenerationRef.current += 1;
    const gen = stopGenerationRef.current;
    const complete = async () => {
      try {
        await onStop?.();
      } catch {
        // onStop failures are deliberately swallowed — finally already
        // signalled stopCompleted with the generation guard.
      } finally {
        if (stopGenerationRef.current === gen) {
          setStopCompleted(true);
        }
      }
    };
    void complete();
  }

  function handleInputLayout(event: LayoutChangeEvent) {
    const nextWidth = Math.max(Math.floor(event.nativeEvent.layout.width), 0);
    setInputWidth(current => (current === nextWidth ? current : nextWidth));
  }

  const handleAddAttachment = useCallback(async () => {
    // Fire-and-forget: the upload hook owns its own progress + error toasts,
    // and the composer's send flow consults `upload.isUploading` /
    // `upload.hasFailedAttachments` to gate admission.
    void addCandidates(
      await (attachmentDelivery === 'local' ? pickAgentImages : pickAgentAttachments)(
        showActionSheetWithOptions,
        {
          userId,
          surface: 'agent-chat',
          sessionId: sessionId ?? null,
          // Carried so a launch this composer loses to an Activity recreation
          // reopens the same session in the same organization scope.
          organizationId: organizationId ?? null,
        },
        themedSheet
      )
    );
  }, [
    addCandidates,
    attachmentDelivery,
    showActionSheetWithOptions,
    userId,
    sessionId,
    organizationId,
    themedSheet,
  ]);

  const textInputStyle: TextStyle = {
    color: colors.foreground,
    fontSize,
    includeFontPadding: false,
    lineHeight,
    height: measureHeight,
    paddingHorizontal: COMPOSER_INPUT_PADDING_HORIZONTAL,
    paddingVertical: 12,
    textAlignVertical: 'top',
    width: '100%',
  };
  const suggestionRow =
    suggestion && onAcceptSuggestion && onDismissSuggestion ? (
      <Animated.View
        entering={selectReducedMotionEntrance(reducedMotion, FadeIn.duration(150))}
        exiting={selectReducedMotionEntrance(reducedMotion, FadeOut.duration(100))}
      >
        <SuggestionCard
          key={suggestion.requestId}
          text={suggestion.text}
          actions={suggestion.actions}
          onAccept={async index => {
            await onAcceptSuggestion(suggestion.requestId, index);
          }}
          onDismiss={async () => {
            await onDismissSuggestion(suggestion.requestId);
          }}
        />
      </Animated.View>
    ) : null;

  // Landscape safe area: pad the whole composer content (suggestion card,
  // toolbar, attachment strip, voice row, counter, input row with the send
  // control) by the sensor side insets while the BlurBar background stays
  // full-bleed. The insets are 0 in portrait, so portrait geometry is
  // unchanged, and the rotation applies as a style-only re-render — no
  // remount, so the uncontrolled input keeps its text.
  return (
    <BlurBar className={barClassName}>
      <View style={{ paddingLeft: sideInsets.left, paddingRight: sideInsets.right }}>
        <ChatComposerMeasure
          handleRef={measureHandleRef}
          fontSize={TEXT_INPUT_FONT_SIZE}
          fontScale={fontScale}
          lineHeight={TEXT_INPUT_LINE_HEIGHT}
          maxHeight={rawInputMaxHeight}
          minHeight={inputMinHeight}
          onMeasureChange={handleMeasureChange}
          textContentWidth={resolveComposerTextContentWidth(inputWidth)}
          verticalPadding={TEXT_INPUT_VERTICAL_PADDING}
        />

        {suggestionRow}

        {!suggestionRow && showToolbarRow ? (
          <Animated.View
            style={toolbarRowStyle}
            onLayout={event => {
              if (!toolbarRowCollapsing.value) {
                toolbarRowHeight.value = event.nativeEvent.layout.height;
              }
            }}
          >
            <Animated.View
              // The row is never animated out. An exit animation leaves its
              // snapshot painted while the input row has already moved up into
              // that space, so the collapsing model chip drew over the message
              // field (video V1 ~4.5s and ~19s). The chip and the field stay in
              // separate rows, and when the row does go there is nothing left to
              // paint through the input.
              entering={
                control.showToolbar
                  ? selectReducedMotionEntrance(reducedMotion, FadeIn.duration(150))
                  : undefined
              }
              pointerEvents={control.showToolbar ? 'auto' : 'none'}
              accessibilityElementsHidden={!control.showToolbar}
              importantForAccessibility={control.showToolbar ? 'auto' : 'no-hide-descendants'}
              className={control.showToolbar ? undefined : 'opacity-0'}
            >
              <ChatToolbar
                modeControl={modeControl}
                model={model}
                variant={variant}
                modelOptions={modelOptions}
                onModelSelect={onModelSelect}
                disabled={control.toolbarDisabled}
                onPaste={attachmentsEnabled ? pasteClipboard : undefined}
                pasteDisabled={!control.inputEditable}
                modelLocked={modelLocked}
                modelLockLabel={modelLockLabel}
                isLoadingModels={isLoadingModels}
                onRetryModels={onRetryModels}
                className={toolbarClassName}
              />
            </Animated.View>
          </Animated.View>
        ) : null}

        {sharePrefill.failed ? (
          <SharePrefillFailure
            onRetry={() => {
              sharePrefill.retry();
            }}
            onDismiss={() => {
              sharePrefill.dismiss();
            }}
          />
        ) : null}

        {showAttachments ? (
          <AttachmentPreviewStrip
            attachments={upload.attachments}
            onRemove={removeAttachment}
            onRetry={retryAttachment}
            onMove={moveAttachment}
            onReorder={reorderAttachments}
          />
        ) : null}

        {upload.attachments.some(attachment => attachment.metadataStripFailed === true) ? (
          <AccessibleStatus
            tone="error"
            message={i18n.t('agentChat.composer.photoMetadataNotRemoved')}
            className="mb-2 px-4 text-xs"
          />
        ) : null}

        {slashCommandInput !== null && slashCommandCatalogNotice !== null && !isSending ? (
          <AccessibleStatus
            tone="status"
            message={slashCommandCatalogNotice}
            className="mb-2 px-4 text-xs"
          />
        ) : null}

        {slashCommandSuggestions.length > 0 && !isSending ? (
          <Animated.View
            entering={selectReducedMotionEntrance(reducedMotion, FadeIn.duration(150))}
            exiting={selectReducedMotionEntrance(reducedMotion, FadeOut.duration(100))}
          >
            <SlashCommandSuggestions
              commands={slashCommandSuggestions}
              onSelect={handleSelectSlashCommand}
            />
          </Animated.View>
        ) : null}

        <AccessibleStatus
          message={slashCommandFeedback}
          tone="error"
          className="mb-2 px-4 text-xs"
        />

        {goalComposeActive ? (
          <AccessibleStatus
            message={i18n.t('agentChat.goal.editPlaceholder')}
            tone="status"
            className="px-4 pb-1 text-xs"
          />
        ) : null}

        {counterRemaining !== null ? (
          <RemainingCharactersCounter remaining={counterRemaining} className="px-4 pb-1" />
        ) : null}

        <ChatComposerInputRow
          key={inputEpoch}
          dismissKeyboardPan={dismissKeyboardPan}
          androidDismissTouchProps={androidDismissKeyboardTouchProps}
          attachmentsEnabled={attachmentsEnabled}
          canSend={control.canSend}
          // The row's `disabled` only gates the Stop control, which keeps
          // the merged gate it had before the send gate was split out.
          disabled={disabled || sendDisabled}
          hasSendableContent={control.hasSendableContent}
          inputAccessibilityDisabled={control.inputAccessibilityDisabled}
          inputEditable={control.inputEditable}
          inputEmpty={inputEmpty}
          inputRef={inputRef}
          isSending={isSending}
          isStreaming={isStreaming}
          canRetryStop={canRetryStop}
          maxInputHeight={inputMaxHeight}
          measureHeight={measureHeight}
          onAddAttachment={() => {
            void handleAddAttachment();
          }}
          onChangeText={handleChangeText}
          onInputBlur={() => {
            inputFocusedRef.current = false;
            setIsFocused(false);
          }}
          onInputFocus={() => {
            inputFocusedRef.current = true;
            setIsFocused(true);
          }}
          onInputLayout={handleInputLayout}
          onInputContentSizeChange={handleInputContentSizeChange}
          onInsertNewline={handleInsertNewline}
          onSelectionChange={handleSelectionChange}
          onStop={handleStop}
          onSubmit={() => {
            void runSubmit(submit);
          }}
          onToggleVoice={() => {
            void voiceInput.toggle();
          }}
          paperclipDisabled={control.paperclipDisabled}
          placeholder={voiceStatusMessage ?? placeholder}
          returnSendsMessage={returnSendsMessage}
          sendDisabledReason={sendDisabledReason}
          textInputStyle={textInputStyle}
          voiceDisabled={control.voiceDisabled}
          voiceInputStatus={voiceInput.status}
        />
      </View>
      {dialog}
      {exitDialog}
    </BlurBar>
  );
}
