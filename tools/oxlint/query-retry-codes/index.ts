import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireCanonicalNonRetryableCodesRule } from './rules/require-canonical-non-retryable-codes.ts';

/** Oxlint rules that keep React Query retry predicates aligned with canonical error codes. */
const queryRetryCodesPlugin = eslintCompatPlugin({
  meta: { name: 'query-retry-codes' },
  rules: {
    'require-canonical-non-retryable-codes': requireCanonicalNonRetryableCodesRule,
  },
});

export default queryRetryCodesPlugin;
