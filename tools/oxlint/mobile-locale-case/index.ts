import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireExplicitLocaleRule } from './rules/require-explicit-locale.ts';

/** Oxlint rules that keep mobile case folding independent of the device locale. */
const mobileLocaleCasePlugin = eslintCompatPlugin({
  meta: { name: 'mobile-locale-case' },
  rules: {
    'require-explicit-locale': requireExplicitLocaleRule,
  },
});

export default mobileLocaleCasePlugin;
