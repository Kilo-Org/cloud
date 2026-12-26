import { eslintCompatPlugin } from '@oxlint/plugins';

import { noAbortSignalTimeoutRule } from './rules/no-abortsignal-timeout.ts';

/** Oxlint rules that require cancellable timeout helpers instead of AbortSignal.timeout calls. */
const cancellableTimeoutPlugin = eslintCompatPlugin({
  meta: { name: 'cancellable-timeout' },
  rules: {
    'no-abortsignal-timeout': noAbortSignalTimeoutRule,
  },
});

export default cancellableTimeoutPlugin;
