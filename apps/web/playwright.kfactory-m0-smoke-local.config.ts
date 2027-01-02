import { createKfactoryViewerPlaywrightConfig } from './tests/kfactory-viewer/playwright-config';

export default createKfactoryViewerPlaywrightConfig(() => {
  const reportDir =
    process.env.KFACTORY_M0_LOCAL_REPORT_DIR ?? 'test-results/kfactory-m0-smoke-local';

  return {
    testDir: './tests/kfactory-m0-smoke',
    testMatch: /local\.spec\.ts/,
    outputDir: `${reportDir}/playwright-artifacts`,
    timeout: 600_000,
    expect: { timeout: 30_000 },
  };
});
