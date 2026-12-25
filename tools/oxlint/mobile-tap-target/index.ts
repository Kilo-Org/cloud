import { eslintCompatPlugin } from '@oxlint/plugins';

import { noSubminimumPressableHeightRule } from './rules/no-subminimum-pressable-height.ts';

/** Oxlint rules that keep mobile touch targets at the design minimum. */
const mobileTapTargetPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-tap-target' },
  rules: {
    'no-subminimum-pressable-height': noSubminimumPressableHeightRule,
  },
});

export default mobileTapTargetPlugin;
