import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireCanonicalCodesRule } from './rules/require-canonical-non-retryable-codes.ts';

/** Oxlint rules that keep React Query retry predicates aligned with canonical error codes. */
const queryRetryCodesPlugin = eslintCompatPlugin({
  meta: { name: 'query-retry-codes' },
  rules: {
    'require-canonical-non-retryable-codes': requireCanonicalCodesRule,
  },
});

export default queryRetryCodesPlugin;
