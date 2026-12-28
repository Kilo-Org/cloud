import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseEnvFile } from '../../packages/env-config/src/index';
import {
  applyEnvValues,
  buildMobileEnvValues,
  ensureRootEnv,
  isUsableIpv4,
  prepareMobileEnvironment,
  upsertRootEnv,
} from './mobile-env';
import { getService } from './services';

test('builds LAN URLs for every mobile-facing local service', () => {
  const values = buildMobileEnvValues('192.168.1.10');

  assert.equal(values.get('API_BASE_URL'), `http://192.168.1.10:${getService('nextjs').port}`);
  assert.equal(values.get('WEB_BASE_URL'), `http://192.168.1.10:${getService('nextjs').port}`);
  assert.equal(
    values.get('CLOUD_AGENT_WS_URL'),
    `ws://192.168.1.10:${getService('cloud-agent-next').port}`
  );
  assert.equal(
    values.get('SESSION_INGEST_WS_URL'),
    `ws://192.168.1.10:${getService('cloudflare-session-ingest').port}`
  );
  assert.equal(
    values.get('EVENT_SERVICE_URL'),
    `ws://192.168.1.10:${getService('event-service').port}`
  );
  assert.equal(values.get('KILO_MCP_URL'), `http://192.168.1.10:${getService('kilo-mcp').port}`);
  assert.equal(
    values.get('NOTIFICATIONS_URL'),
    `http://192.168.1.10:${getService('notifications').port}`
  );
  assert.equal(
    values.get('LATENCY_INGEST_URL'),
    `http://192.168.1.10:${getService('latency-ingest').port}`
  );
  assert.equal(
    values.get('EXPO_PUBLIC_SESSION_SYNC_URL'),
    `http://192.168.1.10:${getService('cloudflare-session-sync').port}`
  );
});

test('rewrites only requested env keys while preserving comments and other values', () => {
  const content = [
    '# comment',
    'API_BASE_URL=http://localhost:3000',
    'APPSFLYER_APP_ID=6761193135',
    '',
  ].join('\n');

  const result = applyEnvValues(
    content,
    new Map([
      ['API_BASE_URL', 'http://192.168.1.10:3000'],
      ['WEB_BASE_URL', 'http://192.168.1.10:3000'],
    ])
  );

  assert.equal(
    result,
    [
      '# comment',
      'API_BASE_URL=http://192.168.1.10:3000',
      'APPSFLYER_APP_ID=6761193135',
      '',
      'WEB_BASE_URL=http://192.168.1.10:3000',
      '',
    ].join('\n')
  );
});

test('upserts quoted web app URL values in root env', () => {
  const result = upsertRootEnv(
    ['NEXTAUTH_URL="http://localhost:3000"', 'OTHER=value', ''].join('\n'),
    new Map([
      ['APP_URL_OVERRIDE', 'http://192.168.1.10:3000'],
      ['NEXTAUTH_URL', 'http://192.168.1.10:3000'],
    ])
  );

  assert.equal(
    result,
    [
      'NEXTAUTH_URL="http://192.168.1.10:3000"',
      'OTHER=value',
      '',
      'APP_URL_OVERRIDE="http://192.168.1.10:3000"',
      '',
    ].join('\n')
  );
});

test('upsertRootEnv escapes special characters onto one line and round-trips them', () => {
  const specialValue = 'line1\nline2\rline3 "quoted" \\ tab\t#hash';
  const result = upsertRootEnv('', new Map([['SPECIAL', specialValue]]));
  const specialLine = result.split('\n').find(line => line.startsWith('SPECIAL='));

  assert.ok(specialLine);
  assert.equal(specialLine.includes('\r'), false);
  assert.equal(parseEnvFile(`${specialLine}\n`).get('SPECIAL'), specialValue);
});

test('validates IPv4-looking host values', () => {
  assert.equal(isUsableIpv4('192.168.1.10'), true);
  assert.equal(isUsableIpv4('999.999.999.999'), false);
  assert.equal(isUsableIpv4('localhost'), false);
  assert.equal(isUsableIpv4(undefined), false);
});

