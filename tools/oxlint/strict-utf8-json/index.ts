import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireFatalUtf8DecoderRule } from './rules/require-fatal-utf8-decoder.ts';

/** Oxlint rules that require strict UTF-8 decoding before JSON parsing. */
const strictUtf8JsonPlugin = eslintCompatPlugin({
  meta: { name: 'strict-utf8-json' },
  rules: {
    'require-fatal-utf8-decoder': requireFatalUtf8DecoderRule,
  },
});

export default strictUtf8JsonPlugin;
