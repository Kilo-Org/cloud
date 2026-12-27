import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

const APP_ROOT = path.resolve(__dirname, '../../app');
const SRC_ROOT = path.resolve(__dirname, '../..');

const LEGACY_ROUTES = [
  'api/factory',
  'api/factory-auth',
  'api/auth/factory',
  'api/internal/factory',
  '(app)/factory',
  'factory-auth',
  'factory-workflow-approval',
];

const KFACTORY_ROUTES = [
  'api/kfactory/configurations/route.ts',
  'api/kfactory/tasks/route.ts',
  'api/kfactory/tasks/[taskId]/documents/route.ts',
  'api/kfactory/tasks/[taskId]/transitions/route.ts',
  'api/kfactory/tasks/[taskId]/assertions/route.ts',
  'api/kfactory/content/[versionId]/route.ts',
  'api/kfactory/instructions/[versionId]/route.ts',
  'api/kfactory-auth/ready/route.ts',
  'api/auth/kfactory/workflow-approval/route.ts',
  'api/internal/kfactory/workflow-approval/route.ts',
  '(app)/kfactory/page.tsx',
  '(app)/organizations/[id]/kfactory/page.tsx',
  'kfactory-auth/route.ts',
  'kfactory-workflow-approval/page.tsx',
];

const LEGACY_MODULES = [
  'lib/factory',
  'lib/factory-workflows',
  'lib/factory-identity.ts',
  'routers/factory-router.ts',
  'scripts/lib/factory-migrate.ts',
];

const KFACTORY_MODULES = [
  'lib/kfactory',
  'lib/kfactory-workflows',
  'lib/kfactory-identity.ts',
  'routers/kfactory-router.ts',
  'scripts/lib/kfactory-migrate.ts',
];

describe('KFactory route and module layout', () => {
  it.each(LEGACY_ROUTES)('removes legacy route %s', legacy => {
    expect(fs.existsSync(path.join(APP_ROOT, legacy))).toBe(false);
  });

  it.each(KFACTORY_ROUTES)('provides KFactory route %s', current => {
    expect(fs.existsSync(path.join(APP_ROOT, current))).toBe(true);
  });

  it.each(LEGACY_MODULES)('removes legacy module %s', legacy => {
    expect(fs.existsSync(path.join(SRC_ROOT, legacy))).toBe(false);
  });

  it.each(KFACTORY_MODULES)('provides KFactory module %s', current => {
    expect(fs.existsSync(path.join(SRC_ROOT, current))).toBe(true);
  });
});
