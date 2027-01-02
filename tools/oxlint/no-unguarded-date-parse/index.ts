import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnguardedDateParseRule } from './rules/no-unguarded-date-parse.ts';

/** Oxlint rule that requires finite/NaN guards on Date.parse results used numerically or as delays. */
const noUnguardedDateParsePlugin = eslintCompatPlugin({
  meta: { name: 'no-unguarded-date-parse' },
  rules: {
    'no-unguarded-date-parse': noUnguardedDateParseRule,
  },
});

export default noUnguardedDateParsePlugin;
