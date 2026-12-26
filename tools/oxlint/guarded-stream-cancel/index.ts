import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireRejectionHandlingRule } from './rules/require-rejection-handling.ts';

/** Oxlint rules that require awaited stream cancellation rejections to be handled. */
const guardedStreamCancelPlugin = eslintCompatPlugin({
  meta: { name: 'guarded-stream-cancel' },
  rules: {
    'require-rejection-handling': requireRejectionHandlingRule,
  },
});

export default guardedStreamCancelPlugin;
