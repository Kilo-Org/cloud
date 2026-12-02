import { ArrowUp, CornerDownLeft, Paperclip, Square } from '@/components/ui/icons';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
import { type RefObject } from 'react';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import { useTranslation } from 'react-i18next';
import {
  type LayoutChangeEvent,
  Platform,
  Pressable,
  TextInput,
  type TextInputSelectionChangeEvent,
  type TextStyle,
  View,
  type ViewProps,
} from 'react-native';
import { type Gesture, GestureDetector } from 'react-native-gesture-handler';

import { shouldEnableComposerInputScroll } from '@/components/agents/chat-composer-input-height';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { InputFrame } from '@/components/ui/input-frame';
import { Text } from '@/components/ui/text';
import { VoiceInputButton } from '@/components/voice-input-control';
import { useMotionPolicy } from '@/lib/a11y/motion';
import { REWRITTEN_INPUT_AUTO_CORRECT } from '@/lib/input-suggestions';
import {
  COMPOSER_CONTROL_HIT_SLOP_DP,
  COMPOSER_VOICE_SEND_GAP_CLASS,
  composerFacingHitSlop,
} from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';
import { type VoiceInputStatus } from '@/lib/voice-input/voice-input-state';

// The paperclip's 28pt frame (h-8 at NativeWind's 14pt rem) carries 10pt of
// hit slop per side, so its effective target is 28 + 20 = 48dp — Android's
// minimum (WCAG 2.5.8 AA) — without growing the visual or the row.
const PAPERCLIP_HIT_SLOP = { top: 10, bottom: 10, left: 10, right: 10 } as const;
/** Minimum pressable size: 44pt on iOS, 48dp on Android (WCAG 2.5.8 AA). */
const CONTROL_HIT_TARGET = Platform.OS === 'android' ? 48 : 44;
/**
 * Leading gap between the controls of this row, as a class: `ms-3` is the
 * `COMPOSER_CONTROL_GAP_DP` of `@/lib/a11y/tap-target` (0.75rem at
 * NativeWind's 14pt rem). It is a START-side margin, not a physical `ml-`,
 * so it stays on the side a control faces its neighbour on when the row
 * mirrors under RTL (`marginInlineStart` resolves to Yoga Start in both
 * directions; `screen-header.tsx` documents the same choice). That gap is
 * wider than the facing hit slop of the row's own controls
 * (`COMPOSER_CONTROL_HIT_SLOP_DP`), so neighbouring controls keep separate tap
 * areas. Without it a control renders flush against the one before it: the
 * microphone and the send/stop circles merged into a single shape and their
 * tap areas overlapped (spot check e1 / e1-en-two-msg). Every control but the
 * leading paperclip carries this same class — the paperclip only ever meets
 * the input, whose own start margin is the gap after it — so the input and each
 * trailing control sit one gap apart and a trailing control added without it
 * cannot sit flush against its neighbour again. The one exception is the
 * send/stop control after the voice toggle: that pair sits
 * `COMPOSER_VOICE_SEND_GAP_CLASS` apart and zeroes the slop on the side the
 * send control faces it on.
 */
export const COMPOSER_CONTROL_GAP_CLASS = 'ms-3';

/** The pan gesture object `Gesture.Pan()` builds; RNGH exports no name for it. */
type DismissKeyboardPanGesture = ReturnType<typeof Gesture.Pan>;

