import { eslintCompatPlugin } from '@oxlint/plugins';

import { noScriptProcessExitRule } from './rules/no-script-process-exit.ts';

/** Oxlint rules that keep script modules compatible with the script runner. */
const noScriptProcessExitPlugin = eslintCompatPlugin({
  meta: { name: 'no-script-process-exit' },
  rules: {
    'no-script-process-exit': noScriptProcessExitRule,
  },
});

export default noScriptProcessExitPlugin;
