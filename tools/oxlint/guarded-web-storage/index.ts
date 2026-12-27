import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireTryCatchRule } from './rules/require-try-catch.ts';

/** Oxlint rules that require browser storage access to be guarded by try/catch. */
const guardedWebStoragePlugin = eslintCompatPlugin({
  meta: { name: 'guarded-web-storage' },
  rules: {
    'require-try-catch': requireTryCatchRule,
  },
});

export default guardedWebStoragePlugin;
