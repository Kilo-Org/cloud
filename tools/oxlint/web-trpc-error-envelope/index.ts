import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireEnvelopeHelperRule } from './rules/require-envelope-helper.ts';

/** Oxlint rules that keep web tRPC error predicates envelope-aware. */
const webTrpcErrorEnvelopePlugin = eslintCompatPlugin({
  meta: { name: 'web-trpc-error-envelope' },
  rules: {
    'require-envelope-helper': requireEnvelopeHelperRule,
  },
});

export default webTrpcErrorEnvelopePlugin;
