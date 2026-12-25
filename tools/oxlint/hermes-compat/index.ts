import { eslintCompatPlugin } from '@oxlint/plugins';

import { noEs2023ArrayMethodsRule } from './rules/no-es2023-array-methods.ts';

/** Oxlint rules that keep React Native code inside Hermes' JavaScript feature set. */
const hermesCompatPlugin = eslintCompatPlugin({
  meta: { name: 'hermes-compat' },
  rules: {
    'no-es2023-array-methods': noEs2023ArrayMethodsRule,
  },
});

export default hermesCompatPlugin;
