import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireEnvelopeFieldHelperRule } from './rules/require-envelope-field-helper.ts';
import { requireEnvelopeHelperRule } from './rules/require-envelope-helper.ts';

/** Oxlint rules that keep web tRPC error reads envelope-aware. */
const webTrpcErrorEnvelopePlugin = eslintCompatPlugin({
  meta: { name: 'web-trpc-error-envelope' },
  rules: {
    'require-envelope-helper': requireEnvelopeHelperRule,
    'require-envelope-field-helper': requireEnvelopeFieldHelperRule,
  },
});

export default webTrpcErrorEnvelopePlugin;
