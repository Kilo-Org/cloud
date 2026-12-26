import { eslintCompatPlugin } from '@oxlint/plugins';

import { noUnguardedParseInMathRule } from './rules/no-unguarded-parse-in-math.ts';

/** Oxlint rule that requires parseInt/parseFloat arguments to Math.max/Math.min to guard against NaN. */
const noUnguardedParseInMathPlugin = eslintCompatPlugin({
  meta: { name: 'no-unguarded-parse-in-math' },
  rules: {
    'no-unguarded-parse-in-math': noUnguardedParseInMathRule,
  },
});

export default noUnguardedParseInMathPlugin;
