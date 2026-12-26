import {
  type GateThreshold,
  type ReviewFocusArea,
  type ReviewStyle,
} from '@kilocode/app-shared/code-review';
import { i18n } from '@/i18n';

export const STYLE_LABEL_KEYS = {
  strict: 'codeReviewer.reviewStyle.strict',
  balanced: 'common.balanced',
  lenient: 'codeReviewer.reviewStyle.lenient',
  roast: 'codeReviewer.reviewStyle.roast',
} as const satisfies Record<ReviewStyle, string>;

export const FOCUS_LABEL_KEYS = {
  security: 'codeReviewer.focusArea.security',
  performance: 'common.performance',
  bugs: 'codeReviewer.focusArea.bugs',
  style: 'codeReviewer.focusArea.style',
  testing: 'codeReviewer.focusArea.testing',
  documentation: 'codeReviewer.focusArea.documentation',
} as const satisfies Record<ReviewFocusArea, string>;

export const GATE_LABEL_KEYS = {
  off: 'common.off',
  all: 'common.all',
  warning: 'codeReviewer.gateThreshold.warning',
  critical: 'common.critical',
} as const satisfies Record<GateThreshold, string>;

export const isKnownFocusArea = (area: string): area is ReviewFocusArea =>
  Object.hasOwn(FOCUS_LABEL_KEYS, area);

export const focusAreaLabel = (area: string): string =>
  isKnownFocusArea(area)
    ? i18n.t(FOCUS_LABEL_KEYS[area])
    : i18n.t('codeReviewer.focusArea.unknown', { area });

export const translateLabelKeys = <K extends string>(
  keys: Record<K, string> & Record<string, string>
): Record<K, string> =>
  Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, i18n.t(v)])) as Record<K, string>;
