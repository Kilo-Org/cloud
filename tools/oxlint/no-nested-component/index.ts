import { eslintCompatPlugin } from '@oxlint/plugins';

import { noNestedComponentRule } from './rules/no-nested-component.ts';

/** Oxlint rules that keep React component definitions stable across renders. */
const noNestedComponentPlugin = eslintCompatPlugin({
  meta: { name: 'no-nested-component' },
  rules: {
    'no-nested-component': noNestedComponentRule,
  },
});

export default noNestedComponentPlugin;
