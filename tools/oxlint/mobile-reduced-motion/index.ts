import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireReducedMotionGateRule } from './rules/require-reduced-motion-gate.ts';

/** Oxlint rules that keep mobile Reanimated props behind the reduced-motion policy. */
const mobileReducedMotionPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-reduced-motion' },
  rules: {
    'require-reduced-motion-gate': requireReducedMotionGateRule,
  },
});

export default mobileReducedMotionPlugin;
