import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireBottomInsetRule } from './rules/require-bottom-inset.ts';

/** Oxlint rules that enforce bottom safe-area clearance on scrollable session sheets. */
const sheetBottomInsetPlugin = eslintCompatPlugin({
  meta: { name: 'sheet-bottom-inset' },
  rules: {
    'require-bottom-inset': requireBottomInsetRule,
  },
});

export default sheetBottomInsetPlugin;
