import { eslintCompatPlugin } from '@oxlint/plugins';

import { requireNoopenerNoreferrerRule } from './rules/require-noopener-noreferrer.ts';

/** Oxlint rules that require new-tab links and window.open calls to set noopener and noreferrer. */
const newTabNoopenerPlugin = eslintCompatPlugin({
  meta: { name: 'new-tab-noopener' },
  rules: {
    'require-noopener-noreferrer': requireNoopenerNoreferrerRule,
  },
});

export default newTabNoopenerPlugin;
