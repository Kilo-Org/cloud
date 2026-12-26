import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireNoStoreRule } from './rules/require-no-store.ts';

/** Oxlint rules that require credential-bearing API JSON responses to opt out of caching. */
const credentialCacheControlPlugin = eslintCompatPlugin({
  meta: { name: 'credential-cache-control' },
  rules: {
    'require-no-store': requireNoStoreRule,
  },
});

export default credentialCacheControlPlugin;
