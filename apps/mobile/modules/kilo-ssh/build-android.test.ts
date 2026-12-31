/* eslint-disable import/no-nodejs-modules -- the build script test runs bash in an isolated temp root */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

type RunResult = {
  log: string;
  root: string;
  stalePath: string;
  legacyStalePath: string;
};

function runBuild({
  cargoNdkInstalled,
  abis = ['arm64-v8a'],
}: {
  cargoNdkInstalled: boolean;
  abis?: string[];
}): RunResult {
  const root = mkdtempSync(join(tmpdir(), 'build-android-'));
  directories.push(root);
  const home = join(root, 'home');
  const binDir = join(home, '.cargo', 'bin');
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
  for (const directory of [
    binDir,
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

  const record = (name: string): string =>
    `#!/usr/bin/env bash\nprintf '%s %s\\n' '${name}' "$*" >> "${logPath}"\nexit 0\n`;
  writeFileSync(join(binDir, 'rustup'), record('rustup'));
  writeFileSync(
    join(binDir, 'cargo'),
    `#!/usr/bin/env bash\nprintf '%s %s\\n' 'cargo' "$*" >> "${logPath}"\nmkdir -p "${jniDir}" "${kotlinOutDir}"\nexit 0\n`
  );
  chmodSync(join(binDir, 'rustup'), 0o755);
  chmodSync(join(binDir, 'cargo'), 0o755);
  if (cargoNdkInstalled) {
    writeFileSync(join(binDir, 'cargo-ndk'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(binDir, 'cargo-ndk'), 0o755);
  }

  execFileSync('bash', [join(scriptsDir, 'build-android.sh'), ...abis], {
    env: {
      ...process.env,
      HOME: home,
      ANDROID_NDK_HOME: ndkDir,
      PATH: `${binDir}:/usr/bin:/bin`,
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

it('builds all four default ABIs when invoked with no ABI arguments', () => {
  const { log } = runBuild({ cargoNdkInstalled: true, abis: [] });
  expect(log).toContain(
    'rustup target add armv7-linux-androideabi aarch64-linux-android i686-linux-android x86_64-linux-android'
  );
  const cargoNdk = log.split('\n').find(line => line.startsWith('cargo ndk '));
  expect(cargoNdk).toBeDefined();
  for (const abi of ['armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64']) {
    expect(cargoNdk).toContain(`--target ${abi}`);
  }
});

it('builds only the explicitly requested ABIs', () => {
  const { log } = runBuild({ cargoNdkInstalled: true, abis: ['x86'] });
  expect(log).toContain('rustup target add i686-linux-android');
  const cargoNdk = log.split('\n').find(line => line.startsWith('cargo ndk '));
  expect(cargoNdk).toBeDefined();
  expect(cargoNdk).toContain('--target x86');
  for (const abi of ['armeabi-v7a', 'arm64-v8a', 'x86_64']) {
    expect(cargoNdk).not.toContain(`--target ${abi}`);
  }
});

it('delegates the default ABI list to build-android.sh instead of duplicating it in Gradle', () => {
  const gradle = readFileSync(join(moduleDir, 'android', 'build.gradle'), 'utf8');
  for (const abi of ['armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64']) {
    expect(gradle).not.toContain(abi);
  }
  expect(gradle).toContain("commandLine(['bash', 'scripts/build-android.sh'] + rustAbis)");
});
