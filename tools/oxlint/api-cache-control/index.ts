import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireNoStoreOnCredentialsRule } from './rules/require-no-store-on-credentials.ts';

/** Oxlint rules that keep credential-bearing JSON API responses out of caches. */
const apiCacheControlPlugin = eslintCompatPlugin({
  meta: { name: 'api-cache-control' },
  rules: {
    'require-no-store-on-credentials': requireNoStoreOnCredentialsRule,
  },
});

export default apiCacheControlPlugin;
