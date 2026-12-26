import { eslintCompatPlugin } from '@oxlint/plugins';

import { require408With429ExclusionRule } from './rules/require-408-with-429-exclusion.ts';

/** Oxlint rule that requires HTTP 408 to be treated as transient alongside 429. */
const httpStatus408Plugin = eslintCompatPlugin({
  meta: { name: 'http-status-408' },
  rules: {
    'require-408-with-429-exclusion': require408With429ExclusionRule,
  },
});

export default httpStatus408Plugin;
