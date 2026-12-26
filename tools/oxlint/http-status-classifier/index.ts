import { eslintCompatPlugin } from '@oxlint/plugins';

import { require408With429ExclusionRule } from './rules/require-408-with-429-exclusion.ts';

/** Oxlint rules for HTTP status classifiers. */
const httpStatusClassifierPlugin = eslintCompatPlugin({
  meta: { name: 'http-status-classifier' },
  rules: {
    'require-408-with-429-exclusion': require408With429ExclusionRule,
  },
});

export default httpStatusClassifierPlugin;
