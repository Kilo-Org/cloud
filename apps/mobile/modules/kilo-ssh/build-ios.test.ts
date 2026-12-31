/* eslint-disable import/no-nodejs-modules -- the build script test runs bash in an isolated temp root */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

function runBuild(options?: { deviceTarget?: string; simTargets?: string[] }): {
  log: string;
  root: string;
} {
  const deviceTarget = options?.deviceTarget ?? DEFAULT_DEVICE_TARGET;
  const simTargets = options?.simTargets ?? DEFAULT_SIM_TARGETS;
  const root = mkdtempSync(join(tmpdir(), 'build-ios-'));
  directories.push(root);
  const home = join(root, 'home');
  const binDir = join(home, '.cargo', 'bin');
  const scriptsDir = join(root, 'module', 'scripts');
  const rustDir = join(root, 'module', 'rust');
  const logPath = join(root, 'commands.log');
  const bashEnvPath = join(root, 'bash-env.sh');
  for (const directory of [binDir, scriptsDir, rustDir, join(rustDir, 'uniffi-bindgen')]) {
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

  const record = (name: string): string =>
    `${name}() {\n  printf '%s %s\\n' '${name}' "$*" >> "${logPath}"\n}\n`;
  // Fake commands are shell functions so the suite does not need an executable
  // temp filesystem (some runners mount TMPDIR noexec). The build scripts run
  // under bash and invoke these commands directly, and exporting the functions
  // lets bash subshells inherit them too.
  const fakes = ['rustup', 'cargo', 'lipo', 'xcodebuild'];
  writeFileSync(
    bashEnvPath,
    `uname() { echo Darwin; }\n${fakes.map(name => record(name)).join('')}export -f uname ${fakes.join(' ')}\n`
  );

  try {
    execFileSync('bash', [join(scriptsDir, 'build-ios.sh')], {
      env: {
        ...process.env,
        HOME: home,
        PATH: `${binDir}:/usr/bin:/bin`,
        BASH_ENV: bashEnvPath,
      },
      stdio: 'pipe',
    });
  } catch {
    // The final PlistBuddy inspection requires macOS; the packaging commands run before it.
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
