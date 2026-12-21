import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireRedirectRefusalRule } from './rules/require-redirect-refusal.ts';

/** Oxlint rules that keep credential-bearing fetch calls from following redirects. */
const credentialedFetchPlugin = eslintCompatPlugin({
  meta: { name: 'credentialed-fetch' },
  rules: {
    'require-redirect-refusal': requireRedirectRefusalRule,
  },
});

export default credentialedFetchPlugin;
