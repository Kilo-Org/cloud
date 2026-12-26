import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { commandRowA11yLabel } from '@/components/profiles/profile-commands-model';
import { ReorderableItem, ReorderableItemActions } from '@/components/profiles/reorderable-item';
import { SetupCommandField } from '@/components/profiles/setup-command-field';

type SetupCommandRowProps = Readonly<{
  command: string;
  index: number;
  count: number;
  canManage: boolean;
  disabled?: boolean;
  multiline?: boolean;
  onChange: (index: number, value: string) => void;
  onCommit?: (index: number) => void;
  onMove: (index: number, delta: number) => void;
  onRemove: (index: number) => void;
}>;

/** One setup-command row shared by the profile editor and the advanced panel. */
export function SetupCommandRow({
  command,
  index,
  count,
  canManage,
  disabled = false,
  multiline = false,
  onChange,
  onCommit,
  onMove,
  onRemove,
}: Readonly<SetupCommandRowProps>) {
  const { t } = useTranslation();
  const position = index + 1;
  const isFirst = index === 0;
  const isLast = index === count - 1;
  const rowHint = useMemo(() => commandRowA11yLabel(index, count), [index, count]);
  const upLabel = useMemo(() => t('profiles.moveCommandUp', { position }), [t, position]);
  const downLabel = useMemo(() => t('profiles.moveCommandDown', { position }), [t, position]);
  const deleteLabel = useMemo(() => t('profiles.deleteCommand', { position }), [t, position]);
  const commandLabel = useMemo(
    () => t('profiles.commandLabelPosition', { position }),
    [t, position]
  );
  const handleChangeText = useCallback(
    (value: string) => {
      onChange(index, value);
    },
    [index, onChange]
  );
  const handleEndEditing = useCallback(() => {
    onCommit?.(index);
  }, [index, onCommit]);
  const handleMoveUp = useCallback(() => {
    onMove(index, -1);
  }, [index, onMove]);
  const handleMoveDown = useCallback(() => {
    onMove(index, 1);
  }, [index, onMove]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [index, onRemove]);
  const actions = useMemo(
    () =>
      canManage ? (
        <ReorderableItemActions
          moveUp={{ label: upLabel, hint: rowHint, disabled: isFirst, onPress: handleMoveUp }}
          moveDown={{ label: downLabel, hint: rowHint, disabled: isLast, onPress: handleMoveDown }}
          remove={{ label: deleteLabel, hint: rowHint, onPress: handleRemove }}
        />
      ) : undefined,
    [
      canManage,
      upLabel,
      downLabel,
      deleteLabel,
      rowHint,
      isFirst,
      isLast,
      handleMoveUp,
      handleMoveDown,
      handleRemove,
    ]
  );

  return (
    <ReorderableItem actions={actions}>
      <SetupCommandField
        command={command}
        label={commandLabel}
        multiline={multiline}
        disabled={disabled}
        accessibilityHint={rowHint}
        readOnly={!canManage}
        onChangeText={handleChangeText}
        onEndEditing={onCommit ? handleEndEditing : undefined}
      />
    </ReorderableItem>
  );
}
