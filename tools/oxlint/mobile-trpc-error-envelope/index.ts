import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireEnvelopeHelperRule } from './rules/require-envelope-helper.ts';

/** Oxlint rules that route mobile tRPC error reads through the envelope-aware helper. */
const mobileTrpcErrorEnvelopePlugin = eslintCompatPlugin({
  meta: { name: 'mobile-trpc-error-envelope' },
  rules: {
    'require-envelope-helper': requireEnvelopeHelperRule,
  },
});

export default mobileTrpcErrorEnvelopePlugin;
