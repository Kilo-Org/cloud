import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRelaunchCommand, waitForEnvValueChange } from './runner.ts';

void test('stops waiting when the capture process exits', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'capture-wait-'));
  const envPath = path.join(directory, '.env');
  writeFileSync(envPath, 'STRIPE_WEBHOOK_SECRET=old-secret\n');

  let livenessChecks = 0;
  const startedAt = Date.now();
  try {
    const changed = await waitForEnvValueChange(
      envPath,
      'STRIPE_WEBHOOK_SECRET',
      'old-secret',
      2_000,
      undefined,
      () => {
        livenessChecks++;
        return false;
      }
    );

    assert.equal(changed, false);
    assert.equal(livenessChecks, 1);
    assert.ok(
      Date.now() - startedAt < 1_500,
      'exited capture process should not use the full timeout'
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test('accepts a captured value before checking process liveness', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'capture-wait-'));
  const envPath = path.join(directory, '.env');
  writeFileSync(envPath, 'STRIPE_WEBHOOK_SECRET=new-secret\n');

  try {
    const changed = await waitForEnvValueChange(
      envPath,
      'STRIPE_WEBHOOK_SECRET',
      'old-secret',
      2_000,
      undefined,
      () => false
    );

    assert.equal(changed, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test('buildRelaunchCommand applies env to compound launch commands', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'relaunch-env-'));
  const marker = path.join(directory, 'marker');
  const envValue = "bundle 'quoted' $value; space";
  try {
    const cmd = `cd ${JSON.stringify(directory)} && printf '%s' "$RUNTIME_LOCAL_BUNDLE" > ${JSON.stringify(marker)}`;
    const relaunch = buildRelaunchCommand(cmd, { RUNTIME_LOCAL_BUNDLE: envValue });
    execFileSync('/bin/sh', ['-c', relaunch], { cwd: os.tmpdir() });
    assert.equal(readFileSync(marker, 'utf8'), envValue);
    assert.equal(buildRelaunchCommand('pnpm run dev'), 'pnpm run dev');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
