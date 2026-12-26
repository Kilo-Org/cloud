import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireRejectionHandlingRule } from './rules/require-rejection-handling.ts';

/** Oxlint rules that require clipboard write promise rejections to be handled. */
const clipboardWritePlugin = eslintCompatPlugin({
  meta: { name: 'clipboard-write' },
  rules: {
    'require-rejection-handling': requireRejectionHandlingRule,
  },
});

export default clipboardWritePlugin;
