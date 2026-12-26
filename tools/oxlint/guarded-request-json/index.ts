import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireGuardedRequestJsonRule } from './rules/require-guarded-request-json.ts';

/** Oxlint rules that require incoming request body parsing to handle malformed JSON. */
const guardedRequestJsonPlugin = eslintCompatPlugin({
  meta: { name: 'guarded-request-json' },
  rules: {
    'require-guarded-request-json': requireGuardedRequestJsonRule,
  },
});

export default guardedRequestJsonPlugin;
