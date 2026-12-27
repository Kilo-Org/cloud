import { eslintCompatPlugin } from '@oxlint/plugins';

import { noRenderBrowserGlobalsRule } from './rules/no-render-browser-globals.ts';

/** Oxlint rules that prevent render-time browser global reads in client components. */
const noRenderBrowserGlobalsPlugin = eslintCompatPlugin({
  meta: { name: 'no-render-browser-globals' },
  rules: {
    'no-render-browser-globals': noRenderBrowserGlobalsRule,
  },
});

export default noRenderBrowserGlobalsPlugin;
