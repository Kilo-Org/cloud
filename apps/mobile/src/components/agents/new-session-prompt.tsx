/* eslint-disable max-lines -- The new-session prompt owns its uncontrolled input, starter chips, counter, newline control, voice dictation, and attachment strip end-to-end in one cohesive surface. */
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
import { LinearGradient } from 'expo-linear-gradient';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Animated, {
  createAnimatedComponent,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { useKeyboardMotionProgress } from '@/components/keyboard-motion-provider';
import {
  AccessibilityInfo,
  InputAccessoryView,
  Keyboard,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  TextInput as RNTextInput,
  type TextInput,
  type TextInputSelectionChangeEvent,
  type TextStyle,
  View,
} from 'react-native';
import { useAppLockStatus } from '@/lib/app-unlock-status-context';
import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { textActionTargetClass, TOUCH_TARGET_DP } from '@/lib/a11y/tap-target';
import { CornerDownLeft } from '@/components/ui/icons';
import { toast } from 'sonner-native';
import { useTranslation } from 'react-i18next';

import { AttachmentPreviewStrip } from '@/components/agents/attachment-preview-strip';
import { QueryError } from '@/components/query-error';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { InputFrame } from '@/components/ui/input-frame';
import { RemainingCharactersCounter } from '@/components/ui/remaining-characters-counter';
import { Text } from '@/components/ui/text';
import {
  type ComposerSelection,
  pasteTextIntoComposer,
} from '@/components/agents/composer-paste-text';
import { ChatToolbar } from '@/components/agents/chat-toolbar';
import {
  NEW_SESSION_PROMPT_DEFAULT_LINES,
  NEW_SESSION_PROMPT_LINE_HEIGHT,
  NEW_SESSION_PROMPT_VERTICAL_INSET,
  resolveNewSessionPromptHeight,
  shouldEnableComposerInputScroll,
} from '@/components/agents/chat-composer-input-height';
import { useReturnSendsMessagePreference } from '@/lib/hooks/use-return-sends-message-preference';
import { REWRITTEN_INPUT_AUTO_CORRECT } from '@/lib/input-suggestions';
import {
  resolveNewSessionPromptControlState,
  resolvePromptCounterRemaining,
} from '@/components/agents/new-session-prompt-state';
import {
  resolveComposerEdgeFadeHeight,
  resolveNewSessionPromptMinHeight,
} from '@/components/agents/new-session-prompt-fit';
import { NewSessionPromptClone } from '@/components/agents/new-session-prompt-clone';
import { NewSessionPromptControls } from '@/components/agents/new-session-prompt-controls';
import { type NewSessionPromptProps } from '@/components/agents/new-session-prompt-types';
import { hasVisibleComposerText } from '@/lib/composer-text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useSharePrefill } from '@/lib/share-prefill';
import { SharePrefillFailure } from '@/components/agents/share-prefill-failure';
import { resolveAlphaColor } from '@/lib/theme-color';
import { cn } from '@/lib/utils';
import {
  applyVoiceDraftAtSelection,
  type PreparedVoiceInsertion,
  prepareVoiceInsertion,
} from '@/lib/voice-input/voice-input-draft';
import { useVoiceInput } from '@/lib/voice-input/use-voice-input';
import { describeClassificationFailure } from '@/lib/agent-attachments/validate';
import { AGENT_ATTACHMENT_MAX_BYTES } from '@/lib/agent-attachments/constants';
import {
  hasAnyFailedAttachment,
  isAnyAttachmentUploading,
} from '@/lib/agent-attachments/agent-attachment-types';
import {
  clipboardPasteFailureMessage,
  useClipboardPaste,
} from '@/lib/agent-attachments/use-clipboard-paste';

// Mirrors the input's `text-base`.
const PROMPT_INPUT_FONT_SIZE = 16;
const PROMPT_INPUT_ANDROID_HORIZONTAL_INSET = 24;
/**
 * Where a scrolled field cuts its topmost line, from the field's top. Android's
 * EditText clips scrolled text at its padding, so the cut is at the text box.
 * The iOS text view draws scrolled text through its padding and clips at its
 * own bounds, so the cut is at the field's top edge.
 */
const PROMPT_TOP_CLIP_EDGE = Platform.OS === 'ios' ? 0 : NEW_SESSION_PROMPT_VERTICAL_INSET;
/** A sub-pixel scroll is not a hidden line above the field. */
const PROMPT_SCROLLED_THRESHOLD = 0.5;
const PROMPT_INPUT_MAX_CHARS = CLOUD_AGENT_PROMPT_MAX_LENGTH;
/** Minimum pressable size: 44pt on iOS, 48dp on Android (WCAG 2.5.8 AA). */
const PROMPT_HIT_TARGET = Platform.OS === 'android' ? 48 : 44;
// LinearGradient is not NativeWind-mapped; the physical style objects follow
// the skeleton.tsx overlay pattern. The band starts at the clip edge, where a
// scrolled field cuts its topmost line, and its height comes from the scroll
// offset on the UI thread.
const PROMPT_TOP_FADE_STYLE = {
  position: 'absolute',
  left: 0,
  right: 0,
  top: PROMPT_TOP_CLIP_EDGE,
} as const;
const PROMPT_TOP_FADE_FILL = { flex: 1 } as const;
// The bottom band is iOS-only: the hard bottom cut was seen and the band proven
// on iOS, while an Android emulator run never reached a state where a line is
// cut at the text box's bottom edge. The iOS text view draws scrolled text through
// its padding and clips at its own bounds, so the band sits at the field's
// bottom edge. Its height comes from the scroll offset and the field's current
// height, on the UI thread.
const PROMPT_BOTTOM_FADE_STYLE = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
} as const;
const PROMPT_BOTTOM_FADE_FILL = { flex: 1 } as const;
/**
 * How far past the hidden part a fade band reaches, in lines. iOS gets a quarter
 * line, so a clipped descender or ascender fades instead of ending flat at the
 * edge. Android gets none: its band stays at the hidden part, the rule it
 * shipped with, because no device run proved a change there.
 */
