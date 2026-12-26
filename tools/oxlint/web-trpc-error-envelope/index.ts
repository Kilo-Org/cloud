import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireEnvelopeHelperRule } from './rules/require-envelope-helper.ts';

/** Oxlint rules that route web component tRPC error reads through envelope-aware helpers. */
const webTrpcErrorEnvelopePlugin = eslintCompatPlugin({
  meta: { name: 'web-trpc-error-envelope' },
  rules: {
    'require-envelope-helper': requireEnvelopeHelperRule,
  },
});

export default webTrpcErrorEnvelopePlugin;
