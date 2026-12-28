import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  mailgunProviderFiles,
  productionSourceEmailFindings,
  readSharedSupportEmails,
  sharedEmailDefinitionFindings,
} from './email-literal-guardrail.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('production source email literals stay limited to placeholders and approved aliases', () => {
  assert.deepEqual(productionSourceEmailFindings(REPOSITORY_ROOT), []);
});

test('shared support and security emails are defined only in the shared support module', () => {
  const sharedEmails = readSharedSupportEmails(REPOSITORY_ROOT);
  assert.deepEqual(sharedEmails, ['hi@kilo.ai', 'support@kilo.ai']);
  assert.deepEqual(sharedEmailDefinitionFindings(REPOSITORY_ROOT, sharedEmails), []);
});

test('a hardcoded support or security email in apps/mobile/src is reported', t => {
  const root = mkdtempSync(join(tmpdir(), 'email-literal-guardrail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'packages/app-shared/src'), { recursive: true });
  writeFileSync(
    join(root, 'packages/app-shared/src/support.ts'),
    "export const SUPPORT_EMAIL = 'hi@kilo.ai';\nexport const SECURITY_EMAIL = 'support@kilo.ai';\n"
  );
  mkdirSync(join(root, 'apps/mobile/src/app'), { recursive: true });
  writeFileSync(
    join(root, 'apps/mobile/src/app/support.tsx'),
    "export const fallbackSupportEmail = 'support@kilo.ai';\n"
  );
  mkdirSync(join(root, 'apps/web/src/lib'), { recursive: true });
  mkdirSync(join(root, 'packages/web-shared/src'), { recursive: true });
  writeFileSync(
    join(root, 'apps/web/src/lib/contact.ts'),
    "export const contact = 'help@kilo.ai';\n"
  );

  const sharedEmails = readSharedSupportEmails(root);
  assert.deepEqual(sharedEmails, ['hi@kilo.ai', 'support@kilo.ai']);
  assert.deepEqual(sharedEmailDefinitionFindings(root, sharedEmails), [
    'apps/mobile/src/app/support.tsx: support@kilo.ai',
  ]);
  assert.deepEqual(productionSourceEmailFindings(root), [
    'apps/web/src/lib/contact.ts: help@kilo.ai',
  ]);
});

test('Mailgun provider access stays behind the environment-aware transport', () => {
  assert.deepEqual(mailgunProviderFiles(REPOSITORY_ROOT), [
    'packages/web-shared/src/lib/email-mailgun.ts',
  ]);
});
