import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireIntRule } from './rules/require-int.ts';

/** Oxlint rules that keep bounded pagination schemas integral. */
const paginationIntPlugin = eslintCompatPlugin({
  meta: { name: 'pagination-int' },
  rules: {
    'require-int': requireIntRule,
  },
});

export default paginationIntPlugin;
