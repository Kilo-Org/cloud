import { memo, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { commandRowA11yLabel } from '@/components/profiles/profile-commands-model';
import { ReorderableItem, ReorderableItemActions } from '@/components/profiles/reorderable-item';
import { SetupCommandField } from '@/components/profiles/setup-command-field';

type ProfileCommandRowProps = Readonly<{
  command: string;
  index: number;
  count: number;
  canManage: boolean;
  onChange: (index: number, value: string) => void;
  onCommit: (index: number) => void;
  onMove: (index: number, delta: number) => void;
  onRemove: (index: number) => void;
}>;

/**
 * One setup-command row in the profile editor. Memoized so a keystroke in one
 * row only reconciles that row: the screen keeps the change, commit, move and
 * remove callbacks referentially stable, and the action descriptors and field
 * handlers stay stable within a row that keeps its position and count.
 */
export const ProfileCommandRow = memo(function ProfileCommandRow({
  command,
  index,
  count,
  canManage,
  onChange,
  onCommit,
  onMove,
  onRemove,
}: ProfileCommandRowProps) {
  const { t } = useTranslation();
  const position = index + 1;
  const isFirst = index === 0;
  const isLast = index === count - 1;
  const rowHint = useMemo(() => commandRowA11yLabel(index, count), [index, count]);
  // Every row is a command slot, so a blank draft row keeps the position it
  // occupies in the list and its controls name that command, as the saved
  // rows around it do.
  const upLabel = useMemo(() => t('profiles.moveCommandUp', { position }), [t, position]);
  const downLabel = useMemo(() => t('profiles.moveCommandDown', { position }), [t, position]);
  const deleteLabel = useMemo(() => t('profiles.deleteCommand', { position }), [t, position]);
  // The field's label is also its accessible name, so it carries the same
  // position the row's move and delete controls announce.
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
    onCommit(index);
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
          moveUp={{
            label: upLabel,
            hint: rowHint,
            disabled: isFirst,
            onPress: handleMoveUp,
          }}
          moveDown={{
            label: downLabel,
            hint: rowHint,
            disabled: isLast,
            onPress: handleMoveDown,
          }}
          remove={{
            label: deleteLabel,
            hint: rowHint,
            onPress: handleRemove,
          }}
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
        multiline
        accessibilityHint={rowHint}
        readOnly={!canManage}
        onChangeText={handleChangeText}
        onEndEditing={handleEndEditing}
      />
    </ReorderableItem>
  );
});
