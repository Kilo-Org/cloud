import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireStandardStatusMappingRule } from './rules/require-standard-status-mapping.ts';

/** Oxlint rules that keep tRPC error responses mapped through the standard helper. */
const trpcErrorResponsePlugin = eslintCompatPlugin({
  meta: { name: 'trpc-error-response' },
  rules: {
    'require-standard-status-mapping': requireStandardStatusMappingRule,
  },
});

export default trpcErrorResponsePlugin;
