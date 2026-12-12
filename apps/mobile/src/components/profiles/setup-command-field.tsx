import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  COMMAND_COUNTER_VISIBLE_REMAINING,
  MAX_SETUP_COMMAND_LENGTH,
} from '@/components/profiles/profile-commands-model';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { INPUT_BOX_SHAPE_CLASS } from '@/components/ui/input';
import { INPUT_FRAME_CLASS } from '@/components/ui/input-frame';
import { RemainingCharactersCounter } from '@/components/ui/remaining-characters-counter';
import { SelectableText } from '@/components/ui/selectable-text';
import {
  codeFieldTextStyle,
  containsJoinedScript,
  hasRtlScript,
  withoutMonoFamily,
} from '@/lib/rtl-text';
import { cn } from '@/lib/utils';

type SetupCommandFieldProps = Readonly<{
  /** The command the caller holds; seeds the field and sizes the hint. */
  command: string;
  /** The field's label, which is also its accessible name. */
  label: string;
  /**
   * The gap between the label row and the field. Undefined keeps the ordinary
   * compact block (`gap-1.5`); a card that renders row controls over the label
   * line passes `COMMAND_ROW_FIELD_GAP_CLASS`, which lands on a wrapper around
   * the label row and the field/value box only — the pair the controls' 46 dp
   * touch band has to clear. The block root and anything below the field (an
   * error or reserved message, the counter, the at-limit line) keep the
   * ordinary compact spacing.
   */
  gapClassName?: string;
  /** The viewer cannot manage this row: render the command as read-only text. */
  readOnly?: boolean;
  /** The row is busy, not unmanageable: the field stays a field, dimmed. */
  disabled?: boolean;
  /**
   * Let the value hold line breaks, so a setup command can be a multi-line
   * script. The profile editor opts in; the session-launch override keeps the
   * single-line field. A multi-line field keeps the return key for a newline
   * and commits on blur, so it never submits a half-typed script.
   */
  multiline?: boolean;
  accessibilityHint?: string;
  onChangeText: (next: string) => void;
  onEndEditing?: () => void;
  onSubmitEditing?: () => void;
}>;

/**
 * One setup-command row. A manager gets the text field with the server's
 * per-command bound made visible: the native input clips a longer value (a
 * paste) at `MAX_SETUP_COMMAND_LENGTH` before the change reaches JS, so the
 * field cannot tell a cut from a command that legitimately reaches the bound,
 * and it does not claim one — an ordinary row says nothing, a command within
 * `COMMAND_COUNTER_VISIBLE_REMAINING` of the bound counts the room left, and a
 * command at the bound states what the bound is. The two states never render
 * together: at the bound the count is zero, which the sentence already says.
 *
 * A `multiline` row lets the value keep its line breaks, so a setup command can
 * be a whole script. The keyboard's return key then inserts a newline and the
 * row commits on blur, never on a return that would save a half-typed script.
 *
 * A viewer without manage rights reads the command instead of editing it. A
 * setup command is written to be run and a single line of it is rarely the
 * whole command, so the value renders through `SelectableText`, the app's
 * read-only text surface: it wraps at full length, grows to its content, and
 * carries the same label and accessible name the field has. It keeps the
 * field's box so the row reads the same in both roles, without the muted
 * disabled treatment a dead input had.
 */
export function SetupCommandField({
  command,
  label,
  gapClassName,
  readOnly = false,
  disabled = false,
  multiline = false,
  accessibilityHint,
  onChangeText,
  onEndEditing,
  onSubmitEditing,
}: Readonly<SetupCommandFieldProps>) {
  const { t } = useTranslation();

  if (readOnly) {
    return (
      // The caller's gap lands only on the label-to-value pair, via the same
      // wrapper the editable branch uses; the block root keeps its compact
      // `gap-1.5`.
      <View className="gap-1.5">
        <View className={gapClassName ?? 'gap-1.5'}>
          <FormFieldLabel label={label} />
          <View className={cn(INPUT_BOX_SHAPE_CLASS, INPUT_FRAME_CLASS, 'justify-center py-2.5')}>
            <SelectableText
              accessibilityLabel={label}
              accessibilityHint={accessibilityHint}
              className="font-mono text-sm leading-[1.25rem] text-foreground"
              style={codeFieldTextStyle()}
            >
              {command}
            </SelectableText>
          </View>
        </View>
      </View>
    );
  }

  const remaining = MAX_SETUP_COMMAND_LENGTH - command.length;
  // One line at a time: the room left while there is room, the bound once there
  // is none. At zero the count would only restate the sentence below it.
  const showsCounter = !disabled && remaining > 0 && remaining <= COMMAND_COUNTER_VISIBLE_REMAINING;
  const showsBound = !disabled && remaining <= 0;
  // A shell command is code: mono, on its own left edge, whatever the interface
  // direction. The mono family draws neither the right-to-left blocks nor the
  // joined scripts, so only the empty field's localized placeholder in either
  // set keeps the interface font (the rule `Text` uses). A field holding a
  // command keeps mono: the value is Latin code either way, and dropping the
  // family for good left the command in the proportional face after the first
  // keystroke.
  const placeholder = t('profiles.commandPlaceholder');
  const monoClass =
    command.length === 0 && (hasRtlScript(placeholder) || containsJoinedScript(placeholder))
      ? withoutMonoFamily('font-mono')
      : 'font-mono';

  // The caller's gap lands only on the label-to-input pair inside `FormField`:
  // the block's own root keeps its compact `gap-1.5`, so the counter and the
  // at-limit line below the field keep the ordinary spacing no matter what the
  // controls' touch band needs above the input.
  return (
    <View className="gap-1.5">
      <FormField
        label={label}
        gapClassName={gapClassName}
        defaultValue={command}
        placeholder={placeholder}
        className={multiline ? cn(monoClass, 'min-h-20 leading-[1.25rem]') : monoClass}
        style={codeFieldTextStyle()}
        maxLength={MAX_SETUP_COMMAND_LENGTH}
        autoCapitalize="none"
        autoCorrect={false}
        multiline={multiline}
        textAlignVertical={multiline ? 'top' : undefined}
        returnKeyType={multiline ? undefined : 'done'}
        accessibilityHint={accessibilityHint}
        disabled={disabled}
        onEndEditing={onEndEditing}
        onSubmitEditing={multiline ? undefined : onSubmitEditing}
        onChangeText={onChangeText}
      />
      {showsCounter ? <RemainingCharactersCounter remaining={remaining} /> : null}
      {showsBound ? (
        <AccessibleStatus
          message={t('profiles.commandAtLimit', { max: MAX_SETUP_COMMAND_LENGTH })}
          tone="status"
          className="text-xs"
        />
      ) : null}
    </View>
  );
}
