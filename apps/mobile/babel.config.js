// Learn more https://docs.expo.dev/guides/customizing-babel/
const path = require('node:path');

// `lucide-icons` rewrites named imports from the shared icon barrel to direct
// `lucide-react-native/icons/*` default imports so the barrel's eager
// re-exports do not pull every icon module into the bundle.
//
// `inline-import` inlines the generated `drizzle/*.sql` migrations into the
// bundle as strings, which is how drizzle-orm/expo-sqlite/migrator reads them,
// and the app's `CHANGELOG.md` the same way, so the changelog screen renders
// the repository file instead of a hand-maintained copy of it.
module.exports = function (api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    plugins: [
      path.join(__dirname, 'scripts/babel-plugin-lucide-icons.js'),
      ['inline-import', { extensions: ['.sql', '.md'] }],
    ],
  };
};
