import { type ComponentType, type ReactNode } from 'react';
import { type Insets, View } from 'react-native';

import { type LucideProps } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { type RowEllipsizeMode, RowValue, type RowValueTone } from '@/components/ui/row-value';
import { Text } from '@/components/ui/text';
import { useIsLargeFontScale } from '@/lib/font-scale/system-font-scale-context';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

type KvTone = Exclude<RowValueTone, 'default'>;

type KvRowProps = {
  icon?: ComponentType<LucideProps>;
  label: string;
  value: string;
  valueTone?: RowValueTone;
  /**
   * A state that trails the value on its own ink — the status of the thing the
   * value names. The value keeps the row's ordinary ink, so the state carries
   * the emphasis instead of colouring the name it belongs to.
   */
  valueStatus?: KvStatus;
  /**
   * Renders a small colored status dot before the label to categorize the row,
   * leaving the value uncolored (mirrors the web dashboard's summary rows). Use
   * this instead of `valueTone` when the count itself shouldn't be tinted — a
   * red "0" or green "0" reads as alarming/false-positive.
   */
  dotTone?: KvTone;
  /**
   * The face the value paints in. The default `mono` suits a code identifier —
   * a package name, a version range, an advisory id, a path, a branch. A
   * plain-language value or a timestamp is `text`, because the code face reads
   * as code beside the sans label. `numeric` is `text` with tabular figures,
   * for a column of counts: a count column compares left to right.
   */
  valueFace?: 'mono' | 'text' | 'numeric';
  className?: string;
  /** Test handle for the row's own container, for native E2E scripts. */
  testID?: string;
  /** Allow the value text to be selected/copied (e.g. identifiers, versions, paths). */
  selectable?: boolean;
  /**
   * A second line under the row for the state the value cannot hold on one
   * line — the trial a plan is running. It spans the whole row below both
   * columns, so the value above stays a single line and the two never share a
   * paragraph direction.
   */
  caption?: string;
  /** Extra classes for the value text only (e.g. `uppercase` for a status readout). */
  valueClassName?: string;
  /**
   * Replaces the spoken label of the value node (e.g. a masked amount speaks
   * "Balance hidden" instead of the hidden characters).
   */
  valueAccessibilityLabel?: string;
  /**
   * Render the value as a left-to-right run whatever the interface direction is.
   * A version, a version range and a CVE or GHSA id are written left to right,
   * so the bidi algorithm otherwise reverses a range in a right-to-left locale:
   * `< 6.13.0` paints as `6.13.0 >`, which inverts its meaning.
   */
  valueDirection?: 'ltr';
  /**
   * Where the value truncates. An identifier truncates in the middle so both
   * ends stay legible; a status that ends with its state truncates at the tail.
   */
  valueEllipsizeMode?: RowEllipsizeMode;
  /**
   * A node in the value's place, for a value that is not one run of text — a
   * badge, a glyph, a value with its own controls. The row keeps its height.
   */
  valueContent?: ReactNode;
  /**
   * A control that belongs to this row, painted after the value at the row's
   * trailing edge — an action for the amount beside it. The row keeps its own
   * height, so the control shares the line instead of opening a block below.
   */
  trailing?: ReactNode;
  /**
   * The label gives up width instead of holding its natural one, so a long
   * label truncates; the value and whatever trails it keep their natural width.
   */
  labelShrink?: boolean;
  /**
   * Where the label truncates on one line. A label that ends with its
   * distinguishing suffix, such as a disambiguated project id, truncates in
   * the middle so both ends stay legible.
   */
  labelEllipsizeMode?: RowEllipsizeMode;
  /**
   * Makes the row pressable — a value that opens what it names. Omit it and the
   * row is a static label/value pair.
   */
  onPress?: () => void;
  /** A row that names a control outside the app, e.g. an advisory page. */
  accessibilityRole?: 'button' | 'link';
  /** Full spoken name when the label and value do not say what the press does. */
  accessibilityLabel?: string;
  disabled?: boolean;
  /** Lets a compact trailing control reach its own touch target inside the row. */
  hitSlop?: Insets;
};

const DOT_TONE = {
  good: 'bg-good',
  warn: 'bg-warn',
  danger: 'bg-destructive',
  muted: 'bg-muted-foreground',
} satisfies Record<KvTone, string>;

