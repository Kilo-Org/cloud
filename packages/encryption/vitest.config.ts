import { defineConfig } from 'vitest/config';
import workersConfig from './vitest.workers.config';

const targetsWorker = process.argv
  .slice(2)
  .some(arg => /(?:^|\/)test\/worker(?:\/|$)/.test(arg.replaceAll('\\', '/')));

export default defineConfig(
  targetsWorker ? workersConfig : { test: { include: ['src/**/*.test.ts'] } }
);
