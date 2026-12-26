import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, type TextInput, type TextInputProps, View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { DialogCard } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { isUiDeadlineError, withUiDeadline } from '@/lib/ui-deadline';
import { cn } from '@/lib/utils';
import { REWRITTEN_INPUT_AUTO_CORRECT } from '@/lib/input-suggestions';

const SAVE_UI_DEADLINE_MS = 15_000;

type RenameModalProps<TSaveResult> = {
  title: string;
  placeholder: string;
  initialValue: string;
  onSave: (name: string) => Promise<TSaveResult>;
  onClose: () => void;
  maxLength?: number;
  /**
   * Render the field as a wrapping multi-line box. Goal text is prose that can
   * hold a long unbroken line: a single-line field scrolls horizontally and
   * clips the start of the value, so that caller opts in here. Rename dialogs
   * keep the single-line field.
   */
  multiline?: boolean;
  /**
   * Turns a rejected save into the line shown under the field. Defaults to the
   * error's own message; a caller whose procedure returns server sentences
   * meant for logs passes a mapper that yields localized copy instead
   * (organization rename, for example).
   */
  errorCopy?: (error: unknown) => string;
  /**
   * Whether a trimmed value may be saved. Defaults to any non-empty value; a
   * caller whose stored value must carry a visible character passes
   * `hasVisibleText` instead.
   */
  isAcceptableValue?: (trimmed: string) => boolean;
  /**
   * Whether the inline failure line announces itself. Defaults to true so the
   * line is the single announcement. A caller whose mutation already announces
   * the same failure through a toast passes false to keep the visible line
   * without a second announcement.
   */
  announceError?: boolean;
};

// Mount this component only while the dialog should be open (e.g. `{visible && <RenameModal ... />}`)
// so each open gets fresh state: current initialValue, a reset canSave, and a re-armed Android autofocus.
export function RenameModal<TSaveResult>({
  title,
  placeholder,
  initialValue,
  onSave,
  onClose,
  maxLength = 50,
  multiline = false,
  errorCopy,
  isAcceptableValue = trimmed => trimmed.length > 0,
  announceError = true,
}: Readonly<RenameModalProps<TSaveResult>>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  // The field keeps what the user typed. Its seed is the value the dialog
  // opened with, captured once, so a caller that writes the typed name into its
  // cache on save and restores the old one when the save is refused never
  // re-seeds it.
  //
  // Android commits this dialog while the save is pending and after it fails
  // (the field's editable/locked state and the inline error), and its text input
  // applies the text of the committed props on every one of those commits. An
  // uncontrolled field's only text source is the props, so the typed name is
  // replaced by the seed unless the seed is the typed text: Android passes the
  // field's own text as its `value`.
  //
  // iOS applies that text only when the text state itself updates, so the
  // uncontrolled field keeps the typed name and the seed stays its
  // `defaultValue`; this app never controls text with `value` plus state on iOS
  // (apps/mobile/CLAUDE.md).
  const [openingValue] = useState(initialValue);
  const [text, setText] = useState(openingValue);
  const textRef = useRef(openingValue);
  const inputRef = useRef<TextInput>(null);
  const [canSave, setCanSave] = useState(false);
  const [pending, setPending] = useState(false);
  const [saveInFlight, setSaveInFlight] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  // autoFocus doesn't reliably raise the keyboard inside a presented surface on Android
  useEffect(() => {
    if (Platform.OS !== 'android') {
      return undefined;
    }
    const timer = setTimeout(() => {
      inputRef.current?.focus();
    }, 100);
    return () => {
      clearTimeout(timer);
    };
  }, []);

  const handleClose = () => {
    if (pending) {
      return;
    }
    onClose();
  };

  const handleSave = async () => {
    const trimmed = textRef.current.trim();
    setPending(true);
    setSaveInFlight(true);
    setErrorText(null);
    const operation = onSave(trimmed);
    void (async () => {
      try {
        await operation;
      } catch {
        // The main save path below owns user-visible error feedback.
      } finally {
        setSaveInFlight(false);
      }
    })();
    try {
      await withUiDeadline(operation, SAVE_UI_DEADLINE_MS);
      onClose();
    } catch (error) {
      // The deadline is the app's own message, already localized; only a
      // rejection from the save itself goes through the caller's mapper.
      if (errorCopy && !isUiDeadlineError(error)) {
        setErrorText(errorCopy(error));
      } else {
        setErrorText(error instanceof Error ? error.message : t('common.somethingWentWrong'));
      }
    } finally {
      setPending(false);
    }
  };

  // The keyboard's Done key is the Save button: same guards, so an unchanged or
  // empty value and a save already in flight stay inert. A multi-line field
  // keeps Return for a new line, so only the single-line field submits.
  const submitFromKeyboard = () => {
    if (!multiline && canSave && !pending && !saveInFlight) {
      void handleSave();
    }
  };

  const textProps: Pick<TextInputProps, 'value' | 'defaultValue'> =
    Platform.OS === 'android' ? { value: text } : { defaultValue: openingValue };

  return (
    <DialogCard onClose={handleClose} placement="top">
      <Text variant="heading">{title}</Text>
      <Input
        ref={inputRef}
        accessible
        accessibilityLabel={placeholder}
        // Single-line: leading-[normal] (not leading-[1.25rem]) so no lineHeight reaches
        // the style: a lineHeight above the font's natural one makes iOS draw the
        // placeholder lower than the typed text and clip its bottom.
        // Multi-line: an explicit leading-[1.25rem] plus bounded min/max heights, so the
        // value soft-wraps into the field and scrolls vertically past the cap.
        className={cn(
          'rounded-md border border-input bg-background pl-3 pr-3 text-sm text-foreground',
          multiline ? 'py-2.5 max-h-40 min-h-24 leading-[1.25rem]' : 'leading-[normal]',
          pending && 'opacity-50'
        )}
        placeholder={placeholder}
        placeholderTextColor={colors.mutedForeground}
        {...textProps}
        multiline={multiline}
        textAlignVertical={multiline ? 'top' : undefined}
        onChangeText={val => {
          textRef.current = val;
          if (Platform.OS === 'android') {
            setText(val);
          }
          const trimmed = val.trim();
          setCanSave(isAcceptableValue(trimmed) && trimmed !== openingValue);
        }}
        autoFocus={Platform.OS !== 'android'}
        maxLength={maxLength}
        // The modal writes the controlled value per keystroke on Android, so
        // the framework suggestion popup stays off — it crashes against
        // rewritten text (see REWRITTEN_INPUT_AUTO_CORRECT).
        autoCorrect={REWRITTEN_INPUT_AUTO_CORRECT}
        editable={!pending}
        onSubmitEditing={multiline ? undefined : submitFromKeyboard}
        returnKeyType={multiline ? undefined : 'done'}
        accessibilityState={{ disabled: pending }}
      />
      {announceError || errorText === null ? (
        <AccessibleStatus message={errorText} className="text-sm" />
      ) : (
        <Text className="text-sm text-destructive">{errorText}</Text>
      )}
      <View className="flex-row justify-end gap-3">
        <Button variant="outline" onPress={handleClose} disabled={pending}>
          <Text>{t('common.cancel')}</Text>
        </Button>
        <Button
          onPress={() => {
            void handleSave();
          }}
          disabled={!canSave || saveInFlight}
          loading={pending}
        >
          <Text>{t('common.save')}</Text>
        </Button>
      </View>
    </DialogCard>
  );
}
