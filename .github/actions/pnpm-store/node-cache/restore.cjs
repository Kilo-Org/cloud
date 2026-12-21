try {
  const { restoreNodeToolcache } = require('./node-cache.cjs');
  restoreNodeToolcache({
    workspace: process.env.GITHUB_WORKSPACE,
    toolCache: process.env.RUNNER_TOOL_CACHE,
    arch: (process.env.RUNNER_ARCH || process.arch).toLowerCase(),
  });
} catch (error) {
  console.error(`node-cache: failed to start Node restore: ${error.message}`);
}