type ChatComposerInputRowProps = {
  /**
   * Swipe-down-to-dismiss-keyboard pan, attached to the message field only.
   * The composer owns the gesture; absent in tests that mount the row alone.
   */
  dismissKeyboardPan?: DismissKeyboardPanGesture;
  /** Android touch fallback for the same dismiss swipe, on the field only. */
  androidDismissTouchProps?: Pick<
    ViewProps,
    | 'onTouchStart'
    | 'onTouchMove'
    | 'onTouchEnd'
    | 'onTouchCancel'
    | 'onMoveShouldSetResponderCapture'
  >;
  attachmentsEnabled: boolean;
  canSend: boolean;
  disabled: boolean;
  hasSendableContent: boolean;
  inputAccessibilityDisabled: boolean;
  inputEditable: boolean;
  /**
   * Whether the live input holds no text. Drives the single-line placeholder
   * overlay: the native hint has no line cap, so a placeholder wider than the
   * field wraps onto a second line that the field's height clips against its
   * border (French "Configuration de l'environnement…" on a narrow phone).
   */
  inputEmpty: boolean;
  inputRef: RefObject<TextInput | null>;
  isSending: boolean;
  isStreaming: boolean;
  canRetryStop?: boolean;
  maxInputHeight: number;
  measureHeight: number;
  onAddAttachment: () => void;
  onChangeText: (text: string) => void;
  onInputBlur: () => void;
  onInputFocus: () => void;
  onInputLayout: (event: LayoutChangeEvent) => void;
  /**
   * Report the input's own rendered content height in dp. The composer uses it
   * as the one faithful measure of the pitch this input lays lines out at (see
   * `useTextHeight`).
   */
  onInputContentSizeChange: (contentHeight: number) => void;
  onInsertNewline: () => void;
  onSelectionChange: (event: TextInputSelectionChangeEvent) => void;
  onStop: () => void;
  onSubmit: () => void;
  onToggleVoice: () => void;
  paperclipDisabled: boolean;
  placeholder: string;
  /** Return submits the message instead of inserting a newline. */
  returnSendsMessage: boolean;
  /**
   * Why send is unavailable. The fixed footer row above the composer renders
   * it; this row carries it only as the input's accessibility hint, so the
   * reader hears the reason at the control that is gated. Null while send can
   * proceed or when the parent knows no reason.
   */
  sendDisabledReason?: string | null;
  textInputStyle: TextStyle;
  voiceDisabled: boolean;
  voiceInputStatus: VoiceInputStatus;
};

/**
 * Bottom row of the Cloud Agent `ChatComposer`: paperclip, text input, voice
 * toggle, and the streaming / send control. Pure presentation — all gating
 * rules come from `resolveChatComposerControlState` in
 * `chat-composer-input-state.ts` and the parent owns the refs, state, and
 * submit/voice orchestration.
 */
