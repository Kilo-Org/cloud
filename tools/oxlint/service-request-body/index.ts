import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedBodyReadRule } from './rules/no-unbounded-body-read.ts';

/** Oxlint rules that keep HTTP request body reads in services bounded. */
const serviceRequestBodyPlugin = eslintCompatPlugin({
  meta: { name: 'service-request-body' },
  rules: {
    'no-unbounded-body-read': noUnboundedBodyReadRule,
  },
});

export default serviceRequestBodyPlugin;
