/* eslint-disable import/no-nodejs-modules -- the build script test runs bash in an isolated temp root */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

type RunResult = {
  log: string;
  root: string;
  stalePath: string;
  legacyStalePath: string;
};

function runBuild({ cargoNdkInstalled }: { cargoNdkInstalled: boolean }): RunResult {
  // Keep the temp root on the workspace filesystem: the fake toolchain
  // binaries written under it must stay executable even when TMPDIR is noexec.
  mkdirSync(join(moduleDir, '.tmp'), { recursive: true });
  const root = mkdtempSync(join(moduleDir, '.tmp', 'build-android-'));
  directories.push(root);
  const home = join(root, 'home');
  const scriptsDir = join(root, 'module', 'scripts');
  const rustDir = join(root, 'module', 'rust');
  const ndkDir = join(root, 'ndk');
  const jniDir = join(root, 'module', 'android', 'src', 'main', 'jniLibs');
  const kotlinOutDir = join(root, 'module', 'android', 'src', 'generated', 'java');
  const stalePath = join(kotlinOutDir, 'Stale.kt');
  const legacyKotlinOutDir = join(
    root,
    'module',
    'android',
    'src',
    'main',
    'java',
    'ai',
    'kilo',
    'reactnativessh',
    'uniffi'
  );
  const legacyStalePath = join(legacyKotlinOutDir, 'Legacy.kt');
  const logPath = join(root, 'commands.log');
  const bashEnvPath = join(root, 'bash-env.sh');
  for (const directory of [
    scriptsDir,
    rustDir,
    join(rustDir, 'uniffi-bindgen'),
    ndkDir,
    jniDir,
    kotlinOutDir,
    legacyKotlinOutDir,
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(stalePath, 'stale generated binding');
  writeFileSync(legacyStalePath, 'stale legacy generated binding');
  copyFileSync(
    join(moduleDir, 'scripts', 'build-android.sh'),
    join(scriptsDir, 'build-android.sh')
  );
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
      'log_write() { printf \'%s %s\\n\' "$1" "$2" >> "$KILO_SSH_BUILD_LOG"; }',
      'rustup() { log_write rustup "$*"; }',
      'cargo() {',
      '  log_write cargo "$*"',
      '  mkdir -p "$KILO_SSH_JNI_DIR" "$KILO_SSH_KOTLIN_OUT_DIR"',
      '}',
      cargoNdkInstalled ? 'cargo-ndk() { :; }' : '',
      '',
    ].join('\n')
  );

  execFileSync('bash', [join(scriptsDir, 'build-android.sh'), 'arm64-v8a'], {
    env: {
      ...process.env,
      HOME: home,
      ANDROID_NDK_HOME: ndkDir,
      PATH: '/usr/bin:/bin',
      BASH_ENV: bashEnvPath,
      KILO_SSH_BUILD_LOG: logPath,
      KILO_SSH_JNI_DIR: jniDir,
      KILO_SSH_KOTLIN_OUT_DIR: kotlinOutDir,
    },
    stdio: 'pipe',
  });
  return { log: readFileSync(logPath, 'utf8'), root, stalePath, legacyStalePath };
}

it('writes Kotlin bindings to the dedicated generated directory and clears stale output', () => {
  const { log, root, stalePath, legacyStalePath } = runBuild({ cargoNdkInstalled: true });
  const outDir = join(root, 'module', 'android', 'src', 'generated', 'java');
  expect(log).toContain(`--out-dir ${outDir}`);
  expect(log).not.toContain(join(root, 'module', 'android', 'src', 'main', 'java'));
  expect(existsSync(stalePath)).toBe(false);
  expect(existsSync(legacyStalePath)).toBe(false);
});

it('pins cargo-ndk to an exact version when installing it', () => {
  const { log } = runBuild({ cargoNdkInstalled: false });
  const install = log.split('\n').find(line => line.startsWith('cargo install '));
  expect(install).toBeDefined();
  expect(install).toContain('cargo-ndk');
  expect(install).toContain('--locked');
  expect(install).toMatch(/--version =?\d+\.\d+\.\d+/);
  expect(install).toMatch(/--version =\d+\.\d+\.\d+(?:\s|$)/);
});

it('skips installing cargo-ndk when it is already on PATH', () => {
  const { log } = runBuild({ cargoNdkInstalled: true });
  expect(log).not.toContain('cargo install');
});
