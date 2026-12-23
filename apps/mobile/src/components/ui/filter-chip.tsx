import { View } from 'react-native';

import { Button, type ButtonProps } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

/**
 * One option of a single-select chip row.
 *
 * Every chip paints its edge as an absolutely positioned overlay, so neither
 * state's size, padding or hit area changes when the selection moves. An
 * unselected chip draws the palette's `input` token — the control border a text
 * field and an outlined button paint — because `border` is the hairline between
 * two stacked neighbours (9% ink light, 7% white dark) and at chip size it read
 * as no edge at all; the selected one keeps
 * the theme's `selection` fill and `selection-foreground` ink, the same pair
 * an in-page tab pill uses so the active option is unmistakable in both light
 * and dark schemes. The neutral `secondary` fill sat only 1.1:1 off the light
 * page, so a selected chip read as unselected; the `selection` fill clears the
 * WCAG selected-state contrast and its ink stays readable on top of it.
 *
 * `size` stays pinned to `sm` (its 36pt frame plus `COMPACT_BUTTON_HIT_SLOP`)
 * and the caller owns the entry's role; the caller's `accessibilityState` is
 * kept, with `selected` set from this component so the announced state always
 * matches the painted one.
 */
export function FilterChip({
  selected,
  label,
  className,
  accessibilityState,
  ...props
}: Readonly<
  Omit<ButtonProps, 'variant' | 'size' | 'children'> & { selected: boolean; label: string }
>) {
  return (
    <Button
      {...props}
      variant="ghost"
      size="sm"
      className={cn(selected && 'bg-selection', className)}
      accessibilityState={{ ...accessibilityState, selected }}
    >
      <View
        pointerEvents="none"
        className={cn(
          'absolute inset-0 rounded-md border',
          selected ? 'border-selection' : 'border-input'
        )}
      />
      <Text className={selected ? 'text-selection-foreground' : undefined}>{label}</Text>
    </Button>
  );
}