test('prepares loopback URLs when the dev host is localhost', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-mobile-env-'));
  fs.mkdirSync(path.join(root, 'apps/mobile'), { recursive: true });
  fs.writeFileSync(path.join(root, '.env.local'), 'NEXTAUTH_URL="http://localhost:3000"\n');
  fs.writeFileSync(
    path.join(root, 'apps/mobile/.env.local.example'),
    'API_BASE_URL=http://localhost:3000\nWEB_BASE_URL=http://localhost:3000\n'
  );

  const result = prepareMobileEnvironment(root, 'localhost');

  const appUrl = `http://localhost:${getService('nextjs').port}`;
  assert.equal(result.appUrl, appUrl);
  assert.equal(result.sessionEnv.API_BASE_URL, appUrl);
  assert.equal(
    result.sessionEnv.LATENCY_INGEST_URL,
    `http://localhost:${getService('latency-ingest').port}`
  );

  const written = fs.readFileSync(path.join(root, 'apps/mobile/.env.local'), 'utf8');
  assert.match(written, new RegExp(`^API_BASE_URL=${appUrl}$`, 'm'));
  assert.match(written, new RegExp(`^WEB_BASE_URL=${appUrl}$`, 'm'));
  const writtenHosts = [...written.matchAll(/^[A-Z0-9_]+=(?:https?|wss?):\/\/([^:/]+)/gm)].map(
    match => match[1]
  );
  assert.deepEqual([...new Set(writtenHosts)], ['localhost']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('requires a root env in this worktree before preparing mobile development', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-mobile-env-'));
  assert.throws(() => ensureRootEnv(root), /Run pnpm dev:setup-env/);
  assert.equal(fs.existsSync(path.join(root, '.env.local')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('prepares mobile URLs before returning values for the Metro tmux environment', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-mobile-env-'));
  fs.mkdirSync(path.join(root, 'apps/mobile'), { recursive: true });
  fs.writeFileSync(path.join(root, '.env.local'), 'NEXTAUTH_URL="http://localhost:3000"\n');
  fs.writeFileSync(
    path.join(root, 'apps/mobile/.env.local.example'),
    'API_BASE_URL=http://localhost:3000\nWEB_BASE_URL=http://localhost:3000\n'
  );

  const result = prepareMobileEnvironment(root, '192.168.1.10');

  const appUrl = `http://192.168.1.10:${getService('nextjs').port}`;
  assert.equal(result.appUrl, appUrl);
  assert.equal(result.sessionEnv.API_BASE_URL, appUrl);
  assert.equal(result.sessionEnv.WEB_BASE_URL, appUrl);
  assert.equal(
    result.sessionEnv.LATENCY_INGEST_URL,
    `http://192.168.1.10:${getService('latency-ingest').port}`
  );
  assert.equal(result.sessionEnv.NEXTAUTH_URL, undefined);
  assert.equal(result.sessionEnv.APP_URL_OVERRIDE, undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

test('rewrites every service URL the mobile env example declares', () => {
  // A new mobile-facing service URL in the example must reach the generator,
  // or a port-offset stack keeps the offset-0 port in `apps/mobile/.env.local`
  // and the app calls a port nothing listens on. Measured on a worktree stack:
  // KILO_MCP_URL stayed at the offset-0 port, so the chat reported
  // "Couldn't reach Kilo tools" while the MCP worker was up on its own offset.
  // Resolve from this file, not process.cwd(): the suite runs from the repository
  // root today, but a cwd-relative read fails or reads another checkout as soon
  // as the runner is invoked from anywhere else.
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const exampleUrlKeys = fs
    .readFileSync(path.join(repoRoot, 'apps/mobile/.env.local.example'), 'utf8')
    .split('\n')
    .map(line => /^([A-Z_0-9]+_(?:URL|WS_URL))=/.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);

  assert.ok(exampleUrlKeys.includes('API_BASE_URL'), 'the example declares no service URL');

  const values = buildMobileEnvValues('192.168.1.10');
  const unmapped = exampleUrlKeys.filter(key => !values.has(key));
  assert.deepEqual(unmapped, []);
});
