import { type TextStyle } from 'react-native';

import { type ParsedDiffLine } from '@/lib/pr-review/diff/parse-patch';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';
import { type BoundedFontMetrics } from '@/components/pr-review/diff/diff-font-metrics';

export function rowBackgroundFor(type: ParsedDiffLine['type']): string {
  if (type === 'add') {
    return 'bg-good-tile-bg';
  }
  if (type === 'del') {
    return 'bg-danger-tile-bg';
  }
  return 'bg-transparent';
}

export function diffCodeBaseStyle(metrics: BoundedFontMetrics): TextStyle {
  return {
    ...LTR_TEXT_DIRECTION,
    fontFamily: 'JetBrainsMono_500Medium',
    fontSize: metrics.codeFontSize,
    lineHeight: metrics.lineHeight,
  };
}

export function diffLabelBaseStyle(metrics: BoundedFontMetrics): TextStyle {
  return {
    fontFamily: 'JetBrainsMono_500Medium',
    fontSize: metrics.labelFontSize,
    lineHeight: metrics.lineHeight,
  };
}