const PROMPT_EDGE_FADE_RAMP_LINES = Platform.OS === 'ios' ? 0.25 : 0;
const AnimatedPromptInput = createAnimatedComponent(RNTextInput);

/**
 * The field's rendered height at a keyboard motion progress, in points. The
 * field grows from its keyboard-closed floor to its keyboard-open floor as the
 * keyboard lands, so the bottom fade's cut edge moves with it.
 */
function resolvePromptRenderedHeight(
  closedPromptHeight: number,
  promptHeight: number,
  progress: number
): number {
  'worklet';
  return (
    closedPromptHeight + (promptHeight - closedPromptHeight) * Math.max(0, Math.min(1, progress))
  );
}

type NewSessionPromptComponentProps = NewSessionPromptProps & {
  /**
   * Return (when the Return-sends preference is on) triggers the host's Start
   * flow. Omitted by hosts that have not wired the preference, so Return is a
   * no-op there rather than starting on its own.
   */
  onStartSession?: () => void;
};

/**
 * New-session prompt surface: model/mode toolbar, attachment strip,
 * full-width multiline text input, and bottom action row (paperclip leading,
 * voice toggle trailing). Owns the prompt ref (for voice input to read), the
 * height-measuring TextInput machinery, and the `useVoiceInput` hook. The
 * route listens to `onChangeText` so the create handler can read the live
 * prompt value after `settleVoiceInputBeforeSubmit` resolves; the attachment,
 * repository, and create flows stay in the route so navigation and tRPC
 * mutations stay colocated.
 */
