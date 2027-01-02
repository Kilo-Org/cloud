import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireInvalidDateCheckRule } from './rules/require-invalid-date-check.ts';

/** Oxlint rules that keep mobile date formatting from receiving Invalid Dates. */
const mobileDateFormatGuardPlugin = eslintCompatPlugin({
  meta: { name: 'mobile-date-format-guard' },
  rules: {
    'require-invalid-date-check': requireInvalidDateCheckRule,
  },
});

export default mobileDateFormatGuardPlugin;
