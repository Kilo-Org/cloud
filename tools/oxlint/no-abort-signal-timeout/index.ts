import { eslintCompatPlugin } from '@oxlint/plugins';

import { noAbortSignalTimeoutRule } from './rules/no-abort-signal-timeout.ts';

/** Oxlint rules that forbid uncancellable timeout primitives in Worker code. */
const noAbortSignalTimeoutPlugin = eslintCompatPlugin({
  meta: { name: 'no-abort-signal-timeout' },
  rules: {
    'no-abort-signal-timeout': noAbortSignalTimeoutRule,
  },
});

export default noAbortSignalTimeoutPlugin;
