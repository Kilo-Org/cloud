import { eslintCompatPlugin } from '@oxlint/plugins';

import { noAbortSignalTimeoutRule } from './rules/no-abort-signal-timeout.ts';

/** Oxlint rules that keep worker timeouts cancellable so timers do not stay pinned open. */
const cancellableTimeoutPlugin = eslintCompatPlugin({
  meta: { name: 'cancellable-timeout' },
  rules: {
    'no-abort-signal-timeout': noAbortSignalTimeoutRule,
  },
});

export default cancellableTimeoutPlugin;
