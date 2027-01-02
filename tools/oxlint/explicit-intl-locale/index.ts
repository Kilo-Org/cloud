import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireExplicitLocaleRule } from './rules/require-explicit-locale.ts';

/** Oxlint rules that require explicit locale arguments on Intl formatter constructors. */
const explicitIntlLocalePlugin = eslintCompatPlugin({
  meta: { name: 'explicit-intl-locale' },
  rules: {
    'require-explicit-locale': requireExplicitLocaleRule,
  },
});

export default explicitIntlLocalePlugin;
