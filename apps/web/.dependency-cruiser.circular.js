/** @type {import('dependency-cruiser').IConfiguration} */
const baseConfig = require('./.dependency-cruiser.js');

const noCircularRule = baseConfig.forbidden.find(rule => rule.name === 'no-circular');
if (!noCircularRule) {
  throw new Error('Base dependency-cruiser config is missing the required "no-circular" rule');
}

// The CI cycle gate for the web app: only circular dependencies are judged, so
// the check fails on a cycle and nothing else. `.dependency-cruiser.js` carries
// the wider rules for interactive use.
module.exports = {
  forbidden: [{ ...noCircularRule, severity: 'error' }],
  options: {
    ...baseConfig.options,
    // Keep workspace packages imported through node_modules out of the CI
    // cycle gate, matching the previous CI scope while reusing base resolution.
    // Reusing the base `exportsFields` would resolve pnpm workspace symlinks to
    // package sources outside `node_modules`, pulling those packages into the
    // web cycle gate and changing its scope.
    enhancedResolveOptions: {
      ...baseConfig.options.enhancedResolveOptions,
      exportsFields: [],
    },
    exclude: { path: 'node_modules' },
  },
};
