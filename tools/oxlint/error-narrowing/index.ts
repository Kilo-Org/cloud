import { eslintCompatPlugin } from '@oxlint/plugins';

import { noErrorOnlyAbortTimeoutCheckRule } from './rules/no-error-only-abort-timeout-check.ts';
import { noErrorOnlyAllowlistedErrorClassRule } from './rules/no-error-only-allowlisted-error-class.ts';

/** Oxlint rules that keep timeout and abort classification from excluding DOMException. */
const errorNarrowingPlugin = eslintCompatPlugin({
  meta: { name: 'error-narrowing' },
  rules: {
    'no-error-only-abort-timeout-check': noErrorOnlyAbortTimeoutCheckRule,
    'no-error-only-allowlisted-error-class': noErrorOnlyAllowlistedErrorClassRule,
  },
});

export default errorNarrowingPlugin;