export function ChatComposerInputRow({
  dismissKeyboardPan,
  androidDismissTouchProps,
  attachmentsEnabled,
  canSend,
  disabled,
  hasSendableContent,
  inputAccessibilityDisabled,
  inputEditable,
  inputEmpty,
  inputRef,
  isSending,
  isStreaming,
  canRetryStop = false,
  maxInputHeight,
  measureHeight,
  onAddAttachment,
  onChangeText,
  onInputBlur,
  onInputFocus,
  onInputContentSizeChange,
  onInputLayout,
  onInsertNewline,
  onSelectionChange,
  onStop,
  onSubmit,
  onToggleVoice,
  paperclipDisabled,
  placeholder,
  returnSendsMessage,
  sendDisabledReason,
  textInputStyle,
  voiceDisabled,
  voiceInputStatus,
}: Readonly<ChatComposerInputRowProps>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const { reducedMotion } = useMotionPolicy();
  const inputScrollable = shouldEnableComposerInputScroll(measureHeight, maxInputHeight);
  const stopDisabled = disabled && !canRetryStop;

  // The overlay shares the input's text rect exactly — same font size, line
  // height and insets, and no Android font padding — so the first typed
  // character lands where the hint sat. `position` rides on `className`; the
  // metrics stay in a named style object because NativeWind has no utility for
  // `includeFontPadding`.
  const placeholderStyle: TextStyle = {
    top: textInputStyle.paddingVertical,
    left: textInputStyle.paddingHorizontal,
    right: textInputStyle.paddingHorizontal,
    color: colors.mutedForeground,
    fontSize: textInputStyle.fontSize,
    includeFontPadding: false,
    lineHeight: textInputStyle.lineHeight,
  };
  // The microphone is always present, so the send control keeps the narrower
  // voice/send gap and zeroes the slop on the side it faces the toggle on.
  const sendGapClass = COMPOSER_VOICE_SEND_GAP_CLASS;
  const sendHitSlop = composerFacingHitSlop(COMPOSER_CONTROL_HIT_SLOP_DP, 'start');
  const showStop = canRetryStop || (isStreaming && !hasSendableContent && !isSending);
  const showSend = !showStop || (canRetryStop && canSend);
  const stopHitSlop = showSend ? { ...sendHitSlop, left: 0, right: 0 } : sendHitSlop;

  // The frame carries the row gap and the flex share itself, as the layout
  // contract places it: the swipe detector and the Android touch fallback
  // attach to this same view, so the field alone takes the dismiss swipe and
  // no unpainted wrapper shifts the painted frame off the row's column.
  const inputField = (
    <InputFrame
      className={cn(
        COMPOSER_CONTROL_GAP_CLASS,
        'flex-1 overflow-hidden',
        !inputEditable && 'opacity-50'
      )}
      onLayout={onInputLayout}
      {...androidDismissTouchProps}
    >
      {/* The placeholder is a single-line overlay, not the input's own hint:
            Android lays the native hint out at the field's width with no line
            cap, so copy wider than the field wraps onto a second line that the
            field's fixed height clips against its border. A tail-ellipsized
            Text truncates the copy at any width instead. It shares the input's
            font metrics (same size, line height, padding and top-aligned text
            rect) so the first typed character lands exactly where it sat, and
            sits under the input so a keystroke paints over it. */}
      {inputEmpty && placeholder.length > 0 ? (
        <Text
          accessible={false}
          numberOfLines={1}
          ellipsizeMode="tail"
          allowFontScaling={false}
          pointerEvents="none"
          // The design-system Text is `font-medium`; the input's own text is
          // the platform default weight, so the hint drops to `font-normal`
          // to keep the metrics it shares with the text it stands in for.
          className="absolute font-normal"
          style={placeholderStyle}
        >
          {placeholder}
        </Text>
      ) : null}
      <TextInput
        ref={inputRef}
        // The hint is drawn by the overlay above, but Android still needs an
        // accessible name for the field, and the hint used to be it.
        accessibilityLabel={placeholder}
        multiline
        maxLength={CLOUD_AGENT_PROMPT_MAX_LENGTH}
        onChangeText={onChangeText}
        onContentSizeChange={event => {
          onInputContentSizeChange(event.nativeEvent.contentSize.height);
        }}
        onFocus={onInputFocus}
        onBlur={onInputBlur}
        onSelectionChange={onSelectionChange}
        style={textInputStyle}
        scrollEnabled={inputScrollable}
        editable={inputEditable}
        contextMenuHidden={!inputEditable}
        pointerEvents={inputEditable ? 'auto' : 'none'}
        accessibilityState={{ disabled: inputAccessibilityDisabled }}
        returnKeyType={returnSendsMessage ? 'send' : 'default'}
        submitBehavior={returnSendsMessage ? 'submit' : 'newline'}
        onSubmitEditing={returnSendsMessage ? onSubmit : undefined}
        maxFontSizeMultiplier={1}
        autoCapitalize="sentences"
        // The app rewrites this field's text programmatically (share
        // prefill, voice transcript, paste, clear-on-send), so Android
        // keeps the framework suggestion popup off — it crashes against
        // rewritten text (see REWRITTEN_INPUT_AUTO_CORRECT). On Android
        // the field stops offering its own corrections; the keyboard app
        // keeps drawing its prediction bar.
        autoCorrect={REWRITTEN_INPUT_AUTO_CORRECT}
      />
    </InputFrame>
  );

  return (
    <View className="p-2.5 px-3">
      <View className="flex-row items-center">
        {attachmentsEnabled ? (
          <Pressable
            onPress={onAddAttachment}
            disabled={paperclipDisabled}
            hitSlop={PAPERCLIP_HIT_SLOP}
            className={cn(
              'h-8 w-8 items-center justify-center rounded-full active:opacity-70',
              paperclipDisabled && 'opacity-50'
            )}
            accessibilityRole="button"
            accessibilityLabel={t('agentChat.composer.addAttachment')}
            accessibilityState={{ disabled: paperclipDisabled }}
          >
            <Paperclip size={18} color={colors.mutedForeground} />
          </Pressable>
        ) : null}

        {dismissKeyboardPan ? (
          <GestureDetector gesture={dismissKeyboardPan}>{inputField}</GestureDetector>
        ) : (
          inputField
        )}

        {returnSendsMessage ? (
          <View className={COMPOSER_CONTROL_GAP_CLASS}>
            <Pressable
              onPress={onInsertNewline}
              disabled={!inputEditable}
              hitSlop={COMPOSER_CONTROL_HIT_SLOP_DP}
              accessibilityRole="button"
              accessibilityLabel={t('agentChat.composer.insertNewline')}
              accessibilityState={{ disabled: !inputEditable }}
              style={{ minHeight: CONTROL_HIT_TARGET, minWidth: CONTROL_HIT_TARGET }}
              className={cn(
                'items-center justify-center rounded-full active:opacity-70',
                !inputEditable && 'opacity-50'
              )}
            >
              <CornerDownLeft size={18} color={colors.mutedForeground} />
            </Pressable>
          </View>
        ) : null}

        {/* The toggle stays in the row whether or not the OS recognizer answers
            available: a tap re-probes it and either starts a session or says why
            it cannot, so the control never disappears without a word. It renders
            the shared 48dp target box on its own node, so the row adds no slop
            and the box cannot reach into a neighbour. */}
        <View className={COMPOSER_CONTROL_GAP_CLASS}>
          <VoiceInputButton
            disabled={voiceDisabled}
            status={voiceInputStatus}
            onPress={onToggleVoice}
          />
        </View>

        {showStop && (
          <View className={sendGapClass}>
            <Animated.View
              key="stop"
              entering={reducedMotion ? undefined : FadeIn.duration(150)}
              exiting={reducedMotion ? undefined : FadeOut.duration(100)}
            >
              <Pressable
                onPress={onStop}
                disabled={stopDisabled}
                hitSlop={stopHitSlop}
                accessibilityRole="button"
                accessibilityLabel={t('agentChat.composer.stopGenerating')}
                accessibilityState={{ disabled: stopDisabled }}
                style={{ height: CONTROL_HIT_TARGET, width: CONTROL_HIT_TARGET }}
                className={cn(
                  'items-center justify-center rounded-full bg-neutral-400 active:opacity-70 dark:bg-neutral-500',
                  stopDisabled && 'opacity-50'
                )}
              >
                <Square size={14} color="white" fill="white" />
              </Pressable>
            </Animated.View>
          </View>
        )}
        {showSend && (
          <View className={sendGapClass}>
            <Animated.View
              key="send"
              entering={reducedMotion ? undefined : FadeIn.duration(150)}
              exiting={reducedMotion ? undefined : FadeOut.duration(100)}
            >
              <Pressable
                onPress={onSubmit}
                disabled={!canSend}
                hitSlop={sendHitSlop}
                accessibilityRole="button"
                accessibilityLabel={t('common.sendMessage')}
                accessibilityHint={sendDisabledReason ?? undefined}
                accessibilityState={{ disabled: !canSend, busy: isSending }}
                style={{ height: CONTROL_HIT_TARGET, width: CONTROL_HIT_TARGET }}
                className={`items-center justify-center rounded-full active:opacity-70 ${
                  canSend ? 'bg-accent-soft' : 'bg-control-idle'
                }`}
              >
                {isSending ? (
                  <ActivityIndicator size="small" color={colors.mutedForeground} />
                ) : (
                  <ArrowUp
                    size={18}
                    color={canSend ? colors.accentSoftForeground : colors.mutedForeground}
                    strokeWidth={2.5}
                  />
                )}
              </Pressable>
            </Animated.View>
          </View>
        )}
      </View>
    </View>
  );
}
