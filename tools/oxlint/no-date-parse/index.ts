import { eslintCompatPlugin } from '@oxlint/plugins';

import { noDateParseRule } from './rules/no-date-parse.ts';

/** Oxlint rules that keep mobile code on the shared Hermes-safe timestamp helpers. */
const noDateParsePlugin = eslintCompatPlugin({
  meta: { name: 'no-date-parse' },
  rules: {
    'no-date-parse': noDateParseRule,
  },
});

export default noDateParsePlugin;
