import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKiloClient } from '@kilocode/sdk';
import { createKiloClient as createKiloV2Client } from '@kilocode/sdk/v2';
import { createKiloClient as createKiloEventClient } from '@kilocode/sdk/v2/client';
import {
  createKiloServerCredential,
  fetchKiloServer,
  kiloClientConfig,
  prepareKiloServerSpawnEnv,
  type KiloServer,
} from './kilo-server-auth.js';

/** Every request the fake Kilo saw: path and `Authorization` header. */
const seen: Array<{ path: string; authorization: string | null }> = [];
let fake: Bun.Server<undefined>;

beforeAll(() => {
  fake = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push({ path: url.pathname, authorization: request.headers.get('Authorization') });
      if (url.pathname === '/global/event') {
        return new Response('data: {"type":"server.connected","properties":{}}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (url.pathname === '/global/health') {
        return Response.json({ healthy: true, version: 'test' });
      }
      return Response.json([]);
    },
  });
});

afterAll(async () => {
  await fake.stop(true);
});

beforeEach(() => {
  seen.length = 0;
});

function server(): KiloServer {
  return { url: fake.url.toString(), authorization: createKiloServerCredential().authorization };
}

describe('kilo server credential', () => {
  it('gives Kilo the password and username that the header encodes', () => {
    const credential = createKiloServerCredential();
    const encoded = credential.authorization.replace(/^Basic /, '');
    expect(Buffer.from(encoded, 'base64').toString()).toBe(
      `${credential.env.KILO_SERVER_USERNAME}:${credential.env.KILO_SERVER_PASSWORD}`
    );
    expect(credential.env.KILO_SERVER_USERNAME).toBe('kilo');
    expect(credential.env.KILO_SERVER_PASSWORD?.length).toBeGreaterThanOrEqual(43);
  });

  it('creates a different password for each server', () => {
    expect(createKiloServerCredential().env.KILO_SERVER_PASSWORD).not.toBe(
      createKiloServerCredential().env.KILO_SERVER_PASSWORD
    );
  });
});

