import { eslintCompatPlugin } from '@oxlint/plugins';

import { noRenderBrowserGlobalsRule } from './rules/no-render-browser-globals.ts';

/** Oxlint rules that keep client components safe to render on the server. */
const clientBrowserGlobalsPlugin = eslintCompatPlugin({
  meta: { name: 'client-browser-globals' },
  rules: {
    'no-render-browser-globals': noRenderBrowserGlobalsRule,
  },
});

export default clientBrowserGlobalsPlugin;
