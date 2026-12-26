import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireAccessibleNameRule } from './rules/require-accessible-name.ts';

/** Oxlint rules that keep icon-only buttons reachable to assistive technology. */
const iconButtonA11yPlugin = eslintCompatPlugin({
  meta: { name: 'icon-button-a11y' },
  rules: {
    'require-accessible-name': requireAccessibleNameRule,
  },
});

export default iconButtonA11yPlugin;
