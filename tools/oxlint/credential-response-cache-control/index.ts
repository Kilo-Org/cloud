import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireNoStoreHeaderRule } from './rules/require-no-store-header.ts';

/** Oxlint rules that require credential JSON responses to opt out of caching. */
const credentialResponseCacheControlPlugin = eslintCompatPlugin({
  meta: { name: 'credential-response-cache-control' },
  rules: {
    'require-no-store-header': requireNoStoreHeaderRule,
  },
});

export default credentialResponseCacheControlPlugin;
