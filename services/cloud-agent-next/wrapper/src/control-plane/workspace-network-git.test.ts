import { expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../utils.js';
import { fetchIsolatedWorkspace, setIsolatedWorkspaceHead } from './workspace-network-git.js';
import { handOverWorkspace, runWorkloadGit } from './workload-identity.js';

it.skipIf(process.platform !== 'linux' || process.getuid?.() !== 0)(
  'fetches protected refs and resolves the default branch without exposing the credential',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-network-git-test-'));
    const privateHome = path.join(root, 'private-home');
    const credential = path.join(privateHome, 'credential');
    const source = path.join(root, 'source');
    const checkout = path.join(root, 'checkout');
    const workload = { uid: 10001, gid: 10001, user: 'fixture', home: path.join(root, 'workload') };
    const fixturePassword = 'fixture-password';
    const authorization = 'Basic ' + Buffer.from(`fixture:${fixturePassword}`).toString('base64');
    const run = async (directory: string, args: string[]) => {
      const result = await git(args, { cwd: directory });
      if (result.exitCode !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    let authenticatedRequests = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (request.headers.get('authorization') !== authorization) {
          return new Response(null, {
            status: 401,
            headers: { 'WWW-Authenticate': 'Basic realm="fixture"' },
          });
        }
        authenticatedRequests++;
        const file = Bun.file(path.join(source, '.git', new URL(request.url).pathname));
        return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 });
      },
    });
    try {
      await fs.chmod(root, 0o755);
      await fs.mkdir(privateHome, { mode: 0o700 });
      await fs.writeFile(credential, fixturePassword);
      await fs.mkdir(source);
      await fs.mkdir(checkout);
      await run(source, ['init', '-b', 'main']);
      await run(source, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      ]);
      await run(source, ['branch', 'base']);
      await run(source, ['update-server-info']);
      const revision = await run(source, ['rev-parse', 'HEAD']);
      await run(checkout, ['init', '-b', 'local']);
      const remoteUrl = server.url.href;
      await run(checkout, ['remote', 'add', 'origin', remoteUrl]);
      await handOverWorkspace(workload, checkout);
      const options = { cwd: checkout, inheritEnv: false };
      const input = {
        remoteUrl,
        remoteConfig: [],
        remoteEnv: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: privateHome,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'credential.helper',
          GIT_CONFIG_VALUE_0:
            '!f() { printf "username=fixture\\npassword="; cat "$HOME/credential"; printf "\\n"; }; f',
          GIT_TERMINAL_PROMPT: '0',
        },
        options,
        workloadGid: workload.gid,
        runRemote: git,
        runLocal: (args: string[]) => runWorkloadGit(workload, process.env.PATH, args, options),
      };
      const denied = await runWorkloadGit(workload, process.env.PATH, ['fetch', 'origin'], options);
      expect(denied.exitCode).not.toBe(0);
      const targeted = await fetchIsolatedWorkspace(input, 'base');
      expect(targeted).toMatchObject({ exitCode: 0 });
      expect((await input.runLocal(['rev-parse', 'refs/remotes/origin/base'])).stdout.trim()).toBe(
        revision
      );
      expect((await fetchIsolatedWorkspace(input, undefined)).exitCode).toBe(0);
      expect((await setIsolatedWorkspaceHead(input)).exitCode).toBe(0);
      expect((await input.runLocal(['rev-parse', 'refs/remotes/origin/HEAD'])).stdout.trim()).toBe(
        revision
      );
      expect(authenticatedRequests).toBeGreaterThan(0);
      expect((await input.runLocal(['config', '--get', 'credential.helper'])).exitCode).not.toBe(0);
      expect((await input.runLocal(['config', '--get', 'remote.origin.url'])).stdout.trim()).toBe(
        remoteUrl
      );
    } finally {
      await server.stop(true);
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);