/**
 * Value props for a status that trails a value on its own ink — the state of
 * the thing the value names. The label carries its own leading separator in the
 * catalog, so each language keeps its own spacing and the value keeps the row's
 * ordinary colour.
 */
type KvStatus = Readonly<{ label: string; tone: RowValueTone }>;

/** Label-left / value-right row; at a large font scale the value sits under the label. */
export function KvRow({
  icon: Icon,
  label,
  value,
  valueTone = 'default',
  valueStatus,
  dotTone,
  valueFace = 'mono',
  className,
  testID,
  selectable,
  caption,
  valueClassName,
  valueAccessibilityLabel,
  valueDirection,
  valueEllipsizeMode,
  valueContent,
  trailing,
  labelShrink = false,
  labelEllipsizeMode,
  onPress,
  accessibilityRole,
  accessibilityLabel,
  disabled,
  hitSlop,
}: Readonly<KvRowProps>) {
  const colors = useThemeColors();
  // At a large font scale the label and the value no longer share one line:
  // the label held its natural width and the value was cut to a few letters
  // ("$50.00" and "None yet" at the largest Android font). The value moves
  // under the label, where both have the row's full width.
  const stacked = useIsLargeFontScale();
  const labelShrinks = stacked || labelShrink;
  const labelNode = (
    <View
      className={cn('flex-row items-center gap-2', labelShrinks ? 'min-w-0 shrink' : 'shrink-0')}
    >
      {dotTone ? <View className={cn('size-2 rounded-full', DOT_TONE[dotTone])} /> : null}
      {Icon ? <Icon size={14} color={colors.mutedForeground} /> : null}
      <Text
        className={cn('text-sm text-muted-foreground', labelShrinks && 'min-w-0 shrink')}
        numberOfLines={stacked ? 2 : 1}
        ellipsizeMode={stacked ? 'tail' : labelEllipsizeMode}
      >
        {label}
      </Text>
    </View>
  );

  const valueNode = valueContent ?? (
    // Android's `selectable` routes the value through ReactTextView, which
    // re-applies selection when the view attaches and drops the `maxLines`
    // clamp. A selectable value then wraps past the row's one-line height and
    // paints a clipped second line (SPOT-DEFECT: the finding-details Manifest
    // row). The value primitive clamps the values that can hold it.
    <RowValue
      text={value}
      tone={valueTone}
      face={valueFace}
      selectable={selectable}
      direction={valueDirection}
      ellipsizeMode={valueEllipsizeMode ?? 'middle'}
      accessibilityLabel={valueAccessibilityLabel}
      className={valueClassName}
      status={valueStatus}
      placement={stacked ? 'below' : 'trailing'}
      // On one line the value holds its own width while the label yields to it;
      // under the label it already has the row's full width, so it keeps the
      // default.
      shrink={stacked || !labelShrinks}
    />
  );

  if (stacked) {
    return (
      <RowFrame
        trailing={trailing === undefined ? undefined : { kind: 'node', node: trailing }}
        testID={testID}
        className={className}
        onPress={onPress}
        accessibilityRole={accessibilityRole}
        accessibilityLabel={accessibilityLabel}
        disabled={disabled}
        hitSlop={hitSlop}
      >
        {labelNode}
        <View className="mt-0.5 items-start">{valueNode}</View>
      </RowFrame>
    );
  }

  return (
    <RowFrame
      leading={labelNode}
      trailing={
        trailing === undefined
          ? { kind: 'node', node: valueNode }
          : {
              // The value keeps its right edge beside the control, so the pair
              // reads as one trailing group on the row the control belongs to.
              // That group holds its natural width when the label yields.
              kind: 'node',
              node: (
                <View
                  className={cn(
                    'flex-row items-center justify-end gap-3',
                    labelShrinks ? 'shrink-0' : 'min-w-0 shrink'
                  )}
                >
                  {valueNode}
                  {trailing}
                </View>
              ),
            }
      }
      footer={
        caption === undefined ? undefined : (
          // Its own paragraph below both columns: the value above stays one
          // line, and a right-to-left interface cannot reorder the caption
          // against it.
          <Text
            className="pt-1 text-right text-xs text-muted-foreground"
            numberOfLines={2}
            ellipsizeMode="tail"
          >
            {caption}
          </Text>
        )
      }
      testID={testID}
      className={className}
      onPress={onPress}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      hitSlop={hitSlop}
    />
  );
}
