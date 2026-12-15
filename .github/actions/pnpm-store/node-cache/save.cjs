const run = async () => {
  try {
    const { saveNodeToolcache } = require('./node-cache.cjs');
    await saveNodeToolcache({
      workspace: process.env.GITHUB_WORKSPACE,
      arch: (process.env.RUNNER_ARCH || process.arch).toLowerCase(),
      ref: process.env.GITHUB_REF,
      repository: process.env.GITHUB_REPOSITORY,
      forceSave: process.env.INPUT_FORCE_SAVE,
    });
  } catch (error) {
    console.error(`node-cache: failed to start Node save: ${error.message}`);
  }
};

run();
