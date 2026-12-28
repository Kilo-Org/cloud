import { eslintCompatPlugin } from '@oxlint/plugins';

import { noRequestOriginRedirectRule } from './rules/no-request-origin-redirect.ts';

/** Oxlint rules that keep redirects on the configured application origin. */
const noRequestOriginRedirectPlugin = eslintCompatPlugin({
  meta: { name: 'no-request-origin-redirect' },
  rules: {
    'no-request-origin-redirect': noRequestOriginRedirectRule,
  },
});

export default noRequestOriginRedirectPlugin;
