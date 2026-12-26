import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireBodyLimitRule } from './rules/require-body-limit.ts';

/** Oxlint rules that keep Hono JSON body handlers bounded by bodyLimit middleware. */
const honoBodyLimitPlugin = eslintCompatPlugin({
  meta: { name: 'hono-body-limit' },
  rules: {
    'require-body-limit': requireBodyLimitRule,
  },
});

export default honoBodyLimitPlugin;