describe('kilo server spawn environment', () => {
  const baseEnv = { PATH: process.env.PATH ?? '' };

  it('unsets server credentials in non-interactive bash child processes', () => {
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv(baseEnv);
    try {
      const result = spawnSync(
        'bash',
        [
          '-c',
          'printf "%s|%s|%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${KILO_SERVER_USERNAME-unset}" "${OPENCODE_SERVER_PASSWORD-unset}" "${OPENCODE_SERVER_USERNAME-unset}"',
        ],
        {
          env: { ...prepared.env, ...credential.env },
          encoding: 'utf8',
        }
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('unset|unset|unset|unset');
    } finally {
      prepared.cleanup();
    }
  });

  it('unsets server credentials in interactive POSIX shells', () => {
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv(baseEnv);
    try {
      const result = spawnSync('sh', ['-ic', 'printf "%s" "${KILO_SERVER_PASSWORD-unset}"'], {
        env: { ...prepared.env, ...credential.env },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('unset');
    } finally {
      prepared.cleanup();
    }
  });

  it('runs a pre-existing BASH_ENV after scrubbing and restores both startup variables', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-original-'));
    try {
      const originalBashEnv = join(directory, 'original-bash-env.sh');
      const originalEnv = join(directory, 'original-env.sh');
      const marker = join(directory, 'marker.txt');
      writeFileSync(
        originalBashEnv,
        'CHAINED=yes\nprintf "%s|%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}" "${ENV-}" > "$CHAIN_MARKER"\n'
      );
      writeFileSync(originalEnv, '# original ENV\n');
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        BASH_ENV: originalBashEnv,
        ENV: originalEnv,
      });
      try {
        const result = spawnSync(
          'bash',
          ['-c', 'printf "%s|%s|%s" "$CHAINED" "${BASH_ENV-}" "${ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`yes|${originalBashEnv}|${originalEnv}`);
        expect(readFileSync(marker, 'utf8')).toBe(`unset|${originalBashEnv}|${originalEnv}`);
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs a pre-existing ENV after scrubbing and restores both startup variables', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-original-env-'));
    try {
      const originalBashEnv = join(directory, 'original-bash-env.sh');
      const originalEnv = join(directory, 'original-env.sh');
      const marker = join(directory, 'marker.txt');
      writeFileSync(originalBashEnv, '# original BASH_ENV\n');
      writeFileSync(
        originalEnv,
        'ENV_CHAINED=yes\nprintf "%s|%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}" "${ENV-}" > "$CHAIN_MARKER"\n'
      );
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        BASH_ENV: originalBashEnv,
        ENV: originalEnv,
      });
      try {
        const result = spawnSync(
          'sh',
          ['-ic', 'printf "%s|%s|%s" "$ENV_CHAINED" "${BASH_ENV-}" "${ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`yes|${originalBashEnv}|${originalEnv}`);
        expect(readFileSync(marker, 'utf8')).toBe(`unset|${originalBashEnv}|${originalEnv}`);
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('unsets absent startup variables instead of leaving scrub script paths behind', () => {
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv(baseEnv);
    try {
      const result = spawnSync(
        'bash',
        ['-c', 'printf "%s|%s" "${BASH_ENV-unset}" "${ENV-unset}"'],
        {
          env: { ...prepared.env, ...credential.env },
          encoding: 'utf8',
        }
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('unset|unset');
    } finally {
      prepared.cleanup();
    }
  });

  it('preserves startup variables that point at unreadable files', () => {
    const originalBashEnv = '/workspace/not-created-yet/bash-env.sh';
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv({
      ...baseEnv,
      BASH_ENV: originalBashEnv,
      ENV: '$HOME/.shrc',
    });
    try {
      const result = spawnSync('bash', ['-c', 'printf "%s|%s" "${BASH_ENV-}" "${ENV-}"'], {
        env: { ...prepared.env, ...credential.env },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`${originalBashEnv}|$HOME/.shrc`);
    } finally {
      prepared.cleanup();
    }
  });

  it('expands a parameterized BASH_ENV path before running it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-expanded-bash-env-'));
    try {
      const marker = join(directory, 'marker.txt');
      writeFileSync(
        join(directory, 'original-bash-env.sh'),
        'printf "%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}" > "$CHAIN_MARKER"\n'
      );
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        HOME: directory,
        BASH_ENV: '$HOME/original-bash-env.sh',
      });
      try {
        const result = spawnSync(
          'bash',
          ['-c', 'printf "%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('unset|$HOME/original-bash-env.sh');
        expect(readFileSync(marker, 'utf8')).toBe('unset|$HOME/original-bash-env.sh');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('expands a parameterized ENV path before running it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-expanded-env-'));
    try {
      const marker = join(directory, 'marker.txt');
      writeFileSync(
        join(directory, '.shrc'),
        'printf "%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${ENV-}" > "$CHAIN_MARKER"\n'
      );
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        HOME: directory,
        ENV: '$HOME/.shrc',
      });
      try {
        const result = spawnSync(
          'sh',
          ['-ic', 'printf "%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('unset|$HOME/.shrc');
        expect(readFileSync(marker, 'utf8')).toBe('unset|$HOME/.shrc');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('resolves a relative startup file against the working directory instead of PATH', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-relative-startup-'));
    try {
      const work = join(directory, 'work');
      const pathBin = join(directory, 'bin');
      mkdirSync(work);
      mkdirSync(pathBin);
      writeFileSync(join(work, 'env.sh'), 'SOURCE=local\n');
      writeFileSync(join(pathBin, 'env.sh'), 'SOURCE=path\n');
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        PATH: `${pathBin}:${baseEnv.PATH}`,
        BASH_ENV: 'env.sh',
      });
      try {
        const result = spawnSync('bash', ['-c', 'printf "%s" "${SOURCE-unset}"'], {
          cwd: work,
          env: prepared.env,
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('local');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not try to source a directory configured as a startup file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-directory-startup-'));
    try {
      const startupDirectory = join(directory, 'startup.d');
      mkdirSync(startupDirectory);
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        BASH_ENV: startupDirectory,
      });
      try {
        const result = spawnSync('bash', ['-c', 'printf "%s" ok'], {
          env: prepared.env,
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('ok');
        expect(result.stderr).toBe('');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('expands parameterized startup files with default operators', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-default-startup-'));
    try {
      mkdirSync(join(directory, '.config'));
      writeFileSync(join(directory, '.config', 'shrc'), 'SOURCE=default\n');
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        HOME: directory,
        BASH_ENV: '${XDG_CONFIG_HOME:-$HOME/.config}/shrc',
      });
      try {
        const result = spawnSync('bash', ['-c', 'printf "%s" "${SOURCE-unset}"'], {
          env: prepared.env,
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('default');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not leak wrapper startup paths when a chained BASH_ENV returns early', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-early-return-'));
    try {
      const originalBashEnv = join(directory, 'original-bash-env.sh');
      const originalEnv = join(directory, 'original-env.sh');
      const marker = join(directory, 'marker.txt');
      writeFileSync(
        originalBashEnv,
        'printf "%s|%s" "${BASH_ENV-}" "${ENV-}" > "$CHAIN_MARKER"\nreturn 0\n'
      );
      writeFileSync(originalEnv, '# original ENV\n');
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        BASH_ENV: originalBashEnv,
        ENV: originalEnv,
      });
      try {
        const result = spawnSync(
          'bash',
          ['-c', 'printf "%s|%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}" "${ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`unset|${originalBashEnv}|${originalEnv}`);
        expect(readFileSync(marker, 'utf8')).toBe(`${originalBashEnv}|${originalEnv}`);
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('removes its scrub scripts on cleanup', () => {
    const prepared = prepareKiloServerSpawnEnv({});
    const bashEnvPath = prepared.env.BASH_ENV;
    const envPath = prepared.env.ENV;
    if (bashEnvPath === undefined || envPath === undefined) {
      throw new Error('expected scrub script paths');
    }
    expect(existsSync(bashEnvPath)).toBe(true);
    expect(existsSync(envPath)).toBe(true);

    prepared.cleanup();
    prepared.cleanup();

    expect(existsSync(bashEnvPath)).toBe(false);
    expect(existsSync(envPath)).toBe(false);
  });
});

describe('kilo server connections', () => {
  it('sends the credential from every SDK client built with kiloClientConfig', async () => {
    const target = server();
    await createKiloClient(kiloClientConfig(target, '/workspace')).session.list();
    await createKiloV2Client(kiloClientConfig(target)).global.health();
    const events = createKiloEventClient(kiloClientConfig(target, '/workspace'));
    await events.global.health();
    const feed = await events.global.event({ sseMaxRetryAttempts: 1 });
    for await (const event of feed.stream) {
      expect(event).toMatchObject({ type: 'server.connected' });
      break;
    }

    expect(seen.map(request => request.path)).toEqual([
      '/session',
      '/global/health',
      '/global/health',
      '/global/event',
    ]);
    for (const request of seen) expect(request.authorization).toBe(target.authorization ?? null);
  });

  it('adds the credential to a raw request and keeps the caller headers', async () => {
    const target = server();
    const url = new URL('/pty', target.url);
    url.searchParams.set('directory', '/workspace');
    const response = await fetchKiloServer(target, url, {
      headers: { 'x-test': '1', Authorization: 'Basic wrong' },
    });

    expect(response.ok).toBe(true);
    expect(seen).toEqual([{ path: '/pty', authorization: target.authorization ?? null }]);
  });

  it('sends no credential for a server started without a password', async () => {
    await fetchKiloServer({ url: fake.url.toString() }, '/pty');
    await createKiloV2Client(kiloClientConfig({ url: fake.url.toString() })).global.health();

    expect(seen).toEqual([
      { path: '/pty', authorization: null },
      { path: '/global/health', authorization: null },
    ]);
  });

  it('sends the credential on a relative path', async () => {
    const target = server();
    const response = await fetchKiloServer(target, '/pty');

    expect(response.ok).toBe(true);
    expect(seen).toEqual([{ path: '/pty', authorization: target.authorization ?? null }]);
  });

  it('sends the credential on an absolute URL of the same origin', async () => {
    const target = server();
    const response = await fetchKiloServer(target, new URL('/pty', target.url));

    expect(response.ok).toBe(true);
    expect(seen).toEqual([{ path: '/pty', authorization: target.authorization ?? null }]);
  });

  it('refuses an absolute URL of another origin and sends nothing', async () => {
    const target = server();
    const decoyRequests: string[] = [];
    const decoy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        decoyRequests.push(request.url);
        return Response.json([]);
      },
    });
    try {
      const refusal = await fetchKiloServer(target, new URL('/pty', decoy.url)).catch(
        (error: unknown) => error
      );
      const message = refusal instanceof Error ? refusal.message : '';
      expect(refusal).toBeInstanceOf(Error);
      expect(message).toContain(new URL(target.url).origin);
      expect(decoyRequests).toEqual([]);
      expect(seen).toEqual([]);
    } finally {
      await decoy.stop(true);
    }
  });
});
