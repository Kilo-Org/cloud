import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  BASE_REQUIRED_BINARIES,
  GH_STACK_INSTALL_PATH,
  RUNTIME_PROCESS_PATH,
} from './runtime-distribution.js';
import * as runtimeToolchain from './runtime-toolchain.js';
import { baseBinaryCheckScript } from './runtime-toolchain.js';

describe('runtime toolchain module', () => {
  it('exports only the active base binary check helper', () => {
    expect(Object.keys(runtimeToolchain)).toEqual(['baseBinaryCheckScript']);
  });
});

describe('base binary check', () => {
  it('requires the base tools and no release-owned command', () => {
    for (const tool of ['bun', 'rg', 'gh', 'glab', 'pnpm']) {
      expect(BASE_REQUIRED_BINARIES).toContain(tool);
    }
    expect(BASE_REQUIRED_BINARIES).not.toContain('kilo');
  });

  it('resolves each required command on the process PATH without changing the caller PATH', () => {
    const script = baseBinaryCheckScript();
    expect(script.startsWith('(\n')).toBe(true);
    expect(script.endsWith('\n)')).toBe(true);
    expect(script).toContain(`PATH='${RUNTIME_PROCESS_PATH}'`);
    expect(script).toContain(`for binary in ${BASE_REQUIRED_BINARIES.join(' ')}; do`);
    expect(script).toContain('command -v "$binary" >/dev/null');
    expect(script).toContain(`test -x '${GH_STACK_INSTALL_PATH}'`);
  });

  it('is valid POSIX sh, because the runtime-free image runs it with /bin/sh', () => {
    const script = baseBinaryCheckScript();
    for (const bashOnly of ['[[', 'pipefail', 'function ', 'local ']) {
      expect(script).not.toContain(bashOnly);
    }
    const parsed = spawnSync('sh', ['-n', '-c', script], { encoding: 'utf8' });
    expect(parsed.status).toBe(0);
  });

  // The script owns its PATH, so the test points that PATH and the gh-stack path at stubs.
  function runWithStubs(missing?: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'base-binary-check-'));
    try {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin);
      for (const binary of [...BASE_REQUIRED_BINARIES, 'gh-stack']) {
        if (binary === missing) continue;
        fs.writeFileSync(path.join(bin, binary), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
      const original = baseBinaryCheckScript();
      const script = original
        .replace(`PATH='${RUNTIME_PROCESS_PATH}'`, `PATH='${bin}'`)
        .replace(`test -x '${GH_STACK_INSTALL_PATH}'`, `test -x '${path.join(bin, 'gh-stack')}'`);
      expect(script).not.toContain(RUNTIME_PROCESS_PATH);
      expect(script).not.toContain(GH_STACK_INSTALL_PATH);
      return spawnSync('sh', ['-c', script], { encoding: 'utf8' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('exits 0 when every required command and the gh-stack extension are present', () => {
    const result = runWithStubs();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it.each(BASE_REQUIRED_BINARIES)('exits 1 when %s is missing', binary => {
    const result = runWithStubs(binary);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`base binary missing: ${binary}`);
  });

  it('exits 1 when the gh-stack extension is missing', () => {
    const result = runWithStubs('gh-stack');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('gh-stack extension missing');
  });
});
