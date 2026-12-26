import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireAccessibleNameRule } from './rules/require-accessible-name.ts';

/** Oxlint rules that keep icon-only buttons accessible to assistive technology. */
const a11yButtonNamePlugin = eslintCompatPlugin({
  meta: { name: 'a11y-button-name' },
  rules: {
    'require-accessible-name': requireAccessibleNameRule,
  },
});

export default a11yButtonNamePlugin;
