import { eslintCompatPlugin } from '@oxlint/plugins';

import { noRawSelectableTextRule } from './rules/no-raw-selectable-text.ts';
import { requireReducedMotionRule } from './rules/require-reduced-motion.ts';

/** Oxlint rules for recurring mobile accessibility defects. */
const mobileA11yPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-a11y' },
  rules: {
    'no-raw-selectable-text': noRawSelectableTextRule,
    'require-reduced-motion': requireReducedMotionRule,
  },
});

export default mobileA11yPlugin;
