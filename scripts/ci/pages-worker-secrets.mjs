#!/usr/bin/env node
// Writes the four Pages Worker secrets from the ci-deploy-pages-dev bundle as Worker secrets right
// before `wrangler deploy`. The sts-bundle action passes each value through a masked step output;
// this script keeps it out of argv, writes a mode 0600 bulk file in a private temporary directory,
// and removes the file after Wrangler reads it. Output is names only.
//
// --out FILE and --verify FILE exercise the same payload without Wrangler: write the bulk file,
// then read it back and compare every name. The deploy step uses the default mode.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SECRET_NAMES = Object.freeze([
  'NOTEBOOK_CLOUD_APP_SESSION_KEYS',
  'PAGES_KILO_EXCHANGE_SECRET',
  'PAGES_SLACK_BOT_TOKEN',
  'PAGES_SLACK_SIGNING_SECRET',
]);

/** The four non-empty values from `env`, or an error naming the missing keys. */
export function collectSecrets(env) {
  const secrets = {};
  const missing = [];
  for (const name of SECRET_NAMES) {
    const value = env[name];
    if (typeof value !== 'string' || value.length === 0) missing.push(name);
    else secrets[name] = value;
  }
  if (missing.length > 0) throw new Error(`missing or empty: ${missing.join(', ')}`);
  return secrets;
}

/** Writes the `wrangler secret bulk` document; the caller owns the 0600 directory and file. */
export function writeBulk(secrets, path) {
  writeFileSync(path, `${JSON.stringify(secrets)}\n`, { mode: 0o600 });
}

/** Reads the document back and compares every name; throws without printing a value. */
export function verifyBulk(secrets, path) {
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  for (const name of SECRET_NAMES) {
    if (stored?.[name] !== secrets[name]) throw new Error(`bulk file does not match for ${name}`);
  }
  return SECRET_NAMES;
}

/**
 * Runs the Worker's installed `wrangler secret bulk` from `cwd` with the values reachable only
 * through the 0600 file. `spawnImpl` is for tests; the secret names are removed from the child
 * environment. The local binary is used directly so pnpm cannot reconcile the workspace first.
 */
export function runBulk(secrets, { spawnImpl = spawnSync, cwd = process.cwd() } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pages-worker-secrets-'));
  const file = join(directory, 'bulk.json');
  const wrangler = join(cwd, 'node_modules', '.bin', 'wrangler');
  try {
    writeBulk(secrets, file);
    const childEnv = { ...process.env };
    for (const name of SECRET_NAMES) delete childEnv[name];
    const result = spawnImpl(wrangler, ['secret', 'bulk', file], {
      cwd,
      stdio: 'inherit',
      env: childEnv,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`wrangler secret bulk exited ${result.status}`);
    return SECRET_NAMES;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function main(argv) {
  const [mode, path] = argv;
  const secrets = collectSecrets(process.env);
  let action;
  if (mode === undefined) {
    runBulk(secrets);
    action = 'wrote';
  } else if (mode === '--out' && path) {
    writeBulk(secrets, path);
    action = 'wrote';
  } else if (mode === '--verify' && path) {
    verifyBulk(secrets, path);
    action = 'verified';
  } else {
    throw new Error('usage: pages-worker-secrets.mjs [--out FILE | --verify FILE]');
  }
  process.stdout.write(
    `pages-worker-secrets: ${action} ${SECRET_NAMES.length} names: ${SECRET_NAMES.join(' ')}\n`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`pages-worker-secrets: ${error.message}\n`);
    process.exit(1);
  }
}
