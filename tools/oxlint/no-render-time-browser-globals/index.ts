import { eslintCompatPlugin } from '@oxlint/plugins';

import { noRenderTimeBrowserGlobalsRule } from './rules/no-render-time-browser-globals.ts';

/** Oxlint rules that keep client components from reading browser globals during render. */
const noRenderTimeBrowserGlobalsPlugin = eslintCompatPlugin({
  meta: { name: 'no-render-time-browser-globals' },
  rules: {
    'no-render-time-browser-globals': noRenderTimeBrowserGlobalsRule,
  },
});

export default noRenderTimeBrowserGlobalsPlugin;
