import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnboundedResponseBodyRule } from './rules/no-unbounded-response-body.ts';

/** Oxlint rules that require bounded reads of upstream HTTP response bodies. */
const boundedResponsePlugin = eslintCompatPlugin({
  meta: { name: 'bounded-response' },
  rules: {
    'no-unbounded-response-body': noUnboundedResponseBodyRule,
  },
});

export default boundedResponsePlugin;
