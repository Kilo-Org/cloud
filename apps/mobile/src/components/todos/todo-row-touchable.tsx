import { styled } from 'nativewind';
import { type ReactNode } from 'react';
import { Pressable, type ViewProps } from 'react-native';
import Sortable from 'react-native-sortables';

import { cn } from '@/lib/utils';

const SortableTouchable = styled(Sortable.Touchable, { className: 'style' });

type RowTouchableProps = Pick<
  ViewProps,
  'accessibilityLabel' | 'accessibilityHint' | 'accessibilityActions' | 'onAccessibilityAction'
> & {
  /** Inside a sortable list the touch must hand a long press to the drag. */
  sortable: boolean;
  /** Claim the touch so a long press here never starts the drag. */
  exclusive?: boolean;
  className?: string;
  disabled?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  children: ReactNode;
};

export function RowTouchable({
  sortable,
  exclusive = false,
  className,
  disabled = false,
  onPress,
  onLongPress,
  children,
  ...a11y
}: RowTouchableProps) {
  if (sortable && !disabled) {
    return (
      <SortableTouchable
        {...a11y}
        accessible
        accessibilityRole="button"
        onAccessibilityTap={onPress}
        gestureMode={exclusive ? 'exclusive' : 'simultaneous'}
        onTap={onPress}
        onLongPress={onLongPress}
        className={className}
      >
        {children}
      </SortableTouchable>
    );
  }
  return (
    <Pressable
      {...a11y}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      onLongPress={onLongPress}
      className={cn(className, 'active:opacity-70')}
    >
      {children}
    </Pressable>
  );
}
