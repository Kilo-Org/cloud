import { eslintCompatPlugin } from '@oxlint/plugins';

import { noErrorOnlyAbortTimeoutCheckRule } from './rules/no-error-only-abort-timeout-check.ts';

/** Oxlint rules that keep timeout and abort classification from excluding DOMException. */
const errorNarrowingPlugin = eslintCompatPlugin({
  meta: { name: 'error-narrowing' },
  rules: {
    'no-error-only-abort-timeout-check': noErrorOnlyAbortTimeoutCheckRule,
  },
});

export default errorNarrowingPlugin;