export function NewSessionPrompt({
  attachments,
  attachmentMax,
  isCreating,
  isModelsError,
  isLoadingModels,
  mode,
  model,
  variant,
  modelOptions,
  modelSelectionFailure = null,
  onChangeText,
  onModeChange,
  onModelSelect,
  customOptions = [],
  modelLocked = false,
  modelLockLabel,
  onAddAttachment,
  onRemoveAttachment,
  onRetryAttachment,
  onMoveAttachment,
  onReorderAttachments,
  onRefetchModels,
  onPrefillAttachments,
  shareId,
  voiceInputSettlerRef,
  initialPrompt,
  frameHeight,
  keyboardClosedFrameHeight,
  cardTop = 0,
  lineCount = NEW_SESSION_PROMPT_DEFAULT_LINES,
  keyboardClosedLineCount = lineCount,
  onStartSession,
  isCloneEntry = false,
  autoFocusOnMount = true,
}: Readonly<NewSessionPromptComponentProps>) {
  const appLockStatus = useAppLockStatus();
  const appUnlocked = appLockStatus === 'unlocked';
  // Arrival focus is decided once the lock preference resolves: a share prefill
  // populates the composer and keeps the field idle, and unlocking later never
  // raises the keyboard again. The decision stays latched so a lock transition
  // cannot turn the arrival grant back on. The host's grant is not latched
  // while it is still false: it depends on data that may load after the lock
  // preference resolves, and the field may still take focus once when the host
  // allows it.
  const shareFocusVetoed = shareId !== undefined && shareId !== '';
  const arrivalFocusSettledRef = useRef(false);
  const colors = useThemeColors();
  const { t } = useTranslation();
  const accessoryId = useId();
  const fontScale = useLiveFontScale();
  const { returnSendsMessage } = useReturnSendsMessagePreference();
  // The counter's remaining count, or null while it is hidden. Only the value
  // the card renders is held: the raw character count is not, so a keystroke
  // that leaves the counter hidden publishes nothing and re-renders nothing.
  const [counterRemaining, setCounterRemaining] = useState<number | null>(() =>
    resolvePromptCounterRemaining(initialPrompt?.length ?? 0)
  );
  const publishedCounterRef = useRef<number | null>(
    resolvePromptCounterRemaining(initialPrompt?.length ?? 0)
  );
  const promptRef = useRef(initialPrompt ?? '');
  const promptInputRef = useRef<TextInput>(null);
  useEffect(() => {
    if (!appUnlocked) {
      promptInputRef.current?.blur();
    }
    if (appLockStatus === 'preference-loading' || arrivalFocusSettledRef.current) {
      return;
    }
    if (appLockStatus === 'locked' || shareFocusVetoed) {
      arrivalFocusSettledRef.current = true;
      return;
    }
    if (autoFocusOnMount) {
      arrivalFocusSettledRef.current = true;
      promptInputRef.current?.focus();
    }
  }, [appLockStatus, appUnlocked, autoFocusOnMount, shareFocusVetoed]);
  // Last caret the input reported. Paste inserts here so the button behaves
  // like the platform paste.
  const promptSelectionRef = useRef<ComposerSelection | null>(null);
  // Selection-aware dictation state: the insertion cuts prepared once at
  // session start, the draft the last speech result produced, and the abort
  // trigger. A user edit (including an IME edit, which fires onChangeText)
  // diverges the live draft from the expected draft, so the next speech result
  // aborts instead of inserting into the edit.
  const voicePreparedInsertionRef = useRef<PreparedVoiceInsertion | null>(null);
  const voiceExpectedDraftRef = useRef('');
  const abortVoiceInputRef = useRef<(() => Promise<boolean>) | null>(null);
  const promptLineHeight = NEW_SESSION_PROMPT_LINE_HEIGHT * fontScale;
  // The band's extra reach past the hidden part, in points at this font scale.
  const promptEdgeFadeRamp = PROMPT_EDGE_FADE_RAMP_LINES * promptLineHeight;
  // The card rows that render only in some states, read by name in the render
  // below (the measured card chrome covers their height without a static
  // budget, so they need no separate reservation here).
  const showsAttachmentStatus = attachments.some(
    attachment => attachment.metadataStripFailed === true
  );
  const showsCounter = counterRemaining !== null;
  const [topChromeHeight, setTopChromeHeight] = useState(0);
  const [bottomChromeHeight, setBottomChromeHeight] = useState(0);
  const cardChromeHeight =
    topChromeHeight > 0 && bottomChromeHeight > 0 ? topChromeHeight + bottomChromeHeight + 2 : 0;
  const fit = {
    cardTop,
    cardChromeHeight,
    preferredMinHeight: resolveNewSessionPromptHeight(promptLineHeight, lineCount),
    lineHeight: promptLineHeight,
    preferredLines: lineCount,
  };
  const promptHeight = resolveNewSessionPromptMinHeight({ ...fit, frameHeight: frameHeight ?? 0 });
  const closedPromptHeight = resolveNewSessionPromptMinHeight({
    ...fit,
    preferredMinHeight: resolveNewSessionPromptHeight(promptLineHeight, keyboardClosedLineCount),
    preferredLines: keyboardClosedLineCount,
    frameHeight: keyboardClosedFrameHeight ?? frameHeight ?? 0,
  });
  const keyboardProgress = useKeyboardMotionProgress();
  const promptHeightStyle = useAnimatedStyle(() => ({
    height: resolvePromptRenderedHeight(closedPromptHeight, promptHeight, keyboardProgress.value),
  }));

  // The draft's own laid-out height, reported by the input on every content
  // change on Android. The field keeps its size, so this only decides whether a
  // vertical drag over the field scrolls the draft or the form behind it: a
  // drag over a field whose text fits belongs to the form, exactly as it did
  // when the field grew to its text and only scrolled once the cap stopped it.
  //
  // iOS cannot use the report: Fabric emits `onContentSizeChange` only when the
  // field's own frame changes (`RCTTextInputComponentView` `updateLayoutMetrics`),
  // and this field's frame does not change while the user types. The gate stayed
  // closed, and a text view that cannot scroll never follows its caret, so the
  // lines past the third and the caret were hidden. The iOS field always scrolls:
  // a text view whose content fits does not take a vertical drag, so the form
  // still gets it.
  // The rounded content height is kept in a ref, not state: only the gate's
  // boolean transition is rendered, so a height report that does not cross the
  // threshold does not re-render the toolbar, strip, and controls.
  const contentHeightRef = useRef(0);
  const [promptScrolls, setPromptScrolls] = useState(Platform.OS === 'ios');
  const promptScrollsEnabled =
    Platform.OS === 'ios' ||
    shouldEnableComposerInputScroll(contentHeightRef.current, promptHeight);
  if (promptScrollsEnabled !== promptScrolls) {
    // A frame or keyboard fit change can move the threshold without another
    // native content-size event. Sync during render (not in a passive effect) so
    // the commit that consumes the new height already uses the updated gate.
    setPromptScrolls(promptScrollsEnabled);
  }
  const syncPromptScrollGate = useCallback(
    (nextContentHeight: number, nextPromptHeight: number) => {
      const nextScrolls =
        Platform.OS === 'ios' ||
        shouldEnableComposerInputScroll(nextContentHeight, nextPromptHeight);
      setPromptScrolls(current => (current === nextScrolls ? current : nextScrolls));
      return nextScrolls;
    },
    []
  );
  // The fade band over the clipped top line, driven from the field's scroll
  // offset. It lives in a shared value, not React state: a drag reports a frame
  // per few pixels, and this card's toolbar, attachment strip and controls are
  // not memoized, so committing each offset would re-render all of them at
  // frame rate just to resize an overlay. Only the crossing that mounts the
  // gradient is state.
  const promptScrollOffset = useSharedValue(0);
  const [promptFaded, setPromptFaded] = useState(false);
  // The first line box starts `NEW_SESSION_PROMPT_VERTICAL_INSET` below the
  // content's top, so the offset into the cut line is measured from the clip
  // edge: on iOS the field scrolls through the padding before it cuts any text.
  const promptTopFadeStyle = useAnimatedStyle(() => ({
    height: resolveComposerEdgeFadeHeight({
      clipEdgeOffset: Math.max(
        0,
        promptScrollOffset.value - (NEW_SESSION_PROMPT_VERTICAL_INSET - PROMPT_TOP_CLIP_EDGE)
      ),
      edge: 'top',
      lineHeight: promptLineHeight,
      ramp: promptEdgeFadeRamp,
    }),
  }));
  // The same band at the bottom edge, for the line a scrolled field cuts there.
  // It covers only the part of that line still inside the field, so it cannot
  // dim the line above it. No content height is needed: a draft that ends above
  // that slot leaves the band over blank card, where it is invisible, which also
  // matters because iOS cannot report the content height. The band stays
  // mounted, and its height is 0 where the edge lands on a line boundary. Only
  // iOS renders it.
  const promptBottomFadeStyle = useAnimatedStyle(() => {
    // The bottom clip edge in content coordinates: the scroll offset plus the
    // field's rendered height, where the iOS text view clips at its own bounds.
    // The first line box starts one inset into the content, so the edge is
    // measured from that line box.
    const clipEdge =
      promptScrollOffset.value +
      resolvePromptRenderedHeight(closedPromptHeight, promptHeight, keyboardProgress.value);
    return {
      height: resolveComposerEdgeFadeHeight({
        clipEdgeOffset: Math.max(0, clipEdge - NEW_SESSION_PROMPT_VERTICAL_INSET),
        edge: 'bottom',
        lineHeight: promptLineHeight,
        ramp: promptEdgeFadeRamp,
      }),
    };
  });

  function handlePromptScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    const next = Math.max(0, event.nativeEvent.contentOffset.y);
    promptScrollOffset.value = next;
    const faded = next > PROMPT_SCROLLED_THRESHOLD;
    setPromptFaded(current => (current === faded ? current : faded));
  }

  const promptInputStyle = {
    color: colors.foreground,
    includeFontPadding: false,
    fontSize: PROMPT_INPUT_FONT_SIZE * fontScale,
    lineHeight: promptLineHeight,
    textAlignVertical: 'top',
  } satisfies TextStyle;
  // The one-line floor is shorter than the touch target. The slop makes the
  // field's whole height reachable without taking room from the sections under
  // the card, which the short window has none of.
  const promptHitSlopDp = Math.max(0, (TOUCH_TARGET_DP - promptHeight) / 2);

  // Publish the counter only when the value the card renders changes: the
  // count stays hidden until the draft nears the limit, and republishing the
  // raw length re-rendered this card — its toolbar, attachment strip, controls
  // and voice surface — on every keystroke of a draft that never shows it.
  const publishCounter = useCallback((length: number) => {
    const next = resolvePromptCounterRemaining(length);
    if (next === publishedCounterRef.current) {
      return;
    }
    publishedCounterRef.current = next;
    setCounterRemaining(next);
  }, []);

  const handlePromptChange = useCallback(
    (text: string) => {
      promptRef.current = text;
      publishCounter(text.length);
      onChangeText(text);
    },
    [onChangeText, publishCounter]
  );

  const sharePrefill = useSharePrefill({
    shareId,
    inputRef: promptInputRef,
    maxLength: PROMPT_INPUT_MAX_CHARS,
    onChangeText: handlePromptChange,
    addCandidates: onPrefillAttachments,
  });

  const voiceInput = useVoiceInput({
    disabled: isCloneEntry || isCreating,
    getDraft: () => {
      // Voice input calls getDraft once at session start to snapshot the base
      // draft. Capture the caret and prepare the insertion cuts at the same
      // instant so each result reuses them.
      const baseDraft = promptRef.current;
      voicePreparedInsertionRef.current = prepareVoiceInsertion({
        baseDraft,
        baseSelection: promptSelectionRef.current,
        maxLength: PROMPT_INPUT_MAX_CHARS,
      });
      voiceExpectedDraftRef.current = baseDraft;
      return baseDraft;
    },
    onTranscript: transcript => {
      const preparedInsertion = voicePreparedInsertionRef.current;
      if (preparedInsertion === null) {
        return;
      }
      const result = applyVoiceDraftAtSelection({
        preparedInsertion,
        currentDraft: promptRef.current,
        expectedDraft: voiceExpectedDraftRef.current,
        transcript,
        input: promptInputRef.current,
        onChangeText: handlePromptChange,
      });
      if (result.kind === 'aborted') {
        // The user edited the live speech range: keep their text, stop
        // recognition, and announce the stop once.
        AccessibilityInfo.announceForAccessibility(t('voiceInput.listeningStopped'));
        void abortVoiceInputRef.current?.();
        return;
      }
      voiceExpectedDraftRef.current = result.draft;
      promptSelectionRef.current = result.selection;
    },
  });
  abortVoiceInputRef.current = voiceInput.abort;

  useEffect(() => {
    voiceInputSettlerRef.current = voiceInput.settleBeforeSubmit;
    return () => {
      voiceInputSettlerRef.current = null;
    };
  }, [voiceInput.settleBeforeSubmit, voiceInputSettlerRef]);

  const control = resolveNewSessionPromptControlState({
    attachmentsCount: attachments.length,
    attachmentMax,
    isCreating,
    rawPrompt: promptRef.current,
    voiceInputActive: voiceInput.isActive,
  });

  const { paste: pasteClipboard } = useClipboardPaste({
    addFile: async file => {
      await onPrefillAttachments([file]);
    },
    addText: text => {
      // The hook calls the latest render's callback, so this sees a create
      // that started during the clipboard read. A create already holds its own
      // snapshot, so a late paste must not land in the draft behind it.
      // `NewSessionPrompt` holds no submit lock, so the button's own disabled
      // rule is the authority.
      if (control.draftMutationLocked) {
        return;
      }
      promptSelectionRef.current = pasteTextIntoComposer(text, {
        input: promptInputRef.current,
        draft: promptRef.current,
        selection: promptSelectionRef.current,
        maxLength: PROMPT_INPUT_MAX_CHARS,
        onChangeText: handlePromptChange,
      });
    },
    onFailure: reason => {
      toast.error(clipboardPasteFailureMessage(reason) ?? describeClassificationFailure(reason));
    },
    maxBytes: AGENT_ATTACHMENT_MAX_BYTES,
  });

  function handlePromptSelectionChange(event: TextInputSelectionChangeEvent) {
    promptSelectionRef.current = event.nativeEvent.selection;
  }

  function handleInsertNewline() {
    if (control.draftMutationLocked) {
      return;
    }
    promptSelectionRef.current = pasteTextIntoComposer('\n', {
      input: promptInputRef.current,
      draft: promptRef.current,
      selection: promptSelectionRef.current,
      maxLength: PROMPT_INPUT_MAX_CHARS,
      onChangeText: handlePromptChange,
    });
  }

  // Return (with the Return-sends preference on) starts the session with the
  // same gates as the Start button: a non-empty prompt, an idle form, and no
  // failed or in-flight attachments. A blocked start shows the same error the
  // composer shows for a failed attachment. Voice settlement and the host's
  // model/repository/profile gates run inside `onStartSession` itself.
  function handleReturnSubmit() {
    if (control.createDisabled || !hasVisibleComposerText(promptRef.current)) {
      return;
    }
    if (hasAnyFailedAttachment(attachments)) {
      toast.error(t('agentChat.composer.removeFailedAttachments'));
      return;
    }
    if (isAnyAttachmentUploading(attachments)) {
      toast.error(t('agentChat.composer.waitForUploads'));
      return;
    }
    onStartSession?.();
  }

  // Clone entry has no composer: render the models error or the toolbar as a
  // standalone block, never an empty rounded composer card. The input, the
  // attachment strip, the paperclip, the paste button, and voice are unmounted.
  if (isCloneEntry) {
    return (
      <NewSessionPromptClone
        isModelsError={isModelsError}
        modelOptions={modelOptions}
        mode={mode}
        model={model}
        variant={variant}
        onModeChange={onModeChange}
        onModelSelect={onModelSelect}
        customOptions={customOptions}
        modelLocked={modelLocked}
        modelLockLabel={modelLockLabel}
        isLoadingModels={isLoadingModels}
        isCreating={isCreating}
        onRefetchModels={onRefetchModels}
        modelSelectionFailure={modelSelectionFailure}
      />
    );
  }

  return (
    <>
      <InputFrame className="overflow-hidden">
        <View
          className="pb-2"
          onLayout={event => {
            setTopChromeHeight(event.nativeEvent.layout.height);
          }}
        >
          {/* A failed models read keeps the toolbar: the pinned footer names that
            failure as the reason Start waits and carries its Retry, so the
            composer does not state it a second time above the prompt. */}
          <ChatToolbar
            modeControl={{ mode, onModeChange, customOptions }}
            model={model}
            variant={variant}
            modelOptions={modelOptions}
            onModelSelect={onModelSelect}
            disabled={isCreating}
            isLoadingModels={isLoadingModels}
            modelLocked={modelLocked}
            modelLockLabel={modelLockLabel}
            onRetryModels={onRefetchModels}
            className="border-b-[0.5px] border-hair-soft bg-neutral-100 dark:bg-neutral-900 px-3 py-3"
          />
          {/* The organization default was the only input left that could pick the
            model, so its failed read is stated where the model row sits. The
            toolbar keeps its tiles: the catalog itself may be fine. */}
          {modelSelectionFailure ? (
            <QueryError
              placement="top"
              compact
              variant="server"
              title={t('common.couldNotLoadModels')}
              onRetry={() => {
                modelSelectionFailure.onRetry();
              }}
              isRetrying={modelSelectionFailure.isRetrying}
              className="px-3"
            />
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
          <AttachmentPreviewStrip
            attachments={attachments}
            onRemove={onRemoveAttachment}
            onRetry={onRetryAttachment}
            onMove={onMoveAttachment}
            onReorder={onReorderAttachments}
          />
          {showsAttachmentStatus ? (
            <AccessibleStatus
              tone="error"
              message={t('agentChat.composer.photoMetadataNotRemoved')}
              className="mb-2 px-4 text-xs"
            />
          ) : null}
        </View>
        <View className="px-2">
          <View>
            <AnimatedPromptInput
              ref={promptInputRef}
              // The placeholder is the field's accessible name. Android reports a
              // TextInput's hint only while the field is empty, so without this
              // the name became whatever was typed: the draft once it held text,
              // and spaces when it held only spaces. The typed draft stays the
              // field's value.
              accessibilityLabel={t('agentChat.newSession.promptPlaceholder')}
              placeholder={t('agentChat.newSession.promptPlaceholder')}
              placeholderTextColor={colors.mutedForeground}
              multiline
              defaultValue={initialPrompt}
              // No dimming while a create is in flight: the field stays editable
              // (an in-flight create must not steal the IME from the pinned
              // footer), so it must not read as disabled. The busy affordance is
              // the Start button's own spinner. An edit made mid-flight is not
              // discarded: the creator cancels the attempt before it dispatches
              // and keeps this draft (see `createSessionFromDraft`).
              className="w-full px-2 py-2 text-base leading-[1.5rem] text-foreground"
              style={[
                promptInputStyle,
                promptHeightStyle,
                Platform.OS === 'android'
                  ? { paddingHorizontal: PROMPT_INPUT_ANDROID_HORIZONTAL_INSET }
                  : undefined,
              ]}
              onChangeText={handlePromptChange}
              onSelectionChange={handlePromptSelectionChange}
              hitSlop={
                promptHitSlopDp > 0
                  ? { top: promptHitSlopDp, right: 0, bottom: promptHitSlopDp, left: 0 }
                  : undefined
              }
              onContentSizeChange={event => {
                const next = Math.round(event.nativeEvent.contentSize.height * 100) / 100;
                contentHeightRef.current = next;
                syncPromptScrollGate(next, promptHeight);
                if (!shouldEnableComposerInputScroll(next, promptHeight)) {
                  // The draft fits again: the field is back at its top, where the
                  // first line is whole.
                  promptScrollOffset.value = 0;
                  setPromptFaded(false);
                }
              }}
              onScroll={handlePromptScroll}
              scrollEnabled={promptScrollsEnabled}
              inputAccessoryViewID={Platform.OS === 'ios' ? accessoryId : undefined}
              maxLength={PROMPT_INPUT_MAX_CHARS}
              returnKeyType={returnSendsMessage ? 'send' : 'default'}
              submitBehavior={returnSendsMessage ? 'submit' : 'newline'}
              onSubmitEditing={returnSendsMessage ? handleReturnSubmit : undefined}
              maxFontSizeMultiplier={1}
              // The app rewrites this field's text programmatically (voice
              // transcript, paste, share prefill), so Android keeps the
              // framework suggestion popup off — it crashes against rewritten
              // text (see REWRITTEN_INPUT_AUTO_CORRECT).
              autoCorrect={REWRITTEN_INPUT_AUTO_CORRECT}
              // Android's IME swaps the app for its full-screen extract editor in a
              // landscape window; IME_FLAG_NO_FULLSCREEN keeps the field in place.
              disableFullscreenUI
            />
            {promptFaded ? (
              <Animated.View
                className="absolute left-0 right-0"
                pointerEvents="none"
                style={[PROMPT_TOP_FADE_STYLE, promptTopFadeStyle]}
              >
                <LinearGradient
                  // The card's own color, so the slice fades into the surface
                  // behind it instead of drawing a bar of its own.
                  colors={[resolveAlphaColor(colors.card, 1), resolveAlphaColor(colors.card, 0)]}
                  start={{ x: 0.5, y: 0 }}
                  end={{ x: 0.5, y: 1 }}
                  style={PROMPT_TOP_FADE_FILL}
                />
              </Animated.View>
            ) : null}
            {Platform.OS === 'ios' ? (
              <Animated.View
                className="absolute left-0 right-0"
                pointerEvents="none"
                style={[PROMPT_BOTTOM_FADE_STYLE, promptBottomFadeStyle]}
              >
                <LinearGradient
                  // Transparent above and the card's own color at the cut edge,
                  // so the line fades into the surface under it instead of ending
                  // hard.
                  colors={[resolveAlphaColor(colors.card, 0), resolveAlphaColor(colors.card, 1)]}
                  start={{ x: 0.5, y: 0 }}
                  end={{ x: 0.5, y: 1 }}
                  style={PROMPT_BOTTOM_FADE_FILL}
                />
              </Animated.View>
            ) : null}
          </View>
          <View
            onLayout={event => {
              setBottomChromeHeight(event.nativeEvent.layout.height);
            }}
          >
            {showsCounter ? (
              <RemainingCharactersCounter remaining={counterRemaining} className="px-1 pb-1" />
            ) : null}
            <NewSessionPromptControls
              control={control}
              voiceInput={voiceInput}
              onAddAttachment={onAddAttachment}
              pasteClipboard={pasteClipboard}
            >
              {returnSendsMessage ? (
                <View className="ml-1">
                  <Pressable
                    onPress={handleInsertNewline}
                    disabled={control.draftMutationLocked}
                    accessibilityRole="button"
                    accessibilityLabel={t('agentChat.composer.insertNewline')}
                    accessibilityState={{ disabled: control.draftMutationLocked }}
                    style={{ minHeight: PROMPT_HIT_TARGET, minWidth: PROMPT_HIT_TARGET }}
                    className={cn(
                      'items-center justify-center rounded-full active:opacity-70',
                      control.draftMutationLocked && 'opacity-50'
                    )}
                  >
                    <CornerDownLeft size={18} color={colors.mutedForeground} />
                  </Pressable>
                </View>
              ) : null}
            </NewSessionPromptControls>
          </View>
        </View>
      </InputFrame>
      {Platform.OS === 'ios' ? (
        /* eslint-disable-next-line typescript-eslint/no-deprecated -- the iOS Done bar needs the keyboard accessory view this SDK still exports */
        <InputAccessoryView nativeID={accessoryId}>
          <View className="flex-row justify-end border-t-[0.5px] border-hair-soft bg-background px-4">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('common.done')}
              onPress={() => {
                Keyboard.dismiss();
              }}
              className={cn(
                textActionTargetClass(),
                'items-center justify-center px-3 active:opacity-70'
              )}
            >
              <Text className="text-sm font-medium text-primary">{t('common.done')}</Text>
            </Pressable>
          </View>
        </InputAccessoryView>
      ) : null}
    </>
  );
}
