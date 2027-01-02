/* eslint-disable import/no-nodejs-modules -- the build script test runs bash in an isolated temp root */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, expect, it } from 'vitest';

const moduleDir = fileURLToPath(new URL('.', import.meta.url));
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const DEFAULT_DEVICE_TARGET = 'aarch64-apple-ios';
const DEFAULT_SIM_TARGETS = ['aarch64-apple-ios-sim', 'x86_64-apple-ios'];

function readOutput(failure: unknown, field: 'stdout' | 'stderr'): string {
  if (typeof failure !== 'object' || failure === null || !(field in failure)) {
    return '';
  }
  const value = (failure as Record<string, unknown>)[field];
  if (typeof value === 'string') {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('utf8');
  }
  return '';
}

function runBuild(options?: { deviceTarget?: string; simTargets?: string[] }): {
  log: string;
  root: string;
} {
  const deviceTarget = options?.deviceTarget ?? DEFAULT_DEVICE_TARGET;
  const simTargets = options?.simTargets ?? DEFAULT_SIM_TARGETS;
  // Keep the temp root on the workspace filesystem so nothing depends on
  // executable permissions under TMPDIR.
  mkdirSync(join(moduleDir, '.tmp'), { recursive: true });
  const root = mkdtempSync(join(moduleDir, '.tmp', 'build-ios-'));
  directories.push(root);
  const home = join(root, 'home');
  const scriptsDir = join(root, 'module', 'scripts');
  const rustDir = join(root, 'module', 'rust');
  const logPath = join(root, 'commands.log');
  const bashEnvPath = join(root, 'bash-env.sh');
  for (const directory of [scriptsDir, rustDir, join(rustDir, 'uniffi-bindgen')]) {
    mkdirSync(directory, { recursive: true });
  }
  const script = readFileSync(join(moduleDir, 'scripts', 'build-ios.sh'), 'utf8')
    .replace(/^DEVICE_TARGET=".*"$/m, `DEVICE_TARGET="${deviceTarget}"`)
    .replace(/^SIM_TARGETS=\(.*\)$/m, `SIM_TARGETS=(${simTargets.map(t => `"${t}"`).join(' ')})`);
  writeFileSync(join(scriptsDir, 'build-ios.sh'), script);
  copyFileSync(join(moduleDir, 'scripts', 'ensure-rust.sh'), join(scriptsDir, 'ensure-rust.sh'));
  copyFileSync(join(moduleDir, 'rust-toolchain.toml'), join(root, 'module', 'rust-toolchain.toml'));
  writeFileSync(join(rustDir, 'Cargo.toml'), '');
  writeFileSync(join(rustDir, 'uniffi-bindgen', 'Cargo.toml'), '');
  writeFileSync(join(rustDir, 'uniffi-bindgen.toml'), '');

  // Define the toolchain doubles as shell functions sourced through BASH_ENV
  // instead of executable files in the temp directory: tmpdir can be mounted
  // noexec, while bash still reads a script file from it.
  writeFileSync(
    bashEnvPath,
    [
      'uname() { echo Darwin; }',
      'log_write() { printf \'%s %s\\n\' "$1" "$2" >> "$KILO_SSH_BUILD_LOG"; }',
      'rustup() { log_write rustup "$*"; }',
      'cargo() { log_write cargo "$*"; }',
      'lipo() { log_write lipo "$*"; }',
      'xcodebuild() { log_write xcodebuild "$*"; }',
      '',
    ].join('\n')
  );

  let failure: unknown = null;
  try {
    execFileSync('bash', [join(scriptsDir, 'build-ios.sh')], {
      env: {
        ...process.env,
        HOME: home,
        PATH: '/usr/bin:/bin',
        BASH_ENV: bashEnvPath,
        KILO_SSH_BUILD_LOG: logPath,
      },
      stdio: 'pipe',
    });
  } catch (error) {
    failure = error;
  }
  if (failure !== null) {
    const stdout = readOutput(failure, 'stdout');
    // Only tolerate the final PlistBuddy inspection failing: the script must
    // have reached the `==> Slices` marker but not continued to the
    // `==> Artifacts` step, whose output follows PlistBuddy. Match on progress
    // rather than stderr text because Linux reports a missing binary while
    // macOS reports PlistBuddy's own missing-Info.plist error.
    const isExpectedFailure = stdout.includes('==> Slices') && !stdout.includes('==> Artifacts');
    if (!isExpectedFailure) {
      throw new Error('build-ios.sh failed unexpectedly', { cause: failure });
    }
  }
  return { log: readFileSync(logPath, 'utf8'), root };
}

it('packages simulator and device libraries from the configured target triples', () => {
  const { log, root } = runBuild();
  const rustDir = join(root, 'module', 'rust');
  const lipo = log.split('\n').find(line => line.startsWith('lipo '));
  expect(lipo).toBeDefined();
  for (const target of DEFAULT_SIM_TARGETS) {
    expect(lipo).toContain(join(rustDir, 'target', target, 'release', 'libssh_core.a'));
  }
  const xcodebuild = log.split('\n').find(line => line.startsWith('xcodebuild '));
  expect(xcodebuild).toBeDefined();
  expect(xcodebuild).toContain(
    join(rustDir, 'target', DEFAULT_DEVICE_TARGET, 'release', 'libssh_core.a')
  );
});

it('derives artifact paths from modified target variables', () => {
  const { log, root } = runBuild({
    deviceTarget: 'test-device-target',
    simTargets: ['test-sim-one', 'test-sim-two'],
  });
  const rustDir = join(root, 'module', 'rust');
  const lipo = log.split('\n').find(line => line.startsWith('lipo '));
  expect(lipo).toBeDefined();
  expect(lipo).toContain(join(rustDir, 'target', 'test-sim-one', 'release', 'libssh_core.a'));
  expect(lipo).toContain(join(rustDir, 'target', 'test-sim-two', 'release', 'libssh_core.a'));
  expect(lipo).not.toContain(DEFAULT_SIM_TARGETS[0]);
  expect(lipo).not.toContain(DEFAULT_SIM_TARGETS[1]);
  const xcodebuild = log.split('\n').find(line => line.startsWith('xcodebuild '));
  expect(xcodebuild).toBeDefined();
  expect(xcodebuild).toContain(
    join(rustDir, 'target', 'test-device-target', 'release', 'libssh_core.a')
  );
  expect(xcodebuild).not.toContain(DEFAULT_DEVICE_TARGET);
});
