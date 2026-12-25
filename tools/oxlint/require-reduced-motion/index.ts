import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireReducedMotionRule } from './rules/require-reduced-motion.ts';

/** Oxlint rules that require reduced-motion gating on Animated layout props. */
const requireReducedMotionPlugin = eslintCompatPlugin({
  meta: { name: 'require-reduced-motion' },
  rules: {
    'require-reduced-motion': requireReducedMotionRule,
  },
});

export default requireReducedMotionPlugin;
