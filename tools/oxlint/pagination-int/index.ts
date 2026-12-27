import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireIntRule } from './rules/require-int.ts';

/** Oxlint rule that requires bounded Zod pagination schemas to enforce integer values. */
const paginationIntPlugin = eslintCompatPlugin({
  meta: { name: 'pagination-int' },
  rules: {
    'require-int': requireIntRule,
  },
});

export default paginationIntPlugin;
