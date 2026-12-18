import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnedProcessScope } from '../control/owned-processes';
import { stopOwnedProcesses } from './cleanup';

function processAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).trim()[0];
    return state !== 'Z' && state !== 'X' && state !== 'x';
  } catch {
    return false;
  }
}

async function expectProcessGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 40 && processAlive(pid); attempt += 1) {
    await Bun.sleep(50);
  }
  expect(processAlive(pid)).toBe(false);
}

function daemonScript(): string {
  return [
    'const {spawn}=require("node:child_process");',
    'const c=spawn("sleep",["60"],{detached:true,stdio:"ignore"});',
    'console.log(c.pid);',
    'c.unref();',
  ].join(' ');
}

async function spawnDaemon(scope: ReturnType<typeof createOwnedProcessScope>): Promise<number> {
  const child = scope.spawn('node', ['-e', daemonScript()], {});
  const closed = new Promise<void>((resolve, reject) => {
    child.once('close', () => resolve());
    child.once('error', reject);
  });
  const pid = await new Promise<number>(resolve => {
    child.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));
  });
  await closed;
  return pid;
}

describe('stopOwnedProcesses', () => {
  it('stops and disposes an owned process scope', async () => {
    const scope = {
      stopSpawned: vi.fn(async () => true),
      dispose: vi.fn(),
      releaseAbandoned: vi.fn(),
    };
    await stopOwnedProcesses(scope, 123);
    expect(scope.stopSpawned).toHaveBeenCalledWith(123);
    expect(scope.dispose).toHaveBeenCalledOnce();
    expect(scope.releaseAbandoned).not.toHaveBeenCalled();
  });

  it('fails the capture when setup processes cannot be stopped', async () => {
    const scope = {
      stopSpawned: vi.fn(async () => false),
      dispose: vi.fn(),
      releaseAbandoned: vi.fn(),
    };
    let failure: unknown;
    try {
      await stopOwnedProcesses(scope, 123);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Setup processes could not be stopped');
    expect(scope.dispose).not.toHaveBeenCalled();
    expect(scope.releaseAbandoned).toHaveBeenCalledOnce();
  });

  it('kills a detached setup process group without cgroup delegation', async () => {
    const scope = createOwnedProcessScope();
    expect(await scope.captureSpawnBaseline()).toBe(true);
    const child = scope.spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], {});
    const grandchild = await new Promise<number>(resolve => {
      child.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));
    });

    await stopOwnedProcesses(scope, Date.now() + 5_000);

    await expectProcessGone(grandchild);
  });

  it('kills a setup descendant that daemonizes into a new group after its parent exits', async () => {
    const scope = createOwnedProcessScope();
    expect(await scope.captureSpawnBaseline()).toBe(true);
    const daemon = await spawnDaemon(scope);

    await stopOwnedProcesses(scope, Date.now() + 5_000);

    await expectProcessGone(daemon);
  });

  it('preserves unrelated processes captured in the baseline while stopping setup descendants', async () => {
    const unrelated = Bun.spawn(['sleep', '60'], { stdio: ['ignore', 'ignore', 'ignore'] });
    try {
      const scope = createOwnedProcessScope();
      expect(await scope.captureSpawnBaseline()).toBe(true);
      const daemon = await spawnDaemon(scope);

      await stopOwnedProcesses(scope, Date.now() + 5_000);

      expect(processAlive(unrelated.pid)).toBe(true);
      await expectProcessGone(daemon);
    } finally {
      unrelated.kill('SIGKILL');
      await unrelated.exited;
    }
  });

  it('refuses to stop without an explicit pre-spawn baseline', async () => {
    const scope = createOwnedProcessScope();
    const child = scope.spawn('sleep', ['60'], {});
    try {
      expect(await scope.stopSpawned(Date.now() + 2_000)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'stops a double-forked setup daemon beneath a pre-existing child subreaper',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'kilo-subreaper-'));
      let daemonPid: number | undefined;
      try {
        const ownedProcesses = new URL('../control/owned-processes.ts', import.meta.url).href;
        const cleanup = new URL('./cleanup.ts', import.meta.url).href;
        const builderPath = join(directory, 'builder.ts');
        writeFileSync(
          builderPath,
          [
            `import { createOwnedProcessScope } from ${JSON.stringify(ownedProcesses)};`,
            `import { stopOwnedProcesses } from ${JSON.stringify(cleanup)};`,
            "import { readFileSync } from 'node:fs';",
            'const scope = createOwnedProcessScope(undefined, { createGroup: () => undefined });',
            "if (!(await scope.captureSpawnBaseline())) throw new Error('baseline unavailable');",
            `const daemonizer = ${JSON.stringify(daemonScript())};`,
            "const child = scope.spawn('node', ['-e', daemonizer], {});",
            'const closed = new Promise<void>((resolve, reject) => {',
            '  child.once("close", () => resolve());',
            '  child.once("error", reject);',
            '});',
            'const daemon = await new Promise<number>((resolve, reject) => {',
            '  const timer = setTimeout(() => reject(new Error("no daemon pid")), 2000);',
            "  child.stdout.once('data', chunk => {",
            '    clearTimeout(timer);',
            '    resolve(Number(String(chunk).trim()));',
            '  });',
            '  child.once("error", error => { clearTimeout(timer); reject(error); });',
            '});',
            'await closed;',
            'console.log(`DAEMON ${daemon}`);',
            'await stopOwnedProcesses(scope, Date.now() + 5000);',
            'let alive = false;',
            'try {',
            '  const stat = readFileSync(`/proc/${daemon}/stat`, "utf8");',
            '  const state = stat.slice(stat.lastIndexOf(")") + 2).trim()[0];',
            '  alive = state !== "Z" && state !== "X" && state !== "x";',
            '} catch {}',
            'if (alive) throw new Error(`daemon survived: ${daemon}`);',
            'console.log("STOPPED");',
          ].join('\n')
        );
        const ancestorPath = join(directory, 'ancestor.ts');
        writeFileSync(
          ancestorPath,
          [
            "import { dlopen, FFIType } from 'bun:ffi';",
            'let libc;',
            'for (const name of ["libc.so.6", "libc.so", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"]) {',
            '  try {',
            '    libc = dlopen(name, {',
            '      prctl: {',
            '        args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],',
            '        returns: FFIType.i32,',
            '      },',
            '    });',
            '    break;',
            '  } catch {}',
            '}',
            'if (!libc) throw new Error("libc unavailable");',
            'if (libc.symbols.prctl(36, 1, 0, 0, 0) !== 0) throw new Error("prctl failed");',
            `const child = Bun.spawn([process.execPath, ${JSON.stringify(builderPath)}], {`,
            '  stdout: "inherit",',
            '  stderr: "inherit",',
            '});',
            'process.exit(await child.exited);',
          ].join('\n')
        );

        const result = spawnSync(process.execPath, [ancestorPath], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        const reportedPid = /DAEMON (\d+)/.exec(result.stdout ?? '')?.[1];
        daemonPid = reportedPid === undefined ? undefined : Number(reportedPid);
        expect(result.stderr).not.toContain('daemon survived');
        expect(result.stderr).not.toContain('Setup processes could not be stopped');
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('STOPPED');
      } finally {
        if (daemonPid !== undefined) {
          try {
            process.kill(daemonPid, 'SIGKILL');
          } catch {
            // The daemon may already have stopped.
          }
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20_000
  );
});
