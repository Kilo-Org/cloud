import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireValidDateGuardRule } from './rules/require-valid-date-guard.ts';

/** Oxlint rules that require Intl date formatting to check the Date is valid first. */
const guardedIntlDateFormatPlugin = eslintCompatPlugin({
  meta: { name: 'guarded-intl-date-format' },
  rules: {
    'require-valid-date-guard': requireValidDateGuardRule,
  },
});

export default guardedIntlDateFormatPlugin;
