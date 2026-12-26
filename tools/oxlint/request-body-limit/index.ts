import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedRequestReadRule } from './rules/no-unbounded-request-body-read.ts';

/** Oxlint rules that require bounded HTTP request body reads. */
const requestBodyLimitPlugin = eslintCompatPlugin({
  meta: { name: 'request-body-limit' },
  rules: {
    'no-unbounded-request-body-read': noUnboundedRequestReadRule,
  },
});

export default requestBodyLimitPlugin;
