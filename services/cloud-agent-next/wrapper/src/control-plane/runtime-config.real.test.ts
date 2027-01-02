import { afterAll, expect, it } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fstatSync, readFileSync, readlinkSync, writeSync, mkdtempSync, rmSync } from 'node:fs';
import {
  MAX_KILO_CONFIG_BYTES,
  MAX_KILO_CONFIG_FILE_BYTES,
} from '../../../src/shared/runtime-environment.js';
import { buildWorktreeKiloEnvironment } from '../control/worktree-runtime.js';
import { releaseGate, spawnGated } from '../control/gated-spawn.js';
import { createOwnedProcessScope } from '../control/owned-processes.js';
import { InvalidKiloConfigurationError, withKiloConfig } from '../kilo-server-auth.js';
import { kilo2RuntimeEnvironment, runtimeHarness } from './runtime-harness.js';

const runtimeRoot = mkdtempSync(join(tmpdir(), 'config-root-'));
afterAll(() => rmSync(runtimeRoot, { recursive: true, force: true }));

function document(bytes: number) {
  const prefix = 'é';
  return { name: prefix + 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify({ name: prefix }))) };
}

for (const harness of ['kilo', 'kilo2']) {
  it(`keeps the legacy cap for ${harness} until its native loader is available`, () => {
    const backend = runtimeHarness({ KILO_RUNTIME_HARNESS: harness });
    expect(backend.supportsConfigContentFile).toBe(false);
    withKiloConfig(document(MAX_KILO_CONFIG_BYTES), backend.supportsConfigContentFile, env => {
      expect(Buffer.byteLength(env.KILO_CONFIG_CONTENT)).toBe(MAX_KILO_CONFIG_BYTES);
      expect(env.OPENCODE_CONFIG_CONTENT).toBe(env.KILO_CONFIG_CONTENT);
    });
    expect(() => withKiloConfig(document(MAX_KILO_CONFIG_BYTES + 1), false, () => {})).toThrow(
      InvalidKiloConfigurationError
    );
  });
}

it('bounds UTF-8 bytes after v2 additions and leaves no named file or writable descriptor', () => {
  const config = document(MAX_KILO_CONFIG_FILE_BYTES);
  withKiloConfig(
    config,
    true,
    (overlay, fd) => {
      expect(overlay).toEqual({ KILO_CONFIG_CONTENT_FILE: '/proc/self/fd/3' });
      if (fd === undefined) throw new Error('missing descriptor');
      const stat = fstatSync(fd);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(stat.uid).toBe(process.getuid!());
      expect(stat.nlink).toBe(0);
      expect(stat.size).toBe(MAX_KILO_CONFIG_FILE_BYTES);
      expect(() => writeSync(fd, 'invalid')).toThrow();
      expect(JSON.parse(readFileSync(fd, 'utf8'))).toEqual(config);
    },
    runtimeRoot
  );
  for (const invalid of [
    document(MAX_KILO_CONFIG_FILE_BYTES + 1),
    kilo2RuntimeEnvironment({ env: {}, config }).config,
  ]) {
    expect(() => withKiloConfig(invalid, true, () => {})).toThrow(InvalidKiloConfigurationError);
  }
});

it('closes the parent descriptor even if launch fails', () => {
  let descriptor = -1;
  expect(() =>
    withKiloConfig(
      { name: 'one' },
      true,
      (_, fd) => {
        descriptor = fd!;
        throw new Error('launch failed');
      },
      runtimeRoot
    )
  ).toThrow('launch failed');
  expect(descriptor).toBeGreaterThan(2);
  expect(() => fstatSync(descriptor)).toThrow();
});

for (const gated of [false, true]) {
  it(`delivers independent 160 KiB overlays through ${gated ? 'gated' : 'owned'} spawn`, async () => {
    const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });
    try {
      await Promise.all(
        ['one', 'two'].map(async id => {
          const config = { ...document(160 * 1024), id };
          const child = withKiloConfig(
            config,
            true,
            (env, configFd) => {
              if (configFd === undefined) throw new Error('missing descriptor');
              expect(readlinkSync(`/proc/self/fd/${configFd}`)).toEndWith(' (deleted)');
              const args = [
                '-e',
                `const fs=require('node:fs');const fd=Number(process.env.KILO_CONFIG_CONTENT_FILE.split('/').pop());const data=JSON.parse(fs.readFileSync(fd,'utf8'));fs.closeSync(fd);delete process.env.KILO_CONFIG_CONTENT_FILE;
 const result=require('node:child_process').spawnSync('/bin/sh',['-c','test ! -e /proc/self/fd/3 && test -z "\${KILO_CONFIG_CONTENT+x}\${OPENCODE_CONFIG_CONTENT+x}\${KILO_CONFIG_CONTENT_FILE+x}"']);console.log(JSON.stringify([data.id,Buffer.byteLength(JSON.stringify(data)),result.status]))`,
              ];
              const options = { env, configFd };
              return gated
                ? spawnGated(process.execPath, args, options)
                : scope.spawn(process.execPath, args, options);
            },
            runtimeRoot
          );
          const exit = once(child, 'close');
          if (gated) releaseGate(child.stdin);
          let output = '';
          child.stdout.on('data', data => {
            output += data;
          });
          expect((await exit)[0]).toBe(0);
          expect(JSON.parse(output)).toEqual([id, Buffer.byteLength(JSON.stringify(config)), 0]);
        })
      );
    } finally {
      scope.dispose();
    }
  });
}

for (const size of [32, 160 * 1024])
  it(`keeps ${size} bytes of MCP config out of ordinary children`, () => {
    const input = buildWorktreeKiloEnvironment(
      '/workspace',
      '/home/test',
      {
        scopeId: 'test',
        token: 'synthetic',
        targets: {
          backendBaseUrl: 'https://example.test',
          providerBaseUrl: 'https://example.test',
          sessionIngestBaseUrl: 'https://example.test',
        },
      },
      { KILO_CONFIG_CONTENT: 'profile' },
      { OPENCODE_CONFIG_CONTENT: 'inherited' },
      {
        docs: {
          type: 'remote',
          url: 'https://example.test',
          headers: { Authorization: 'x'.repeat(size) },
        },
      }
    );
    const child = Bun.spawnSync(
      [
        '/bin/sh',
        '-c',
        'test -z "${KILO_CONFIG_CONTENT+x}${OPENCODE_CONFIG_CONTENT+x}${KILO_CONFIG_CONTENT_FILE+x}"',
      ],
      { env: input.env }
    );
    expect(child.exitCode).toBe(0);
    expect(JSON.stringify(input.config)).toContain('x'.repeat(size));
  });
