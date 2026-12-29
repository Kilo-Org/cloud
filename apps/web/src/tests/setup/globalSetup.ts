import 'tsconfig-paths/register';

import { config as loadEnvFile } from 'dotenv';
import { rmSync, existsSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { writeFileSync } from 'fs';
import { prepareTemplateDatabase, shouldUseLazyTemplateDb } from './template-db';

export default async function globalSetup() {
  // Load environment files following Next.js convention for test environment
  // Order: .env -> .env.test -> .env.test.local (later files override earlier ones)
  // See: https://nextjs.org/docs/basic-features/environment-variables#environment-variable-load-order
  const cwd = process.cwd();
  loadEnvFile({ path: join(cwd, '.env') });
  loadEnvFile({ path: join(cwd, '.env.test'), override: true });
  loadEnvFile({ path: join(cwd, '.env.test.local'), override: true });
  // Not in tracked .env.test; each environment sets its own value.
  process.env.EMAIL_SIGNUPS_ENABLED ??= 'true';

  // Store worker setup flags under os.tmpdir() instead of apps/web/.tmp so test
  // execution never mutates the apps/web workspace directory (which causes
  // @useblacksmith/jest to record `changed: apps/web` and invalidate every test).
  const runTmpDir = mkdtempSync(join(tmpdir(), 'kilo-web-jest-'));
  process.env.KILO_JEST_SETUP_TMP_DIR = runTmpDir;
  process.once('exit', () => {
    rmSync(runTmpDir, { recursive: true, force: true });
  });

  const legacyTmpDir = join(cwd, '.tmp');
  if (existsSync(legacyTmpDir)) {
    rmSync(legacyTmpDir, { recursive: true, force: true });
  }

  if (process.env.POSTGRES_URL && !shouldUseLazyTemplateDb()) {
    await prepareTemplateDatabase(process.env.POSTGRES_URL);
    writeFileSync(join(runTmpDir, 'template-db.flag'), 'ready');
  }
}
