import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_ACCOUNT_ID as CONTRACT_DEV_ACCOUNT_ID } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import {
  DEV_ACCOUNT_ID,
  DEV_AUTHORITY_FIXTURE_PATH,
  DEV_FEED_STOP_PATH,
  DEV_ISSUANCE_OUTBOX_PATH,
  DEV_MAIL_PATH,
  DEV_MANAGER_WRITE_PATH,
  DEV_NOTICES_CREDENTIAL_PATH,
  DEV_NOTICES_DISPATCH_PATH,
  DEV_NOTICES_OUTBOX_PATH,
  DEV_NOTICES_PATH,
  DEV_NOTICES_SWEEP_PATH,
  DEV_ROTATION_PATH,
  DEV_SIGN_PATH,
  DEV_TICKET_REDEEM_PATH,
} from '../../src/dev-paths';
import { importClosure } from './import-graph';

const SERVICE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = (path: string) => join(SERVICE_DIR, 'src', path);
const script = (name: string) => join(SERVICE_DIR, 'scripts', name);

const ROUTE_CONSTANTS = {
  DEV_SIGN_PATH,
  DEV_FEED_STOP_PATH,
  DEV_MAIL_PATH,
  DEV_AUTHORITY_FIXTURE_PATH,
  DEV_TICKET_REDEEM_PATH,
  DEV_MANAGER_WRITE_PATH,
  DEV_ROTATION_PATH,
  DEV_NOTICES_PATH,
  DEV_NOTICES_OUTBOX_PATH,
  DEV_NOTICES_DISPATCH_PATH,
  DEV_NOTICES_CREDENTIAL_PATH,
  DEV_NOTICES_SWEEP_PATH,
} as const;

const MIGRATED_SCRIPTS = [
  'oauth-e2e.ts',
  'feed-e2e.ts',
  'pat-e2e.ts',
  'subjects-e2e.ts',
  'notices-e2e.ts',
  'issuance-receipts-e2e.ts',
  'dev-stack-proof.ts',
  'bff-e2e.ts',
  'credential-removal-e2e.ts',
  'signin-e2e.ts',
  'manager-auth-e2e.ts',
];

describe('the development fixture paths module', () => {
  it('is free of Cloudflare Workers-only imports', () => {
    const files = importClosure(source('dev-paths.ts'));
    expect(files.size).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/\bfrom\s+['"]cloudflare:/);
      expect(text, file).not.toMatch(/\bimport\s*\(\s*['"]cloudflare:/);
      expect(text, file).not.toMatch(/\bimport\s+['"]cloudflare:/);
    }
  });

  it('is reached only from the development entry, never from the deployed entry', () => {
    const paths = source('dev-paths.ts');
    expect(importClosure(source('index.ts')).has(paths)).toBe(false);
    expect(importClosure(source('dev-index.ts')).has(paths)).toBe(true);
  });

  it('keeps the canonical development fixture account and route values', () => {
    expect(DEV_ACCOUNT_ID).toBe(CONTRACT_DEV_ACCOUNT_ID);
    expect(DEV_ACCOUNT_ID).toBe('dev:uts-local');
    expect(DEV_SIGN_PATH).toBe('/__dev/sign');
    expect(DEV_FEED_STOP_PATH).toBe('/__dev/feed/stop');
    expect(DEV_MAIL_PATH).toBe('/__dev/mail');
    expect(DEV_AUTHORITY_FIXTURE_PATH).toBe('/__dev/authority/organizations');
    expect(DEV_TICKET_REDEEM_PATH).toBe('/__dev/tickets/redeem');
    expect(DEV_MANAGER_WRITE_PATH).toBe('/__dev/manager/write');
    expect(DEV_ROTATION_PATH).toBe('/__dev/rotation');
    expect(DEV_ISSUANCE_OUTBOX_PATH).toBe('/__dev/credential-issuance');
    expect(DEV_NOTICES_PATH).toBe('/__dev/notices');
    expect(DEV_NOTICES_OUTBOX_PATH).toBe('/__dev/notices/outbox');
    expect(DEV_NOTICES_DISPATCH_PATH).toBe('/__dev/notices/dispatch');
    expect(DEV_NOTICES_CREDENTIAL_PATH).toBe('/__dev/notices/credential');
    expect(DEV_NOTICES_SWEEP_PATH).toBe('/__dev/notices/sweep');
  });

  it('re-exports every development constant from dev.ts without duplicating values', () => {
    const devSource = readFileSync(source('dev.ts'), 'utf8');
    const reexport = /export\s*\{([^}]*)\}\s*;/.exec(devSource)?.[1] ?? '';
    for (const name of ['DEV_ACCOUNT_ID', ...Object.keys(ROUTE_CONSTANTS)]) {
      expect(reexport, name).toContain(name);
    }
    expect(devSource).not.toMatch(
      /export\s+const\s+DEV_(?:SIGN|FEED_STOP|MAIL|AUTHORITY_FIXTURE|TICKET_REDEEM|MANAGER_WRITE|ROTATION)_PATH\s*=/
    );
    expect(devSource).not.toMatch(/DEV_ACCOUNT_ID\s*=\s*['"]/);
  });

  it('drives the development notice handler from the same constants', () => {
    const noticesSource = readFileSync(source('dev-notices.ts'), 'utf8');
    expect(noticesSource).toMatch(/from\s+['"]\.\/dev-paths['"]/);
    for (const name of [
      'DEV_NOTICES_PATH',
      'DEV_NOTICES_OUTBOX_PATH',
      'DEV_NOTICES_DISPATCH_PATH',
      'DEV_NOTICES_CREDENTIAL_PATH',
      'DEV_NOTICES_SWEEP_PATH',
    ]) {
      expect(noticesSource, name).toContain(name);
    }
    expect(noticesSource).not.toMatch(/export\s+const\s+DEV_NOTICES_PATH\s*=/);
    expect(noticesSource).not.toMatch(/=\s*['"`]\/__dev\//);
  });

  it('is the source of the migrated end-to-end scripts', () => {
    for (const name of MIGRATED_SCRIPTS) {
      const text = readFileSync(script(name), 'utf8');
      expect(text, name).toContain("from '../src/dev-paths'");
      expect(text, name).not.toMatch(/['"`]dev:uts-local['"`]/);
      expect(text, name).not.toMatch(/['"`]\/?(?:__dev)\//);
    }
  });
});
