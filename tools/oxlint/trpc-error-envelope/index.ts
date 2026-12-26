import { eslintCompatPlugin } from '@oxlint/plugins';

import {
  requireShapeDataFallbackRule,
  requireSharedHelperRule,
} from './rules/trpc-error-envelope.ts';

/** Oxlint rules that keep tRPC dual-envelope error reads covered in web and mobile code. */
const trpcErrorEnvelopePlugin = eslintCompatPlugin({
  meta: { name: 'trpc-error-envelope' },
  rules: {
    'require-shape-data-fallback': requireShapeDataFallbackRule,
    'require-shared-helper': requireSharedHelperRule,
  },
});

export default trpcErrorEnvelopePlugin;
