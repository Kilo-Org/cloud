import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireShapeAwareReaderRule } from './rules/require-shape-aware-reader.ts';

/** Oxlint rules that route tRPC error envelope reads through the shared helpers. */
const trpcErrorEnvelopePlugin = eslintCompatPlugin({
  meta: { name: 'trpc-error-envelope' },
  rules: {
    'require-shape-aware-reader': requireShapeAwareReaderRule,
  },
});

export default trpcErrorEnvelopePlugin;
