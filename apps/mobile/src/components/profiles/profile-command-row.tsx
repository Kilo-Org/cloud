import { memo } from 'react';

import { SetupCommandRow } from '@/components/profiles/setup-command-row';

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
  return (
    <SetupCommandRow
      command={command}
      index={index}
      count={count}
      canManage={canManage}
      multiline
      onChange={onChange}
      onCommit={onCommit}
      onMove={onMove}
      onRemove={onRemove}
    />
  );
});
