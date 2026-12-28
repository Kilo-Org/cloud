import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedRequestBodyReadRule } from './rules/no-unbounded-request-body-read.ts';

/** Oxlint rules that keep incoming HTTP request body reads bounded. */
const serviceRequestBodyPlugin = eslintCompatPlugin({
  meta: { name: 'service-request-body' },
  rules: {
    'no-unbounded-request-body-read': noUnboundedRequestBodyReadRule,
  },
});

export default serviceRequestBodyPlugin;
