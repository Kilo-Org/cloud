import { eslintCompatPlugin } from '@oxlint/plugins';

import { requirePrototypeSafeKeyWriteRule } from './rules/require-prototype-safe-key-write.ts';

/** Oxlint rule that keeps computed writes on plain object records prototype-safe. */
const computedKeyWritePlugin = eslintCompatPlugin({
  meta: { name: 'computed-key-write' },
  rules: {
    'require-prototype-safe-key-write': requirePrototypeSafeKeyWriteRule,
  },
});

export default computedKeyWritePlugin;
