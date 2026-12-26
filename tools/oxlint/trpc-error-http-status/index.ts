import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireStandardStatusMappingRule } from './rules/require-standard-status-mapping.ts';

/** Oxlint rules that keep API route tRPC error statuses on the standard mapping. */
const trpcErrorHttpStatusPlugin = eslintCompatPlugin({
  meta: { name: 'trpc-error-http-status' },
  rules: {
    'require-standard-status-mapping': requireStandardStatusMappingRule,
  },
});

export default trpcErrorHttpStatusPlugin;
