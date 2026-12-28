import { defineConfig } from 'vitest/config';
import workersConfig from './vitest.workers.config';

/**
 * The node-environment unit suites in `src/` (the secret reader and its tests). The Workers-pool
 * integration suites in `test/integration/` run under `vitest.workers.config.ts`; the `test` script
 * runs both, so neither config collects the other's files. A targeted run that names an integration
 * suite uses the Workers-pool config so the suite executes in its real runtime.
 */
const targetsIntegration = process.argv.slice(2).some(arg => arg.startsWith('test/integration/'));

export default defineConfig(
  targetsIntegration
    ? workersConfig
    : { test: { environment: 'node', include: ['src/**/*.test.ts'], testTimeout: 15_000 } }
);
