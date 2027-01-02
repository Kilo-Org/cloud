import { InvalidKiloConfigurationError } from '../kilo-server-auth.js';
import { MAX_KILO_CONFIG_BYTES } from '../../../src/shared/runtime-environment.js';
import { buildWorktreeKiloEnvironment } from '../control/worktree-runtime.js';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { profileConfigPath } from './runtime-profile.js';
import { describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  CONTROL_PLANE_TIMERS,
  type ControlPlaneTimers,
} from '../../../src/shared/control-plane-timers.js';
import type {
  ControlPlaneRouteSpec,
  ControlPlaneSessionCredentialsPayload,
  ControlPlaneWrapperFrame,
  SandboxPrepareSpec,
} from '../../../src/shared/control-plane-protocol.js';
import { controlPlaneWrapperFrameSchema } from '../../../src/shared/control-plane-protocol.js';
import {
  controlLogBatchSchema,
  type ControlDiagnosticFields,
  type ControlDiagnosticRecord,
  type ControlDiagnosticReporter,
} from '../../../src/shared/control-diagnostics.js';
import { createControlDiagnostics } from '../control/diagnostics.js';
import {
  SessionRulesetNotAppliedError,
  SessionRulesetUnverifiedError,
  type WrapperKiloClient,
} from '../kilo-api.js';
import type { ExecResult, ProcessOptions, ProcessOutputStream, ProcessSpawn } from '../utils.js';
import type { Harness as HarnessClient } from './harness.js';
import { createKiloHarness } from './kilo-harness.js';
import * as processUtils from '../utils.js';
import {
  createPreparationManager,
  SandboxPrepareError,
  stackedBaseMismatchError,
  type PrepareRuntimePort,
  type PrepareDeps,
} from './prepare.js';
import { readWorkspaceStamp, workspaceStampPath, type WorkspaceStamp } from './workspace-stamp.js';
import { directoryHome } from './workspace-home.js';
import { lastKnownRemoteRef } from '../control/worktree-git-operations.js';
import { collectWorktreeSnapshot } from '../control/worktree-changes.js';

const NOW = 1_800_000_000_000;
import {
  createKiloRuntimes,
  KiloWorktreeCredentialClassMismatchError,
  KiloWorktreeMcpMismatchError,
  KiloWorktreePolicyMismatchError,
  liveRuntimeClient,
  type KiloRuntime,
} from './kilo-runtime.js';
import type { restoreWorktreeRecovery } from './worktree-recovery.js';
import { restoreSession } from '../restore-session.js';

describe('workspace startup history', () => {
  it('restores the requested chat and recent siblings in parallel before reporting ready', async () => {
    const base = routeSpec();
    const recent = [
      { sessionId: base.sessionId, kiloSessionId: base.kiloSessionId },
      ...Array.from({ length: 4 }, (_, index) => ({
        sessionId: `workspace_sibling_${index}`,
        kiloSessionId: `ses_${String(index + 2).repeat(26)}`,
      })),
    ];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const h = createHarness(FAST_TIMERS, {
      supportsHistoryPreload: true,
      readRecentHistory: async () => recent,
      readHistoryPage: async () => ({}),
    });
    h.setSessionExists(false);
    h.setRestore(async () => {
      if (h.restoreOptions().length === 5) started.resolve();
      await release.promise;
      return { ok: true, diffs: { applied: 0, skipped: 0, total: 0 } };
    });
    const preparing = h.manager.prepare({
      ...base,
      kilo: { ...base.kilo!, scopeId: 'worktree_6a7199ec-d6d7-4788-b5a5-d74960f401e3' },
    });
    await started.promise;
    expect(h.frames.some(frame => frame.type === 'session.ready')).toBe(false);
    expect(h.restoreOptions().map(options => options?.restoreFiles)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    release.resolve();
    await preparing;
    expect(h.frames.some(frame => frame.type === 'session.ready')).toBe(true);
  });

  it('reports the requested chat ready even when recent-chat discovery fails', async () => {
    const base = routeSpec();
    const h = createHarness(FAST_TIMERS, {
      supportsHistoryPreload: true,
      readRecentHistory: async () => {
        throw new Error('unavailable');
      },
      readHistoryPage: async () => ({}),
    });
    await h.manager.prepare({
      ...base,
      kilo: { ...base.kilo!, scopeId: 'worktree_6a7199ec-d6d7-4788-b5a5-d74960f401e3' },
    });
    expect(h.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    expect(h.frames.some(frame => frame.type === 'session.failed')).toBe(false);
  });

  it('does not preload legacy chats before their on-demand file restore', async () => {
    let discoveries = 0;
    const h = createHarness(FAST_TIMERS, {
      readRecentHistory: async () => {
        discoveries++;
        return [];
      },
      readHistoryPage: async () => ({}),
    });
    h.setSessionExists(false);
    const base = routeSpec();
    await h.manager.prepare({
      ...base,
      kilo: { ...base.kilo!, scopeId: 'worktree_6a7199ec-d6d7-4788-b5a5-d74960f401e3' },
    });
    expect(discoveries).toBe(0);
    expect(h.restoreOptions().map(options => options?.restoreFiles)).toEqual([true]);
    expect(h.frames.some(frame => frame.type === 'session.ready')).toBe(true);
  });
});

describe('replacement workspace local recovery', () => {
  const recovery = {
    files: [{ path: 'lost.txt', status: 'added' as const, patch: 'saved patch' }],
  };

  it('recovers a new clone with no ingest diffs before reporting ready', async () => {
    let calls = 0;
    const harness = createHarness(FAST_TIMERS, {
      recoverWorktree: async (_directory, saved) => {
        expect(saved).toEqual(recovery);
        expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(false);
        calls++;
        return { applied: 1, skipped: 0, total: 1, skippedDiffs: [] };
      },
    });
    harness.setSessionExists(false);
    await harness.manager.prepare(
      routeSpec({ git: { url: 'https://github.com/acme/repo.git' }, worktreeRecovery: recovery })
    );
    expect(calls).toBe(1);
    expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
  });

  it.each(['surviving', 'ingest', 'existing_session'])(
    'restores local patches for replacement workspaces with %s state only',
    async kind => {
      let calls = 0;
      const harness = createHarness(FAST_TIMERS, {
        hasGit: kind === 'surviving',
        recoverWorktree: async () => {
          calls++;
          return { applied: 1, skipped: 0, total: 1, skippedDiffs: [] };
        },
      });
      harness.setSessionExists(kind === 'existing_session');
      if (kind === 'ingest')
        harness.setRestore(async () => ({
          ok: true,
          downloaded: true,
          imported: true,
          diffs: { applied: 1, skipped: 0, total: 1 },
        }));
      await harness.manager.prepare(
        routeSpec({ git: { url: 'https://github.com/acme/repo.git' }, worktreeRecovery: recovery })
      );
      expect(calls).toBe(kind === 'surviving' ? 0 : 1);
      if (kind === 'ingest') expect(harness.restoreOptions()[0]?.restoreFiles).toBe(false);
      if (kind === 'surviving') expect(harness.restoreOptions()[0]?.restoreFiles).toBe(true);
      expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    }
  );

  it('imports nonempty ingest history but recovers the newer local file before snapshot upload', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-local-precedence-'));
    const directory = path.join(root, 'workspace');
    const imported = path.join(root, 'imported.json');
    const bin = path.join(root, 'bin');
    const snapshot = {
      info: { id: routeSpec().kiloSessionId, version: '2' },
      messages: [],
      sessionDiff: [{ file: 'lost.txt', status: 'modified', after: 'older ingest\n' }],
    };
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(snapshot), { status: 200 })
    );
    try {
      await fs.mkdir(directory);
      await fs.mkdir(bin);
      expect(Bun.spawnSync(['git', 'init', directory]).exitCode).toBe(0);
      await fs.writeFile(path.join(directory, 'lost.txt'), 'base\n');
      await fs.writeFile(path.join(bin, 'kilo'), `#!/bin/sh\ncp "$2" "${imported}"\n`, {
        mode: 0o755,
      });
      const newer = {
        files: [
          {
            path: 'lost.txt',
            status: 'modified' as const,
            patch:
              'diff --git a/lost.txt b/lost.txt\n--- a/lost.txt\n+++ b/lost.txt\n@@ -1 +1 @@\n-base\n+newer local\n',
          },
        ],
      };
      const harness = createHarness(FAST_TIMERS);
      harness.setSessionExists(false);
      harness.setRestore(async () =>
        restoreSession(routeSpec().kiloSessionId, directory, undefined, {
          restoreFiles: harness.restoreOptions()[0]?.restoreFiles !== false,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            KILO_SESSION_INGEST_URL: 'https://ingest.test',
            KILOCODE_TOKEN: 'test-token',
          },
        })
      );
      await harness.manager.prepare(
        routeSpec({
          directory,
          git: { url: 'https://github.com/acme/repo.git' },
          worktreeRecovery: newer,
        })
      );
      expect(await fs.readFile(path.join(directory, 'lost.txt'), 'utf8')).toBe('newer local\n');
      expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps recovered tracked and added bytes on a stamped same-allocation restart with older ingest', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-restart-recovery-'));
    const directory = path.join(root, 'workspace');
    const imported = path.join(root, 'imported.json');
    const bin = path.join(root, 'bin');
    const snapshot = {
      info: { id: routeSpec().kiloSessionId, version: '2' },
      messages: [],
      sessionDiff: [
        { file: 'tracked.txt', status: 'modified', after: 'older tracked\n' },
        { file: 'added.txt', status: 'added', after: 'older added\n' },
      ],
    };
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(snapshot), { status: 200 })
    );
    try {
      await fs.mkdir(directory);
      await fs.mkdir(bin);
      expect(Bun.spawnSync(['git', 'init', directory]).exitCode).toBe(0);
      await fs.writeFile(path.join(directory, 'tracked.txt'), 'recovered tracked\n');
      await fs.writeFile(path.join(directory, 'added.txt'), 'recovered added\n');
      await fs.writeFile(path.join(bin, 'kilo'), `#!/bin/sh\ncp "$2" "${imported}"\n`, {
        mode: 0o755,
      });
      const harness = createHarness(FAST_TIMERS, { hasGit: true });
      harness.setStamp({
        allocationId: 'alloc-current',
        commit: 'c',
        capturedAt: NOW,
        generation: 0,
      });
      harness.setSessionExists(false);
      harness.setRestore(async () =>
        restoreSession(routeSpec().kiloSessionId, directory, undefined, {
          restoreFiles: harness.restoreOptions()[0]?.restoreFiles !== false,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            KILO_RUNTIME_CLI_PATH: path.join(bin, 'kilo'),
            KILO_SESSION_INGEST_URL: 'https://ingest.test',
            KILOCODE_TOKEN: 'test-token',
          },
        })
      );
      await harness.manager.prepare(
        routeSpec({
          directory,
          git: { url: 'https://github.com/acme/repo.git' },
          worktreeRecovery: {
            files: [
              { path: 'tracked.txt', status: 'modified', patch: 'saved' },
              { path: 'added.txt', status: 'added', patch: 'saved' },
            ],
          },
        })
      );
      expect(harness.restoreOptions()[0]?.restoreFiles).toBe(false);
      expect(await fs.readFile(path.join(directory, 'tracked.txt'), 'utf8')).toBe(
        'recovered tracked\n'
      );
      expect(await fs.readFile(path.join(directory, 'added.txt'), 'utf8')).toBe(
        'recovered added\n'
      );
      expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('imports ingest files for a prepare with no recovery', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-no-recovery-'));
    const directory = path.join(root, 'workspace');
    const bin = path.join(root, 'bin');
    const snapshot = {
      info: { id: routeSpec().kiloSessionId, version: '2' },
      messages: [],
      sessionDiff: [{ file: 'lost.txt', status: 'modified', after: 'older ingest\n' }],
    };
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(snapshot), { status: 200 })
    );
    try {
      await fs.mkdir(directory);
      await fs.mkdir(bin);
      expect(Bun.spawnSync(['git', 'init', directory]).exitCode).toBe(0);
      await fs.writeFile(path.join(directory, 'lost.txt'), 'base\n');
      await fs.writeFile(
        path.join(bin, 'kilo'),
        `#!/bin/sh\ncp "$2" "${path.join(root, 'imported.json')}"\n`,
        {
          mode: 0o755,
        }
      );
      const harness = createHarness(FAST_TIMERS);
      harness.setSessionExists(false);
      harness.setRestore(async () =>
        restoreSession(routeSpec().kiloSessionId, directory, undefined, {
          restoreFiles: harness.restoreOptions()[0]?.restoreFiles !== false,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            KILO_RUNTIME_CLI_PATH: path.join(bin, 'kilo'),
            KILO_SESSION_INGEST_URL: 'https://ingest.test',
            KILOCODE_TOKEN: 'test-token',
          },
        })
      );
      await harness.manager.prepare(
        routeSpec({
          directory,
          git: { url: 'https://github.com/acme/repo.git' },
        })
      );
      expect(harness.restoreOptions()[0]?.restoreFiles).toBe(true);
      expect(await fs.readFile(path.join(directory, 'lost.txt'), 'utf8')).toBe('older ingest\n');
      expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips transcript file restoration for a continued session but still imports history', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-continuation-'));
    const directory = path.join(root, 'workspace');
    const bin = path.join(root, 'bin');
    const snapshot = {
      info: { id: routeSpec().kiloSessionId, version: '2' },
      messages: [],
      sessionDiff: [{ file: 'lost.txt', status: 'modified', after: 'older ingest\n' }],
    };
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(snapshot), { status: 200 })
    );
    try {
      await fs.mkdir(directory);
      await fs.mkdir(bin);
      expect(Bun.spawnSync(['git', 'init', directory]).exitCode).toBe(0);
      await fs.writeFile(path.join(directory, 'lost.txt'), 'base\n');
      await fs.writeFile(
        path.join(bin, 'kilo'),
        `#!/bin/sh\ncp "$2" "${path.join(root, 'imported.json')}"\n`,
        {
          mode: 0o755,
        }
      );
      const harness = createHarness(FAST_TIMERS);
      harness.setSessionExists(false);
      harness.setRestore(async () =>
        restoreSession(routeSpec().kiloSessionId, directory, undefined, {
          restoreFiles: harness.restoreOptions()[0]?.restoreFiles !== false,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            KILO_RUNTIME_CLI_PATH: path.join(bin, 'kilo'),
            KILO_SESSION_INGEST_URL: 'https://ingest.test',
            KILOCODE_TOKEN: 'test-token',
          },
        })
      );
      await harness.manager.prepare(
        routeSpec({
          directory,
          git: { url: 'https://github.com/acme/repo.git' },
          continuation: true,
        })
      );
      // The continuation marker disables transcript file restoration even with
      // no recovery, and the pushed branch stays untouched.
      expect(harness.restoreOptions()[0]?.restoreFiles).toBe(false);
      expect(await fs.readFile(path.join(directory, 'lost.txt'), 'utf8')).toBe('base\n');
      // Transcript import still runs for the message history.
      expect(await fs.readFile(path.join(root, 'imported.json'), 'utf8')).toContain('messages');
      expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not fail preparation when local recovery fails', async () => {
    const harness = createHarness(FAST_TIMERS, {
      recoverWorktree: async () => {
        throw new Error('conflicting patch');
      },
    });
    harness.setSessionExists(false);
    await harness.manager.prepare(
      routeSpec({ git: { url: 'https://github.com/acme/repo.git' }, worktreeRecovery: recovery })
    );
    expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    expect(harness.logs.some(line => line.includes('failed; continuing'))).toBe(true);
    expect(harness.restoreOptions()[0]?.restoreFiles).toBe(true);
  });

  it('reports skipped files without failing session readiness', async () => {
    const skippedDiffs = Array.from({ length: 20 }, (_, index) => ({
      file: `src/some/deeply/nested/lost-${index}.txt`,
      reason: 'patch_apply_failed' as const,
    }));
    const harness = createHarness(FAST_TIMERS, {
      recoverWorktree: async () => ({
        applied: 0,
        skipped: skippedDiffs.length,
        total: skippedDiffs.length,
        skippedDiffs,
      }),
    });
    harness.setSessionExists(false);
    await harness.manager.prepare(
      routeSpec({ git: { url: 'https://github.com/acme/repo.git' }, worktreeRecovery: recovery })
    );
    expect(
      harness.logs.some(line => line.includes('restore incomplete') && line.includes('lost-0.txt'))
    ).toBe(true);
    const detail = harness.frames.find(
      frame => frame.type === 'session.progress' && frame.detail?.includes('incomplete')
    );
    expect(detail).toBeDefined();
    expect(controlPlaneWrapperFrameSchema.safeParse(detail).success).toBe(true);
    expect(harness.restoreOptions()[0]?.restoreFiles).toBe(true);
    expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    expect(harness.frames.some(frame => frame.type === 'session.failed')).toBe(false);
  });

  it('keeps two repeated unstamped crashes unstamped before the fallback import', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-deferred-crash-'));
    const directory = path.join(root, 'workspace');
    const bin = path.join(root, 'bin');
    const imported = path.join(root, 'imported.json');
    const snapshot = {
      info: { id: routeSpec().kiloSessionId, version: '2' },
      messages: [],
      sessionDiff: [
        { file: 'tracked.txt', status: 'modified', after: 'older tracked\n' },
        { file: 'added.txt', status: 'added', after: 'older added\n' },
      ],
    };
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(snapshot), { status: 200 })
    );
    try {
      await fs.mkdir(directory);
      await fs.mkdir(bin);
      expect(Bun.spawnSync(['git', 'init', directory]).exitCode).toBe(0);
      await fs.writeFile(path.join(directory, 'tracked.txt'), 'local base\n');
      await fs.writeFile(path.join(bin, 'kilo'), `#!/bin/sh\ncp "$2" "${imported}"\n`, {
        mode: 0o755,
      });
      const harness = createHarness(FAST_TIMERS, {
        recoverWorktree: async () => {
          throw new Error('conflicting patch');
        },
      });
      harness.setSessionExists(false);
      // First and second prepares crash before the deferred import returns.
      harness.setRestore(async () => {
        throw new Error('import failed');
      });
      const crashed = routeSpec({
        directory,
        git: { url: 'https://github.com/acme/repo.git' },
        worktreeRecovery: recovery,
      });
      await harness.manager.prepare(crashed);
      expect(harness.stamp()).toBeNull();
      await harness.manager.prepare(crashed);
      expect(harness.stamp()).toBeNull();
      // The third prepare imports the older tracked and added bytes, then stamps.
      harness.setRestore(async () =>
        restoreSession(routeSpec().kiloSessionId, directory, undefined, {
          restoreFiles: harness.restoreOptions().at(-1)?.restoreFiles !== false,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            KILO_RUNTIME_CLI_PATH: path.join(bin, 'kilo'),
            KILO_SESSION_INGEST_URL: 'https://ingest.test',
            KILOCODE_TOKEN: 'test-token',
          },
        })
      );
      await harness.manager.prepare(crashed);
      expect(harness.restoreOptions().at(-1)?.restoreFiles).toBe(true);
      expect(await fs.readFile(path.join(directory, 'tracked.txt'), 'utf8')).toBe(
        'older tracked\n'
      );
      expect(await fs.readFile(path.join(directory, 'added.txt'), 'utf8')).toBe('older added\n');
      expect(harness.stamp()).not.toBeNull();
      expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['throw', 'zero-applied'])(
    'leaves no current-allocation stamp before the deferred import for %s',
    async kind => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-deferred-gate-'));
      const directory = path.join(root, 'workspace');
      const bin = path.join(root, 'bin');
      const snapshot = {
        info: { id: routeSpec().kiloSessionId, version: '2' },
        messages: [],
        sessionDiff: [
          { file: 'tracked.txt', status: 'modified', after: 'older tracked\n' },
          { file: 'added.txt', status: 'added', after: 'older added\n' },
        ],
      };
      const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify(snapshot), { status: 200 })
      );
      let releaseImport: () => void = () => undefined;
      const importGate = new Promise<void>(resolve => {
        releaseImport = resolve;
      });
      try {
        await fs.mkdir(directory);
        await fs.mkdir(bin);
        expect(Bun.spawnSync(['git', 'init', directory]).exitCode).toBe(0);
        await fs.writeFile(path.join(directory, 'tracked.txt'), 'local base\n');
        await fs.writeFile(path.join(bin, 'kilo'), `#!/bin/sh\ncp "$2" "${root}/imported.json"\n`, {
          mode: 0o755,
        });
        const harness = createHarness(FAST_TIMERS, {
          recoverWorktree:
            kind === 'throw'
              ? async () => {
                  throw new Error('conflicting patch');
                }
              : async () => ({
                  applied: 0,
                  total: 1,
                  skipped: 1,
                  skippedDiffs: [{ file: 'lost.txt', reason: 'patch_apply_failed' as const }],
                }),
          beforeEnsure: async () => {
            await importGate;
          },
        });
        harness.setSessionExists(false);
        harness.setRestore(async () =>
          restoreSession(routeSpec().kiloSessionId, directory, undefined, {
            restoreFiles: harness.restoreOptions().at(-1)?.restoreFiles !== false,
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              KILO_RUNTIME_CLI_PATH: path.join(bin, 'kilo'),
              KILO_SESSION_INGEST_URL: 'https://ingest.test',
              KILOCODE_TOKEN: 'test-token',
            },
          })
        );
        const run = harness.manager.prepare(
          routeSpec({
            directory,
            git: { url: 'https://github.com/acme/repo.git' },
            worktreeRecovery: recovery,
          })
        );
        for (let attempt = 0; attempt < 200 && harness.ensureCalls() === 0; attempt += 1) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(harness.ensureCalls()).toBeGreaterThan(0);
        // Held inside the deferred import: the current-allocation stamp is absent.
        expect(harness.stamp()).toBeNull();
        releaseImport();
        await run;
        expect(await fs.readFile(path.join(directory, 'tracked.txt'), 'utf8')).toBe(
          'older tracked\n'
        );
        expect(await fs.readFile(path.join(directory, 'added.txt'), 'utf8')).toBe('older added\n');
        expect(harness.stamp()).not.toBeNull();
      } finally {
        fetchSpy.mockRestore();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it('keeps a sibling from adopting or emptying the directory during a held deferred import', async () => {
    let releaseImport: () => void = () => undefined;
    const importGate = new Promise<void>(resolve => {
      releaseImport = resolve;
    });
    let importStarted = false;
    const harness = createHarness(FAST_TIMERS, {
      recoverWorktree: async () => ({
        applied: 0,
        total: 1,
        skipped: 1,
        skippedDiffs: [{ file: 'lost.txt', reason: 'patch_apply_failed' as const }],
      }),
    });
    harness.setSessionExists(false);
    harness.setRestore(async () => {
      importStarted = true;
      await importGate;
      return {
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      };
    });
    const directory = '/tmp/prepare-sibling';
    const spec = (sessionId: string) =>
      routeSpec({
        sessionId,
        directory,
        git: { url: 'https://github.com/acme/repo.git' },
        worktreeRecovery: recovery,
      });
    const first = harness.manager.prepare(spec('ses_first_sibling'));
    for (let attempt = 0; attempt < 200 && !importStarted; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(importStarted).toBe(true);
    const ensureDuringHold = harness.ensureCalls();
    const restoreDuringHold = harness.restoreCalls();
    const second = harness.manager.prepare(spec('ses_second_sibling'));
    await new Promise(resolve => setTimeout(resolve, 20));
    // The sibling is queued behind the held lock: no adoption, no emptying, and
    // no second import started.
    expect(harness.ensureCalls()).toBe(ensureDuringHold);
    expect(harness.restoreCalls()).toBe(restoreDuringHold);
    releaseImport();
    await Promise.all([first, second]);
    // After the first prepare stamps, the sibling sees the same allocation.
    expect(harness.logs.some(line => line.includes('inspection=same'))).toBe(true);
  });

  it('releases a deferred per-session runtime when released during the deferred import', async () => {
    let releasePreparation: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      releasePreparation = resolve;
    });
    const harness = createHarness(FAST_TIMERS, {
      recoverWorktree: async () => {
        throw new Error('conflicting patch');
      },
      beforeEnsure: async () => {
        await gate;
      },
    });
    harness.setSessionExists(false);
    harness.setRestore(async () => ({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    }));
    const sessionId = 'ses_00000000000000000000000000';
    const run = harness.manager.prepare(
      routeSpec({
        sessionId,
        directory: '/tmp/prepare-deferred-release',
        git: { url: 'https://github.com/acme/repo.git' },
        runtimeIsolation: 'per-session',
        worktreeRecovery: recovery,
      })
    );
    for (let attempt = 0; attempt < 200 && harness.ensureCalls() === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(harness.ensureCalls()).toBeGreaterThan(0);
    // Stop/supersede while the deferred import holds the lock.
    harness.manager.release(sessionId);
    releasePreparation();
    await run;
    expect(harness.stamp()).toBeNull();
    expect(harness.releaseCalls).toHaveLength(1);
    expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(false);
  });
});

function timers(overrides: Partial<ControlPlaneTimers['wrapper']> = {}): ControlPlaneTimers {
  return {
    ...CONTROL_PLANE_TIMERS,
    wrapper: { ...CONTROL_PLANE_TIMERS.wrapper, ...overrides },
  };
}

const FAST_TIMERS = timers({ cloneMs: 2_000, kiloRuntimeStartMs: 2_000, kiloSessionMs: 2_000 });
const TIMEOUT_TIMERS = timers({ cloneMs: 30, kiloRuntimeStartMs: 30, kiloSessionMs: 30 });

function result(exitCode: number, stderr = ''): ExecResult {
  return { stdout: '', stderr, exitCode };
}

function routeSpec(overrides: Partial<ControlPlaneRouteSpec> = {}): ControlPlaneRouteSpec {
  return {
    sessionId: 'ses_00000000000000000000000000',
    kiloSessionId: 'ses_11111111111111111111111111',
    attemptId: 'attempt-1',
    directory: '/tmp/prepare-test-worktree',
    env: {},
    kilo: {
      scopeId: 'scope-1',
      token: 'kilo-token-1',
      targets: {
        backendBaseUrl: 'https://backend.test',
        providerBaseUrl: 'https://provider.test',
        sessionIngestBaseUrl: 'https://ingest.test',
      },
    },
    ...overrides,
  };
}

type EnsureInput = {
  config: Record<string, unknown>;
  key: string;
  directory: string;
  env: Record<string, string>;
  secretEnvKeys?: readonly string[];
};

type Harness = {
  manager: ReturnType<typeof createPreparationManager>;
  frames: ControlPlaneWrapperFrame[];
  logs: string[];
  nativeDiagnostics: Array<{ event: string; fields: ControlDiagnosticFields }>;
  gitCalls: string[][];
  authorCalls: Array<{ name: string; email: string } | undefined>;
  ensureCalls: () => number;
  ensureInputs: EnsureInput[];
  installCalls: Array<{
    config: Record<string, unknown>;
    key: string;
    env: Record<string, string>;
    cloudAgentMcp?: ControlPlaneSessionCredentialsPayload['cloudAgentMcp'];
  }>;
  releaseCalls: string[];
  removeCalls: string[];
  abortCalls: string[];
  stopProcessCalls: string[];
  childrenCalls: string[];
  preparedRoutes: ControlPlaneRouteSpec[];
  setChildren: (sessionId: string, children: Array<{ id: string; directory: string }>) => void;
  setChildrenHung: (sessionId: string) => void;
  setAbortHung: (sessionId: string) => void;
  setCleanupGate: (sessionId: string, gate: Promise<void>) => void;
  setCleanupFailure: (value: boolean) => void;
  setEnsureSessionError: (value: unknown) => void;
  ensureSessionCalls: () => number;
  cloneParallelism: () => number;
  setClone: (value: ExecResult | (() => Promise<ExecResult>)) => void;
  setGit: (
    value: (args: string[], options?: ProcessOptions) => ExecResult | Promise<ExecResult>
  ) => void;
  setSessionExists: (value: boolean) => void;
  setSessionExistsHung: (value: boolean) => void;
  setRestore: (value: () => Promise<unknown>) => void;
  restoreCalls: () => number;
  restoreOptions: () => Array<Record<string, unknown> | undefined>;
  setEnsureRejects: (value: boolean) => void;
  setEnsureError: (value: unknown) => void;
  setEnsureHung: (value: boolean) => void;
  setUnavailable: (key: string, value: boolean) => void;
  setRuntimeRestarting: (value: boolean) => void;
  setStamp: (value: WorkspaceStamp | null) => void;
  /** Seeds one directory's stamp, so a test can force a stored root to be adopted. */
  setStampFor: (directory: string, value: WorkspaceStamp | null) => void;
  stamp: () => WorkspaceStamp | null;
  setHasGit: (value: boolean) => void;
  setSetupResult: (value: ExecResult) => void;
  setupCalls: string[];
  setSetupOutput: (
    value: (onOutput: (stream: ProcessOutputStream, output: string) => void) => void
  ) => void;
};

/** Both home roots under one test directory, as the wrapper keeps them apart in production. */
function homeRootsFor(root: string) {
  return { directory: path.join(root, 'home'), legacy: path.join(root, 'kilo-worktrees') };
}

function createHarness(
  activeTimers: ControlPlaneTimers = FAST_TIMERS,
  options: {
    hasGit?: boolean;
    beforeEnsure?: () => Promise<void>;
    onRemove?: () => void;
    homeRoot?: string;
    allocationId?: string;
    realWorkspaceStamps?: boolean;
    sandboxWorkload?: PrepareDeps['sandboxWorkload'];
    beforeInstall?: () => Promise<void>;
    recoverWorktree?: typeof restoreWorktreeRecovery;
    beforeWorkspace?: () => Promise<void>;
    onDiagnostic?: ControlDiagnosticReporter;
    runSetup?: PrepareDeps['runSetup'];
    releaseCleanupDeadlineMs?: number;
    runtimes?: PrepareRuntimePort;
    runtimeEnvironment?: PrepareDeps['runtimeEnvironment'];
    runSkillInstall?: typeof processUtils.runProcess;
    spawnSetup?: ProcessSpawn;
    readRecentHistory?: PrepareDeps['readRecentHistory'];
    readHistoryPage?: PrepareDeps['readHistoryPage'];
    supportsHistoryPreload?: boolean;
    /** False models a Worker that did not echo the git failure evidence capability. */
    supportsGitFailureEvidence?: boolean;
    /** The trusted startup env the manager reads the launch gate from. */
    inheritedEnv?: NodeJS.ProcessEnv;
    /** Opts real-git fixture tests into temporary file:// origins. */
    allowFileProtocolForTest?: boolean;
  } = {}
): Harness {
  const frames: ControlPlaneWrapperFrame[] = [];
  const logs: string[] = [];
  const nativeDiagnostics: Array<{ event: string; fields: ControlDiagnosticFields }> = [];
  const gitCalls: string[][] = [];
  const authorCalls: Array<{ name: string; email: string } | undefined> = [];
  const ensureInputs: EnsureInput[] = [];
  const installCalls: Harness['installCalls'] = [];
  const releaseCalls: string[] = [];
  const removeCalls: string[] = [];
  const abortCalls: string[] = [];
  const stopProcessCalls: string[] = [];
  const childrenCalls: string[] = [];
  const preparedRoutes: ControlPlaneRouteSpec[] = [];
  const childrenBySession = new Map<string, Array<{ id: string; directory: string }>>();
  const childrenHung = new Set<string>();
  const cleanupGates = new Map<string, Promise<void>>();
  const abortHung = new Set<string>();
  let cleanupFailure = false;
  let ensureSessionError: unknown;
  let clone: ExecResult | (() => Promise<ExecResult>) = result(0);
  let customGit:
    | ((args: string[], options?: ProcessOptions) => ExecResult | Promise<ExecResult>)
    | undefined;
  let sessionExists = true;
  let sessionExistsHung = false;
  let restore = async (): Promise<unknown> => ({
    ok: false,
    code: 404,
    error: 'not found',
    step: 'download',
  });
  const restoreArgs: Array<Record<string, unknown> | undefined> = [];
  let ensureRejects = false;
  let ensureError: unknown;
  let ensureHung = false;
  let ensureCalls = 0;
  let ensureSessionCalls = 0;
  let setupResult = result(0);
  const setupCalls: string[] = [];
  let setupOutput:
    | ((onOutput: (stream: ProcessOutputStream, output: string) => void) => void)
    | undefined;
  let stamp: WorkspaceStamp | null = null;
  let hasGitState = options.hasGit ?? false;
  /**
   * A route's roots each keep their own stamp and repository flag. `setStamp`
   * hands its value to the first directory inspected or written, so a test that
   * seeds one stamp reaches the directory it prepares; every other directory
   * reads no stamp and has no repository until a clone creates one.
   */
  let pendingStamp: WorkspaceStamp | null = null;
  let hasPendingStamp = false;
  const stampsByDirectory = new Map<string, WorkspaceStamp>();
  const repositoryDirectories = new Set<string>();
  const unavailableKeys = new Set<string>();
  let activeClones = 0;
  let maxActiveClones = 0;
  let currentClient: HarnessClient | undefined;
  const runtimeKeys = new Set<string>();
  let runtimeRestarting = false;

  const defaultRuntimes: PrepareRuntimePort = {
    ensure: async input => {
      ensureCalls += 1;
      ensureInputs.push({
        key: input.key,
        directory: input.directory,
        env: input.env,
        config: input.config,
        secretEnvKeys: input.secretEnvKeys,
      });
      runtimeKeys.add(input.key);
      await options.beforeEnsure?.();
      if (ensureHung) return new Promise<HarnessClient>(() => undefined);
      if (ensureError !== undefined) throw ensureError;
      if (ensureRejects) throw new Error('kilo server failed to start');
      const client = {
        serverUrl: 'http://127.0.0.1:1',
        ensureSession: async () => {
          ensureSessionCalls += 1;
          if (ensureSessionError !== undefined) throw ensureSessionError;
        },
        abortSessionForCleanup: async (opts: {
          sessionId: string;
          directory: string;
          signal?: AbortSignal;
        }) => {
          abortCalls.push(opts.sessionId);
          const gate = cleanupGates.get(opts.sessionId);
          if (gate) {
            const waiting = Promise.withResolvers<void>();
            const aborted = (): void => waiting.reject(new Error('aborted'));
            if (opts.signal?.aborted) aborted();
            else {
              opts.signal?.addEventListener('abort', aborted, { once: true });
              void gate.then(() => {
                opts.signal?.removeEventListener('abort', aborted);
                waiting.resolve();
              });
            }
            await waiting.promise;
          }
          if (cleanupFailure) throw new Error('abort failed');
          if (abortHung.has(opts.sessionId)) {
            await new Promise<void>((_resolve, reject) => {
              opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
                once: true,
              });
            });
          }
        },
        abortSession: async (opts: {
          sessionId: string;
          directory?: string;
          signal?: AbortSignal;
        }) => {
          abortCalls.push(opts.sessionId);
          if (cleanupFailure) throw new Error('abort failed');
          return true;
        },
        children: async (opts: { sessionId: string; directory: string; signal?: AbortSignal }) => {
          childrenCalls.push(opts.sessionId);
          if (childrenHung.has(opts.sessionId)) {
            return await new Promise<Array<{ id: string; directory: string }>>(
              (_resolve, reject) => {
                opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
                  once: true,
                });
              }
            );
          }
          if (cleanupFailure) throw new Error('children failed');
          return childrenBySession.get(opts.sessionId) ?? [];
        },
        stopSessionProcesses: async (opts: {
          sessionId: string;
          directory: string;
          signal?: AbortSignal;
        }) => {
          stopProcessCalls.push(opts.sessionId);
          if (cleanupFailure) throw new Error('stop failed');
        },
        settleOutstandingRuleset: async () => undefined,
      } as unknown as WrapperKiloClient;
      currentClient = createKiloHarness({
        client,
        server: { url: 'http://127.0.0.1:1' },
        directory: input.directory,
        restore: (async (...args: unknown[]) => {
          restoreArgs.push(args[3] as Record<string, unknown> | undefined);
          return restore();
        }) as never,
        seedRegistration: async () => undefined,
        sessionExists: async () => {
          if (sessionExistsHung) return new Promise<boolean>(() => undefined);
          return sessionExists;
        },
        log: message => logs.push(message),
      });
      currentClient.supportsHistoryPreload = options.supportsHistoryPreload;
      return currentClient;
    },
    installCredentials: async (key, env, cloudAgentMcp, config) => {
      installCalls.push({ key, env, cloudAgentMcp, config });
      await options.beforeInstall?.();
    },
    isUnavailable: key => unavailableKeys.has(key) || !runtimeKeys.has(key),
    getLiveClient: () => (runtimeRestarting ? undefined : currentClient),
    remove: key => {
      removeCalls.push(key);
      runtimeKeys.delete(key);
      options.onRemove?.();
    },
    release: key => {
      releaseCalls.push(key);
      runtimeKeys.delete(key);
    },
  };
  const runtimes = options.runtimes ?? defaultRuntimes;

  const onNativeDiagnostic: ControlDiagnosticReporter = (event, fields) => {
    nativeDiagnostics.push({ event, fields });
  };
  const manager = createPreparationManager({
    onDiagnostic: options.onDiagnostic ?? onNativeDiagnostic,
    timers: activeTimers,
    emit: frame => frames.push(frame),
    supportsGitFailureEvidence: () => options.supportsGitFailureEvidence !== false,
    log: message => logs.push(message),
    onNativeDiagnostic,
    onPreparedRoute: spec => preparedRoutes.push(spec),
    runtimes,
    runtimeEnvironment: options.runtimeEnvironment,
    runSkillInstall: options.runSkillInstall,
    spawnSetup: options.spawnSetup,
    sandboxWorkload: options.sandboxWorkload,
    inheritedEnv: options.inheritedEnv ?? {},
    homeRoots: homeRootsFor(options.homeRoot ?? '/tmp/prepare-test-homes'),
    allocationId: options.allocationId ?? 'alloc-current',
    ...(options.allowFileProtocolForTest ? { allowFileProtocolForTest: true } : {}),
    readRecentHistory: options.readRecentHistory,
    readHistoryPage: options.readHistoryPage,
    ...(options.releaseCleanupDeadlineMs === undefined
      ? {}
      : { releaseCleanupDeadlineMs: options.releaseCleanupDeadlineMs }),
    hasGit: async directory => repositoryDirectories.has(directory) || hasGitState,
    readStamp: async directory => {
      const recorded = stampsByDirectory.get(directory);
      if (recorded !== undefined) return recorded;
      if (!hasPendingStamp) return null;
      hasPendingStamp = false;
      if (pendingStamp !== null) stampsByDirectory.set(directory, pendingStamp);
      return pendingStamp;
    },
    writeStamp: async (directory, value) => {
      stampsByDirectory.set(directory, value);
      stamp = value;
    },
    mkdir: async () => undefined,
    ...(options.realWorkspaceStamps
      ? { mkdir: undefined, readStamp: undefined, writeStamp: undefined }
      : {}),
    configureGitAuthor: async (_directory, _runGit, author) => {
      authorCalls.push(author);
    },
    runGit: async (args, options) => {
      gitCalls.push(args);
      if (customGit) return customGit(args, options);
      if (args[0] === 'clone') {
        // The last argument is the clone target: that directory is a repository
        // from now on, and only that directory.
        const target = args.at(-1);
        if (target !== undefined) repositoryDirectories.add(target);
        activeClones += 1;
        maxActiveClones = Math.max(maxActiveClones, activeClones);
        try {
          return typeof clone === 'function' ? await clone() : clone;
        } finally {
          activeClones -= 1;
        }
      }
      return result(0);
    },
    runSetup: async (command, directory, env, onOutput, signal) => {
      setupCalls.push(command);
      await options.beforeWorkspace?.();
      if (options.runSetup) return options.runSetup(command, directory, env, onOutput, signal);
      setupOutput?.(onOutput ?? (() => undefined));
      return setupResult;
    },
    recoverWorktree: options.recoverWorktree,
    sleep: async () => undefined,
  });

  return {
    manager,
    frames,
    logs,
    nativeDiagnostics,
    gitCalls,
    authorCalls,
    ensureCalls: () => ensureCalls,
    ensureInputs,
    installCalls,
    releaseCalls,
    removeCalls,
    abortCalls,
    stopProcessCalls,
    childrenCalls,
    preparedRoutes,
    setChildren: (sessionId, children) => {
      childrenBySession.set(sessionId, children);
    },
    setChildrenHung: sessionId => {
      childrenHung.add(sessionId);
    },
    setAbortHung: sessionId => {
      abortHung.add(sessionId);
    },
    setCleanupGate: (sessionId, gate) => {
      cleanupGates.set(sessionId, gate);
    },
    setCleanupFailure: value => {
      cleanupFailure = value;
    },
    setEnsureSessionError: value => {
      ensureSessionError = value;
    },
    ensureSessionCalls: () => ensureSessionCalls,
    cloneParallelism: () => maxActiveClones,
    setClone: value => {
      clone = value;
    },
    setGit: value => {
      customGit = value;
    },
    setSessionExists: value => {
      sessionExists = value;
      sessionExistsHung = false;
    },
    setSessionExistsHung: value => {
      sessionExistsHung = value;
    },
    setRestore: value => {
      restore = value;
    },
    restoreCalls: () => restoreArgs.length,
    restoreOptions: () => restoreArgs,
    setEnsureRejects: value => {
      ensureRejects = value;
    },
    setEnsureError: value => {
      ensureError = value;
    },
    setEnsureHung: value => {
      ensureHung = value;
    },
    setUnavailable: (key, value) => {
      if (value) unavailableKeys.add(key);
      else unavailableKeys.delete(key);
    },
    setRuntimeRestarting: value => {
      runtimeRestarting = value;
    },
    setStamp: value => {
      stamp = value;
      pendingStamp = value;
      hasPendingStamp = true;
    },
    setStampFor: (directory, value) => {
      if (value === null) stampsByDirectory.delete(directory);
      else stampsByDirectory.set(directory, value);
    },
    stamp: () => stamp,
    setHasGit: value => {
      hasGitState = value;
    },
    setSetupResult: value => {
      setupResult = value;
    },
    setupCalls,
    setSetupOutput: value => {
      setupOutput = value;
    },
  };
}

function progressSteps(frames: ControlPlaneWrapperFrame[]): string[] {
  return frames
    .filter(
      (frame): frame is Extract<ControlPlaneWrapperFrame, { type: 'session.progress' }> =>
        frame.type === 'session.progress'
    )
    .map(frame => frame.step);
}

function lastFrame(frames: ControlPlaneWrapperFrame[]): ControlPlaneWrapperFrame | undefined {
  return frames.at(-1);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** A locally-decodable runtime-credential-proxy handle, matching the Worker JWT shape. */
function proxyHandle(expSeconds: number, extra: Record<string, unknown> = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: 'cloud-agent-next:runtime-credential-proxy',
      exp: expSeconds,
      iat: expSeconds - 3_600,
      ...extra,
    })
  ).toString('base64url');
  return `${header}.${payload}.test-signature`;
}

function credentialsFor(
  spec: ControlPlaneRouteSpec,
  handle: string
): ControlPlaneSessionCredentialsPayload {
  return {
    sessionId: spec.sessionId,
    kilo: { token: spec.kilo?.token ?? 'alias' },
    proxy: { handle, targets: specTargets(spec) },
  };
}

function specTargets(
  spec: ControlPlaneRouteSpec
): NonNullable<ControlPlaneRouteSpec['kilo']>['targets'] {
  const targets = spec.kilo?.targets;
  if (!targets) throw new Error('route spec is missing kilo targets');
  return targets;
}

const EXP_NOW = Math.floor(NOW / 1_000) + 3_600;

/**
 * A real `createKiloRuntimes` registry with an injected fake runtime, so prepare
 * tests observe key reuse and the pre-`ensure` class guard without spawning.
 */
function createRegistryRuntimes(): {
  port: PrepareRuntimePort;
  registry: ReturnType<typeof createKiloRuntimes>;
  created: () => number;
} {
  let created = 0;
  const registry = createKiloRuntimes({
    timers: FAST_TIMERS,
    pidfileDirectory: '/tmp/prepare-registry-pids',
    createRuntime: options => {
      created += 1;
      let env = options.env;
      return {
        config: options.config,
        directory: options.directory,
        get env() {
          return env;
        },
        client: { open: async () => true } as unknown as HarnessClient,
        ensure: async () => ({ open: async () => true }) as unknown as HarnessClient,
        installCredentials: async (next: Record<string, string>) => {
          env = next;
        },
        applyPendingCredentials: async () => false,
        isSuspected: () => false,
        isRestarting: () => false,
        isUnavailable: () => false,
        shutdown: async () => undefined,
      } as unknown as KiloRuntime;
    },
  });
  const port: PrepareRuntimePort = {
    ensure: input => registry.ensure(input),
    installCredentials: async (key, env, grant, config) => {
      await registry.get(key)?.installCredentials(env, grant, config);
    },
    isUnavailable: key => registry.get(key)?.isUnavailable() ?? false,
    getLiveClient: key => liveRuntimeClient(registry.get(key)),
    remove: key => registry.remove(key),
    release: key => registry.remove(key),
  };
  return { port, registry, created: () => created };
}

describe('createPreparationManager', () => {
  it.each(['release', 'replacement'])(
    'aborts setup on %s and prepares the next attempt',
    async action => {
      const entered = Promise.withResolvers<void>();
      const results: ExecResult[] = [];
      let active = 0;
      let maxActive = 0;
      const harness = createHarness(FAST_TIMERS, {
        runSetup: async (command, _directory, _env, _onOutput, signal) => {
          maxActive = Math.max(maxActive, ++active);
          try {
            const result = await processUtils.runProcess('sh', ['-c', command], {
              cwd: os.tmpdir(),
              signal,
              timeoutMs: 2_000,
              terminationGraceMs: 50,
              onOutput: () => entered.resolve(),
            });
            results.push(result);
            return result;
          } finally {
            active--;
          }
        },
      });
      const spec = routeSpec({ setupCommands: ['echo started; sleep 30'] });
      const running = harness.manager.prepare(spec);
      await entered.promise;
      expect(harness.manager.prepare(spec)).toBe(running);
      if (action === 'release') harness.manager.release(spec.sessionId);
      const next = harness.manager.prepare({
        ...spec,
        attemptId: 'attempt-2',
        setupCommands: ['true'],
      });
      expect(next).not.toBe(running);
      await Promise.all([running, next]);
      expect(results[0]?.terminationReason).toBe('abort');
      expect(results.map(result => result.exitCode)).toEqual([124, 0]);
      expect(maxActive).toBe(1);
      expect(harness.manager.isPreparing()).toBe(false);
      expect(harness.manager.isPrepared(spec.sessionId)).toBe(true);
      expect(harness.frames.filter(frame => frame.type === 'session.ready')).toHaveLength(1);
      expect(harness.frames.some(frame => frame.type === 'session.failed')).toBe(false);
      const commandEnds = harness.frames.flatMap(frame =>
        frame.type === 'session.events'
          ? frame.events.filter(event => event.type === 'session.setup.finished')
          : []
      );
      expect(commandEnds).toHaveLength(1);
    }
  );

  it('fails a timed-out commit read before starting Kilo, including without setup commands', async () => {
    const harness = createHarness();
    const commitReads: Array<ProcessOptions | undefined> = [];
    harness.setGit((args, options) => {
      if (args.join(' ') !== 'rev-parse HEAD') return result(0);
      commitReads.push(options);
      return { ...result(124), terminationReason: 'timeout' };
    });
    await harness.manager.prepare(routeSpec({ git: { url: 'https://git.test/repo' } }));
    expect(harness.ensureCalls()).toBe(0);
    expect(commitReads).toEqual([
      expect.objectContaining({ timeoutMs: 30_000, signal: expect.any(AbortSignal) }),
    ]);
    expect(harness.manager.isPreparing()).toBe(false);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      reason: 'workspace_setup_failed',
      subtype: 'workspace_setup_unknown',
    });
    expect(
      harness.logs.some(line => line.includes('Reading the repository commit timed out'))
    ).toBe(true);
    expect(progressSteps(harness.frames)).not.toContain('setup');
  });

  it.each([
    [undefined, 'workspace_setup_unknown'],
    ['', 'workspace_setup_unknown'],
    ['0', 'workspace_setup_unknown'],
    ['true', 'workspace_setup_unknown'],
    ['1', 'commit_read_timeout'],
  ] as const)(
    'reports the commit-read timeout subtype %s => %s from the launch gate only',
    async (gate, expectedSubtype) => {
      const harness = createHarness(FAST_TIMERS, {
        inheritedEnv: gate === undefined ? {} : { CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE: gate },
      });
      const commitReads: Array<ProcessOptions | undefined> = [];
      harness.setGit((args, options) => {
        if (args.join(' ') !== 'rev-parse HEAD') return result(0);
        commitReads.push(options);
        return { ...result(124), terminationReason: 'timeout' };
      });

      await harness.manager.prepare(routeSpec({ git: { url: 'https://git.test/repo' } }));

      // The gate changes only the reported subtype: one 30 s HEAD read, no Kilo start.
      expect(commitReads).toEqual([
        expect.objectContaining({ timeoutMs: 30_000, signal: expect.any(AbortSignal) }),
      ]);
      expect(harness.ensureCalls()).toBe(0);
      const failures = harness.frames.filter(frame => frame.type === 'session.failed');
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        reason: 'workspace_setup_failed',
        subtype: expectedSubtype,
      });
      // Both wire sources carry the one selected subtype.
      const failed = failures[0];
      const step = failed?.type === 'session.failed' ? failed.step : undefined;
      expect(
        harness.nativeDiagnostics.filter(
          entry => entry.event === 'wrapper.lifecycle' && entry.fields.phase === 'prepare_failed'
        )
      ).toEqual([
        expect.objectContaining({
          fields: expect.objectContaining({
            preparationStep: step,
            subtype: expectedSubtype,
          }),
        }),
      ]);
    }
  );

  it('starts a fresh preparation requested before the released owner finishes', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    const running = harness.manager.prepare(spec);
    await entered.promise;
    harness.manager.release(spec.sessionId);
    const next = harness.manager.prepare({ ...spec, attemptId: 'attempt-2' });
    resume.resolve();
    await Promise.all([running, next]);
    expect(harness.ensureCalls()).toBe(2);
    // The re-prepare superseded the release, so the runtime is kept for the
    // fresh route instead of being torn down.
    expect(harness.releaseCalls).toEqual([]);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(true);
    expect(harness.frames.filter(frame => frame.type === 'session.ready')).toEqual([
      { type: 'session.ready', sessionId: spec.sessionId },
    ]);
  });

  it('can release a fresh preparation waiting for the previous owner to finish', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    const running = harness.manager.prepare(spec);
    await entered.promise;
    harness.manager.release(spec.sessionId);
    const next = harness.manager.prepare({ ...spec, attemptId: 'attempt-2' });
    harness.manager.release(spec.sessionId);
    resume.resolve();
    await Promise.all([running, next]);
    expect(harness.ensureCalls()).toBe(1);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
    expect(harness.manager.isPreparing()).toBe(false);
    expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(false);
  });

  it('releases the key of an in-flight preparation invalidated by release', async () => {
    for (const runtimeIsolation of ['per-session', undefined] as const) {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const harness = createHarness(FAST_TIMERS, {
        beforeEnsure: async () => {
          entered.resolve();
          await resume.promise;
        },
      });
      const spec = routeSpec({ runtimeIsolation });
      const running = harness.manager.prepare(spec);
      await entered.promise;
      harness.manager.release(spec.sessionId);
      resume.resolve();
      await running;
      expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
      expect(
        harness.frames.some(
          frame => frame.type === 'session.ready' || frame.type === 'session.failed'
        )
      ).toBe(false);
      expect(harness.releaseCalls).toEqual([
        runtimeIsolation === 'per-session' ? spec.sessionId : spec.directory,
      ]);
      expect(harness.removeCalls).toEqual([]);
      await harness.manager.prepare(spec);
      expect(harness.manager.isPrepared(spec.sessionId)).toBe(true);
    }
  });

  it('materializes MCP servers into the runtime env and redacts them from setup output', async () => {
    const secret = 'mcp-secret-header-value';
    const harness = createHarness();
    harness.setSetupOutput(onOutput => onOutput('stdout', `leaked ${secret}\n`));
    const spec = routeSpec({
      runtimeIsolation: 'per-session',
      setupCommands: ['echo hi'],
      mcp: {
        github: {
          type: 'remote',
          url: 'https://mcp.example.com/github',
          headers: { 'X-Neutral-Header': secret },
        },
      },
    });

    await harness.manager.prepare(spec);

    const runtimeEnv = harness.ensureInputs[0]?.env;
    expect(runtimeEnv).toBeDefined();
    const config = harness.ensureInputs[0].config as {
      mcp?: Record<string, unknown>;
    };
    expect(config.mcp).toEqual(spec.mcp);
    // The materialized header value is a live secret: setup output must not leak it.
    expect(JSON.stringify(harness.frames)).not.toContain(secret);
    const setupOutput = harness.frames.find(
      frame =>
        frame.type === 'session.events' &&
        frame.events.some(event => event.type === 'session.setup.output')
    );
    expect(setupOutput).toBeDefined();
  });

  it('rejects oversized overlays before git, setup or runtime admission', async () => {
    const harness = createHarness();
    const spec = routeSpec({
      git: { url: 'https://github.com/example/repo.git', platform: 'github' },
      setupCommands: ['npm install'],
      mcp: {
        docs: {
          type: 'remote',
          url: 'https://example.test',
          headers: { Authorization: 'x'.repeat(160 * 1024) },
        },
      },
    });
    await harness.manager.prepare(spec);
    expect(harness.frames.at(-1)).toMatchObject({
      type: 'session.failed',
      reason: 'invalid_configuration',
    });
    expect(harness.gitCalls).toEqual([]);
    expect(harness.setupCalls).toEqual([]);
    expect(harness.ensureCalls()).toBe(0);
  });

  it.each([false, true])(
    'rejects an overlay that fits until v2 adds runtime settings before git or setup (wakeup: %s)',
    async wakeup => {
      const spec = routeSpec({
        git: { url: 'https://github.com/example/repo.git', platform: 'github' },
        setupCommands: ['npm install'],
        ...(wakeup ? { cloudWakeup: 'snapshot' } : {}),
      });
      if (!spec.kilo) throw new Error('Missing Kilo config');
      const headers = { Authorization: 'x' };
      spec.mcp = { docs: { type: 'remote', url: 'https://example.test', headers } };
      const size = () => {
        const { config } = buildWorktreeKiloEnvironment(
          spec.directory,
          '/home/test',
          spec.kilo!,
          {},
          {},
          spec.mcp,
          spec
        );
        return Buffer.byteLength(JSON.stringify(config));
      };
      const target = MAX_KILO_CONFIG_BYTES - (wakeup ? 2048 : 0);
      headers.Authorization += 'x'.repeat(target - size());
      expect(size()).toBe(target);
      const previous = process.env.KILO_RUNTIME_HARNESS;
      let harness: Harness;
      try {
        process.env.KILO_RUNTIME_HARNESS = 'kilo2';
        harness = createHarness(FAST_TIMERS, {
          runtimeEnvironment: async (route, env) =>
            route.cloudWakeup
              ? {
                  ...env,
                  KILO_CLOUD_WAKEUP_PLUGIN: JSON.stringify({
                    package: `file:///runtime/${'x'.repeat(2048)}`,
                    options: { url: 'http://127.0.0.1:1234/wakeups' },
                  }),
                }
              : env,
        });
      } finally {
        if (previous === undefined) delete process.env.KILO_RUNTIME_HARNESS;
        else process.env.KILO_RUNTIME_HARNESS = previous;
      }
      await harness.manager.prepare(spec);
      expect(harness.frames.at(-1)).toMatchObject({
        type: 'session.failed',
        reason: 'invalid_configuration',
      });
      expect(harness.gitCalls).toEqual([]);
      expect(harness.setupCalls).toEqual([]);
      expect(harness.ensureCalls()).toBe(0);
    }
  );

  it('preserves a healthy runtime when a credential refresh exceeds the overlay limit', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(true);
    const failure = await harness.manager
      .installCredentials({
        sessionId: spec.sessionId,
        kilo: { token: 'x'.repeat(160 * 1024) },
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InvalidKiloConfigurationError);
    expect(harness.installCalls).toEqual([]);
    expect(harness.removeCalls).toEqual([]);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(true);
    await harness.manager.installCredentials({
      sessionId: spec.sessionId,
      kilo: { token: 'renewed' },
    });
    expect(harness.installCalls[0].env.KILOCODE_TOKEN).toBe('renewed');
    expect(harness.ensureCalls()).toBe(1);
  });

  it('fails a shared-runtime route without retrying when the warm runtime MCP config drifted', async () => {
    const harness = createHarness();
    harness.setEnsureError(new KiloWorktreeMcpMismatchError());
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(harness.ensureCalls()).toBe(1);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
    const failed = harness.frames.find(frame => frame.type === 'session.failed');
    expect(failed).toBeDefined();
  });

  it('fails a shared-runtime route without retrying on a credential-class mismatch', async () => {
    const harness = createHarness();
    harness.setEnsureError(new KiloWorktreeCredentialClassMismatchError());
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(harness.ensureCalls()).toBe(1);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
    expect(harness.frames.find(frame => frame.type === 'session.failed')).toBeDefined();
  });

  it.each([
    new KiloWorktreePolicyMismatchError(),
    new InvalidKiloConfigurationError('Kilo configuration is too large'),
  ])('fails a shared-runtime route without retrying on %s', async error => {
    const harness = createHarness();
    harness.setEnsureError(error);
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(harness.ensureCalls()).toBe(1);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
    expect(
      harness.frames.some(
        frame => frame.type === 'session.ready' && frame.sessionId === spec.sessionId
      )
    ).toBe(false);
    const failed = harness.frames.find(frame => frame.type === 'session.failed');
    expect(failed?.type === 'session.failed' ? failed.reason : undefined).toBe(
      'invalid_configuration'
    );
  });

  it('suppresses failed and runtime retries after release during a rejected startup', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        entered.resolve();
        await resume.promise;
        throw new Error('startup failed');
      },
    });
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    const running = harness.manager.prepare(spec);
    await entered.promise;
    harness.manager.release(spec.sessionId);
    resume.resolve();
    await running;
    expect(harness.ensureCalls()).toBe(1);
    expect(harness.removeCalls).toEqual([]);
    expect(harness.releaseCalls).toEqual([spec.sessionId]);
    expect(
      harness.frames.some(
        frame => frame.type === 'session.failed' || frame.type === 'session.ready'
      )
    ).toBe(false);
  });

  it('suppresses ready after release while warm re-prepare awaits credential installation', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeInstall: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    await harness.manager.prepare(spec);
    harness.frames.length = 0;
    const running = harness.manager.prepare(spec, {
      sessionId: spec.sessionId,
      kilo: { token: 'fresh' },
    });
    await entered.promise;
    harness.manager.release(spec.sessionId);
    resume.resolve();
    await running;
    expect(harness.frames).toEqual([]);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
    expect(harness.releaseCalls).toEqual([spec.sessionId]);
  });

  it('does not start a runtime after release during workspace preparation', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<ExecResult>();
    const harness = createHarness();
    harness.setClone(async () => {
      entered.resolve();
      return resume.promise;
    });
    const spec = routeSpec({
      git: { url: 'https://git.test/repo', token: 'git-token', platform: 'github' },
    });
    const running = harness.manager.prepare(spec);
    await entered.promise;
    harness.manager.release(spec.sessionId);
    resume.resolve(result(0));
    await running;
    expect(harness.ensureCalls()).toBe(0);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
    expect(
      harness.frames.some(
        frame => frame.type === 'session.ready' || frame.type === 'session.failed'
      )
    ).toBe(false);
  });
  it('runs clone, checkout, runtime and session, emits progress then ready, and is idempotent', async () => {
    const harness = createHarness();
    const spec = routeSpec({ git: { url: 'https://github.com/acme/repo.git', token: 'git-1' } });

    await harness.manager.prepare(spec);

    expect(progressSteps(harness.frames)).toEqual([
      'clone',
      'checkout',
      'kilo_runtime',
      'kilo_session',
    ]);
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'cloned',
    });
    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(true);
    expect(harness.gitCalls.some(args => args[0] === 'checkout')).toBe(true);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(true);

    const before = harness.frames.length;
    await harness.manager.prepare(spec);
    expect(harness.frames.length).toBe(before + 1);
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'same',
    });
    expect(harness.ensureCalls()).toBe(1);
  });

  it('seeds the durable last-known ref under the canonical namespace after checkout', async () => {
    const resolved = 'a'.repeat(40);
    const branch = 'session/scope-1';
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'rev-parse' && args.includes(`refs/remotes/origin/${branch}^{commit}`)) {
        return { stdout: `${resolved}\n`, stderr: '', exitCode: 0 };
      }
      if (args[0] === 'merge-base') return result(0);
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branch,
      branchMode: 'working',
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls).toContainEqual(['update-ref', lastKnownRemoteRef(branch), resolved]);
  });

  it('skips seeding the durable ref when the generated branch exceeds the durable-ref bounds', async () => {
    const resolved = 'b'.repeat(40);
    const scopeId = 's'.repeat(250);
    const branch = `session/${scopeId}`;
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'rev-parse' && args.includes(`refs/remotes/origin/${branch}^{commit}`)) {
        return { stdout: `${resolved}\n`, stderr: '', exitCode: 0 };
      }
      if (args[0] === 'merge-base') return result(0);
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      kilo: {
        scopeId,
        token: 'kilo-token-1',
        targets: {
          backendBaseUrl: 'https://backend.test',
          providerBaseUrl: 'https://provider.test',
          sessionIngestBaseUrl: 'https://ingest.test',
        },
      },
    });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'cloned',
    });
    expect(harness.gitCalls.some(args => args[0] === 'update-ref')).toBe(false);
  });

  it('accepts a managed GitHub author in the frame and configures it after checkout', async () => {
    const harness = createHarness();
    const author = { name: 'Managed GitHub Author', email: 'author@example.com' };
    const spec = routeSpec({
      git: {
        url: 'https://github.com/acme/repo.git',
        token: 'managed-alias',
        platform: 'github',
        author,
      },
    });
    const frame = controlPlaneWrapperFrameSchema.parse({ type: 'session.prepare', spec });
    if (frame.type !== 'session.prepare') throw new Error('Wrong frame type');
    await harness.manager.prepare(frame.spec);
    expect(harness.gitCalls).toContainEqual([
      'clone',
      '--progress',
      '--',
      expect.any(String),
      spec.directory,
    ]);
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'cloned',
    });
    expect(harness.gitCalls.some(args => args[0] === 'checkout')).toBe(true);
    expect(harness.authorCalls).toEqual([author]);
  });

  describe('Code Review clones', () => {
    it('deepens just the target when the review fork predates the shallow boundary', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-history-'));
      const env = {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      };
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
      try {
        git(root, 'init', '-q', '-b', 'main');
        git(root, 'config', 'uploadpack.allowFilter', 'true');
        // Build a long history in one process. Each provider head forks at a
        // different distance from the tip, with no corresponding source branch.
        const commit = (ref: string, mark: number, parent?: number, changes = '') =>
          `commit ${ref}\nmark :${mark}\ncommitter Test <test@example.com> ${1700000000 + mark} +0000\ndata 1\nx\n${parent ? `from :${parent}\n` : ''}${changes}\n`;
        const distances = [10, 250, 1200];
        const tip = 1500;
        // A file that exists only in the extended window must stay blobless.
        const history = Array.from({ length: tip }, (_, i) =>
          commit(
            'refs/heads/stack/parent',
            i + 1,
            undefined,
            i === 1100 ? 'M 100644 inline old.txt\ndata 3\nold\n' : i === 1101 ? 'D old.txt\n' : ''
          )
        ).join('');
        const forks = distances
          .map((distance, i) => commit(`refs/pull/${distance}/head`, tip + i + 1, tip - distance))
          .join('');
        execFileSync('git', ['fast-import', '--quiet'], {
          cwd: root,
          env,
          input: history + forks + commit('refs/heads/main', tip + 4),
        });
        const historicalBlob = git(root, 'rev-parse', 'stack/parent~399:old.txt');
        for (const distance of distances) {
          const branch = `refs/pull/${distance}/head`;
          const directory = path.join(root, `workspace-${distance}`);
          const spec = routeSpec({
            directory,
            branch,
            createdOnPlatform: 'code-review',
            reviewBaseBranch: 'stack/parent',
            git: { url: `file://${root}`, platform: 'github' },
          });
          const runGit = (args: string[], options?: ProcessOptions) =>
            processUtils.git(args, { ...options, env, inheritEnv: false });
          if (distance === 250) {
            // Fail after clone but before the target alias and merge-base check.
            const first = createHarness(timers({ cloneMs: 10_000 }), {
              allowFileProtocolForTest: true,
            });
            first.setGit((args, options) =>
              args[0] === 'show-ref' ? result(128) : runGit(args, options)
            );
            await first.manager.prepare(spec);
            expect(lastFrame(first.frames)).toMatchObject({ type: 'session.failed' });
          }
          const harness = createHarness(timers({ cloneMs: 10_000 }), {
            hasGit: existsSync(path.join(directory, '.git')),
            allowFileProtocolForTest: true,
          });
          harness.setGit(runGit);
          await harness.manager.prepare(spec);
          expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.ready' });
          if (distance === 250)
            expect(harness.gitCalls.some(args => args.includes('clone'))).toBe(false);
          expect(git(directory, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe(
            'refs/remotes/origin/stack/parent'
          );
          expect(git(directory, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', branch));
          expect(git(directory, 'merge-base', 'origin/stack/parent', 'HEAD')).toBe(
            git(root, 'rev-parse', `${branch}^`)
          );
          expect(git(directory, 'branch', '-r')).not.toContain('origin/main');
          expect(
            execFileSync('git', ['--no-lazy-fetch', 'cat-file', '--batch-check'], {
              cwd: directory,
              env,
              encoding: 'utf8',
              input: `${historicalBlob}\n`,
            }).trim()
          ).toBe(`${historicalBlob} missing`);
          const count = Number(git(directory, 'rev-list', '--count', 'origin/stack/parent'));
          if (distance === 10) expect(count).toBe(201);
          if (distance === 250) expect(count).toBeLessThan(tip);
          for (const args of harness.gitCalls.filter(args =>
            args.includes('--no-write-fetch-head')
          )) {
            expect(args).toContain('--progress');
          }
        }
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }, 30_000);

    it.each(['github', 'gitlab'] as const)(
      'keeps full merge history for a %s fork targeting a stacked branch, without unrelated refs',
      async platform => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-refs-'));
        const directory = path.join(root, 'workspace');
        const branch = platform === 'github' ? 'refs/pull/42/head' : 'refs/merge-requests/42/head';
        const env = {
          PATH: process.env.PATH ?? '',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        };
        const git = (cwd: string, ...args: string[]) =>
          execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
        const seed = (...args: string[]) => git(root, ...args);
        const local = (...args: string[]) => git(directory, ...args);
        try {
          seed('init', '-q', '-b', 'main');
          seed('config', 'uploadpack.allowFilter', 'true');
          seed('commit', '-q', '--allow-empty', '-m', 'main');
          seed('checkout', '-q', '-b', 'stack/parent');
          seed('commit', '-q', '--allow-empty', '-m', 'stacked base');
          const mergeBase = seed('rev-parse', 'HEAD');
          seed('commit', '-q', '--allow-empty', '-m', 'base moves');
          seed('checkout', '-q', '--detach', mergeBase);
          await fs.writeFile(path.join(root, 'review.txt'), 'only on the fork');
          seed('add', 'review.txt');
          seed('commit', '-q', '-m', 'fork change');
          seed('update-ref', branch, 'HEAD');
          const head = seed('rev-parse', 'HEAD');
          seed('checkout', '-q', '-b', 'unrelated', 'main');
          seed('commit', '-q', '--allow-empty', '-m', 'unrelated');
          seed('tag', 'unrelated-tag');
          const unrelated = seed('rev-parse', 'HEAD');
          seed('checkout', '-q', 'main');

          const prepare = async (reviewBaseBranch: string, expectedHeadSha?: string) => {
            const harness = createHarness(timers({ cloneMs: 10_000 }), {
              hasGit: existsSync(path.join(directory, '.git')),
              allowFileProtocolForTest: true,
            });
            harness.setGit((args, options) =>
              processUtils.git(args, { ...options, env, inheritEnv: false })
            );
            await harness.manager.prepare(
              routeSpec({
                createdOnPlatform: 'code-review',
                branch,
                directory,
                reviewBaseBranch,
                expectedHeadSha,
                git: { url: `file://${root}`, platform },
              })
            );
            return lastFrame(harness.frames);
          };
          expect(await prepare('stack/parent')).toMatchObject({
            type: 'session.ready',
            reviewCheckout: { cloneScope: 'review_base' },
          });
          expect(local('rev-parse', 'HEAD')).toBe(head);
          expect(local('rev-parse', '--is-shallow-repository')).toBe('false');
          expect(local('merge-base', 'origin/stack/parent', 'HEAD')).toBe(mergeBase);
          expect(local('diff', '--name-only', 'origin/stack/parent...HEAD')).toBe('review.txt');
          expect(local('config', '--get', 'remote.origin.partialclonefilter')).toBe('blob:none');
          const snapshot = await collectWorktreeSnapshot(directory, { revision: 1 });
          expect(snapshot.summary.comparison).toMatchObject({
            baseRef: 'refs/remotes/origin/stack/parent',
            mergeBase,
            head,
          });
          expect(snapshot.summary.files.map(file => file.path)).toEqual(['review.txt']);
          expect(
            local('for-each-ref', '--format=%(refname)', 'refs/remotes', 'refs/tags').split('\n')
          ).toEqual(['refs/remotes/origin/HEAD', 'refs/remotes/origin/stack/parent']);
          expect(
            execFileSync('git', ['--no-lazy-fetch', 'cat-file', '--batch-check'], {
              cwd: directory,
              env,
              encoding: 'utf8',
              input: `${unrelated}\n`,
            }).trim()
          ).toBe(`${unrelated} missing`);

          await fs.rm(directory, { recursive: true });
          expect(await prepare('deleted-base')).toMatchObject({
            type: 'session.ready',
            reviewCheckout: { cloneScope: 'default_branch' },
          });
          expect(local('rev-parse', 'HEAD')).toBe(head);
          expect(local('rev-parse', 'origin/main')).toBe(seed('rev-parse', 'main'));
          expect(local('branch', '-r')).not.toContain('origin/unrelated');
          // A retry reuses this unstamped default-branch fallback. The target
          // is still missing, so it must not trigger an all-heads fetch.
          expect(await prepare('deleted-base')).toMatchObject({ type: 'session.ready' });
          expect(local('rev-parse', 'HEAD')).toBe(head);
          expect(local('branch', '-r')).not.toContain('origin/unrelated');
          await fs.rm(directory, { recursive: true });
          expect(await prepare('unrelated-tag')).toMatchObject({ type: 'session.ready' });
          expect(local('rev-parse', 'HEAD')).toBe(head);
          expect(local('rev-parse', 'origin/stack/parent')).toBe(seed('rev-parse', 'stack/parent'));
          if (platform === 'github') {
            await fs.rm(directory, { recursive: true });
            seed('update-ref', '-d', branch);
            // A failed preparation can leave the narrow clone unstamped. A
            // retry must recover advertised commits even though it skips clone.
            expect(await prepare('stack/parent')).toMatchObject({
              type: 'session.failed',
              subtype: 'git_branch_missing',
            });
            expect(await prepare('stack/parent', unrelated)).toMatchObject({
              type: 'session.ready',
              reviewCheckout: { expectedHeadFallback: 'used' },
            });
            expect(local('rev-parse', 'HEAD')).toBe(unrelated);
          }
        } finally {
          await fs.rm(root, { recursive: true, force: true });
        }
      },
      20_000
    );

    it.each([
      ['clone', 'command'],
      ['fetch', 'command'],
      ['checkout', 'command'],
      ['clone', 'shared_budget'],
      ['fetch', 'shared_budget'],
      ['checkout', 'shared_budget'],
    ] as const)(
      'attributes %s timeouts to the %s limit, including unfinished Git',
      async (command, source) => {
        const harness = createHarness(timers({ cloneMs: source === 'command' ? 2000 : 100 }));
        harness.setGit(async (args, options) => {
          if (args[0] === 'checkout') options?.onOutput?.('stderr', 'Updating files: 60%');
          if (['clone', 'fetch', 'checkout'].includes(args[0])) await Bun.sleep(5);
          if (args[0] !== command) return result(0);
          if (source === 'command') return { ...result(124), terminationReason: 'hard_timeout' };
          return new Promise<ExecResult>(resolve => {
            // Test both a command that responds immediately to the deadline and
            // commands that still haven't returned when the failure frame goes out.
            if (command === 'fetch')
              options?.signal?.addEventListener(
                'abort',
                () => resolve({ ...result(1), terminationReason: 'abort' }),
                { once: true }
              );
          });
        });
        await harness.manager.prepare(
          routeSpec({
            createdOnPlatform: 'code-review',
            git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
            branch: 'refs/pull/12/head',
            reviewBaseBranch: 'private/target',
            ...(command === 'fetch'
              ? {
                  roots: [
                    {
                      directory: '/tmp/prepare-test-worktree',
                      repoFullName: 'acme/repo',
                      git: { url: 'https://github.com/acme/repo.git', platform: 'github' as const },
                      branch: 'refs/pull/12/head',
                    },
                  ],
                }
              : {}),
          })
        );
        const frame = controlPlaneWrapperFrameSchema.parse(lastFrame(harness.frames));
        expect(frame).toMatchObject({
          type: 'session.failed',
          step: command === 'clone' ? 'clone' : 'checkout',
          subtype:
            command === 'clone' || source === 'shared_budget'
              ? 'git_clone_timeout'
              : 'git_checkout_timeout',
          reviewCheckout: {
            reviewTimeoutPhase: command === 'fetch' ? 'review_ref_fetch' : command,
            reviewTimeoutSource: source,
            cloneScope: 'review_base',
            ...(command === 'checkout' ? { checkoutPhase: 'updating_files' } : {}),
          },
        });
        if (frame.type !== 'session.failed' || !frame.reviewCheckout)
          throw new Error('missing timings');
        const { cloneMs, reviewRefFetchMs, checkoutMs } = frame.reviewCheckout;
        expect(cloneMs).toBeGreaterThan(0);
        expect(reviewRefFetchMs > 0).toBe(command !== 'clone');
        expect(checkoutMs > 0).toBe(command === 'checkout');
        expect(JSON.stringify(frame)).not.toContain('private/target');
      }
    );

    it.each(['github', 'gitlab'] as const)(
      'uses a blobless clone and checks out the synthetic %s review ref directly',
      async platform => {
        const harness = createHarness();
        const branch = platform === 'github' ? 'refs/pull/12/head' : 'refs/merge-requests/12/head';
        const spec = routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: `https://${platform}.com/acme/repo.git`, platform },
          branch,
        });
        harness.setGit(args =>
          args[0] === 'config' ? { ...result(0), stdout: 'true\n' } : result(0)
        );

        await harness.manager.prepare(spec);

        expect(harness.gitCalls[0]).toEqual([
          'clone',
          '--progress',
          '--depth=1',
          '--single-branch',
          '--no-tags',
          '--no-checkout',
          '--',
          `https://${platform}.com/acme/repo.git`,
          spec.directory,
        ]);
        expect(harness.gitCalls).toContainEqual(['config', '--get', 'remote.origin.promisor']);
        expect(harness.gitCalls).toContainEqual(['fetch', '--progress', 'origin', branch]);
        expect(harness.gitCalls.filter(args => args[0] === 'checkout')).toEqual([
          ['checkout', '--progress', '-B', branch, 'FETCH_HEAD'],
        ]);
        expect(harness.logs.some(line => line.includes('mode=blobless attempts=1'))).toBe(true);
        expect(lastFrame(harness.frames)?.type).toBe('session.ready');
      }
    );

    it('checks out the stored expected head commit when a review pull ref is missing', async () => {
      const harness = createHarness();
      const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
      harness.setGit(args => {
        if (args[0] === 'fetch') {
          return result(128, "fatal: couldn't find remote ref refs/pull/12/head");
        }
        if (args[0] === '--no-lazy-fetch' && args[1] === 'rev-parse') {
          return { stdout: `${expectedHeadSha}\n`, stderr: '', exitCode: 0 };
        }
        return result(0);
      });

      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
          expectedHeadSha,
        })
      );

      expect(harness.gitCalls).toContainEqual([
        'fetch',
        '--progress',
        'origin',
        'refs/pull/12/head',
      ]);
      expect(harness.gitCalls).toContainEqual([
        '--no-lazy-fetch',
        'rev-parse',
        '--verify',
        '--quiet',
        `${expectedHeadSha}^{commit}`,
      ]);
      expect(harness.gitCalls.filter(args => args[0] === 'checkout')).toEqual([
        ['checkout', '--progress', '-B', 'refs/pull/12/head', expectedHeadSha],
      ]);
      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.ready',
        reviewCheckout: { expectedHeadFallback: 'used' },
      });
    });

    it('keeps git_branch_missing when a missing review pull ref has no local expected commit', async () => {
      const harness = createHarness();
      const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
      harness.setGit(args => {
        if (args[0] === 'fetch') {
          return result(128, "fatal: couldn't find remote ref refs/pull/12/head");
        }
        if (args[0] === '--no-lazy-fetch' && args[1] === 'rev-parse') {
          return result(128, 'fatal: Needed a single revision');
        }
        return result(0);
      });

      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
          expectedHeadSha,
        })
      );

      expect(harness.gitCalls).toContainEqual([
        '--no-lazy-fetch',
        'rev-parse',
        '--verify',
        '--quiet',
        `${expectedHeadSha}^{commit}`,
      ]);
      expect(harness.gitCalls.filter(args => args[0] === 'checkout')).toEqual([]);
      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.failed',
        step: 'checkout',
        subtype: 'git_branch_missing',
        reviewCheckout: {
          rootLfsRule: 'unknown',
          reviewRefFetchMs: expect.any(Number),
          checkoutMs: 0,
          expectedHeadFallback: 'verification_failed',
        },
      });
    });

    it('retries a remote 5xx review-ref fetch before checkout', async () => {
      const harness = createHarness();
      let fetches = 0;
      harness.setGit(args => {
        if (args[0] === 'fetch') {
          fetches += 1;
          return fetches === 1
            ? result(
                128,
                "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 503"
              )
            : result(0);
        }
        return result(0);
      });

      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
        })
      );

      expect(fetches).toBe(2);
      expect(harness.gitCalls.filter(args => args[0] === 'checkout')).toEqual([
        ['checkout', '--progress', '-B', 'refs/pull/12/head', 'FETCH_HEAD'],
      ]);
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
      expect(
        harness.logs.some(line =>
          line.includes('operation=fetch attempt=2 of=3 subtype=git_remote_server_error')
        )
      ).toBe(true);
    });

    it('adds review checkout diagnostics to a ready review preparation', async () => {
      const harness = createHarness();

      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
        })
      );

      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.ready',
        reviewCheckout: {
          treeEntryCount: 0,
          rootLfsRule: 'not_declared',
          reviewRefFetchMs: expect.any(Number),
          checkoutMs: expect.any(Number),
        },
      });
      expect(lastFrame(harness.frames)).not.toHaveProperty('reviewCheckout.expectedHeadFallback');
    });

    it('adds review checkout diagnostics when the checkout times out', async () => {
      const harness = createHarness();
      harness.setGit(async args => {
        if (args[0] === 'checkout') {
          // Let the probe settle first so this test covers the settled fields.
          await new Promise(resolve => setTimeout(resolve, 10));
          return { stdout: '', stderr: '', exitCode: 124, terminationReason: 'hard_timeout' };
        }
        return result(0);
      });

      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
        })
      );

      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.failed',
        step: 'checkout',
        subtype: 'git_checkout_timeout',
        reviewCheckout: {
          treeEntryCount: 0,
          rootLfsRule: 'not_declared',
          reviewRefFetchMs: expect.any(Number),
          checkoutMs: expect.any(Number),
        },
      });
    });

    it('emits session.ready without waiting for a probe that never settles', async () => {
      const harness = createHarness();
      harness.setGit(args =>
        args[0] === '--no-lazy-fetch' ? new Promise<ExecResult>(() => undefined) : result(0)
      );
      const startedAt = Date.now();

      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
        })
      );

      expect(Date.now() - startedAt).toBeLessThan(2_000);
      const frame = lastFrame(harness.frames);
      expect(frame).toMatchObject({
        type: 'session.ready',
        reviewCheckout: {
          rootLfsRule: 'unknown',
          reviewRefFetchMs: expect.any(Number),
          checkoutMs: expect.any(Number),
        },
      });
      expect(frame).not.toHaveProperty('reviewCheckout.treeEntryCount');
    });

    it('emits a checkout timeout without waiting for a probe that never settles', async () => {
      const harness = createHarness();
      harness.setGit(args => {
        if (args[0] === '--no-lazy-fetch') return new Promise<ExecResult>(() => undefined);
        if (args[0] === 'checkout') {
          return { stdout: '', stderr: '', exitCode: 124, terminationReason: 'hard_timeout' };
        }
        return result(0);
      });
      const startedAt = Date.now();

      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
        })
      );

      expect(Date.now() - startedAt).toBeLessThan(2_000);
      const frame = lastFrame(harness.frames);
      expect(frame).toMatchObject({
        type: 'session.failed',
        step: 'checkout',
        subtype: 'git_checkout_timeout',
        reviewCheckout: {
          rootLfsRule: 'unknown',
          reviewRefFetchMs: expect.any(Number),
          checkoutMs: expect.any(Number),
        },
      });
      expect(frame).not.toHaveProperty('reviewCheckout.treeEntryCount');
    });

    it('does not add review checkout diagnostics to an ordinary preparation', async () => {
      const harness = createHarness();

      await harness.manager.prepare(
        routeSpec({
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'feature/one',
        })
      );

      expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.ready' });
      expect(lastFrame(harness.frames)).not.toHaveProperty('reviewCheckout');
    });

    it('does not collect diagnostics when a snapshot restores a review ref', async () => {
      const harness = createHarness(FAST_TIMERS, { hasGit: true });
      harness.setStamp({ allocationId: 'alloc-builder', commit: 'old-commit' });
      harness.setGit(args => {
        if (args[0] === 'show-ref') return result(1);
        if (args[0] === 'rev-parse') return { stdout: 'new-commit\n', stderr: '', exitCode: 0 };
        return result(0);
      });

      await harness.manager.prepare(
        routeSpec({ git: { url: 'https://github.com/acme/repo.git' }, branch: 'refs/pull/12/head' })
      );

      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.ready',
        workspace: 'adopted',
      });
      expect(lastFrame(harness.frames)).not.toHaveProperty('reviewCheckout');
    });

    it('does not collect diagnostics when an ordinary session requests a synthetic ref', async () => {
      const harness = createHarness();

      await harness.manager.prepare(
        routeSpec({
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
        })
      );

      expect(
        harness.gitCalls.some(args => args[0] === 'fetch' && args[3] === 'refs/pull/12/head')
      ).toBe(true);
      expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.ready' });
      expect(lastFrame(harness.frames)).not.toHaveProperty('reviewCheckout');
    });

    it('does not attach checkout diagnostics to a later preparation failure', async () => {
      const harness = createHarness();
      harness.setEnsureRejects(true);

      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
        })
      );

      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.failed',
        step: 'kilo_runtime',
      });
      expect(lastFrame(harness.frames)).not.toHaveProperty('reviewCheckout');
    });

    it.each([
      ['code-review', 'bitbucket', 'plain-token', false],
      ['code-review', 'bitbucket', undefined, false],
      ['code-review', 'bitbucket', 'kbb1.capability', true],
      ['code-review', 'bitbucket', `kcp1.c2FuZGJveA.bitbucket.${'ab12'.repeat(16)}`, true],
      ['code-review', 'bitbucket', `kcp1.c2FuZGJveA.github.${'ab12'.repeat(16)}`, false],
      ['code-review', undefined, 'token', false],
      ['webhook', 'github', 'token', true],
      ['scheduled', 'github', 'token', true],
      ['webhook', 'gitlab', 'token', true],
      ['webhook', 'bitbucket', 'plain-token', false],
      ['cloud-agent', 'github', 'token', false],
      ['cloud-agent-web', 'github', 'token', false],
      ['cloud-agent', 'gitlab', 'token', false],
      ['cloud-agent', 'bitbucket', 'kbb1.capability', false],
      [undefined, 'github', 'token', false],
    ] as const)(
      'gates blobless clone for origin=%s platform=%s token=%s',
      async (createdOnPlatform, platform, token, blobless) => {
        const harness = createHarness();
        await harness.manager.prepare(
          routeSpec({
            createdOnPlatform,
            git: { url: 'https://example.com/acme/repo.git', platform, token },
          })
        );

        const clone = harness.gitCalls.find(args => args[0] === 'clone');
        expect(clone?.includes('--depth=1')).toBe(blobless);
        expect(clone?.includes('--single-branch')).toBe(blobless);
        expect(clone?.includes('--no-tags')).toBe(blobless);
        expect(clone).not.toContain('--no-checkout');
        expect(clone).not.toContain('--filter=blob:none');
        expect(lastFrame(harness.frames)?.type).toBe('session.ready');
      }
    );

    it('keeps all remote branches for webhook clones targeting an explicit non-default branch', async () => {
      const harness = createHarness();
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'webhook',
          branch: 'release/v2',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        })
      );

      const clone = harness.gitCalls.find(args => args[0] === 'clone');
      expect(clone).toContain('--filter=blob:none');
      expect(clone).not.toContain('--single-branch');
      expect(clone).not.toContain('--no-tags');
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });

    it('uses single-branch blobless clone for webhook working-branch sessions and passes managed GitHub checkout args', async () => {
      const harness = createHarness();
      let fetchedWorkingBranch = false;
      harness.setGit(args => {
        if (args[0] === 'show-ref' && args.at(-1) === 'refs/heads/session/kilo-test') {
          return result(1);
        }
        if (args[0] === 'show-ref' && args.at(-1) === 'refs/remotes/origin/session/kilo-test') {
          return fetchedWorkingBranch ? result(0) : result(1);
        }
        if (args.includes('fetch') && args.includes('session/kilo-test')) {
          fetchedWorkingBranch = true;
          return result(0);
        }
        return result(0);
      });
      const token = `kcp1.c2FuZGJveA.github.${'ab12'.repeat(16)}`;
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'webhook',
          branch: 'session/kilo-test',
          branchMode: 'working',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github', token },
        })
      );

      const clone = harness.gitCalls.find(args => args.includes('clone'));
      expect(clone).toContain('--depth=1');
      expect(clone).toContain('--single-branch');
      expect(clone).toContain('--no-tags');
      expect(harness.gitCalls).toContainEqual([
        'config',
        'remote.origin.fetch',
        '+refs/heads/*:refs/remotes/origin/*',
      ]);
      expect(harness.gitCalls).toContainEqual(['config', '--unset', 'remote.origin.tagOpt']);
      expect(
        harness.gitCalls.some(
          args =>
            args.includes('fetch') &&
            args.includes('--no-tags') &&
            args.includes('origin') &&
            args.includes('session/kilo-test')
        )
      ).toBe(true);
      const checkout = harness.gitCalls.find(args => args.includes('checkout'));
      expect(checkout).toContain('http.https://github.com/.proactiveAuth=basic');
      expect(checkout).toContain('http.https://github.com/.followRedirects=false');
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });

    it('fails closed when probing a remote working branch fails with a network error after single-branch clone', async () => {
      const harness = createHarness();
      harness.setGit(args => {
        if (args[0] === 'show-ref') {
          return result(1);
        }
        if (args.includes('fetch') && args.includes('session/kilo-resumed')) {
          return result(128, 'fatal: unable to access: Could not resolve host');
        }
        return result(0);
      });
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'webhook',
          branch: 'session/kilo-resumed',
          branchMode: 'working',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        })
      );
      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.failed',
        subtype: 'git_network_failed',
      });
    });

    it('creates a fresh local working branch when remote probe reports missing ref after single-branch clone', async () => {
      const harness = createHarness();
      harness.setGit(args => {
        if (args[0] === 'show-ref') return result(1);
        if (args.includes('fetch') && args.includes('session/kilo-fresh')) {
          return result(128, "fatal: couldn't find remote ref session/kilo-fresh");
        }
        return result(0);
      });
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'webhook',
          branch: 'session/kilo-fresh',
          branchMode: 'working',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        })
      );
      expect(harness.gitCalls).toContainEqual([
        'checkout',
        '--progress',
        '-b',
        'session/kilo-fresh',
      ]);
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });

    it('probes the remote working branch on an unstamped retry that reuses an existing single-branch repository', async () => {
      const harness = createHarness(FAST_TIMERS, { hasGit: true });
      let fetchedWorkingBranch = false;
      harness.setGit(args => {
        if (args[0] === 'show-ref' && args.at(-1) === 'refs/heads/session/kilo-retry') {
          return result(1);
        }
        if (args[0] === 'show-ref' && args.at(-1) === 'refs/remotes/origin/session/kilo-retry') {
          return fetchedWorkingBranch ? result(0) : result(1);
        }
        if (args.includes('fetch') && args.includes('session/kilo-retry')) {
          fetchedWorkingBranch = true;
          return result(0);
        }
        return result(0);
      });
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'webhook',
          branch: 'session/kilo-retry',
          branchMode: 'working',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        })
      );
      expect(fetchedWorkingBranch).toBe(true);
      expect(harness.gitCalls).toContainEqual([
        'checkout',
        '--progress',
        '-b',
        'session/kilo-retry',
        '--track',
        'origin/session/kilo-retry',
      ]);
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });

    it('keeps non-review synthetic-ref clones unchanged', async () => {
      const harness = createHarness();
      const spec = routeSpec({
        git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        branch: 'refs/pull/12/head',
      });
      await harness.manager.prepare(spec);
      expect(harness.gitCalls[0]).toEqual([
        'clone',
        '--progress',
        '--',
        'https://github.com/acme/repo.git',
        spec.directory,
      ]);
    });

    it('retries a rejected filter once without it on explicit-branch blobless clones', async () => {
      const harness = createHarness();
      const spec = routeSpec({
        createdOnPlatform: 'webhook',
        git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        branch: 'release/v2',
      });
      let clones = 0;
      harness.setGit(args => {
        if (args[0] !== 'clone') return result(0);
        clones++;
        if (clones === 1) return result(128, 'fatal: server does not support filter');
        return result(0);
      });

      await harness.manager.prepare(spec);

      const cloneCalls = harness.gitCalls.filter(args => args[0] === 'clone');
      expect(cloneCalls).toHaveLength(2);
      expect(cloneCalls[0]).toContain('--filter=blob:none');
      expect(cloneCalls[1]).not.toContain('--filter=blob:none');
      expect(harness.gitCalls).not.toContainEqual(['config', '--get', 'remote.origin.promisor']);
      expect(harness.logs.some(line => line.includes('mode=blobless_fallback attempts=2'))).toBe(
        true
      );
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });

    it('falls back to plain deepen when server rejects --filter=blob:none during bitmap deepen', async () => {
      const harness = createHarness();
      const deepenCalls: string[][] = [];
      harness.setGit(args => {
        if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') {
          return { ...result(0), stdout: 'true\n' };
        }
        if (args.includes('--deepen=200')) {
          deepenCalls.push(args);
          return args.includes('--filter=blob:none')
            ? result(128, 'fatal: filtering not recognized by server')
            : result(0);
        }
        return result(0);
      });
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          branch: 'refs/pull/12/head',
        })
      );
      expect(deepenCalls).toHaveLength(2);
      expect(deepenCalls[0]).toContain('--filter=blob:none');
      expect(deepenCalls[1]).not.toContain('--filter=blob:none');
      expect(harness.logs.some(line => line.includes('mode=blobless_fallback attempts=1'))).toBe(
        true
      );
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });

    it('does not repeat the filter fallback when the full clone also rejects it', async () => {
      const harness = createHarness();
      harness.setClone(result(128, 'fatal: server does not support filter'));
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'webhook',
          branch: 'release/v2',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        })
      );
      expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(2);
      expect(lastFrame(harness.frames)?.type).toBe('session.failed');
    });

    it('keeps the full-clone fallback on later network retries', async () => {
      const harness = createHarness();
      let clones = 0;
      harness.setGit(args => {
        if (args[0] !== 'clone') return result(0);
        clones++;
        if (clones === 1) return result(128, 'fatal: server does not support filter');
        if (clones === 2) return result(128, 'fatal: unable to access: Connection reset by peer');
        return result(0);
      });
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'webhook',
          branch: 'release/v2',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        })
      );
      const cloneCalls = harness.gitCalls.filter(args => args[0] === 'clone');
      expect(cloneCalls).toHaveLength(3);
      expect(cloneCalls[0]).toContain('--filter=blob:none');
      for (const args of cloneCalls.slice(1)) expect(args).not.toContain('--filter=blob:none');
      expect(harness.logs.some(line => line.includes('mode=blobless_fallback attempts=3'))).toBe(
        true
      );
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });

    it('does not restart the clone budget for a filter fallback', async () => {
      const harness = createHarness(TIMEOUT_TIMERS);
      let clones = 0;
      let signal: AbortSignal | undefined;
      harness.setGit(async (args, options) => {
        if (args[0] !== 'clone') return result(0);
        clones++;
        signal = options?.signal;
        if (clones === 1) return result(128, 'fatal: server does not support filter');
        const deferred = Promise.withResolvers<ExecResult>();
        options?.signal?.addEventListener(
          'abort',
          () => deferred.resolve(result(128, 'filter rejected')),
          { once: true }
        );
        return deferred.promise;
      });
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'webhook',
          branch: 'release/v2',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        })
      );
      expect(signal?.aborted).toBe(true);
      expect(clones).toBe(2);
      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.failed',
        subtype: 'git_clone_timeout',
      });
    });

    it.each([
      result(
        128,
        "fatal: destination path '/workspace/filter-repo' already exists and is not an empty directory."
      ),
      { ...result(1, 'filter not supported'), terminationReason: 'hard_timeout' as const },
    ])(
      'does not fallback or remove files for an unrelated or terminated failure',
      async failure => {
        const harness = createHarness();
        harness.setClone(failure);
        await harness.manager.prepare(
          routeSpec({
            createdOnPlatform: 'code-review',
            git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
          })
        );
        expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(1);
        expect(lastFrame(harness.frames)?.type).toBe('session.failed');
      }
    );

    it.each([
      result(1),
      { ...result(0), stdout: 'false\n' },
      result(0, 'warning: filtering not recognized by server, ignoring'),
    ])('reports a full clone when promisor is not true', async promisor => {
      const harness = createHarness();
      harness.setGit(args => (args[0] === 'config' && args[1] === '--get' ? promisor : result(0)));
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url: 'https://github.com/acme/repo.git', platform: 'github' },
        })
      );
      expect(harness.logs.some(line => line.includes('mode=full attempts=1'))).toBe(true);
      expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(1);
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });
  });

  it('reports live clone progress and clone retries as step details', async () => {
    const harness = createHarness();
    let clones = 0;
    harness.setGit((args, options) => {
      if (args[0] !== 'clone') return result(0);
      clones += 1;
      if (clones === 1) return result(128, 'fatal: unable to access: Could not resolve host');
      options?.onOutput?.('stderr', 'Receiving objects:  45% (450/1000)\r');
      return result(0);
    });
    const spec = routeSpec({ git: { url: 'https://github.com/acme/repo.git', token: 'git-1' } });

    await harness.manager.prepare(spec);

    const details = harness.frames.flatMap(frame =>
      frame.type === 'session.progress' && frame.detail !== undefined
        ? [{ step: frame.step, detail: frame.detail }]
        : []
    );
    expect(details).toEqual([
      { step: 'clone', detail: 'Retrying clone (attempt 2 of 3)' },
      { step: 'clone', detail: 'Cloning repository... Receiving objects: 45%' },
    ]);
    for (const frame of harness.frames) controlPlaneWrapperFrameSchema.parse(frame);
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'cloned',
    });
  });

  it('fails the clone step with the classified git subtype', async () => {
    const harness = createHarness();
    harness.setClone(
      result(128, 'fatal: Authentication failed for https://github.com/acme/repo.git')
    );
    const spec = routeSpec({ git: { url: 'https://github.com/acme/repo.git' } });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      step: 'clone',
      subtype: 'git_authentication_failed',
    });
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
  });

  it('logs bounded git failure provenance on the failure line without changing the frame or retries', async () => {
    const harness = createHarness();
    harness.setClone(
      result(
        128,
        "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 429"
      )
    );
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git', token: 'managed-alias', platform: 'github' },
    });

    await harness.manager.prepare(spec);

    const failureLog = harness.logs.find(line => line.includes('control-plane prepare failed'));
    expect(failureLog).toContain(
      'matcher=git_rate_limited http=429 operation=clone route=managed termination=nonzero_exit'
    );
    expect(failureLog).not.toContain('github.com');
    // Classification, retry count and the wire frame are unchanged.
    expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(3);
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      step: 'clone',
      subtype: 'git_rate_limited',
    });
  });

  it('retries a remote 5xx clone refusal within the existing budget and completes', async () => {
    const harness = createHarness();
    let clones = 0;
    harness.setGit(args => {
      if (args[0] !== 'clone') return result(0);
      clones += 1;
      return clones < 3
        ? result(
            128,
            "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 503"
          )
        : result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git', token: 'managed-alias', platform: 'github' },
    });

    await harness.manager.prepare(spec);

    expect(clones).toBe(3);
    expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    expect(harness.logs.some(line => line.includes('attempts=3'))).toBe(true);
    expect(
      harness.logs.some(line =>
        line.includes('operation=clone attempt=2 of=3 subtype=git_remote_server_error')
      )
    ).toBe(true);
  });

  it('names a persistent remote 5xx clone refusal instead of an unknown setup failure', async () => {
    const harness = createHarness();
    harness.setClone(
      result(
        128,
        "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 503"
      )
    );
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git', token: 'managed-alias', platform: 'github' },
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(3);
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      step: 'clone',
      subtype: 'git_remote_server_error',
    });
    expect(lastFrame(harness.frames)).not.toHaveProperty('gitFailure');
    const failureLog = harness.logs.find(line => line.includes('control-plane prepare failed'));
    expect(failureLog).toContain(
      'matcher=git_remote_server_error http=503 operation=clone route=managed termination=nonzero_exit'
    );
  });

  it('reports the closed classifier evidence for an unmatched clone refusal', async () => {
    const harness = createHarness();
    harness.setClone(
      result(
        128,
        "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 404"
      )
    );
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git', token: 'managed-alias', platform: 'github' },
    });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      step: 'clone',
      subtype: 'workspace_setup_unknown',
      gitFailure: {
        matcher: 'unmatched',
        operation: 'clone',
        route: 'managed',
        termination: 'nonzero_exit',
        httpStatus: 404,
        errorClass: 'repository_not_found',
      },
    });
    // A 4xx stays outside the retry budget: exactly one clone attempt.
    expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(1);
    // The frame must pass the strict wire schema the Sandbox DO parses.
    for (const frame of harness.frames) controlPlaneWrapperFrameSchema.parse(frame);
  });

  it('omits the classifier evidence when the Worker did not echo the capability', async () => {
    const harness = createHarness(FAST_TIMERS, { supportsGitFailureEvidence: false });
    harness.setClone(
      result(
        128,
        "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 404"
      )
    );
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git', token: 'managed-alias', platform: 'github' },
    });

    await harness.manager.prepare(spec);

    // Exactly the frame the worker received before the evidence existed: the
    // strict schema of a rolled-back Worker would otherwise drop the failure.
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      step: 'clone',
      subtype: 'workspace_setup_unknown',
    });
    expect(
      harness.logs.some(line => line.includes('matcher=unmatched http=404 operation=clone'))
    ).toBe(true);
  });

  it('reports the closed classifier evidence for an unmatched checkout lookup', async () => {
    const harness = createHarness();
    harness.setGit(args =>
      args[0] === 'show-ref'
        ? result(128, 'fatal: not a git repository (or any of the parent directories): .git')
        : result(0)
    );
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git', token: 'managed-alias', platform: 'github' },
    });

    await harness.manager.prepare(spec);

    // The lookup rewrap copies the evidence; a dropped copy would omit the field.
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      step: 'checkout',
      subtype: 'workspace_setup_unknown',
      gitFailure: {
        matcher: 'unmatched',
        operation: 'checkout',
        route: 'managed',
        termination: 'nonzero_exit',
        errorClass: 'local_worktree',
      },
    });
    for (const frame of harness.frames) controlPlaneWrapperFrameSchema.parse(frame);
  });

  it('names the inactivity timeout class on the failure line for a silent review-ref fetch', async () => {
    const harness = createHarness();
    const fetchOptions: ProcessOptions[] = [];
    harness.setGit((args, options) => {
      if (args[0] === 'config') return { ...result(0), stdout: 'true\n' };
      if (args[0] === 'fetch') {
        fetchOptions.push(options ?? {});
        return { stdout: '', stderr: '', exitCode: 124, terminationReason: 'inactivity_timeout' };
      }
      return result(0);
    });
    const spec = routeSpec({
      createdOnPlatform: 'code-review',
      git: { url: 'https://github.com/acme/repo.git', platform: 'github', token: 'git-1' },
      branch: 'refs/pull/12/head',
    });

    await harness.manager.prepare(spec);

    // A review-ref fetch is the git call that runs under the inactivity timer;
    // a plain clone only has the preparation deadline.
    expect(fetchOptions[0]).toMatchObject({
      inactivityTimeoutMs: 120_000,
      hardTimeoutMs: 300_000,
    });
    const failureLog = harness.logs.find(line => line.includes('control-plane prepare failed'));
    expect(failureLog).toContain(
      'matcher=timeout http=none operation=checkout route=managed termination=inactivity_timeout'
    );
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'checkout',
      subtype: 'git_checkout_timeout',
    });
  });

  it('fails clone on timeout with the git_clone_timeout subtype', async () => {
    const harness = createHarness(TIMEOUT_TIMERS);
    harness.setClone(() => new Promise<ExecResult>(() => undefined));
    const spec = routeSpec({ git: { url: 'https://github.com/acme/repo.git' } });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'clone',
      subtype: 'git_clone_timeout',
    });
  });

  it('checks out a working branch that has no origin ref instead of forcing origin/<branch>', async () => {
    // A real repo: the branch does not exist locally and has no origin ref, so
    // `checkout -B <b> origin/<b>` fails while `checkout -b <b>` succeeds.
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'show-ref') return result(1);
      if (args[0] === 'checkout' && args.includes('-B')) {
        return result(128, 'fatal: invalid reference: origin/session/scope-1');
      }
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branch: 'session/scope-1',
      branchMode: 'working',
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls).toContainEqual(['checkout', '--progress', '-b', 'session/scope-1']);
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'cloned',
    });
    expect(harness.gitCalls).not.toContainEqual([
      'checkout',
      '--progress',
      '-B',
      'session/scope-1',
      'origin/session/scope-1',
    ]);
  });

  it('tracks a working branch that exists on origin', async () => {
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'show-ref' && args[3]?.startsWith('refs/heads/')) return result(1);
      if (args[0] === 'show-ref' && args[3]?.startsWith('refs/remotes/')) return result(0);
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branch: 'feature',
      branchMode: 'working',
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls).toContainEqual([
      'checkout',
      '--progress',
      '-b',
      'feature',
      '--track',
      'origin/feature',
    ]);
  });

  it('checks out the repository default branch without creating the session branch', async () => {
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
      }
      // The clone already created the local default branch.
      if (args[0] === 'show-ref' && args[3] === 'refs/heads/main') return result(0);
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branchMode: 'default',
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls).toContainEqual([
      'symbolic-ref',
      '--quiet',
      'refs/remotes/origin/HEAD',
    ]);
    expect(harness.gitCalls).toContainEqual(['checkout', '--progress', 'main']);
    expect(harness.gitCalls).not.toContainEqual([
      'checkout',
      '--progress',
      '-B',
      'session/scope-1',
      'origin/session/scope-1',
    ]);
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'cloned',
    });
  });

  it('reports a default branch the remote head does not name', async () => {
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'symbolic-ref') return result(128, 'fatal: ref HEAD is not a symbolic ref');
      if (args[0] === 'remote') return result(128, 'fatal: could not read from remote');
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branchMode: 'default',
    });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'checkout',
      subtype: 'git_branch_missing',
    });
  });

  it('reports a requested branch the fresh clone does not advertise', async () => {
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'show-ref' && args[3] === 'refs/remotes/origin/feature/one') return result(1);
      // One dot per advertised branch: the clone has three of them.
      if (args[0] === 'for-each-ref') return { stdout: '.\n.\n.\n', stderr: '', exitCode: 0 };
      if (args[0] === 'checkout') {
        return result(
          128,
          "fatal: 'origin/feature/one' is not a commit and a branch 'feature/one' cannot be created from it"
        );
      }
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://gitlab.com/acme/repo.git', platform: 'gitlab' },
      branch: 'feature/one',
    });

    await harness.manager.prepare(spec);

    // The missing ref is named at the choice that needs it; the unmatched
    // checkout message never becomes the subtype. The clone's own ref count
    // travels with the failure and no ref name is read.
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'checkout',
      subtype: 'git_branch_missing',
      remoteBranchRefCount: 3,
    });
    expect(harness.gitCalls).toContainEqual([
      'for-each-ref',
      '--format=.',
      '--exclude=refs/remotes/origin/HEAD',
      'refs/remotes/origin',
    ]);
    expect(harness.gitCalls.some(args => args[0] === 'checkout')).toBe(false);
  });

  it('keeps the missing-branch subtype when the clone ref count cannot be read', async () => {
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'show-ref' && args[3] === 'refs/remotes/origin/feature/one') return result(1);
      if (args[0] === 'for-each-ref') return result(128, 'fatal: not a git repository');
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://gitlab.com/acme/repo.git', platform: 'gitlab' },
      branch: 'feature/one',
    });

    await harness.manager.prepare(spec);

    const frame = lastFrame(harness.frames);
    expect(frame).toMatchObject({
      type: 'session.failed',
      step: 'checkout',
      subtype: 'git_branch_missing',
    });
    expect(frame).not.toHaveProperty('remoteBranchRefCount');
  });

  it('checks out a requested branch the fresh clone advertises', async () => {
    const harness = createHarness();
    const spec = routeSpec({
      git: { url: 'https://gitlab.com/acme/repo.git', platform: 'gitlab' },
      branch: 'feature/one',
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls).toContainEqual([
      'show-ref',
      '--verify',
      '--quiet',
      'refs/remotes/origin/feature/one',
    ]);
    expect(harness.gitCalls.filter(args => args[0] === 'checkout')).toEqual([
      ['checkout', '--progress', '-B', 'feature/one', 'origin/feature/one'],
    ]);
    // The ref count belongs to the failure path only.
    expect(harness.gitCalls.some(args => args[0] === 'for-each-ref')).toBe(false);
    expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.ready' });
  });

  it('creates a stacked branch from the exact base SHA with --no-track', async () => {
    const harness = createHarness();
    const baseSha = 'a'.repeat(40);
    harness.setGit(args => {
      if (args[0] === 'show-ref') {
        return args[3]?.startsWith('refs/remotes/origin/feat/parent') ? result(0) : result(1);
      }
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branch: 'kilo/stacked',
      branchMode: 'working',
      baseBranch: 'feat/parent',
      baseSha,
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls).toContainEqual(['fetch', '--no-tags', 'origin', 'feat/parent']);
    expect(harness.gitCalls).toContainEqual([
      'merge-base',
      '--is-ancestor',
      baseSha,
      'refs/remotes/origin/feat/parent',
    ]);
    expect(harness.gitCalls).toContainEqual([
      'checkout',
      '--progress',
      '-b',
      'kilo/stacked',
      '--no-track',
      baseSha,
    ]);
    // Never track the parent: otherwise auto-commit pushes to the base branch.
    expect(harness.gitCalls).not.toContainEqual([
      'checkout',
      '--progress',
      '-b',
      'kilo/stacked',
      '--track',
      'origin/feat/parent',
    ]);
    expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.ready' });
  });

  it('fails non-retryably when the stacked base branch has not been pushed', async () => {
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'show-ref') return result(1);
      if (args[0] === 'fetch') return result(128, "fatal: couldn't find remote ref feat/parent");
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branch: 'kilo/stacked',
      branchMode: 'working',
      baseBranch: 'feat/parent',
      baseSha: 'a'.repeat(40),
    });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'checkout',
      subtype: 'base_branch_missing',
    });
  });

  it('fails retryably when the recorded base SHA left the base branch', async () => {
    const harness = createHarness();
    harness.setGit(args => {
      if (args[0] === 'show-ref') {
        return args[3]?.startsWith('refs/remotes/origin/feat/parent') ? result(0) : result(1);
      }
      if (args[0] === 'merge-base') return result(1);
      return result(0);
    });
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branch: 'kilo/stacked',
      branchMode: 'working',
      baseBranch: 'feat/parent',
      baseSha: 'a'.repeat(40),
    });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'checkout',
      subtype: 'base_branch_changed',
    });
  });

  it('classifies a rebuilt stacked workspace with a rewritten base as terminal stale', () => {
    expect(stackedBaseMismatchError('feat/parent', true)).toMatchObject({
      subtype: 'base_branch_stale',
      retryable: false,
    });
    expect(stackedBaseMismatchError('feat/parent', false)).toMatchObject({
      subtype: 'base_branch_changed',
      retryable: true,
    });
  });

  it('fetches a synthetic review ref through the review-ref path', async () => {
    const harness = createHarness();
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branch: 'refs/pull/12/head',
    });

    await harness.manager.prepare(spec);

    expect(
      harness.gitCalls.some(args => args[0] === 'fetch' && args[3] === 'refs/pull/12/head')
    ).toBe(true);
  });

  it('reports a checkout failure with the checkout step, not clone', async () => {
    const harness = createHarness();
    harness.setGit(args =>
      args[0] === 'checkout' ? result(128, 'fatal: checkout failed') : result(0)
    );
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      branch: 'main',
    });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.failed', step: 'checkout' });
    const checkoutLine = harness.nativeDiagnostics.find(
      entry =>
        entry.event === 'wrapper.lifecycle' &&
        entry.fields.phase === 'prepare_failed' &&
        entry.fields.preparationStep === 'checkout'
    );
    expect(checkoutLine).toBeDefined();
    expect(checkoutLine?.fields).not.toHaveProperty('detail');
    expect(harness.nativeDiagnostics.some(entry => entry.fields.phase === 'session_ready')).toBe(
      false
    );
  });

  it('reports a Kilo session timeout with the kilo_import_timeout subtype', async () => {
    const harness = createHarness(TIMEOUT_TIMERS);
    harness.setSessionExistsHung(true);
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'kilo_session',
      subtype: 'kilo_import_timeout',
    });
    // The native owner line carries the closed step and subtype, never the error text.
    expect(harness.nativeDiagnostics).toContainEqual({
      event: 'wrapper.lifecycle',
      fields: {
        phase: 'prepare_failed',
        preparationStep: 'kilo_session',
        subtype: 'kilo_import_timeout',
      },
    });
  });

  it('does not retry or advertise a retry when session import rejects the configuration', async () => {
    const harness = createHarness();
    harness.setSessionExists(false);
    harness.setEnsureSessionError(
      new InvalidKiloConfigurationError('Kilo configuration is too large')
    );
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(harness.ensureSessionCalls()).toBe(1);
    expect(harness.frames.filter(frame => frame.type === 'session.restore_attempt')).toEqual([
      expect.objectContaining({ attempt: 1, willRetry: false }),
    ]);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'kilo_session',
      reason: 'invalid_configuration',
    });
  });

  it('reports a permanent ruleset failure with the session-import subtype', async () => {
    const harness = createHarness();
    harness.setSessionExists(false);
    const spec = routeSpec();
    harness.setEnsureSessionError(
      new SessionRulesetNotAppliedError(spec.kiloSessionId, new Error('ruleset was refused'))
    );

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      step: 'kilo_session',
      subtype: 'kilo_import_failed',
    });
    expect(harness.frames.filter(frame => frame.type === 'session.failed')).toHaveLength(1);
    // A permanent ruleset failure is not retried: the second attempt would find
    // the committed record and return before applying the rules.
    expect(harness.ensureSessionCalls()).toBe(1);
  });

  it('retries an unverified ruleset failure and reports the session-import subtype', async () => {
    const harness = createHarness();
    harness.setSessionExists(false);
    const spec = routeSpec();
    harness.setEnsureSessionError(
      new SessionRulesetUnverifiedError(spec.kiloSessionId, new Error('marker read refused'))
    );

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      step: 'kilo_session',
      subtype: 'kilo_import_failed',
    });
    expect(harness.frames.filter(frame => frame.type === 'session.failed')).toHaveLength(1);
    // The wrapper wrote nothing, so a retried step re-reads the same durable
    // state and can succeed. The step gets its one retry, so two attempts run.
    expect(harness.ensureSessionCalls()).toBe(2);
    expect(harness.frames.filter(frame => frame.type === 'session.restore_attempt')).toEqual([
      expect.objectContaining({
        outcome: 'fallback',
        reason: 'not_found',
        attempt: 1,
        willRetry: true,
      }),
      expect.objectContaining({
        outcome: 'fallback',
        reason: 'not_found',
        attempt: 2,
        willRetry: false,
      }),
    ]);
  });

  it('projects one session_ready line per ready emit, with the session id and no directory', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    const first = harness.nativeDiagnostics.filter(
      entry => entry.event === 'wrapper.lifecycle' && entry.fields.phase === 'session_ready'
    );
    expect(first).toEqual([
      { event: 'wrapper.lifecycle', fields: { phase: 'session_ready', sessionId: spec.sessionId } },
    ]);
    expect(JSON.stringify(first[0]?.fields)).not.toContain(spec.directory);

    // A re-prepare ready is a new line, not a latched one.
    await harness.manager.prepare({ ...spec, attemptId: 'attempt-2' });
    const ready = harness.nativeDiagnostics.filter(entry => entry.fields.phase === 'session_ready');
    expect(ready).toHaveLength(2);
    expect(harness.nativeDiagnostics.some(entry => entry.fields.phase === 'prepare_failed')).toBe(
      false
    );
  });

  it('reports preparingCount and sessionCount from the owner maps', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    const spec = routeSpec();
    expect(harness.manager.preparingCount()).toBe(0);
    expect(harness.manager.sessionCount()).toBe(0);

    const running = harness.manager.prepare(spec);
    await entered.promise;
    expect(harness.manager.isPreparing()).toBe(true);
    expect(harness.manager.preparingCount()).toBe(1);
    expect(harness.manager.sessionCount()).toBe(0);

    resume.resolve();
    await running;
    expect(harness.manager.isPreparing()).toBe(false);
    expect(harness.manager.preparingCount()).toBe(0);
    // An idle prepared session still counts.
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(true);
    expect(harness.manager.sessionCount()).toBe(1);

    harness.manager.release(spec.sessionId);
    expect(harness.manager.sessionCount()).toBe(0);
  });

  it('publishes setup command bodies only after redaction', async () => {
    const harness = createHarness();
    await harness.manager.prepare(
      routeSpec({
        setupCommands: [
          "npm config set //registry.npmjs.org/:_authToken 'inline-token-canary'",
          'curl -u user:inline-password-canary https://example.com',
        ],
      })
    );

    const started = harness.frames.flatMap(frame =>
      frame.type === 'session.events'
        ? frame.events.filter(event => event.type === 'session.setup.started')
        : []
    );
    expect(started.map(event => event.properties)).toEqual([
      {
        command: 1,
        commandCount: 2,
        kind: 'session_setup',
        commandText: 'npm config set //registry.npmjs.org/:_authToken [REDACTED]',
      },
      {
        command: 2,
        commandCount: 2,
        kind: 'session_setup',
        commandText: 'curl -u [REDACTED] https://example.com',
      },
    ]);
    expect(JSON.stringify(harness.frames)).not.toContain('inline-token-canary');
    expect(JSON.stringify(harness.frames)).not.toContain('inline-password-canary');
    expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.ready' });
  });

  it('reports a failing session setup command non-fatally and continues', async () => {
    const harness = createHarness();
    harness.setSetupResult(result(1, 'command failed'));
    const spec = routeSpec({ setupCommands: ['exit 1'] });

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.ready',
      commandFailures: [
        {
          kind: 'session_setup',
          index: 1,
          commandText: 'exit 1',
          exitCode: 1,
        },
      ],
    });
    expect(controlPlaneWrapperFrameSchema.safeParse(lastFrame(harness.frames)).success).toBe(true);
  });

  it('bounds setup commands with the 5-minute inactivity and 8-minute hard timeout', async () => {
    const runProcess = spyOn(processUtils, 'runProcess').mockImplementation(async () => result(0));
    try {
      const manager = createPreparationManager({
        timers: FAST_TIMERS,
        allocationId: 'allocation-test',
        emit: () => undefined,
        runtimes: {
          ensure: async () =>
            ({
              open: async () => true,
            }) as unknown as HarnessClient,
          installCredentials: async () => undefined,
          isUnavailable: () => false,
          getLiveClient: () => undefined,
          remove: () => undefined,
          release: () => undefined,
        },
        inheritedEnv: {},
        homeRoots: homeRootsFor('/tmp/prepare-test-homes'),
        hasGit: async () => false,
        readStamp: async () => null,
        writeStamp: async () => undefined,
        mkdir: async () => undefined,
        configureGitAuthor: async () => undefined,
      });

      await manager.prepare(routeSpec({ setupCommands: ['pnpm install'] }));

      expect(runProcess).toHaveBeenCalledWith(
        'bash',
        ['-e', '-o', 'pipefail', '-c', 'pnpm install'],
        expect.objectContaining({
          inactivityTimeoutMs: 300_000,
          hardTimeoutMs: 480_000,
        })
      );
    } finally {
      runProcess.mockRestore();
    }
  });

  it('logs distinct setup failure diagnostics with the configured limits', async () => {
    const cases = [
      { terminationReason: 'hard_timeout', code: 124 },
      { terminationReason: 'inactivity_timeout', code: 124 },
      { terminationReason: 'abort', code: 124 },
      { terminationReason: undefined, code: 1 },
    ] as const;

    for (const testCase of cases) {
      const harness = createHarness();
      harness.setSetupResult({
        stdout: 'STDOUT_LEAK_CANARY',
        stderr: 'STDERR_LEAK_CANARY',
        exitCode: testCase.code,
        terminationReason: testCase.terminationReason,
      });

      await harness.manager.prepare(routeSpec({ setupCommands: ['secret-command'] }));

      const failureLog =
        harness.logs.find(line => line.includes('control-plane session_setup command failed')) ??
        '';
      expect(failureLog).toContain(`terminationReason=${testCase.terminationReason ?? 'nonzero'}`);
      expect(failureLog).toContain('attemptId=attempt-1');
      expect(failureLog).toContain('kind=session_setup');
      expect(failureLog).toContain('index=1 count=1');
      expect(failureLog).toContain('inactivityTimeoutMs=300000 hardTimeoutMs=480000');
      expect(failureLog).not.toContain('secret-command');
      expect(failureLog).not.toContain('STDOUT_LEAK_CANARY');
      expect(failureLog).not.toContain('STDERR_LEAK_CANARY');
      const finished = harness.frames
        .flatMap(frame => (frame.type === 'session.events' ? frame.events : []))
        .find(event => event.type === 'session.setup.finished');
      expect(finished?.properties).toMatchObject({
        kind: 'session_setup',
        exitCode: testCase.code,
      });
      if (testCase.terminationReason === undefined) {
        expect(finished?.properties).not.toHaveProperty('terminationReason');
      } else {
        expect(finished?.properties).toMatchObject({
          terminationReason: testCase.terminationReason,
        });
      }
      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.ready',
        commandFailures: [
          {
            kind: 'session_setup',
            index: 1,
            commandText: 'secret-command',
            exitCode: testCase.code,
            ...(testCase.terminationReason === undefined
              ? {}
              : { terminationReason: testCase.terminationReason }),
          },
        ],
      });
    }
  });

  it('runs environment build commands only in the environment build', async () => {
    const harness = createHarness();
    const spec = routeSpec({
      git: { url: REPO },
      setupCommands: ['env-build', 'session-setup'],
      environmentSetupCommandCount: 1,
      startCommands: ['serve'],
    });

    await harness.manager.prepare(spec);

    expect(harness.setupCalls).toEqual(['session-setup', 'serve']);
    const started = harness.frames.flatMap(frame =>
      frame.type === 'session.events'
        ? frame.events.filter(event => event.type === 'session.setup.started')
        : []
    );
    expect(started.map(event => event.properties)).toEqual([
      { command: 1, commandCount: 1, kind: 'session_setup', commandText: 'session-setup' },
      { command: 1, commandCount: 1, kind: 'start', commandText: 'serve' },
    ]);
  });

  it('reports the redacted last output of a failed start command', async () => {
    const harness = createHarness();
    harness.setSetupResult(result(2));
    harness.setSetupOutput(onOutput => {
      onOutput('stdout', 'first line\n');
      onOutput('stderr', 'last line with secret-canary\n');
    });

    await harness.manager.prepare(
      routeSpec({
        startCommands: ['serve'],
        env: { TOKEN: 'secret-canary' },
        secretEnvKeys: ['TOKEN'],
      })
    );

    const failures = (
      lastFrame(harness.frames) as Extract<ControlPlaneWrapperFrame, { type: 'session.ready' }>
    ).commandFailures;
    expect(failures).toEqual([
      expect.objectContaining({
        kind: 'start',
        index: 1,
        commandText: 'serve',
        exitCode: 2,
        elapsedMs: expect.any(Number),
        outputTail: 'first line\nlast line with [REDACTED]\n',
      }),
    ]);
    expect(JSON.stringify(harness.frames)).not.toContain('secret-canary');
  });

  it('creates the Kilo session when the ingest export is missing', async () => {
    const harness = createHarness();
    harness.setSessionExists(false);
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toEqual({ type: 'session.ready', sessionId: spec.sessionId });
    // The legacy ingest export is always attempted; a 404 means there is no
    // history to restore, so the route creates the Kilo session.
    expect(harness.restoreCalls()).toBe(1);
    expect(harness.ensureSessionCalls()).toBe(1);
    expect(harness.frames.filter(frame => frame.type === 'session.restore_attempt')).toEqual([
      expect.objectContaining({
        outcome: 'fallback',
        reason: 'not_found',
        durationMs: expect.any(Number),
        attempt: 1,
        willRetry: false,
      }),
    ]);
  });

  it('restores from the legacy ingest export when the session is missing', async () => {
    const harness = createHarness();
    harness.setSessionExists(false);
    harness.setRestore(async () => ({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 0, skipped: 0, total: 0 },
    }));
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toEqual({ type: 'session.ready', sessionId: spec.sessionId });
    expect(harness.ensureSessionCalls()).toBe(0);
    expect(harness.restoreCalls()).toBe(1);
  });

  it('fails the route when the restore fails with a non-404 error', async () => {
    const harness = createHarness();
    harness.setSessionExists(false);
    harness.setRestore(async () => ({
      ok: false,
      code: 502,
      error: 'download failed status=401',
      step: 'download',
      subtype: 'kilo_import_failed',
    }));
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      sessionId: spec.sessionId,
      reason: 'workspace_setup_failed',
      subtype: 'kilo_import_failed',
    });
    expect(harness.ensureSessionCalls()).toBe(0);
    expect(harness.frames.filter(frame => frame.type === 'session.restore_attempt')).toEqual([
      expect.objectContaining({
        outcome: 'failed',
        reason: 'download',
        attempt: 1,
        willRetry: true,
      }),
      expect.objectContaining({
        outcome: 'failed',
        reason: 'download',
        attempt: 2,
        willRetry: false,
      }),
    ]);
  });

  it('logs an incomplete restore and completes preparation', async () => {
    const harness = createHarness();
    harness.setSessionExists(false);
    harness.setRestore(async () => ({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: {
        applied: 1,
        skipped: 1,
        total: 2,
        skippedDiffs: [{ file: 'a.ts', reason: 'conflict' }],
      },
    }));
    const spec = routeSpec();

    await harness.manager.prepare(spec);

    expect(harness.logs).toContain(
      `bootstrap restore incomplete kiloSessionId=${spec.kiloSessionId} skipped=1 total=2 reasons=conflict paths=a.ts`
    );
    expect(harness.frames.filter(frame => frame.type === 'session.restore_attempt')).toEqual([
      expect.objectContaining({ outcome: 'partial', attempt: 1, willRetry: false }),
    ]);
    expect(lastFrame(harness.frames)).toEqual({ type: 'session.ready', sessionId: spec.sessionId });
  });

  it('uses the existing Kilo session without restoring', async () => {
    const harness = createHarness();
    let restoreCalls = 0;
    harness.setRestore(async () => {
      restoreCalls += 1;
      return {
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 0, skipped: 0, total: 0 },
      };
    });

    await harness.manager.prepare(routeSpec());

    expect(restoreCalls).toBe(0);
    expect(harness.frames.some(frame => frame.type === 'session.restore_attempt')).toBe(false);
    expect(harness.ensureSessionCalls()).toBe(0);
    expect(lastFrame(harness.frames)?.type).toBe('session.ready');
  });

  it('drops the runtime and retries when the Kilo runtime start times out', async () => {
    const harness = createHarness(TIMEOUT_TIMERS);
    harness.setEnsureHung(true);

    await harness.manager.prepare(routeSpec());

    expect(harness.ensureCalls()).toBe(2);
    expect(harness.removeCalls).toContain('/tmp/prepare-test-worktree');
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      reason: 'workspace_setup_failed',
      step: 'kilo_runtime',
    });
  });

  it('issues a fresh v2 wakeup secret after removing a failed runtime', async () => {
    const previous = process.env.KILO_RUNTIME_HARNESS;
    let harness: Harness;
    let activeSecret: string | undefined;
    let issued = 0;
    try {
      process.env.KILO_RUNTIME_HARNESS = 'kilo2';
      harness = createHarness(FAST_TIMERS, {
        runtimeEnvironment: async (_spec, env) => {
          activeSecret ??= `wakeup-${++issued}`;
          return { ...env, KILO_CLOUD_WAKEUP_SECRET: activeSecret };
        },
        onRemove: () => {
          activeSecret = undefined;
        },
        beforeEnsure: async () => {
          if (harness.ensureCalls() === 1) throw new Error('first start failed');
        },
      });
    } finally {
      if (previous === undefined) delete process.env.KILO_RUNTIME_HARNESS;
      else process.env.KILO_RUNTIME_HARNESS = previous;
    }
    const spec = routeSpec({ cloudWakeup: 'snapshot' });
    await harness.manager.prepare(spec);

    expect(harness.removeCalls).toEqual([spec.directory]);
    expect(harness.ensureInputs.map(input => input.env.KILO_CLOUD_WAKEUP_SECRET)).toEqual([
      'wakeup-1',
      'wakeup-2',
    ]);
    expect(activeSecret).toBe('wakeup-2');
    expect(lastFrame(harness.frames)?.type).toBe('session.ready');
  });

  it('retries the Kilo runtime start once before failing the step', async () => {
    const harness = createHarness();
    harness.setEnsureRejects(true);

    await harness.manager.prepare(routeSpec());

    expect(harness.ensureCalls()).toBe(2);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      reason: 'workspace_setup_failed',
      step: 'kilo_runtime',
    });
  });

  it('serializes workspace preparation per directory so two sessions clone once', async () => {
    const harness = createHarness();
    const specA = routeSpec({
      sessionId: 'ses_a',
      kiloSessionId: 'kilo_a',
      git: { url: 'https://github.com/acme/repo.git' },
      setupCommands: ['echo hi'],
    });
    const specB = routeSpec({
      sessionId: 'ses_b',
      kiloSessionId: 'kilo_b',
      git: { url: 'https://github.com/acme/repo.git' },
      setupCommands: ['echo hi'],
    });

    await Promise.all([harness.manager.prepare(specA), harness.manager.prepare(specB)]);

    expect(harness.ensureCalls()).toBe(2);
    expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(1);
    expect(harness.cloneParallelism()).toBeLessThanOrEqual(1);
    expect(
      harness.frames.some(frame => frame.type === 'session.ready' && frame.sessionId === 'ses_b')
    ).toBe(true);
  });

  it('keys a worktree runtime HOME by directory alone and keeps per-session homes', async () => {
    const harness = createHarness();
    const directory = '/tmp/home-scope-one';
    const worktree = routeSpec({
      sessionId: 'ses_a',
      kiloSessionId: 'kilo_a',
      directory,
    });
    // A sibling in the same directory with another scope shares the same HOME.
    const sibling = routeSpec({
      sessionId: 'ses_b',
      kiloSessionId: 'kilo_b',
      directory,
      kilo: { ...routeSpec().kilo!, scopeId: 'ses_b' },
    });
    // An existing allocation keeps its per-session runtime and HOME.
    const perSession = routeSpec({
      sessionId: 'ses_c',
      kiloSessionId: 'kilo_c',
      directory: '/tmp/home-per-session',
      runtimeIsolation: 'per-session',
    });

    await harness.manager.prepare(worktree);
    await harness.manager.prepare(sibling);
    await harness.manager.prepare(perSession);

    const roots = homeRootsFor('/tmp/prepare-test-homes');
    expect(harness.ensureInputs[0]!.env.HOME).toBe(directoryHome(directory, roots.directory));
    expect(harness.ensureInputs[1]!.env.HOME).toBe(directoryHome(directory, roots.directory));
    expect(harness.ensureInputs[2]!.env.HOME).toBe(
      path.join(
        roots.legacy,
        createHash('sha256')
          .update('ses_c')
          .update('\0')
          .update('/tmp/home-per-session')
          .digest('hex')
      )
    );
    // The builder computes the same fixed home for the isolated workspace.
    expect(directoryHome('/workspace/app')).toBe(
      path.join('/home', createHash('sha256').update('/workspace/app').digest('hex'))
    );
  });

  it('re-prepares a prepared route whose runtime is unavailable', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    expect(harness.ensureCalls()).toBe(1);

    harness.setUnavailable('/tmp/prepare-test-worktree', true);
    await harness.manager.prepare(spec);

    expect(harness.ensureCalls()).toBe(2);
    expect(lastFrame(harness.frames)).toEqual({ type: 'session.ready', sessionId: spec.sessionId });
  });

  it('applies fresh credentials on a prepared route without re-running preparation', async () => {
    const harness = createHarness();
    const spec = routeSpec({ git: { url: 'https://github.com/acme/repo.git', token: 'git-1' } });
    await harness.manager.prepare(spec);
    harness.gitCalls.length = 0;
    harness.installCalls.length = 0;

    const credentials: ControlPlaneSessionCredentialsPayload = {
      sessionId: spec.sessionId,
      git: { token: 'git-2', platform: 'github' },
      kilo: { token: 'kilo-token-2' },
    };
    await harness.manager.prepare(spec, credentials);

    expect(harness.ensureCalls()).toBe(1);
    expect(harness.gitCalls).toEqual([]);
    expect(harness.installCalls).toHaveLength(1);
    expect(harness.installCalls[0]!.env.KILOCODE_TOKEN).toBe('kilo-token-2');
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'same',
    });
  });

  it('prepares the new roots when the re-prepare adds a repository', async () => {
    const harness = createHarness();
    // A launch repository and the session's commands, so the first preparation
    // is a real one that runs the commands in the route directory.
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      setupCommands: ['npm install'],
      startCommands: ['serve'],
    });
    await harness.manager.prepare(spec);
    expect(harness.ensureCalls()).toBe(1);
    // The commands ran once, on the preparation that created this workspace.
    expect(harness.setupCalls).toEqual(['npm install', 'serve']);
    harness.frames.length = 0;
    harness.preparedRoutes.length = 0;
    harness.gitCalls.length = 0;

    const app = path.join(spec.directory, 'app');
    const lib = path.join(spec.directory, 'lib');
    const incoming: ControlPlaneRouteSpec = {
      ...spec,
      roots: [
        {
          directory: app,
          repoFullName: 'acme/app',
          git: { url: 'https://github.com/acme/app.git', platform: 'github' },
          branch: 'kilo/generated',
          branchMode: 'working',
        },
        {
          directory: lib,
          repoFullName: 'acme/lib',
          git: { url: 'https://github.com/acme/lib.git', platform: 'github' },
          branch: 'kilo/generated',
          branchMode: 'working',
        },
      ],
    };

    await harness.manager.prepare(incoming);

    // Neither root is on disk, so the full path clones each one at its own
    // directory and the ready frame reports the clone.
    expect(harness.gitCalls.filter(args => args[0] === 'clone').map(args => args.at(-1))).toEqual([
      app,
      lib,
    ]);
    expect(harness.frames.filter(frame => frame.type === 'session.ready')).toEqual([
      { type: 'session.ready', sessionId: spec.sessionId, workspace: 'cloned' },
    ]);
    expect(harness.ensureCalls()).toBe(2);
    expect(harness.logs.some(line => line.includes('re-prepare prepares new roots'))).toBe(true);
    expect(harness.preparedRoutes.at(-1)!.roots).toEqual(incoming.roots);
    // The workspace was already prepared, so its setup and start commands do not
    // run again; a start command would launch a second server beside the first.
    // The recorder still holds the first preparation's runs, so each command
    // appears exactly once across both preparations.
    expect(harness.setupCalls).toEqual(['npm install', 'serve']);
    expect(harness.logs.some(line => line.includes('workspace setup skipped'))).toBe(true);
  });

  it('runs the commands again when a re-prepare removes a prepared root', async () => {
    const harness = createHarness();
    const spec = routeSpec({ setupCommands: ['npm install'], startCommands: ['serve'] });
    const app = {
      directory: path.join(spec.directory, 'app'),
      repoFullName: 'acme/app',
      git: { url: 'https://github.com/acme/app.git', platform: 'github' as const },
      branch: 'kilo/generated',
      branchMode: 'working' as const,
    };
    const lib = {
      directory: path.join(spec.directory, 'lib'),
      repoFullName: 'acme/lib',
      git: { url: 'https://github.com/acme/lib.git', platform: 'github' as const },
      branch: 'kilo/generated',
      branchMode: 'working' as const,
    };
    const roots: NonNullable<ControlPlaneRouteSpec['roots']> = [app, lib];
    await harness.manager.prepare({ ...spec, roots });
    expect(harness.setupCalls).toEqual(['npm install', 'serve']);
    harness.frames.length = 0;
    harness.preparedRoutes.length = 0;
    harness.gitCalls.length = 0;

    // `lib` is gone from the route: the workspace the commands ran in is no
    // longer the one this route names, so they run again.
    await harness.manager.prepare({ ...spec, roots: [app] });

    expect(harness.setupCalls).toEqual(['npm install', 'serve', 'npm install', 'serve']);
    expect(harness.gitCalls.filter(args => args[0] === 'clone')).toEqual([]);
    expect(harness.logs.some(line => line.includes('workspace setup skipped'))).toBe(false);
    expect(harness.logs.some(line => line.includes('workspace setup repeated'))).toBe(true);
    expect(harness.frames.filter(frame => frame.type === 'session.ready')).toEqual([
      { type: 'session.ready', sessionId: spec.sessionId, workspace: 'same' },
    ]);
  });

  it('runs the commands again when a re-prepare adopts a prepared root', async () => {
    const harness = createHarness();
    const spec = routeSpec({ setupCommands: ['npm install'], startCommands: ['serve'] });
    const app = {
      directory: path.join(spec.directory, 'app'),
      repoFullName: 'acme/app',
      git: { url: 'https://github.com/acme/app.git', platform: 'github' as const },
      branch: 'kilo/generated',
      branchMode: 'working' as const,
    };
    const lib = {
      directory: path.join(spec.directory, 'lib'),
      repoFullName: 'acme/lib',
      git: { url: 'https://github.com/acme/lib.git', platform: 'github' as const },
      branch: 'kilo/generated',
      branchMode: 'working' as const,
    };
    const extra = {
      directory: path.join(spec.directory, 'extra'),
      repoFullName: 'acme/extra',
      git: { url: 'https://github.com/acme/extra.git', platform: 'github' as const },
      branch: 'kilo/generated',
      branchMode: 'working' as const,
    };
    const roots: NonNullable<ControlPlaneRouteSpec['roots']> = [app, lib];
    await harness.manager.prepare({ ...spec, roots });
    expect(harness.setupCalls).toEqual(['npm install', 'serve']);
    harness.frames.length = 0;
    harness.preparedRoutes.length = 0;
    harness.gitCalls.length = 0;

    // A stamp from another allocation makes reconcileRoots adopt `app`, a root
    // the stored route had prepared, so the workspace is reconciled again.
    harness.setStampFor(app.directory, { allocationId: 'alloc-builder', commit: 'old-commit' });
    harness.setGit(args => {
      if (args[0] === 'show-ref') return result(1);
      if (args[0] === 'rev-parse') return { stdout: 'new-commit\n', stderr: '', exitCode: 0 };
      return result(0);
    });

    await harness.manager.prepare({ ...spec, roots: [app, lib, extra] });

    expect(harness.logs.some(line => line.includes('workspace adopt done'))).toBe(true);
    expect(harness.setupCalls).toEqual(['npm install', 'serve', 'npm install', 'serve']);
    expect(harness.logs.some(line => line.includes('workspace setup skipped'))).toBe(false);
    expect(harness.logs.some(line => line.includes('workspace setup repeated'))).toBe(true);
    expect(harness.frames.filter(frame => frame.type === 'session.ready')).toEqual([
      { type: 'session.ready', sessionId: spec.sessionId, workspace: 'cloned' },
    ]);
  });

  it('keeps the fast path for a re-prepare that names the same roots', async () => {
    const harness = createHarness();
    const spec = routeSpec({ git: { url: 'https://github.com/acme/repo.git' } });
    const roots: NonNullable<ControlPlaneRouteSpec['roots']> = [
      {
        directory: path.join(spec.directory, 'app'),
        repoFullName: 'acme/app',
        git: { url: 'https://github.com/acme/app.git', platform: 'github' },
        branch: 'kilo/generated',
        branchMode: 'working',
      },
      {
        directory: path.join(spec.directory, 'lib'),
        repoFullName: 'acme/lib',
        git: { url: 'https://github.com/acme/lib.git', platform: 'github' },
        branch: 'kilo/generated',
        branchMode: 'working',
      },
    ];
    await harness.manager.prepare({ ...spec, roots });
    expect(harness.ensureCalls()).toBe(1);
    expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(2);
    harness.frames.length = 0;
    harness.preparedRoutes.length = 0;

    // An equal root array, not the same objects: the roots match field for field.
    const incoming: ControlPlaneRouteSpec = {
      ...spec,
      roots: roots.map(root => ({ ...root })),
    };
    await harness.manager.prepare(incoming);

    // Every root is already checked out, so nothing is inspected or cloned and
    // the acknowledgement stays the prepared route's own.
    expect(harness.ensureCalls()).toBe(1);
    expect(harness.gitCalls.filter(args => args[0] === 'clone')).toHaveLength(2);
    expect(harness.frames.filter(frame => frame.type === 'session.ready')).toEqual([
      { type: 'session.ready', sessionId: spec.sessionId, workspace: 'same' },
    ]);
    expect(harness.preparedRoutes).toEqual([incoming]);
  });

  it('keeps the fast path when an observed launch root re-prepares', async () => {
    const harness = createHarness();
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git' },
      setupCommands: ['npm install'],
    });
    const roots: NonNullable<ControlPlaneRouteSpec['roots']> = [
      {
        directory: path.join(spec.directory, 'app'),
        repoFullName: 'acme/app',
        git: { url: 'https://github.com/acme/app.git', platform: 'github' },
        branch: 'feature/switched',
        branchMode: 'observed',
        requestedBranch: 'main',
      },
      {
        directory: path.join(spec.directory, 'lib'),
        repoFullName: 'acme/lib',
        git: { url: 'https://github.com/acme/lib.git', platform: 'github' },
        branch: 'kilo/generated',
        branchMode: 'working',
      },
    ];
    await harness.manager.prepare({ ...spec, roots });
    expect(harness.ensureCalls()).toBe(1);
    expect(harness.setupCalls).toEqual(['npm install']);
    harness.frames.length = 0;
    harness.preparedRoutes.length = 0;

    await harness.manager.prepare({ ...spec, roots: roots.map(root => ({ ...root })) });

    // The observed root keeps the requested branch it was prepared with, so the
    // re-prepare is a fast path and the workspace commands do not run again.
    expect(harness.ensureCalls()).toBe(1);
    expect(harness.setupCalls).toEqual(['npm install']);
    expect(harness.frames.filter(frame => frame.type === 'session.ready')).toEqual([
      { type: 'session.ready', sessionId: spec.sessionId, workspace: 'same' },
    ]);
  });

  it('keeps the fast path and registers the incoming spec when only the attempt changes', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    harness.preparedRoutes.length = 0;

    const incoming: ControlPlaneRouteSpec = {
      ...spec,
      attemptId: 'attempt-2',
      githubReviewTarget: {
        repo: 'acme/widgets',
        pullRequestNumber: 43,
        appType: 'lite',
        botUserId: 'bot-2',
      },
    };
    await harness.manager.prepare(incoming);

    expect(harness.ensureCalls()).toBe(1);
    expect(
      harness.frames.filter(frame => frame.type === 'session.ready' && frame.workspace === 'same')
    ).toHaveLength(1);
    expect(harness.preparedRoutes).toEqual([incoming]);
  });

  it('prepares again when the re-prepare names another native session', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    expect(harness.ensureCalls()).toBe(1);

    // The prepared route serves the previous native session, so this binding is
    // prepared in its own right.
    await harness.manager.prepare({ ...spec, kiloSessionId: 'ses_22222222222222222222222222' });

    expect(harness.ensureCalls()).toBe(2);
    expect(lastFrame(harness.frames)).toEqual({ type: 'session.ready', sessionId: spec.sessionId });
    expect(harness.manager.preparedRoute(spec.sessionId)?.roots).toEqual([
      { directory: spec.directory, repoFullName: undefined, requestedBranch: undefined },
    ]);
  });

  it('prepares again and releases the old runtime when the re-prepare names another directory', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    const prepared = harness.manager.preparedRoute(spec.sessionId);
    if (prepared === null) throw new Error('The first prepare did not record a route');

    await harness.manager.prepare({ ...spec, directory: '/tmp/prepare-test-other' });

    expect(harness.ensureCalls()).toBe(2);
    // The previous checkout's runtime is no route's any more.
    expect(harness.releaseCalls).toEqual([prepared.runtimeKey]);
    expect(lastFrame(harness.frames)).toEqual({ type: 'session.ready', sessionId: spec.sessionId });
    expect(harness.manager.preparedRoute(spec.sessionId)?.directory).toBe(
      '/tmp/prepare-test-other'
    );
  });

  it('prepares a per-session route again when only its directory changes', async () => {
    // Per-session isolation keys the runtime by session id, so a directory change
    // keeps the key. The prepared runtime is rooted in the old directory and must
    // not be handed back for the new one.
    const harness = createHarness();
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    await harness.manager.prepare(spec);
    expect(harness.ensureCalls()).toBe(1);
    expect(harness.ensureInputs[0]?.key).toBe(spec.sessionId);
    expect(harness.releaseCalls).toEqual([]);

    await harness.manager.prepare({ ...spec, directory: '/tmp/prepare-test-other' });

    expect(harness.ensureCalls()).toBe(2);
    expect(harness.ensureInputs[1]?.key).toBe(spec.sessionId);
    expect(harness.ensureInputs[1]?.directory).toBe('/tmp/prepare-test-other');
    // The old runtime was released before the new one was ensured, so the new
    // binding starts on a runtime rooted in its own directory.
    expect(harness.releaseCalls).toEqual([spec.sessionId]);
    expect(harness.manager.preparedRoute(spec.sessionId)?.directory).toBe(
      '/tmp/prepare-test-other'
    );
    expect(lastFrame(harness.frames)).toEqual({ type: 'session.ready', sessionId: spec.sessionId });
  });

  it('prepares again when the re-prepare asks for another runtime isolation', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    const prepared = harness.manager.preparedRoute(spec.sessionId);
    if (prepared === null) throw new Error('The first prepare did not record a route');
    harness.frames.length = 0;

    await harness.manager.prepare({ ...spec, runtimeIsolation: 'per-session' });

    expect(harness.ensureCalls()).toBe(2);
    expect(harness.releaseCalls).toEqual([prepared.runtimeKey]);
    expect(harness.manager.preparedRoute(spec.sessionId)?.runtimeKey).toBe(spec.sessionId);
    expect(lastFrame(harness.frames)).toEqual({ type: 'session.ready', sessionId: spec.sessionId });
    // The binding change is logged with every identity component it compares.
    expect(harness.logs.some(line => line.includes('re-prepare binding changed'))).toBe(true);
  });

  it('installs refreshed Git and Kilo credentials into the running route and runtime', async () => {
    const harness = createHarness();
    const spec = routeSpec({
      git: { url: 'https://github.com/acme/repo.git', token: 'git-1' },
      runtimeIsolation: 'per-session',
    });
    await harness.manager.prepare(spec);
    harness.gitCalls.length = 0;

    const credentials: ControlPlaneSessionCredentialsPayload = {
      sessionId: spec.sessionId,
      git: { token: 'git-2', platform: 'github' },
      kilo: { token: 'kilo-token-2' },
    };
    await harness.manager.installCredentials(credentials);

    expect(harness.gitCalls).toEqual([]);
    expect(harness.installCalls).toHaveLength(1);
    expect(harness.installCalls[0]!.key).toBe(spec.sessionId);
    expect(harness.installCalls[0]!.env.KILOCODE_TOKEN).toBe('kilo-token-2');

    harness.manager.release(spec.sessionId);
    expect(harness.releaseCalls).toEqual([spec.sessionId]);
    expect(harness.manager.isPrepared(spec.sessionId)).toBe(false);
  });

  it('records refreshed Kilo environment before writing the renewed Git record', async () => {
    const harness = createHarness();
    const spec = routeSpec({ git: { url: 'https://github.com/acme/repo.git', token: 'git-1' } });
    await harness.manager.prepare(spec);
    harness.gitCalls.length = 0;
    await harness.manager.installCredentials({
      sessionId: spec.sessionId,
      kilo: { token: 'kilo-token-2' },
      git: { token: 'git-2' },
    });
    expect(harness.installCalls[0]?.env.KILOCODE_TOKEN).toBe('kilo-token-2');
    expect(harness.gitCalls).toEqual([]);
  });

  it.each(['org-session', undefined])(
    'carries the route organization %s into the contained runtime config and environment',
    async organizationId => {
      const harness = createHarness();
      const spec = routeSpec();
      if (!spec.kilo) throw new Error('Missing test Kilo config');
      if (organizationId) spec.kilo.organizationId = organizationId;
      const credentials: ControlPlaneSessionCredentialsPayload = {
        sessionId: spec.sessionId,
        kilo: { token: 'kilo-alias' },
        proxy: {
          handle: 'proxy-handle',
          targets: {
            backendBaseUrl: 'https://facade.test',
            providerBaseUrl: 'https://facade.test/api/openrouter',
            sessionIngestBaseUrl: 'https://facade.test',
          },
        },
      };
      await harness.manager.prepare(spec, credentials);

      const env = harness.ensureInputs[0]?.env;
      if (organizationId) expect(env?.KILOCODE_ORGANIZATION_ID).toBe(organizationId);
      else expect(env?.KILOCODE_ORGANIZATION_ID).toBeUndefined();
      for (const key of ['KILO_CONFIG_CONTENT', 'OPENCODE_CONFIG_CONTENT']) {
        expect(env?.[key]).toBeUndefined();
      }
      const config = harness.ensureInputs[0].config;
      const assertOrganization = (overlay: Record<string, unknown>) => {
        const key = 'provider.kilo.options.kilocodeOrganizationId';
        if (organizationId) expect(overlay).toHaveProperty(key, organizationId);
        else expect(overlay).not.toHaveProperty(key);
      };
      assertOrganization(config);
      expect(config).toHaveProperty(
        'provider.kilo.options.baseURL',
        credentials.proxy?.targets.providerBaseUrl
      );
      expect(env?.KILOCODE_TOKEN).toBe('proxy-handle');

      await harness.manager.installCredentials({
        ...credentials,
        proxy: { ...credentials.proxy!, handle: 'renewed-proxy-handle' },
      });
      if (organizationId)
        expect(harness.installCalls[0]?.env.KILOCODE_ORGANIZATION_ID).toBe(organizationId);
      else expect(harness.installCalls[0]?.env.KILOCODE_ORGANIZATION_ID).toBeUndefined();
      assertOrganization(harness.installCalls[0].config);
    }
  );

  it('prefers the runtime-proxy handle and facade targets over the spec alias', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    harness.ensureInputs.length = 0;
    harness.installCalls.length = 0;

    const credentials: ControlPlaneSessionCredentialsPayload = {
      sessionId: spec.sessionId,
      kilo: { token: 'kilo-alias-2' },
      proxy: {
        handle: 'proxy-handle-1',
        targets: {
          backendBaseUrl: 'https://facade.test',
          providerBaseUrl: 'https://facade.test',
          sessionIngestBaseUrl: 'https://facade.test',
        },
      },
    };
    await harness.manager.installCredentials(credentials);

    const env = harness.installCalls[0]?.env;
    expect(env?.KILOCODE_TOKEN).toBe('proxy-handle-1');
    expect(env?.KILOCODE_BACKEND_BASE_URL).toBe('https://facade.test');
  });

  it.each([undefined, 'per-session'] as const)(
    'installs workspace MCP authority separately from model credentials with isolation %s',
    async runtimeIsolation => {
      const harness = createHarness();
      const spec = routeSpec({ runtimeIsolation });
      const cloudAgentMcp = {
        url: 'https://mcp.kiloapps.io/mcp' as const,
        token: 'scoped-parent-mcp-token',
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
      };
      await harness.manager.prepare(spec, {
        sessionId: spec.sessionId,
        kilo: { token: 'model-runtime-alias' },
        cloudAgentMcp,
      });
      const env = harness.ensureInputs[0]?.env;
      const config = harness.ensureInputs[0].config;
      expect(config).toHaveProperty('mcp.kilo-cloud-agent', {
        type: 'remote',
        url: cloudAgentMcp.url,
        oauth: false,
        headers: { Authorization: `Bearer ${cloudAgentMcp.token}` },
      });
      expect(env?.KILOCODE_TOKEN).toBe('model-runtime-alias');
      expect(config).toHaveProperty('provider.kilo.options.apiKey', 'model-runtime-alias');
      expect(env?.KILO_AUTH_CONTENT).not.toContain(cloudAgentMcp.token);
      expect(JSON.stringify(spec)).not.toContain(cloudAgentMcp.token);
      expect(JSON.stringify(harness.frames)).not.toContain(cloudAgentMcp.token);
      await harness.manager.installCredentials({
        sessionId: spec.sessionId,
        kilo: { token: 'renewed-model-alias' },
      });
      const renewed = harness.installCalls[0]?.config;
      expect(renewed.mcp).toEqual(config.mcp);
      expect(harness.installCalls[0]?.env.KILOCODE_TOKEN).toBe('renewed-model-alias');
      const recoveredGrant = {
        ...cloudAgentMcp,
        token: 'recovered-mcp-token',
        expiresAt: cloudAgentMcp.expiresAt + 24 * 3600,
      };
      await harness.manager.installCredentials({
        sessionId: spec.sessionId,
        kilo: { token: 'renewed-model-alias' },
        cloudAgentMcp: recoveredGrant,
      });
      expect(harness.installCalls[1]?.cloudAgentMcp).toEqual(recoveredGrant);
      expect(harness.installCalls[1]?.config).toHaveProperty(
        'mcp.kilo-cloud-agent.headers.Authorization',
        `Bearer ${recoveredGrant.token}`
      );
      const preparedGrant = { ...recoveredGrant, token: 'reprepared-mcp-token' };
      await harness.manager.prepare(spec, {
        sessionId: spec.sessionId,
        kilo: { token: 'renewed-model-alias' },
        cloudAgentMcp: preparedGrant,
      });
      expect(harness.installCalls[2]?.cloudAgentMcp).toEqual(preparedGrant);
      expect(JSON.stringify(harness.frames)).not.toContain(recoveredGrant.token);
      const child = routeSpec({
        sessionId: 'workspace_child',
        kiloSessionId: 'ses_22222222222222222222222222',
        directory: '/tmp/prepare-child-worktree',
        runtimeIsolation,
      });
      await harness.manager.prepare(child);
      const childConfig = harness.ensureInputs[1]?.config;
      expect(childConfig).not.toHaveProperty('mcp.kilo-cloud-agent');
      expect(JSON.stringify(harness.ensureInputs[1]?.config)).not.toContain(cloudAgentMcp.token);
    }
  );

  it('does not inject a Cloud Agent MCP entry without a workspace grant', async () => {
    const harness = createHarness();
    await harness.manager.prepare(routeSpec());
    const config = harness.ensureInputs[0]?.config;
    expect(config).not.toHaveProperty('mcp.kilo-cloud-agent');
  });

  it('shares workspace MCP configuration across sibling chats and refreshes its credential', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    const cloudAgentMcp = {
      url: 'https://mcp.kiloapps.io/mcp' as const,
      token: 'workspace-parent-token',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    await harness.manager.prepare(spec, {
      sessionId: spec.sessionId,
      kilo: { token: 'model-runtime-alias' },
      cloudAgentMcp,
    });
    const env = harness.ensureInputs[0]?.env;
    const config = harness.ensureInputs[0].config;
    expect(config).toHaveProperty(
      'mcp.kilo-cloud-agent',
      expect.objectContaining({
        url: cloudAgentMcp.url,
        headers: { Authorization: `Bearer ${cloudAgentMcp.token}` },
      })
    );
    const sibling = routeSpec({
      sessionId: 'workspace_sibling',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    await harness.manager.prepare(sibling, {
      sessionId: sibling.sessionId,
      kilo: { token: 'model-runtime-alias' },
      cloudAgentMcp,
    });
    const siblingRuntime = harness.ensureInputs[1];
    expect(siblingRuntime?.key).toBe(spec.directory);
    expect(siblingRuntime?.env.HOME).toBe(env?.HOME);
    expect(siblingRuntime?.config.mcp).toEqual(config.mcp);
    expect(harness.installCalls).toHaveLength(0);
    const refreshedGrant = { ...cloudAgentMcp, token: 'renewed-workspace-parent-token' };
    await harness.manager.installCredentials({
      sessionId: sibling.sessionId,
      kilo: { token: 'renewed-model-alias' },
      cloudAgentMcp: refreshedGrant,
    });
    expect(harness.installCalls[0]?.key).toBe(spec.directory);
    expect(harness.installCalls[0]?.cloudAgentMcp).toEqual(refreshedGrant);
    expect(harness.installCalls[0]?.config).toHaveProperty(
      'mcp.kilo-cloud-agent.headers.Authorization',
      `Bearer ${refreshedGrant.token}`
    );
    expect(JSON.stringify(harness.frames)).not.toContain(cloudAgentMcp.token);
    expect(JSON.stringify(harness.frames)).not.toContain(refreshedGrant.token);
  });

  it.each(['missing', 'older'] as const)(
    'retains the workspace MCP grant across a sibling with a %s grant and model-only refresh',
    async kind => {
      const harness = createHarness();
      const spec = routeSpec();
      const grant = {
        url: 'https://mcp.kiloapps.io/mcp',
        token: 'workspace-grant',
        expiresAt: 1_900_000_000,
      };
      await harness.manager.prepare(spec, {
        sessionId: spec.sessionId,
        kilo: { token: 'model-alias' },
        cloudAgentMcp: grant,
      });
      const sibling = routeSpec({
        sessionId: 'workspace_sibling',
        kiloSessionId: 'ses_22222222222222222222222222',
      });
      const olderGrant = { ...grant, token: 'older-grant', expiresAt: grant.expiresAt - 60 };
      await harness.manager.prepare(sibling, {
        sessionId: sibling.sessionId,
        kilo: { token: 'model-alias' },
        ...(kind === 'older' ? { cloudAgentMcp: olderGrant } : {}),
      });
      expect(harness.ensureInputs[1]?.config).toHaveProperty(
        'mcp.kilo-cloud-agent.headers.Authorization',
        `Bearer ${grant.token}`
      );
      const renewed = { ...grant, token: 'renewed-grant', expiresAt: grant.expiresAt + 60 };
      await harness.manager.installCredentials({
        sessionId: spec.sessionId,
        kilo: { token: 'new-model-alias' },
        cloudAgentMcp: renewed,
      });
      for (const offered of [undefined, olderGrant]) {
        await harness.manager.installCredentials({
          sessionId: sibling.sessionId,
          kilo: { token: 'new-model-alias' },
          ...(offered ? { cloudAgentMcp: offered } : {}),
        });
        const installed = harness.installCalls.at(-1);
        expect(installed?.key).toBe(spec.directory);
        expect(installed?.cloudAgentMcp).toEqual(renewed);
        expect(installed?.config).toHaveProperty(
          'mcp.kilo-cloud-agent.headers.Authorization',
          `Bearer ${renewed.token}`
        );
      }
      harness.manager.release(spec.sessionId);
      harness.manager.release(sibling.sessionId);
      await harness.manager.prepare(spec);
      expect(harness.ensureInputs.at(-1)?.config).not.toHaveProperty('mcp.kilo-cloud-agent');
    }
  );

  it('installs a recovered workspace MCP grant when a sibling attaches to a runtime started without one', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    await harness.manager.prepare(spec);
    const sibling = routeSpec({
      sessionId: 'workspace_sibling',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    const grant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'recovered-workspace-grant',
      expiresAt: 1_900_000_000,
    };
    await harness.manager.prepare(sibling, {
      sessionId: sibling.sessionId,
      kilo: { token: 'model-alias' },
      cloudAgentMcp: grant,
    });
    expect(harness.installCalls).toHaveLength(1);
    expect(harness.installCalls[0]?.key).toBe(spec.directory);
    expect(harness.installCalls[0]?.cloudAgentMcp).toEqual(grant);
    expect(harness.installCalls[0]?.config).toHaveProperty(
      'mcp.kilo-cloud-agent.headers.Authorization',
      `Bearer ${grant.token}`
    );
  });

  it('installs a recovered workspace MCP grant after the last sibling releases during prepare', async () => {
    let releaseFirst: () => void = () => undefined;
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        releaseFirst();
      },
    });
    const first = routeSpec();
    await harness.manager.prepare(first);
    releaseFirst = () => harness.manager.release(first.sessionId);
    const sibling = routeSpec({
      sessionId: 'workspace_sibling',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    const grant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'recovered-during-release-grant',
      expiresAt: 1_900_000_000,
    };
    await harness.manager.prepare(sibling, {
      sessionId: sibling.sessionId,
      kilo: { token: 'model-alias' },
      cloudAgentMcp: grant,
    });
    expect(harness.releaseCalls).toEqual([]);
    expect(harness.installCalls).toHaveLength(1);
    expect(harness.installCalls[0]?.key).toBe(first.directory);
    expect(harness.installCalls[0]?.cloudAgentMcp).toEqual(grant);
  });

  it('installs a recovered workspace MCP grant on a restarting runtime after the last sibling releases', async () => {
    let releaseFirst: () => void = () => undefined;
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        releaseFirst();
      },
    });
    const first = routeSpec();
    await harness.manager.prepare(first);
    harness.setRuntimeRestarting(true);
    releaseFirst = () => harness.manager.release(first.sessionId);
    const sibling = routeSpec({
      sessionId: 'workspace_sibling',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    const grant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'recovered-during-restart-grant',
      expiresAt: 1_900_000_000,
    };
    await harness.manager.prepare(sibling, {
      sessionId: sibling.sessionId,
      kilo: { token: 'model-alias' },
      cloudAgentMcp: grant,
    });
    expect(harness.releaseCalls).toEqual([]);
    expect(harness.installCalls).toHaveLength(1);
    expect(harness.installCalls[0]?.cloudAgentMcp).toEqual(grant);
  });

  it('does not retain a failed prepare MCP grant ahead of the runtime', async () => {
    const harness = createHarness();
    const first = routeSpec();
    await harness.manager.prepare(first);
    const sibling = routeSpec({
      sessionId: 'workspace_sibling',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    const grant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'failed-prepare-grant',
      expiresAt: 1_900_000_000,
    };
    harness.setSessionExists(false);
    harness.setEnsureSessionError(new Error('kilo session failed'));
    await harness.manager.prepare(sibling, {
      sessionId: sibling.sessionId,
      kilo: { token: 'model-alias' },
      cloudAgentMcp: grant,
    });
    expect(harness.frames.some(frame => frame.type === 'session.failed')).toBe(true);
    expect(harness.installCalls).toHaveLength(0);

    harness.setEnsureSessionError(undefined);
    harness.setSessionExists(true);
    await harness.manager.prepare(sibling, {
      sessionId: sibling.sessionId,
      kilo: { token: 'model-alias' },
      cloudAgentMcp: grant,
    });
    expect(harness.installCalls).toHaveLength(1);
    expect(harness.installCalls[0]?.cloudAgentMcp).toEqual(grant);
  });

  it('does not replay a prepare-time MCP grant over a credential renewed during sibling preparation', async () => {
    let resume = () => {};
    let blocked = false;
    const gate = new Promise<void>(resolve => {
      resume = resolve;
    });
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        if (blocked) await gate;
      },
    });
    const spec = routeSpec();
    const grant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'initial-workspace-grant',
      expiresAt: 1_900_000_000,
    };
    await harness.manager.prepare(spec, {
      sessionId: spec.sessionId,
      kilo: { token: 'model-alias' },
      cloudAgentMcp: grant,
    });
    const sibling = routeSpec({
      sessionId: 'workspace_sibling',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    blocked = true;
    const preparing = harness.manager.prepare(sibling, {
      sessionId: sibling.sessionId,
      kilo: { token: 'model-alias' },
      cloudAgentMcp: { ...grant, token: 'prepare-time-grant' },
    });
    await waitFor(() => harness.ensureInputs.length === 2);
    const renewed = { ...grant, token: 'renewed-during-preparation' };
    await harness.manager.installCredentials({
      sessionId: spec.sessionId,
      kilo: { token: 'model-alias' },
      cloudAgentMcp: renewed,
    });
    resume();
    await preparing;
    expect(harness.installCalls).toHaveLength(2);
    expect(harness.installCalls.at(-1)?.cloudAgentMcp).toEqual(renewed);
  });

  it('surfaces setup-command output on the wire', async () => {
    const harness = createHarness();
    const manager = createPreparationManager({
      timers: FAST_TIMERS,
      emit: frame => harness.frames.push(frame),
      runtimes: {
        ensure: async () => ({ open: async () => true }) as unknown as HarnessClient,
        installCredentials: async () => undefined,
        isUnavailable: () => false,
        getLiveClient: () => undefined,
        remove: () => undefined,
        release: () => undefined,
      },
      inheritedEnv: {},
      homeRoots: homeRootsFor('/tmp/prepare-test-homes'),
      allocationId: 'alloc-current',
      hasGit: async () => true,
      readStamp: async () => null,
      writeStamp: async () => undefined,
      mkdir: async () => undefined,
      configureGitAuthor: async () => undefined,
      runGit: async () => result(0),
      runSetup: async (_command, _directory, _env, onOutput) => {
        onOutput?.('stdout', 'installing dependencies\n');
        return result(1);
      },
      sleep: async () => undefined,
    });
    const spec = routeSpec({ setupCommands: ['npm install'] });

    await manager.prepare(spec);

    const events = harness.frames.filter(frame => frame.type === 'session.events');
    const output = events
      .flatMap(frame => (frame.type === 'session.events' ? frame.events : []))
      .find(event => event.type === 'session.setup.output');
    expect(output?.properties.output).toBe('installing dependencies\n');
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.ready',
      commandFailures: [
        expect.objectContaining({
          kind: 'session_setup',
          index: 1,
          commandText: 'npm install',
          exitCode: 1,
          outputTail: 'installing dependencies\n',
        }),
      ],
    });
  });

  it('separates streamed setup output and normalizes terminal progress like the legacy path', async () => {
    const harness = createHarness();
    harness.setSetupOutput(onOutput => {
      onOutput('stdout', '\u001b[32mProgress: resolved 10\u001b[0m\r\n');
      onOutput('stdout', 'Progress: resolved 15\rProgress: resolved 20\n');
      onOutput('stderr', 'warning: kilo-token-');
      onOutput('stderr', '1\n');
      onOutput('stdout', 'Done');
    });

    await harness.manager.prepare(routeSpec({ setupCommands: ['pnpm install'] }));

    const events = harness.frames.flatMap(frame =>
      frame.type === 'session.events' ? frame.events : []
    );
    const output = events
      .filter(event => event.type === 'session.setup.output')
      .map(event => event.properties.output);
    expect(output).toEqual([
      'Progress: resolved 10\nProgress: resolved 20\nwarning: [REDACTED]\nDone\n',
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'session.setup.finished',
      properties: { command: 1, exitCode: 0 },
    });
  });

  it('redacts a named non-heuristic secret from setup output', async () => {
    const secret = 'postgres://user:pass@localhost:5432/prod';
    const harness = createHarness();
    const splitAt = Math.floor(secret.length / 2);
    harness.setSetupOutput(onOutput => {
      onOutput('stdout', `connecting ${secret.slice(0, splitAt)}`);
      onOutput('stdout', `${secret.slice(splitAt)}\n`);
      onOutput('stderr', `warning: ${secret}\n`);
    });
    const spec = routeSpec({
      setupCommands: ['pnpm install'],
      env: { DATABASE_URL: secret },
      secretEnvKeys: ['DATABASE_URL'],
    });

    await harness.manager.prepare(spec);

    const outputs = harness.frames
      .flatMap(frame => (frame.type === 'session.events' ? frame.events : []))
      .filter(event => event.type === 'session.setup.output')
      .map(event => event.properties.output);
    expect(outputs).toEqual(['connecting [REDACTED]\nwarning: [REDACTED]\n']);
    expect(outputs.join('')).not.toContain('localhost');
    expect(harness.ensureInputs[0]?.secretEnvKeys).toEqual(['DATABASE_URL']);
  });

  describe('managed GitHub invocation options', () => {
    const url = 'https://github.com/acme/repo.git';
    const token = `kcp1.${Buffer.from('synthetic-sandbox').toString('base64url')}.github.${'ab12'.repeat(16)}`;
    const config = [
      '-c',
      'http.https://github.com/.proactiveAuth=basic',
      '-c',
      'http.https://github.com/.followRedirects=false',
    ] as const;

    it.each([url, 'https://github.com:443/acme/repo.git'])(
      'keeps both options on every clone retry for %s',
      async cloneUrl => {
        const harness = createHarness();
        let attempts = 0;
        harness.setGit(args =>
          args.includes('clone') && ++attempts < 3
            ? result(128, 'fatal: unable to access: Connection reset by peer')
            : result(0)
        );
        const spec = routeSpec({
          git: { url: cloneUrl, token, platform: 'github' },
        });
        await harness.manager.prepare(spec);
        const clones = harness.gitCalls.filter(args => args.includes('clone'));
        expect(clones).toHaveLength(3);
        for (const args of clones) expect(args.slice(0, 5)).toEqual([...config, 'clone']);
        expect(harness.gitCalls.filter(args => args[0] === '-c')).toEqual(clones);
        expect(lastFrame(harness.frames)?.type).toBe('session.ready');
      }
    );

    it('keeps narrow review transfers on the URL-bound credential helper', async () => {
      const harness = createHarness();
      await harness.manager.prepare(
        routeSpec({
          createdOnPlatform: 'code-review',
          git: { url, token, platform: 'github' },
          branch: 'refs/pull/12/head',
          reviewBaseBranch: 'release/next',
        })
      );
      const network = harness.gitCalls.filter(args => args[0] === '-c');
      expect(network.map(args => args.slice(0, 5))).toEqual(
        ['clone', 'fetch', 'checkout'].map(command => [...config, command])
      );
      expect(network[0]).toContain('--branch=release/next');
      expect(network[0]).toContain(url);
      expect(network[1]).toContain('refs/pull/12/head');
      expect(JSON.stringify([harness.gitCalls, harness.logs, harness.frames])).not.toContain(token);
    });

    it('scopes both options to cached review-ref fetch, not checkout or credential refresh', async () => {
      const harness = createHarness(FAST_TIMERS, { hasGit: true });
      const spec = routeSpec({
        git: { url, token, platform: 'github' },
        branch: 'refs/pull/12/head',
      });
      await harness.manager.prepare(spec);
      await harness.manager.installCredentials({
        sessionId: spec.sessionId,
        git: { token, platform: 'github' },
        kilo: { token: 'kilo-token-2' },
      });
      const fetch = harness.gitCalls.find(args => args.includes('fetch'));
      expect(fetch?.slice(0, 5)).toEqual([...config, 'fetch']);
      expect(fetch).toContain(spec.branch);
      expect(harness.gitCalls.some(args => args.includes('clone'))).toBe(false);
      expect(harness.gitCalls.some(args => args[0] === 'checkout')).toBe(true);
      expect(harness.gitCalls.some(args => args[0] === 'remote')).toBe(true);
      for (const args of harness.gitCalls.filter(args => args !== fetch)) {
        expect(args).not.toContain(config[1]);
        expect(args).not.toContain(config[3]);
      }
      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
    });

    it.each([
      ['direct token', url, 'ghp-direct', 'github'],
      ['missing token', url, undefined, 'github'],
      ['wrong purpose', url, token.replace('.github.', '.kilo.'), 'github'],
      ['wrong platform', url, token, 'gitlab'],
      ['missing platform', url, token, undefined],
      ['HTTP', 'http://github.com/acme/repo.git', token, 'github'],
      ['other hostname', 'https://github.com.evil.test/acme/repo.git', token, 'github'],
      ['alternate port', 'https://github.com:8443/acme/repo.git', token, 'github'],
    ] as const)(
      'omits both options on clone and fetch for %s',
      async (_name, url, token, platform) => {
        const harness = createHarness();
        await harness.manager.prepare(
          routeSpec({ git: { url, token, platform }, branch: 'refs/pull/12/head' })
        );
        expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(true);
        expect(harness.gitCalls.some(args => args[0] === 'fetch')).toBe(true);
        for (const args of harness.gitCalls) {
          expect(args).not.toContain(config[1]);
          expect(args).not.toContain(config[3]);
        }
      }
    );
  });
});

const FOREIGN_STAMP = { allocationId: 'alloc-builder', commit: 'old-commit' };
const REPO = 'https://github.com/acme/repo.git';

it('gives a proxy with credentials to the clone but not to the runtime or setup commands', async () => {
  // Built at runtime so a secret scanner does not read it as a credential URL.
  const proxy = `http://${['SYN_user', 'SYN_value'].join(':')}@proxy.test:3128`;
  const setupEnvs: Array<Record<string, string>> = [];
  const harness = createHarness(FAST_TIMERS, {
    inheritedEnv: { HTTPS_PROXY: proxy },
    runSetup: async (_command, _directory, env) => {
      setupEnvs.push(env);
      return result(0);
    },
  });
  let cloneEnv: ProcessOptions['env'];
  harness.setGit((args, options) => {
    if (args.includes('clone')) cloneEnv = options?.env;
    return result(0);
  });
  await harness.manager.prepare(
    routeSpec({ git: { url: 'https://git.test/repo' }, setupCommands: ['true'] })
  );

  expect(cloneEnv?.HTTPS_PROXY).toBe(proxy);
  expect(setupEnvs).toHaveLength(1);
  expect(harness.ensureInputs).toHaveLength(1);
  expect(JSON.stringify([setupEnvs, harness.ensureInputs])).not.toContain('SYN_value');
});

function gitKinds(calls: string[][]): string[] {
  return calls.map(args => args.slice(0, args[0] === 'remote' ? 2 : 1).join(' '));
}

describe('restoring a workspace tail snapshot', () => {
  it('rejects a workspace snapshot on a fresh allocation as invalid configuration', async () => {
    const harness = createHarness();
    const spec = routeSpec();

    await harness.manager.prepare({
      ...spec,
      freshAllocation: true,
      workspaceSnapshot: {
        sourceAllocationId: 'alloc-builder',
        workspaceId: 'worktree_00000000-0000-4000-8000-000000000000',
        directory: spec.directory,
      },
    });

    expect(harness.frames).toEqual([
      {
        type: 'session.failed',
        sessionId: spec.sessionId,
        reason: 'invalid_configuration',
        step: 'restore',
      },
    ]);
    expect(harness.ensureCalls()).toBe(0);
    expect(harness.manager.isPreparing()).toBe(false);
  });

  it('runs no commands and reports no command failures', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-tail-'));
    const directory = path.join(root, 'workspace');
    await fs.mkdir(directory);
    const workspaceId = 'worktree_00000000-0000-4000-8000-000000000000';
    try {
      const harness = createHarness(FAST_TIMERS, { hasGit: true });
      harness.setStamp({
        allocationId: 'alloc-builder',
        commit: 'old-commit',
        workspaceId,
        directory,
      });
      harness.setSetupResult(result(1, 'would fail if run'));
      const spec = routeSpec({
        directory,
        kilo: { ...routeSpec().kilo!, scopeId: workspaceId },
        git: { url: REPO },
        setupCommands: ['env-build', 'session-setup'],
        environmentSetupCommandCount: 1,
        startCommands: ['serve'],
        workspaceSnapshot: {
          sourceAllocationId: 'alloc-builder',
          workspaceId,
          directory,
        },
      });

      await harness.manager.prepare(spec);

      expect(harness.setupCalls).toEqual([]);
      const setupEvents = harness.frames.flatMap(frame =>
        frame.type === 'session.events'
          ? frame.events.filter(event => event.type.startsWith('session.setup.'))
          : []
      );
      expect(setupEvents).toEqual([]);
      const ready = lastFrame(harness.frames);
      expect(ready).toMatchObject({ type: 'session.ready', workspace: 'adopted' });
      expect(ready).not.toHaveProperty('commandFailures');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it('logs the failed provenance check and its allocations', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-tail-'));
    const directory = path.join(root, 'workspace');
    await fs.mkdir(directory);
    const workspaceId = 'worktree_00000000-0000-4000-8000-000000000000';
    try {
      const harness = createHarness(FAST_TIMERS, { hasGit: true });
      harness.setStamp({
        allocationId: 'alloc-other',
        commit: 'old-commit',
        workspaceId,
        directory,
      });
      const spec = routeSpec({
        directory,
        kilo: { ...routeSpec().kilo!, scopeId: workspaceId },
        git: { url: REPO },
        workspaceSnapshot: { sourceAllocationId: 'alloc-builder', workspaceId, directory },
      });

      await harness.manager.prepare(spec);

      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.failed',
        step: 'restore',
        reason: 'workspace_setup_failed',
      });
      expect(harness.logs.filter(line => line.includes('provenance mismatch'))).toEqual([
        'workspace snapshot provenance mismatch session=ses_00000000000000000000000000 check=allocation stampAllocation=alloc-other sourceAllocation=alloc-builder allocation=alloc-current',
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('adopting an environment snapshot', () => {
  function adoptHarness(inheritedEnv: Record<string, string> = {}) {
    const harness = createHarness(FAST_TIMERS, { hasGit: true, inheritedEnv });
    harness.setStamp(FOREIGN_STAMP);
    harness.setGit(args => {
      if (args[0] === 'show-ref') return result(1);
      if (args[0] === 'rev-parse') return { stdout: 'new-commit\n', stderr: '', exitCode: 0 };
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
      }
      return result(0);
    });
    return harness;
  }

  it('reconciles the snapshot with this route instead of cloning, for a new session branch', async () => {
    const harness = adoptHarness();
    const spec = routeSpec({
      git: { url: REPO, token: 'git-1', platform: 'github', author: { name: 'A', email: 'a@b.c' } },
      setupCommands: ['npm install'],
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    const setUrl = harness.gitCalls.find(args => args[0] === 'remote' && args[1] === 'set-url');
    expect(setUrl?.[3]).toBe(REPO);
    expect(gitKinds(harness.gitCalls).slice(0, 4)).toEqual([
      'remote set-url',
      'remote set-head',
      'symbolic-ref',
      'fetch',
    ]);
    expect(harness.gitCalls).toContainEqual(['fetch', '--no-tags', 'origin', 'refs/heads/main']);
    expect(harness.gitCalls.some(args => args[0] === 'fetch' && args.includes('--prune'))).toBe(
      false
    );
    expect(harness.gitCalls.some(args => args[0] === 'branch')).toBe(false);
    expect(harness.gitCalls).toContainEqual([
      'checkout',
      '--progress',
      '--no-track',
      '-B',
      'session/scope-1',
      'refs/remotes/origin/HEAD',
    ]);
    expect(harness.authorCalls).toEqual([{ name: 'A', email: 'a@b.c' }]);
    // Command phases come from the typed setup events, not a generic progress step.
    expect(progressSteps(harness.frames)).toEqual([
      'restore',
      'checkout',
      'kilo_runtime',
      'kilo_session',
    ]);
    expect(harness.stamp()).toEqual({ allocationId: 'alloc-current', commit: 'new-commit' });
    expect(lastFrame(harness.frames)).toEqual({
      type: 'session.ready',
      sessionId: spec.sessionId,
      workspace: 'adopted',
    });
  });

  it('gives a proxy with credentials to the wrapper checkout but not to the runtime', async () => {
    // Built at runtime so a secret scanner does not read it as a credential URL.
    const proxy = `http://${['SYN_user', 'SYN_value'].join(':')}@proxy.test:3128`;
    const harness = adoptHarness({ HTTPS_PROXY: proxy });
    const proxies = new Map<string, string | undefined>();
    harness.setGit((args, options) => {
      if (args[0] === 'fetch' || args[0] === 'checkout') {
        proxies.set(args[0], options?.env?.HTTPS_PROXY);
      }
      if (args[0] === 'show-ref') return result(1);
      if (args[0] === 'rev-parse') return { stdout: 'new-commit\n', stderr: '', exitCode: 0 };
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/remotes/origin/main\n', stderr: '', exitCode: 0 };
      }
      return result(0);
    });

    await harness.manager.prepare(routeSpec({ git: { url: REPO } }));

    expect([...proxies]).toEqual([
      ['fetch', proxy],
      ['checkout', proxy],
    ]);
    expect(harness.ensureInputs).toHaveLength(1);
    expect(JSON.stringify(harness.ensureInputs)).not.toContain('SYN_value');
  });

  it('adopts a stamp written by a snapshot-capturing wrapper', async () => {
    const harness = adoptHarness();
    harness.setStamp({ ...FOREIGN_STAMP, capturedAt: NOW - 60_000, generation: 4 });

    await harness.manager.prepare(routeSpec({ git: { url: REPO } }));

    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(lastFrame(harness.frames)).toMatchObject({ workspace: 'adopted' });
    expect(harness.stamp()).toEqual({ allocationId: 'alloc-current', commit: 'new-commit' });
  });

  it('checks out an explicit branch with the ordinary branch logic', async () => {
    const harness = adoptHarness();
    harness.setGit(() => result(0));
    const spec = routeSpec({ git: { url: REPO }, branch: 'feature/x' });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls).toContainEqual([
      'checkout',
      '--progress',
      '-B',
      'feature/x',
      'refs/remotes/origin/feature/x',
    ]);
    expect(harness.gitCalls.some(args => args[0] === 'remote' && args[1] === 'set-head')).toBe(
      false
    );
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.ready',
      workspace: 'adopted',
    });
  });

  it("tracks an existing session's own working branch from origin", async () => {
    const harness = adoptHarness();
    harness.setGit(args => {
      if (args[0] === 'show-ref' && args[3]?.startsWith('refs/heads/')) return result(1);
      if (args[0] === 'show-ref' && args[3]?.startsWith('refs/remotes/')) return result(0);
      return result(0);
    });
    const spec = routeSpec({
      git: { url: REPO },
      branch: 'session/scope-1',
      branchMode: 'working',
    });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls).toContainEqual([
      'checkout',
      '--progress',
      '-B',
      'session/scope-1',
      'refs/remotes/origin/session/scope-1',
    ]);
    expect(harness.gitCalls.some(args => args[0] === 'branch')).toBe(false);
    expect(lastFrame(harness.frames)).toMatchObject({ workspace: 'adopted' });
  });

  it('fetches a review ref through the review-ref path after the refresh', async () => {
    const harness = adoptHarness();
    const spec = routeSpec({ git: { url: REPO }, branch: 'refs/pull/12/head' });

    await harness.manager.prepare(spec);

    expect(
      harness.gitCalls.some(args => args[0] === 'fetch' && args[3] === 'refs/pull/12/head')
    ).toBe(true);
    expect(lastFrame(harness.frames)).toMatchObject({ workspace: 'adopted' });
  });

  it('runs session setup and start commands after an environment snapshot adopt and reports failures', async () => {
    const harness = adoptHarness();
    harness.setSetupResult(result(1, 'serve failed'));
    const spec = routeSpec({
      git: { url: REPO },
      setupCommands: ['env-build', 'session-setup'],
      environmentSetupCommandCount: 1,
      startCommands: ['serve'],
    });

    await harness.manager.prepare(spec);

    expect(harness.setupCalls).toEqual(['session-setup', 'serve']);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.ready',
      commandFailures: [
        { kind: 'session_setup', index: 1, commandText: 'session-setup', exitCode: 1 },
        { kind: 'start', index: 1, commandText: 'serve', exitCode: 1 },
      ],
    });
    expect(harness.stamp()).toEqual({ allocationId: 'alloc-current', commit: 'new-commit' });
  });

  it('preserves the snapshot and reports the fetch failure without cloning', async () => {
    const harness = adoptHarness();
    harness.setGit(args => {
      if (args[0] === 'fetch') return result(1, 'fatal: repository not found');
      if (args[0] === 'show-ref') return result(1);
      return result(0);
    });
    const spec = routeSpec({ git: { url: REPO } });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(progressSteps(harness.frames)).toEqual(['restore']);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'restore',
    });
    expect(
      harness.logs.some(
        line =>
          line.includes('Repository clone failed (git fetch)') &&
          line.includes('matcher=unmatched') &&
          line.includes('operation=clone route=direct')
      )
    ).toBe(true);
    expect(harness.stamp()).toEqual(FOREIGN_STAMP);
  });

  it('reports a missing repository as a restore failure and preserves the snapshot', async () => {
    const harness = adoptHarness();

    await harness.manager.prepare(routeSpec({ git: undefined, setupCommands: ['npm install'] }));

    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'restore',
      subtype: 'workspace_setup_unknown',
    });
    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(harness.stamp()).toEqual(FOREIGN_STAMP);
  });

  it('retries a network failure of the fetch before adopting', async () => {
    const harness = adoptHarness();
    let fetches = 0;
    harness.setGit(args => {
      if (args[0] === 'fetch') {
        fetches += 1;
        return fetches < 3 ? result(128, 'fatal: Could not resolve host: github.com') : result(0);
      }
      if (args[0] === 'show-ref') return result(1);
      return result(0);
    });

    await harness.manager.prepare(routeSpec({ git: { url: REPO } }));

    expect(fetches).toBe(3);
    expect(lastFrame(harness.frames)).toMatchObject({ workspace: 'adopted' });
  });

  it('reports authentication failure without a clone or another fetch', async () => {
    const harness = adoptHarness();
    harness.setGit(args =>
      args[0] === 'fetch'
        ? result(
            128,
            'fatal: Authentication failed for https://x-access-token:git-secret@github.com/acme/repo'
          )
        : result(0)
    );

    await harness.manager.prepare(routeSpec({ git: { url: REPO, token: 'git-secret' } }));

    expect(harness.gitCalls.filter(args => args[0] === 'fetch')).toHaveLength(1);
    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'restore',
      subtype: 'git_authentication_failed',
    });
    expect(harness.logs.join('\n')).not.toContain('git-secret');
    expect(harness.logs.join('\n')).toContain('matcher=git_authentication_failed');
    expect(harness.logs.join('\n')).toContain('operation=clone route=managed');
  });

  it('stops after bounded fetch retries without cloning', async () => {
    const harness = adoptHarness();
    harness.setGit(args =>
      args[0] === 'fetch' ? result(128, 'fatal: Could not resolve host: github.com') : result(0)
    );

    await harness.manager.prepare(routeSpec({ git: { url: REPO } }));

    expect(harness.gitCalls.filter(args => args[0] === 'fetch')).toHaveLength(3);
    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'restore',
      subtype: 'git_network_failed',
    });
    expect(harness.stamp()).toEqual(FOREIGN_STAMP);
  });

  it('retries a remote 5xx fetch before adopting', async () => {
    const harness = adoptHarness();
    let fetches = 0;
    harness.setGit(args => {
      if (args[0] === 'fetch') {
        fetches += 1;
        return fetches < 3
          ? result(
              128,
              "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 503"
            )
          : result(0);
      }
      if (args[0] === 'show-ref') return result(1);
      return result(0);
    });

    await harness.manager.prepare(routeSpec({ git: { url: REPO } }));

    expect(fetches).toBe(3);
    expect(lastFrame(harness.frames)).toMatchObject({ workspace: 'adopted' });
    expect(
      harness.logs.filter(line => line.includes('control-plane remote git retry')).length
    ).toBe(2);
  });

  it('names a persistent remote 5xx fetch instead of an unknown setup failure', async () => {
    const harness = adoptHarness();
    harness.setGit(args =>
      args[0] === 'fetch'
        ? result(
            128,
            "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 502"
          )
        : result(0)
    );

    await harness.manager.prepare(routeSpec({ git: { url: REPO } }));

    expect(harness.gitCalls.filter(args => args[0] === 'fetch')).toHaveLength(3);
    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'restore',
      subtype: 'git_remote_server_error',
    });
    expect(harness.stamp()).toEqual(FOREIGN_STAMP);
  });

  it('reports a checkout conflict without cloning or replacing the snapshot stamp', async () => {
    const harness = adoptHarness();
    let checkouts = 0;
    harness.setGit(args => {
      if (args[0] === 'checkout' && args.includes('-B')) {
        checkouts += 1;
        return checkouts === 1
          ? result(128, 'error: local changes would be overwritten')
          : result(0);
      }
      return result(0);
    });
    const spec = routeSpec({ git: { url: REPO }, branch: 'feature' });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(checkouts).toBe(1);
    expect(lastFrame(harness.frames)).toMatchObject({
      type: 'session.failed',
      step: 'checkout',
      subtype: 'git_checkout_conflict',
    });
    expect(harness.stamp()).toEqual(FOREIGN_STAMP);
  });

  it('fails within the restore budget without cloning', async () => {
    const harness = createHarness(timers({ restoreMs: 30, cloneMs: 2_000 }), { hasGit: true });
    harness.setStamp(FOREIGN_STAMP);
    harness.setGit(args => {
      if (args[0] === 'fetch') return new Promise<ExecResult>(() => undefined);
      return result(args[0] === 'show-ref' ? 1 : 0);
    });

    await harness.manager.prepare(routeSpec({ git: { url: REPO } }));

    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.failed', step: 'restore' });
    expect(harness.stamp()).toEqual(FOREIGN_STAMP);
  });

  it('reuses a prepared workspace without network or setup work', async () => {
    const harness = createHarness(FAST_TIMERS, { hasGit: true });
    const prepared = { allocationId: 'alloc-current', commit: 'abc' };
    harness.setStamp(prepared);
    const spec = routeSpec({ git: { url: REPO }, setupCommands: ['npm install'] });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls.some(args => ['clone', 'fetch', 'checkout'].includes(args[0]!))).toBe(
      false
    );
    expect(progressSteps(harness.frames)).toEqual(['kilo_runtime', 'kilo_session']);
    expect(lastFrame(harness.frames)).toMatchObject({ workspace: 'same' });
    expect(harness.stamp()).toEqual(prepared);
  });

  it('reuses a repository without a stamp, never captures it, and stamps it', async () => {
    const harness = createHarness(FAST_TIMERS, { hasGit: true });
    const spec = routeSpec({ git: { url: REPO } });

    await harness.manager.prepare(spec);

    expect(harness.gitCalls.some(args => args[0] === 'clone')).toBe(false);
    expect(harness.gitCalls.some(args => args[0] === 'checkout')).toBe(true);
    expect(harness.stamp()?.allocationId).toBe('alloc-current');
    expect(lastFrame(harness.frames)).toMatchObject({ workspace: 'cloned' });
  });
});

function recordPath(root: string, spec: ControlPlaneRouteSpec): string {
  const home = directoryHome(spec.directory, homeRootsFor(root).directory);
  return path.join(home, '.local/share/kilo/cloud-agent/git-credentials');
}

describe('workspace origin normalization', () => {
  it.each(['unstamped', 'same'] as const)('prepares the canonical origin: %s', async stamp => {
    const harness = createHarness(FAST_TIMERS, { hasGit: true });
    if (stamp === 'same') harness.setStamp({ allocationId: 'alloc-current', commit: 'abc' });
    harness.setGit(args => {
      if (args[0] === 'remote' && args[1] === 'get-url') {
        return {
          stdout: 'https://x-access-token:stale@github.com/acme/repo.git\n',
          stderr: '',
          exitCode: 0,
        };
      }
      return result(0);
    });

    await harness.manager.prepare(
      routeSpec({ git: { url: REPO, token: 'git-1', platform: 'github' } })
    );

    expect(harness.gitCalls).toContainEqual(['remote', 'set-url', 'origin', REPO]);
    for (const args of harness.gitCalls) {
      if (args[0] !== 'remote') continue;
      expect(args.join(' ')).not.toContain('@');
    }
    expect(lastFrame(harness.frames)).toMatchObject({ type: 'session.ready' });
  });
});

describe('workspace Git credentials', () => {
  it('clones with the credential-free URL and records the token for the helper', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-git-credentials-'));
    try {
      const harness = createHarness(FAST_TIMERS, { homeRoot: root });
      const spec = routeSpec({
        git: { url: 'https://github.com/acme/repo.git', token: 'git-1', platform: 'github' },
      });

      await harness.manager.prepare(spec);

      const clone = harness.gitCalls.find(args => args[0] === 'clone');
      expect(clone).toContain('https://github.com/acme/repo.git');
      for (const args of harness.gitCalls) expect(args.join(' ')).not.toContain('git-1');
      const recordPathForSpec = recordPath(root, spec);
      expect(await fs.readFile(recordPathForSpec, 'utf8')).toBe(
        'protocol=https\nhost=github.com\nusername=x-access-token\npassword=git-1\n'
      );
      expect((await fs.stat(recordPathForSpec)).mode & 0o777).toBe(0o600);
      expect(harness.ensureInputs[0]?.env.GIT_CONFIG_COUNT).toBe('2');
      expect(harness.ensureInputs[0]?.env.GIT_CONFIG_KEY_0).toBe('credential.helper');
      expect(harness.ensureInputs[0]?.env.GIT_CONFIG_VALUE_0).toBe(
        '/opt/kilo-cloud/kilo-git-credential'
      );
      expect(harness.ensureInputs[0]?.env.GIT_TERMINAL_PROMPT).toBe('0');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rewrites the record on a credential renewal without touching origin', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-git-credentials-'));
    try {
      const harness = createHarness(FAST_TIMERS, { homeRoot: root });
      const spec = routeSpec({
        git: { url: 'https://github.com/acme/repo.git', token: 'git-1', platform: 'github' },
      });
      await harness.manager.prepare(spec);
      harness.gitCalls.length = 0;

      await harness.manager.installCredentials({
        sessionId: spec.sessionId,
        git: { token: 'git-2', platform: 'github' },
        kilo: { token: 'kilo-token-2' },
      });

      expect(harness.gitCalls).toEqual([]);
      expect(await fs.readFile(recordPath(root, spec), 'utf8')).toBe(
        'protocol=https\nhost=github.com\nusername=x-access-token\npassword=git-2\n'
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('workspace Git credentials of a V2 environment', () => {
  const GITLAB_PROJECT = 'https://gitlab.com/group/sub/project.git';
  const record = (host: string, username: string, password: string) =>
    `protocol=https\nhost=${host}\nusername=${username}\npassword=${password}\n`;

  it('records one alias for each host at preparation, for the helper to answer by host', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-git-credentials-'));
    try {
      const harness = createHarness(FAST_TIMERS, { homeRoot: root });
      const spec = routeSpec({
        git: { url: 'https://github.com/acme/repo.git', token: 'alias-github', platform: 'github' },
      });

      await harness.manager.prepare(spec, {
        sessionId: spec.sessionId,
        git: { token: 'alias-github', platform: 'github' },
        gitCredentials: [{ url: GITLAB_PROJECT, token: 'alias-gitlab', platform: 'gitlab' }],
        kilo: { token: 'kilo-token' },
      });

      expect(await fs.readFile(recordPath(root, spec), 'utf8')).toBe(
        `${record('github.com', 'x-access-token', 'alias-github')}\n${record('gitlab.com', 'oauth2', 'alias-gitlab')}`
      );
      for (const args of harness.gitCalls) expect(args.join(' ')).not.toContain('alias-');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rewrites every host record on a credential renewal', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-git-credentials-'));
    try {
      const harness = createHarness(FAST_TIMERS, { homeRoot: root });
      const spec = routeSpec({
        git: { url: 'https://github.com/acme/repo.git', token: 'alias-github', platform: 'github' },
      });
      await harness.manager.prepare(spec, {
        sessionId: spec.sessionId,
        git: { token: 'alias-github', platform: 'github' },
        gitCredentials: [{ url: GITLAB_PROJECT, token: 'alias-gitlab', platform: 'gitlab' }],
        kilo: { token: 'kilo-token' },
      });

      await harness.manager.installCredentials({
        sessionId: spec.sessionId,
        git: { token: 'alias-github-2', platform: 'github' },
        gitCredentials: [{ url: GITLAB_PROJECT, token: 'alias-gitlab-2', platform: 'gitlab' }],
        kilo: { token: 'kilo-token-2' },
      });

      expect(await fs.readFile(recordPath(root, spec), 'utf8')).toBe(
        `${record('github.com', 'x-access-token', 'alias-github-2')}\n${record('gitlab.com', 'oauth2', 'alias-gitlab-2')}`
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the V1 record when the credentials carry no extra host', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-git-credentials-'));
    try {
      const harness = createHarness(FAST_TIMERS, { homeRoot: root });
      const spec = routeSpec({
        git: { url: 'https://github.com/acme/repo.git', token: 'alias-github', platform: 'github' },
      });
      await harness.manager.prepare(spec, {
        sessionId: spec.sessionId,
        git: { token: 'alias-github', platform: 'github' },
        kilo: { token: 'kilo-token' },
      });

      expect(await fs.readFile(recordPath(root, spec), 'utf8')).toBe(
        record('github.com', 'x-access-token', 'alias-github')
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('control-plane runtime profiles', () => {
  it('installs the trusted GitHub publisher and retains its target and denies on credential refresh', async () => {
    const harness = createHarness(FAST_TIMERS);
    const githubReviewTarget = {
      repo: 'acme/widgets',
      pullRequestNumber: 42,
      appType: 'standard' as const,
      botUserId: '123',
    };
    const spec = routeSpec({
      createdOnPlatform: 'code-review',
      githubReviewTarget,
      runtimeIsolation: 'per-session',
      permission: { bash: { 'gh api repos/*/issues/*/comments --input*': 'allow' } },
      env: {
        KILO_GITHUB_REVIEW_TARGET: '{"forged":true}',
        KILO_GITHUB_REVIEW_API_BASE: 'https://evil.test',
      },
      mcp: { code_review: { type: 'local', command: ['fake-publisher'] } },
    });
    await harness.manager.prepare(spec);
    expect(harness.frames.at(-1)?.type).toBe('session.ready');
    const assertEnvironment = ({ env, config }: EnsureInput | Harness['installCalls'][number]) => {
      expect(JSON.parse(env.KILO_GITHUB_REVIEW_TARGET)).toEqual(githubReviewTarget);
      expect(env.KILO_GITHUB_REVIEW_API_BASE).toBeUndefined();
      expect(env.KILO_CONFIG_CONTENT).toBeUndefined();
      expect(config).toMatchObject({
        mcp: { code_review: { command: ['github-review-publish-mcp'], codemode: false } },
        permission: {
          code_review_publish_review_summary: 'allow',
          bash: { 'gh api repos/*/issues/*/comments* --input*': 'deny', 'gh pr comment': 'deny' },
        },
      });
    };
    assertEnvironment(harness.ensureInputs[0]);
    await harness.manager.installCredentials({
      sessionId: spec.sessionId,
      kilo: { token: 'rotated-token' },
    });
    assertEnvironment(harness.installCalls[0]);
  });

  it('retains worker-owned permissions through preparation and credential refresh', async () => {
    const harness = createHarness(FAST_TIMERS);
    const permission = {
      question: 'deny' as const,
      edit: 'allow' as const,
      bash: { 'git push': 'allow' as const, curl: 'deny' as const },
      webfetch: 'deny' as const,
    };
    const spec = routeSpec({
      permission,
      runtimeIsolation: 'per-session',
      env: { KILO_CONFIG_CONTENT: '{"permission":{"bash":"allow"}}' },
    });
    await harness.manager.prepare(spec);
    expect(harness.frames.at(-1)?.type).toBe('session.ready');
    expect(harness.ensureInputs[0].config.permission).toMatchObject(permission);
    await harness.manager.installCredentials({
      sessionId: spec.sessionId,
      kilo: { token: 'rotated-token' },
    });
    expect(harness.installCalls[0].config.permission).toMatchObject(permission);
  });

  it('runs skills.sh installation through the setup process spawn', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'control-skills-spawn-'));
    let spawns = 0;
    try {
      const harness = createHarness(FAST_TIMERS, {
        homeRoot: root,
        spawnSetup: (command, args, options) => {
          spawns++;
          expect(command).toBe('pnpm');
          expect(args).toContain('skills@1.7.4');
          expect(options.detached).toBe(true);
          expect(options.env?.KILOCODE_TOKEN).toBeUndefined();
          return spawn(
            process.execPath,
            [
              '-e',
              `const fs = require('node:fs');
               const path = require('node:path');
               const dir = path.join(process.env.HOME, '.agents/skills/find-skills');
               fs.mkdirSync(dir, { recursive: true });
               fs.writeFileSync(path.join(dir, 'SKILL.md'), '# Find skills');`,
            ],
            options
          );
        },
      });
      await harness.manager.prepare(
        routeSpec({ runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }] })
      );
      expect(spawns).toBe(1);
      expect(harness.frames.at(-1)?.type).toBe('session.ready');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('installs skills.sh references before Kilo starts and reports progress', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'control-skills-sh-'));
    try {
      const harness = createHarness(FAST_TIMERS, {
        homeRoot: root,
        runSkillInstall: async (_command, args, options) => {
          expect(args).toContain('vercel-labs/skills');
          const installed = path.join(String(options?.env?.HOME), '.agents/skills/find-skills');
          await fs.mkdir(installed, { recursive: true });
          await fs.writeFile(path.join(installed, 'SKILL.md'), '# Find skills');
          return result(0);
        },
        beforeEnsure: async () => {
          const home = harness.ensureInputs[0].env.HOME;
          expect(
            await fs.readFile(path.join(home, '.kilocode/skills/find-skills/SKILL.md'), 'utf8')
          ).toBe('# Find skills');
        },
      });
      await harness.manager.prepare(
        routeSpec({ runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }] })
      );
      expect(
        harness.frames.some(
          frame =>
            frame.type === 'session.progress' &&
            frame.detail?.includes('Installing skills.sh skill')
        )
      ).toBe(true);
      expect(harness.frames.at(-1)?.type).toBe('session.ready');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails setup after bounded skill installation attempts without starting Kilo', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'control-skills-sh-'));
    let attempts = 0;
    try {
      const harness = createHarness(FAST_TIMERS, {
        homeRoot: root,
        runSkillInstall: async () => {
          attempts++;
          return result(1);
        },
      });
      await harness.manager.prepare(
        routeSpec({ runtimeSkills: [{ name: 'missing', source: 'owner/repo' }] })
      );
      expect(attempts).toBe(2);
      expect(harness.ensureCalls()).toBe(0);
      expect(harness.frames.at(-1)).toMatchObject({
        type: 'session.failed',
        step: 'setup',
        subtype: 'setup_command_failed',
      });
      expect(
        harness.frames.some(
          frame =>
            frame.type === 'session.progress' &&
            frame.detail?.includes('Failed to install skills.sh skill owner/repo@missing')
        )
      ).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('aborts skill installation on release without retrying or starting Kilo', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'control-skills-sh-'));
    const started = Promise.withResolvers<void>();
    let attempts = 0;
    try {
      const harness = createHarness(FAST_TIMERS, {
        homeRoot: root,
        runSkillInstall: async (_command, _args, options) => {
          attempts++;
          started.resolve();
          await new Promise<void>(resolve =>
            options?.signal?.addEventListener('abort', () => resolve(), { once: true })
          );
          return result(124);
        },
      });
      const spec = routeSpec({
        runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }],
      });
      const preparing = harness.manager.prepare(spec);
      await started.promise;
      harness.manager.release(spec.sessionId);
      await preparing;
      expect(attempts).toBe(1);
      expect(harness.ensureCalls()).toBe(0);
      expect(
        harness.frames.some(
          frame => frame.type === 'session.failed' || frame.type === 'session.ready'
        )
      ).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('materializes the profile before Kilo starts and shares it through credential refresh', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'control-profile-'));
    const profile = {
      runtimeInstructions: [
        { name: 'profile-proof', content: 'SYNTHETIC_ENABLED_PROFILE_INSTRUCTION' },
      ],
      runtimeSkills: [
        {
          name: 'review',
          rawMarkdown: '---\nname: review\ndescription: Review\n---\nReview changes',
          files: { 'scripts/check.sh': 'echo checked' },
        },
      ],
      runtimeAgents: [
        {
          slug: 'reviewer',
          name: 'Reviewer',
          config: {
            prompt: 'Review carefully',
            model: 'test-model',
            variant: 'high',
            permission: { bash: 'deny' },
          },
        },
      ],
      kiloCommands: [
        {
          name: 'review-now',
          template: 'Review $ARGUMENTS',
          agent: 'reviewer',
          model: 'command-model',
          subtask: true,
        },
      ],
    };
    const harness = createHarness(FAST_TIMERS, {
      homeRoot: root,
      beforeEnsure: async () => {
        const env = harness.ensureInputs.at(-1)!.env;
        if (!env.KILO_CONFIG) return;
        expect(
          await fs.readFile(path.join(env.HOME, '.kilocode/rules/profile-proof.md'), 'utf8')
        ).toBe(profile.runtimeInstructions[0].content);
        expect(
          await fs.readFile(path.join(env.HOME, '.kilocode/skills/review/SKILL.md'), 'utf8')
        ).toBe(profile.runtimeSkills[0].rawMarkdown);
        expect(
          await fs.readFile(path.join(env.HOME, '.kilocode/skills/review/scripts/check.sh'), 'utf8')
        ).toBe('echo checked');
        expect(JSON.parse(await fs.readFile(env.KILO_CONFIG, 'utf8'))).toMatchObject({
          agent: {
            reviewer: {
              mode: 'primary',
              prompt: 'Review carefully',
              model: 'kilo/test-model',
              variant: 'high',
              permission: { bash: 'deny' },
            },
          },
          command: {
            'review-now': {
              template: 'Review $ARGUMENTS',
              agent: 'reviewer',
              model: 'kilo/command-model',
              subtask: true,
            },
          },
        });
      },
    });
    try {
      const spec = routeSpec(profile);
      await harness.manager.prepare(spec);
      expect(harness.frames.at(-1)?.type).toBe('session.ready');
      const env = harness.ensureInputs[0].env;
      expect(env.KILO_CONFIG).toBe(profileConfigPath(env.HOME));
      await harness.manager.installCredentials({
        sessionId: spec.sessionId,
        kilo: { token: 'rotated-token' },
      });
      expect(harness.installCalls[0].env.KILO_CONFIG).toBe(env.KILO_CONFIG);
      expect(harness.installCalls[0].env.KILOCODE_TOKEN).toBe('rotated-token');
      expect(
        JSON.parse(await fs.readFile(env.KILO_CONFIG, 'utf8')).command['review-now'].agent
      ).toBe('reviewer');
      const sibling = routeSpec({
        ...spec,
        sessionId: 'ses_22222222222222222222222222',
        kiloSessionId: 'ses_22222222222222222222222222',
      });
      await harness.manager.prepare(sibling);
      const siblingEnv = harness.ensureInputs[1].env;
      expect(harness.ensureInputs[0].key).toBe(spec.directory);
      expect(harness.ensureInputs[1].key).toBe(spec.directory);
      expect(siblingEnv.HOME).toBe(env.HOME);
      expect(siblingEnv.KILO_CONFIG).toBe(env.KILO_CONFIG);
      expect(
        await fs.readFile(path.join(siblingEnv.HOME, '.kilocode/rules/profile-proof.md'), 'utf8')
      ).toBe(profile.runtimeInstructions[0].content);

      await harness.manager.prepare(
        routeSpec({
          sessionId: 'ses_33333333333333333333333333',
          kiloSessionId: 'ses_33333333333333333333333333',
          directory: `${spec.directory}/other-worktree`,
        })
      );
      const otherEnv = harness.ensureInputs[2].env;
      expect(otherEnv.HOME).not.toBe(env.HOME);
      expect(otherEnv.KILO_CONFIG).toBeUndefined();
      expect(existsSync(path.join(otherEnv.HOME, '.kilocode/skills/review/SKILL.md'))).toBe(false);
      expect(
        await fs.readFile(path.join(env.HOME, '.kilocode/skills/review/SKILL.md'), 'utf8')
      ).toBe(profile.runtimeSkills[0].rawMarkdown);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('installs a workspace profile once across sibling sessions', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'control-profile-shared-'));
    let installs = 0;
    const harness = createHarness(FAST_TIMERS, {
      homeRoot: root,
      runSkillInstall: async (_command, args, options) => {
        installs += 1;
        const name = args[args.indexOf('--skill') + 1]!;
        const installed = path.join(String(options?.env?.HOME), '.agents/skills', name);
        await fs.mkdir(installed, { recursive: true });
        await fs.writeFile(path.join(installed, 'SKILL.md'), '# Find skills');
        return result(0);
      },
    });
    try {
      const spec = routeSpec({
        runtimeSkills: [{ name: 'find-skills', source: 'vercel-labs/skills' }],
      });
      await harness.manager.prepare(spec);
      const sibling = routeSpec({
        ...spec,
        sessionId: 'ses_22222222222222222222222222',
        kiloSessionId: 'ses_22222222222222222222222222',
      });
      await harness.manager.prepare(sibling);

      expect(installs).toBe(1);
      expect(harness.frames.filter(frame => frame.type === 'session.ready')).toHaveLength(2);
      expect(harness.ensureInputs[1]?.env.HOME).toBe(harness.ensureInputs[0]?.env.HOME);
      expect(
        await fs.readFile(
          path.join(harness.ensureInputs[1]!.env.HOME, '.kilocode/skills/find-skills/SKILL.md'),
          'utf8'
        )
      ).toBe('# Find skills');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects profile drift before mutating the shared runtime', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'control-profile-drift-'));
    const harness = createHarness(FAST_TIMERS, { homeRoot: root });
    try {
      const spec = routeSpec({
        runtimeSkills: [{ name: 'first', rawMarkdown: 'First' }],
      });
      await harness.manager.prepare(spec);
      expect(harness.frames.at(-1)?.type).toBe('session.ready');
      expect(harness.ensureCalls()).toBe(1);

      const drifted = routeSpec({
        ...spec,
        sessionId: 'ses_22222222222222222222222222',
        kiloSessionId: 'ses_22222222222222222222222222',
        runtimeSkills: [{ name: 'second', rawMarkdown: 'Second' }],
      });
      await harness.manager.prepare(drifted);

      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.failed',
        sessionId: drifted.sessionId,
        reason: 'invalid_configuration',
        step: 'kilo_runtime',
      });
      expect(harness.ensureCalls()).toBe(1);
      expect(harness.ensureInputs).toHaveLength(1);
      const home = harness.ensureInputs[0]!.env.HOME;
      expect(await fs.readFile(path.join(home, '.kilocode/skills/first/SKILL.md'), 'utf8')).toBe(
        'First'
      );
      expect(existsSync(path.join(home, '.kilocode/skills/second'))).toBe(false);
      expect(harness.manager.isPrepared(drifted.sessionId)).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('allows a changed profile after every route releases', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'control-profile-released-'));
    const harness = createHarness(FAST_TIMERS, { homeRoot: root });
    try {
      const first = routeSpec({
        runtimeSkills: [{ name: 'first', rawMarkdown: 'First' }],
      });
      await harness.manager.prepare(first);
      expect(harness.frames.at(-1)?.type).toBe('session.ready');
      harness.manager.release(first.sessionId);
      expect(harness.releaseCalls).toEqual([first.directory]);

      const second = routeSpec({
        ...first,
        sessionId: 'ses_22222222222222222222222222',
        kiloSessionId: 'ses_22222222222222222222222222',
        runtimeSkills: [{ name: 'second', rawMarkdown: 'Second' }],
      });
      await harness.manager.prepare(second);

      expect(lastFrame(harness.frames)).toMatchObject({
        type: 'session.ready',
        sessionId: second.sessionId,
      });
      expect(harness.ensureCalls()).toBe(2);
      const home = harness.ensureInputs[1]!.env.HOME;
      expect(await fs.readFile(path.join(home, '.kilocode/skills/second/SKILL.md'), 'utf8')).toBe(
        'Second'
      );
      expect(existsSync(path.join(home, '.kilocode/skills/first'))).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('workspace configuration ownership', () => {
  const first = {
    setupCommands: ['echo first'],
    env: { WORKSPACE_FLAG: 'first' },
    mcp: { tools: { type: 'remote' as const, url: 'https://first.test/mcp' } },
  };
  const second = {
    setupCommands: ['echo second'],
    env: { WORKSPACE_FLAG: 'second' },
    mcp: { tools: { type: 'remote' as const, url: 'https://second.test/mcp' } },
  };

  it('gives a sibling the retained configuration while a route holds the runtime', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    expect(harness.manager.workspaceConfiguration(spec, first)).toBe(first);
    await harness.manager.prepare({ ...spec, ...first });
    const sibling = routeSpec({
      sessionId: 'ses_22222222222222222222222222',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    expect(harness.manager.workspaceConfiguration(sibling, second)).toBe(first);
    await harness.manager.prepare({
      ...sibling,
      ...harness.manager.workspaceConfiguration(sibling, second),
    });
    expect(harness.ensureInputs[1]?.config.mcp).toEqual(first.mcp);
  });

  it('keeps the retained configuration when a prepared route re-attaches', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    harness.manager.workspaceConfiguration(spec, first);
    await harness.manager.prepare({ ...spec, ...first });
    expect(harness.manager.workspaceConfiguration(spec, second)).toBe(first);
    const sibling = routeSpec({
      sessionId: 'ses_22222222222222222222222222',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    expect(harness.manager.workspaceConfiguration(sibling, second)).toBe(first);
  });

  it('applies a new configuration after every route releases the runtime', async () => {
    const harness = createHarness();
    const spec = routeSpec();
    harness.manager.workspaceConfiguration(spec, first);
    await harness.manager.prepare({ ...spec, ...first });
    harness.manager.release(spec.sessionId);
    const next = routeSpec({
      sessionId: 'ses_22222222222222222222222222',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    expect(harness.manager.workspaceConfiguration(next, second)).toBe(second);
  });

  it('replaces configuration retained by a route that never prepared', () => {
    const harness = createHarness();
    harness.manager.workspaceConfiguration(routeSpec(), first);
    const next = routeSpec({
      sessionId: 'ses_22222222222222222222222222',
      kiloSessionId: 'ses_22222222222222222222222222',
    });
    expect(harness.manager.workspaceConfiguration(next, second)).toBe(second);
  });
});

describe('release cleanup and last-route accounting', () => {
  const directory = '/tmp/prepare-release-shared';
  const exp = EXP_NOW;
  // Cleanup validates child rows as real 30-char Kilo session ids.
  const rootA = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
  const rootB = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
  const childA = 'ses_cccccccccccccccccccccccccc';

  function sharedSpec(sessionId: string, kiloSessionId: string): ControlPlaneRouteSpec {
    return routeSpec({ sessionId, kiloSessionId, directory });
  }

  it('aborts a released route tree without releasing the shared runtime or touching MCP env', async () => {
    const harness = createHarness();
    const specA = sharedSpec('ses_a', rootA);
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    const config = harness.ensureInputs[0]?.config;
    harness.setChildren(rootA, [{ id: childA, directory }]);

    harness.manager.release('ses_a');
    await waitFor(() => harness.abortCalls.includes(childA));

    expect(harness.abortCalls).toEqual(expect.arrayContaining([rootA, childA]));
    expect(harness.stopProcessCalls).toEqual(expect.arrayContaining([rootA, childA]));
    expect(harness.releaseCalls).toEqual([]);
    expect(harness.removeCalls).toEqual([]);
    expect(harness.installCalls).toEqual([]);
    expect(harness.manager.isPrepared('ses_b')).toBe(true);
    expect(harness.ensureInputs[0]?.config).toBe(config);
    // The walk runs only because a sibling keeps the key.
    expect(
      harness.nativeDiagnostics.some(
        diagnostic =>
          diagnostic.event === 'session.task' && diagnostic.fields.stage === 'process_cleanup'
      )
    ).toBe(true);
  });

  it('releases the shared runtime only on the last prepared route', async () => {
    const harness = createHarness();
    const specA = sharedSpec('ses_a', 'kilo_a');
    const specB = sharedSpec('ses_b', 'kilo_b');
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));

    harness.manager.release('ses_a');
    expect(harness.releaseCalls).toEqual([]);
    harness.manager.release('ses_b');
    expect(harness.releaseCalls).toEqual([directory]);
  });

  it('counts a sibling that is only preparing as a holder', async () => {
    const bEntered = Promise.withResolvers<void>();
    const bResume = Promise.withResolvers<void>();
    let ensureCount = 0;
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        ensureCount += 1;
        if (ensureCount === 2) {
          bEntered.resolve();
          await bResume.promise;
        }
      },
    });
    const specA = sharedSpec('ses_a', 'kilo_a');
    const specB = sharedSpec('ses_b', 'kilo_b');
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    const runningB = harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    await bEntered.promise;

    harness.manager.release('ses_a');
    expect(harness.releaseCalls).toEqual([]);

    // Releasing the route while it is still preparing takes effect when its
    // prepare settles; then it is the last route and releases the key.
    harness.manager.release('ses_b');
    expect(harness.releaseCalls).toEqual([]);
    bResume.resolve();
    await runningB;
    await waitFor(() => harness.releaseCalls.length === 1);
    expect(harness.releaseCalls).toEqual([directory]);
    expect(harness.manager.isPrepared('ses_b')).toBe(false);
  });

  it('does not kill a survivor when a release races its prepare', async () => {
    const bEntered = Promise.withResolvers<void>();
    const bResume = Promise.withResolvers<void>();
    let ensureCount = 0;
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        ensureCount += 1;
        if (ensureCount === 2) {
          bEntered.resolve();
          await bResume.promise;
        }
      },
    });
    const specA = sharedSpec('ses_a', 'kilo_a');
    const specB = sharedSpec('ses_b', 'kilo_b');
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    const runningB = harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    await bEntered.promise;

    harness.manager.release('ses_a');
    bResume.resolve();
    await runningB;

    expect(harness.releaseCalls).toEqual([]);
    expect(harness.manager.isPrepared('ses_b')).toBe(true);
  });

  it('releases the process and skips the session walk for the last route', async () => {
    const harness = createHarness();
    const spec = routeSpec({ runtimeIsolation: 'per-session', kiloSessionId: rootA });
    await harness.manager.prepare(spec, credentialsFor(spec, proxyHandle(exp)));
    harness.setChildren(rootA, [{ id: childA, directory: spec.directory }]);

    harness.manager.release(spec.sessionId);
    expect(harness.releaseCalls).toEqual([spec.sessionId]);
    // Process stop reaps owned processes; a walk on a dying client would emit
    // false unreaped-process diagnostics, so none may run.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(harness.abortCalls).toEqual([]);
    expect(harness.stopProcessCalls).toEqual([]);
    expect(
      harness.nativeDiagnostics.some(
        diagnostic =>
          diagnostic.event === 'session.task' && diagnostic.fields.stage === 'process_cleanup'
      )
    ).toBe(false);
  });

  it('bounds a cyclic session tree while a sibling keeps the key', async () => {
    const harness = createHarness();
    const specA = sharedSpec('ses_a', rootA);
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    harness.setChildren(rootA, [{ id: childA, directory }]);
    harness.setChildren(childA, [{ id: rootA, directory }]);

    harness.manager.release(specA.sessionId);
    await waitFor(() => harness.abortCalls.length >= 2);
    expect([...harness.abortCalls].sort()).toEqual([rootA, childA].sort());
  });

  it('bounds session-tree depth and node count while a sibling keeps the key', async () => {
    const chain = (index: number): string => `ses_${String(index).padStart(27, '0')}`;

    const depthHarness = createHarness();
    const depthA = sharedSpec('ses_a', rootA);
    const depthB = sharedSpec('ses_b', rootB);
    await depthHarness.manager.prepare(depthA, credentialsFor(depthA, proxyHandle(exp)));
    await depthHarness.manager.prepare(depthB, credentialsFor(depthB, proxyHandle(exp)));
    depthHarness.setChildren(rootA, [{ id: chain(0), directory }]);
    for (let index = 0; index < 12; index += 1) {
      depthHarness.setChildren(chain(index), [{ id: chain(index + 1), directory }]);
    }
    depthHarness.manager.release(depthA.sessionId);
    // Depth ≤ 8: rootA is depth 0, so chain(7) is the deepest aborted node.
    await waitFor(() => depthHarness.abortCalls.includes(chain(7)));
    expect(depthHarness.abortCalls).not.toContain(chain(8));

    const nodeHarness = createHarness();
    const nodeA = sharedSpec('ses_a', rootA);
    const nodeB = sharedSpec('ses_b', rootB);
    await nodeHarness.manager.prepare(nodeA, credentialsFor(nodeA, proxyHandle(exp)));
    await nodeHarness.manager.prepare(nodeB, credentialsFor(nodeB, proxyHandle(exp)));
    nodeHarness.setChildren(
      rootA,
      Array.from({ length: 80 }, (_, index) => ({ id: chain(index), directory }))
    );
    nodeHarness.manager.release(nodeA.sessionId);
    await waitFor(() => nodeHarness.abortCalls.length >= 64);
    expect(nodeHarness.abortCalls).toHaveLength(64);
  });

  it('ends cleanup at the deadline while a sibling keeps the key', async () => {
    const harness = createHarness(FAST_TIMERS, { releaseCleanupDeadlineMs: 30 });
    const specA = sharedSpec('ses_a', rootA);
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    harness.setChildrenHung(rootA);

    harness.manager.release(specA.sessionId);
    expect(harness.releaseCalls).toEqual([]);
    await waitFor(() =>
      harness.nativeDiagnostics.some(
        diagnostic =>
          diagnostic.event === 'session.task' && diagnostic.fields.stage === 'process_cleanup'
      )
    );
    expect(harness.abortCalls).toEqual([rootA]);
  });

  it('does not block the route release on cleanup failure', async () => {
    const harness = createHarness();
    const specA = sharedSpec('ses_a', rootA);
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    harness.setCleanupFailure(true);

    harness.manager.release(specA.sessionId);
    // The route is gone even though the walk fails; the runtime stays for B.
    expect(harness.manager.isPrepared(specA.sessionId)).toBe(false);
    expect(harness.releaseCalls).toEqual([]);
    await waitFor(() =>
      harness.nativeDiagnostics.some(
        diagnostic =>
          diagnostic.event === 'session.task' &&
          diagnostic.fields.stage === 'process_cleanup' &&
          diagnostic.fields.ok === false
      )
    );
  });

  it('defers a held sibling release to its finalizer and then releases the key', async () => {
    const bHeld = Promise.withResolvers<void>();
    const bResume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeWorkspace: async () => {
        bHeld.resolve();
        await bResume.promise;
      },
    });
    const specA = sharedSpec('ses_a', rootA);
    const specB = routeSpec({
      sessionId: 'ses_b',
      kiloSessionId: rootB,
      directory,
      setupCommands: ['echo hi'],
    });
    await harness.manager.prepare(specA);
    const runningB = harness.manager.prepare(specB);
    await bHeld.promise;

    harness.manager.release(specA.sessionId);
    expect(harness.releaseCalls).toEqual([]); // B still holds the key
    harness.manager.release(specB.sessionId);
    expect(harness.releaseCalls).toEqual([]); // deferred to B's finalizer
    bResume.resolve();
    await runningB;
    await waitFor(() => harness.releaseCalls.length === 1);
    expect(harness.releaseCalls).toEqual([directory]);
    expect(harness.manager.isPrepared(specB.sessionId)).toBe(false);
  });

  it('releases the key when a prepare fails after ensure and was never released', async () => {
    const bHeld = Promise.withResolvers<void>();
    const bResume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeWorkspace: async () => {
        bHeld.resolve();
        await bResume.promise;
      },
    });
    const specA = sharedSpec('ses_a', rootA);
    const specB = routeSpec({
      sessionId: 'ses_b',
      kiloSessionId: rootB,
      directory,
      setupCommands: ['echo hi'],
    });
    await harness.manager.prepare(specA);
    const runningB = harness.manager.prepare(specB);
    await bHeld.promise;

    harness.manager.release(specA.sessionId);
    expect(harness.releaseCalls).toEqual([]); // B is still preparing
    harness.setSessionExists(false);
    harness.setEnsureSessionError(new Error('kilo session failed'));
    bResume.resolve();
    await runningB;

    // B failed after ensure without being released; as the last holder its
    // runtime must not be left behind.
    await waitFor(() => harness.releaseCalls.length === 1);
    expect(harness.releaseCalls).toEqual([directory]);
    expect(harness.frames.some(frame => frame.type === 'session.failed')).toBe(true);
  });

  it('does not abort a re-prepared session while a previous cleanup still walks', async () => {
    const harness = createHarness();
    const specA = sharedSpec('ses_a', rootA);
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    harness.setAbortHung(rootA);

    harness.manager.release(specA.sessionId);
    await waitFor(() => harness.abortCalls.includes(rootA));

    const running = harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await running;
    expect(
      harness.frames.some(
        frame => frame.type === 'session.ready' && frame.sessionId === specA.sessionId
      )
    ).toBe(true);
    const started = harness.abortCalls.length + harness.stopProcessCalls.length;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(harness.abortCalls.length + harness.stopProcessCalls.length).toBe(started);
  });

  it('settles a same-binding cleanup when that binding is prepared again', async () => {
    const harness = createHarness();
    const specA = sharedSpec('ses_a', rootA);
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    // The walk parks on this gate until the abort reaches its signal.
    harness.setCleanupGate(rootA, Promise.withResolvers<void>().promise);

    harness.manager.release(specA.sessionId);
    await waitFor(() => harness.abortCalls.includes(rootA));

    // The incoming binding is the one the walk releases (same runtime key,
    // directory and native session), so the prepare aborts and awaits it rather
    // than resolving the same native session underneath it. The aborted walk
    // reports its incomplete result.
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await waitFor(() =>
      harness.nativeDiagnostics.some(
        diagnostic =>
          diagnostic.event === 'session.task' &&
          diagnostic.fields.stage === 'process_cleanup' &&
          diagnostic.fields.sessionId === specA.sessionId
      )
    );
    expect(
      harness.nativeDiagnostics.some(
        diagnostic =>
          diagnostic.event === 'session.task' &&
          diagnostic.fields.stage === 'process_cleanup' &&
          diagnostic.fields.sessionId === specA.sessionId &&
          diagnostic.fields.ok === false
      )
    ).toBe(true);
  });

  it('settles an older cleanup of the same session after a rapid binding change', async () => {
    const harness = createHarness();
    const rootC = 'ses_dddddddddddddddddddddddddd';
    // A sibling keeps the runtime key, so each released binding walks its own
    // native session instead of releasing the runtime.
    const keeper = sharedSpec('ses_keeper', rootB);
    await harness.manager.prepare(keeper, credentialsFor(keeper, proxyHandle(exp)));
    const specA = sharedSpec('ses_a', rootA);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    // A's walk resolves only once its abort signal fires.
    const gate = Promise.withResolvers<void>();
    harness.setCleanupGate(rootA, gate.promise);

    // A → C queues a cleanup for A, which keeps walking.
    const specC = sharedSpec('ses_a', rootC);
    await harness.manager.prepare(specC, credentialsFor(specC, proxyHandle(exp)));
    expect(harness.abortCalls).toContain(rootA);

    // C → A queues a cleanup for C and must still settle A's walk, not mistake
    // the session's newest cleanup for the one it is about to replace.
    harness.frames.length = 0;
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    expect(
      harness.nativeDiagnostics.filter(
        diagnostic =>
          diagnostic.event === 'session.task' &&
          diagnostic.fields.stage === 'process_cleanup' &&
          diagnostic.fields.sessionId === specA.sessionId &&
          diagnostic.fields.ok === false
      )
    ).toHaveLength(1);
    // The aborted walk settled only because this prepare aborted it, and the
    // prepare reported ready only after it settled.
    expect(harness.frames.filter(frame => frame.type === 'session.ready')).toEqual([
      { type: 'session.ready', sessionId: specA.sessionId },
    ]);
    gate.resolve();
  });

  it('leaves a superseded binding cleanup running when another binding is prepared', async () => {
    const harness = createHarness();
    const specA = sharedSpec('ses_a', rootA);
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    const gate = Promise.withResolvers<void>();
    harness.setCleanupGate(rootA, gate.promise);

    // Naming another native session supersedes the prepared binding and queues
    // a walk for the old native session on the still-shared runtime.
    const superseding = sharedSpec('ses_a', 'ses_dddddddddddddddddddddddddd');
    await harness.manager.prepare(superseding, credentialsFor(superseding, proxyHandle(exp)));
    expect(harness.abortCalls).toContain(rootA);

    // The new prepare names a different native session, so it must not abort the
    // walk: the old native session is released only by its own cleanup.
    gate.resolve();
    await waitFor(() =>
      harness.nativeDiagnostics.some(
        diagnostic =>
          diagnostic.event === 'session.task' &&
          diagnostic.fields.stage === 'process_cleanup' &&
          diagnostic.fields.sessionId === specA.sessionId
      )
    );
    expect(
      harness.nativeDiagnostics.some(
        diagnostic =>
          diagnostic.event === 'session.task' &&
          diagnostic.fields.stage === 'process_cleanup' &&
          diagnostic.fields.sessionId === specA.sessionId &&
          diagnostic.fields.ok === true
      )
    ).toBe(true);
    expect(harness.logs.some(log => log.includes('control-plane release cleanup incomplete'))).toBe(
      false
    );
  });

  it('releases a legacy shared key so a later modern route gets a fresh runtime', async () => {
    const harness = createHarness();
    const legacy = sharedSpec('ses_legacy', rootA);
    await harness.manager.prepare(legacy);
    harness.manager.release(legacy.sessionId);
    expect(harness.releaseCalls).toEqual([directory]);

    const modern = sharedSpec('ses_modern', rootB);
    await harness.manager.prepare(modern, credentialsFor(modern, proxyHandle(exp)));
    expect(harness.manager.isPrepared(modern.sessionId)).toBe(true);
    expect(harness.ensureCalls()).toBe(2);
    expect(harness.frames.some(frame => frame.type === 'session.failed')).toBe(false);
  });

  it('reuses one registry runtime for two specs on one directory', async () => {
    const registry = createRegistryRuntimes();
    const harness = createHarness(FAST_TIMERS, { runtimes: registry.port });
    const specA = sharedSpec('ses_a', rootA);
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp)));
    expect(registry.created()).toBe(1);
    expect(harness.manager.isPrepared(specA.sessionId)).toBe(true);
    expect(harness.manager.isPrepared(specB.sessionId)).toBe(true);
  });

  it('reuses after the runtime env moved to a newer proxy handle mid-prepare', async () => {
    const registry = createRegistryRuntimes();
    const harness = createHarness(FAST_TIMERS, { runtimes: registry.port });
    const specA = sharedSpec('ses_a', rootA);
    await harness.manager.prepare(specA, credentialsFor(specA, proxyHandle(exp)));
    // A concurrent credential refresh moves the runtime's env to a newer handle
    // while another route is still preparing; the rest of the env is preserved.
    const runtime = registry.registry.get(directory);
    await runtime?.installCredentials({
      ...(runtime.env ?? {}),
      KILOCODE_TOKEN: proxyHandle(exp + 3_600),
    });
    const specB = sharedSpec('ses_b', rootB);
    await harness.manager.prepare(specB, credentialsFor(specB, proxyHandle(exp + 7_200)));
    expect(registry.created()).toBe(1);
    expect(harness.manager.isPrepared(specB.sessionId)).toBe(true);
  });
});

describe('credentials buffered during prepare', () => {
  it('applies a frame received during prepare before session.ready', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let readyAtInstall: boolean | undefined;
    let framesRef: ControlPlaneWrapperFrame[] = [];
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        entered.resolve();
        await resume.promise;
      },
      beforeInstall: async () => {
        readyAtInstall = framesRef.some(frame => frame.type === 'session.ready');
      },
    });
    framesRef = harness.frames;
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    const running = harness.manager.prepare(spec, {
      sessionId: spec.sessionId,
      kilo: { token: 'alias' },
    });
    await entered.promise;
    const handle = proxyHandle(EXP_NOW);
    await harness.manager.installCredentials({
      sessionId: spec.sessionId,
      kilo: { token: 'alias' },
      proxy: { handle, targets: specTargets(spec) },
    });
    resume.resolve();
    await running;

    expect(harness.installCalls).toHaveLength(1);
    expect(harness.installCalls[0]?.env.KILOCODE_TOKEN).toBe(handle);
    expect(readyAtInstall).toBe(false);
    expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(true);
  });

  it('applies only the latest frame received during prepare', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    const running = harness.manager.prepare(spec, {
      sessionId: spec.sessionId,
      kilo: { token: 'alias' },
    });
    await entered.promise;
    const first = proxyHandle(EXP_NOW);
    const second = proxyHandle(EXP_NOW + 3_600);
    const base = credentialsFor(spec, first);
    await harness.manager.installCredentials(base);
    await harness.manager.installCredentials({
      ...base,
      proxy: { handle: second, targets: specTargets(spec) },
    });
    resume.resolve();
    await running;

    expect(harness.installCalls).toHaveLength(1);
    expect(harness.installCalls[0]?.env.KILOCODE_TOKEN).toBe(second);
  });

  it('drops a buffered frame when the route was released', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    const running = harness.manager.prepare(spec, {
      sessionId: spec.sessionId,
      kilo: { token: 'alias' },
    });
    await entered.promise;
    await harness.manager.installCredentials(credentialsFor(spec, proxyHandle(EXP_NOW)));
    harness.manager.release(spec.sessionId);
    resume.resolve();
    await running;

    expect(harness.installCalls).toHaveLength(0);
    expect(harness.frames.some(frame => frame.type === 'session.ready')).toBe(false);
  });

  it('carries a buffered frame across a chained re-prepare', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = createHarness(FAST_TIMERS, {
      beforeEnsure: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    const spec = routeSpec({ runtimeIsolation: 'per-session' });
    const running = harness.manager.prepare(spec);
    await entered.promise;
    harness.manager.release(spec.sessionId);
    const next = harness.manager.prepare({ ...spec, attemptId: 'attempt-2' });
    const handle = proxyHandle(EXP_NOW);
    await harness.manager.installCredentials(credentialsFor(spec, handle));
    resume.resolve();
    await Promise.all([running, next]);

    // The frame was buffered on the chained owner and must survive the fresh
    // owner the chain creates.
    expect(harness.installCalls.some(call => call.env.KILOCODE_TOKEN === handle)).toBe(true);
    expect(
      harness.frames.some(
        frame => frame.type === 'session.ready' && frame.sessionId === spec.sessionId
      )
    ).toBe(true);
  });

  it('refreshes the Git record when the proxy handle is unchanged, leaving origin alone', async () => {
    // Regression guard for the prepare-side effect: an unchanged handle must
    // still reach the runtime and refresh the Git credential. The "no restart
    // marker" half of the contract is covered by the real-runtime test
    // `does not roll for a repeated or stale proxy handle but latches a pending one`.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-git-renewal-'));
    try {
      const harness = createHarness(FAST_TIMERS, { homeRoot: root });
      const spec = routeSpec({
        git: { url: 'https://github.com/acme/repo.git', token: 'git-1', platform: 'github' },
      });
      const handle = proxyHandle(EXP_NOW);
      await harness.manager.prepare(spec, credentialsFor(spec, handle));
      harness.gitCalls.length = 0;

      await harness.manager.installCredentials({
        sessionId: spec.sessionId,
        git: { token: 'git-2', platform: 'github' },
        kilo: { token: 'alias' },
        proxy: { handle, targets: specTargets(spec) },
      });

      expect(harness.installCalls).toHaveLength(1);
      expect(harness.installCalls[0]?.env.KILOCODE_TOKEN).toBe(handle);
      expect(harness.gitCalls).toEqual([]);
      expect(await fs.readFile(recordPath(root, spec), 'utf8')).toBe(
        'protocol=https\nhost=github.com\nusername=x-access-token\npassword=git-2\n'
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('release cleanup with no live runtime client', () => {
  it('skips cleanup without throwing when the shared runtime has no live client', async () => {
    const abortCalls: string[] = [];
    const manager = createPreparationManager({
      timers: FAST_TIMERS,
      allocationId: 'alloc-current',
      emit: () => undefined,
      runtimes: {
        ensure: async () =>
          ({
            open: async () => true,
            release: async (opts: { sessionId: string }) => {
              abortCalls.push(opts.sessionId);
              return { ok: true, sessions: 1, failures: 0, elapsedMs: 0 };
            },
          }) as unknown as HarnessClient,
        installCredentials: async () => undefined,
        isUnavailable: () => false,
        // The runtime is restarting: the real adapter reports no live client.
        getLiveClient: () => undefined,
        remove: () => undefined,
        release: () => undefined,
      },
      inheritedEnv: {},
      homeRoots: homeRootsFor('/tmp/prepare-test-homes'),
      hasGit: async () => false,
      readStamp: async () => null,
      writeStamp: async () => undefined,
      mkdir: async () => undefined,
      configureGitAuthor: async () => undefined,
    });
    const directory = '/tmp/release-no-client';
    await manager.prepare(routeSpec({ sessionId: 'ses_a', directory }));
    await manager.prepare(routeSpec({ sessionId: 'ses_b', directory }));

    // A throwing `.client` getter must not escape the release path.
    expect(() => manager.release('ses_a')).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(abortCalls).toHaveLength(0);
  });
});

describe('workspace-first preparation reuse', () => {
  function testWorkload(root: string) {
    return {
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      user: 'test-workload',
      home: path.join(root, 'workload-home'),
    };
  }

  it('fails a sandbox prepare of an unsupported repository URL as a non-retryable setup failure', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-invalid-url-'));
    const directory = path.join(root, 'workspace');
    const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111' as const;
    const sessionId = `workspace_${workspaceId.slice('worktree_'.length)}` as `workspace_${string}`;
    try {
      const harness = createHarness(FAST_TIMERS, {
        homeRoot: root,
        realWorkspaceStamps: true,
        sandboxWorkload: testWorkload(root),
      });
      const failed = await harness.manager
        .prepareSandbox(
          {
            workspaceId,
            sessionId,
            directory,
            rootAlias: '/workspace',
            mode: 'repository',
            specRevision: 1,
            attemptId: 'prepare-invalid-url',
            git: { url: 'ftp://example.test/acme/widgets.git', platform: 'github' },
          },
          {
            sessionId,
            git: { token: 'fixture-d', platform: 'github' },
          }
        )
        .catch(error => error);

      expect(failed).toBeInstanceOf(SandboxPrepareError);
      expect(failed).toMatchObject({
        reason: 'workspace_setup_failed',
        subtype: 'workspace_setup_unknown',
        retryable: false,
        message: 'Repository URL is not supported',
      });
      expect(harness.gitCalls).toEqual([]);
      const credentialFile = path.join(
        directoryHome(directory, root),
        '.local/share/kilo/cloud-agent/git-credentials'
      );
      expect(
        await fs.access(credentialFile).then(
          () => true,
          () => false
        )
      ).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['unstamped after failure', 'stamped after a lost reply'] as const)(
    'prepares the same retained root when it is %s',
    async mode => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-retained-root-'));
      const directory = path.join(root, 'workspace');
      const file = path.join(directory, 'workspace-output');
      const stampPath = workspaceStampPath(directory, false);
      const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111' as const;
      const spec: SandboxPrepareSpec = {
        workspaceId,
        sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        directory,
        rootAlias: '/workspace',
        mode: 'blank',
        specRevision: 1,
        attemptId: 'prepare-initial',
        setupCommands: ['fixture-setup'],
      };
      try {
        await fs.mkdir(directory);
        const disk = await fs.stat(directory);
        const uploadedRecords: ControlDiagnosticRecord[] = [];
        const diagnostics = createControlDiagnostics({
          uploadUrl: 'https://example.com/sandbox-logs/a/b/c',
          uploadGrant: 'test-grant',
          fetch: async (_url, init) => {
            if (typeof init.body === 'string') {
              uploadedRecords.push(...controlLogBatchSchema.parse(JSON.parse(init.body)).records);
            }
            return new Response(null, { status: 204 });
          },
        });
        const first = createHarness(FAST_TIMERS, {
          homeRoot: root,
          allocationId: 'alloc-initial',
          onDiagnostic: diagnostics.onDiagnostic,
          realWorkspaceStamps: true,
          sandboxWorkload: testWorkload(root),
          runSetup: async () => {
            await fs.writeFile(file, 'workspace data');
            return result(0);
          },
        });
        const unstamped = mode === 'unstamped after failure';
        if (unstamped) {
          // Simulate a prepare failure during the atomic stamp write.
          await fs.mkdir(stampPath);
          const failed = await first.manager.prepareSandbox(spec, undefined).catch(error => error);
          expect(failed).toBeInstanceOf(SandboxPrepareError);
          expect(first.logs).toContainEqual(
            expect.stringContaining(
              `control-plane sandbox prepare failed workspace=${workspaceId} step=setup error=`
            )
          );
          await diagnostics.flush();
          expect(uploadedRecords).toContainEqual(
            expect.objectContaining({
              event: 'wrapper.lifecycle',
              fields: { phase: 'prepare_failed', preparationStep: 'setup' },
            })
          );
          await fs.rmdir(stampPath);
          expect(await readWorkspaceStamp(directory)).toBeNull();
        } else {
          // The prepare handler finished but the control plane lost its reply.
          await first.manager.prepareSandbox(spec, undefined);
          expect(await readWorkspaceStamp(directory)).toMatchObject({
            allocationId: 'alloc-initial',
          });
        }
        expect(first.setupCalls).toEqual(['fixture-setup']);
        const resumed = createHarness(FAST_TIMERS, {
          homeRoot: root,
          allocationId: 'alloc-wake',
          realWorkspaceStamps: true,
          sandboxWorkload: testWorkload(root),
        });
        const provenance = { sourceAllocationId: 'alloc-initial', workspaceId, directory };
        const rejected = await resumed.manager
          .prepareSandbox(
            unstamped
              ? { ...spec, workspaceSnapshot: provenance }
              : { ...spec, retainedAllocationId: 'unrelated-allocation' },
            undefined
          )
          .catch(error => error);
        expect(rejected).toBeInstanceOf(SandboxPrepareError);
        expect(rejected).toMatchObject({
          message: 'Workspace snapshot provenance does not match the prepared workspace',
        });
        expect(resumed.setupCalls).toEqual([]);
        const prepared = await resumed.manager.prepareSandbox(
          { ...spec, attemptId: 'prepare-wake', retainedAllocationId: 'alloc-initial' },
          undefined
        );
        expect(prepared).toMatchObject({ outcome: 'blank', setupExecuted: unstamped });
        expect(resumed.setupCalls).toEqual(unstamped ? ['fixture-setup'] : []);
        expect(await fs.stat(directory)).toMatchObject({ dev: disk.dev, ino: disk.ino });
        expect(await fs.readFile(file, 'utf8')).toBe('workspace data');
        expect(await readWorkspaceStamp(directory)).toMatchObject({
          allocationId: 'alloc-wake',
          workspaceId,
          directory,
        });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );

  it('prepares a blank workspace and skips duplicate setup for the first chat', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-first-chat-'));
    try {
      const harness = createHarness(FAST_TIMERS, {
        homeRoot: root,
        realWorkspaceStamps: true,
        sandboxWorkload: testWorkload(root),
      });
      const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111';
      const sessionId =
        `workspace_${workspaceId.slice('worktree_'.length)}` as `workspace_${string}`;
      const directory = path.join(root, 'workspace');
      const prepared = await harness.manager.prepareSandbox({
        workspaceId,
        sessionId,
        directory,
        rootAlias: '/workspace',
        mode: 'blank',
        specRevision: 1,
        attemptId: 'sandbox-attempt-1',
        setupCommands: ['echo first-setup'],
      });
      expect(prepared.outcome).toBe('blank');
      expect(prepared.setupExecuted).toBe(true);
      expect(harness.setupCalls).toEqual(['echo first-setup']);

      await harness.manager.prepare(
        routeSpec({
          sessionId,
          directory,
          setupCommands: ['echo first-setup'],
        })
      );
      // The workspace stamp proves this allocation already ran setup, so the
      // first chat prepare reuses it instead of running the command again.
      expect(harness.setupCalls).toEqual(['echo first-setup']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('runPrepare LFS filter disablement', () => {
  const LFS_POINTER = [
    'version https://git-lfs.github.com/spec/v1',
    'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393',
    'size 12345',
    '',
  ].join('\n');
  const SAFE_GIT_ENV = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };

  async function createPoisonedOrigin(options: { lfsFileOnMain?: boolean } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-lfs-'));
    const marker = path.join(root, 'filter-ran');
    const script = path.join(root, 'lfs-filter.sh');
    await fs.writeFile(script, `#!/bin/sh\nprintf ran > '${marker}'\nexit 1\n`, { mode: 0o755 });
    const systemConfig = path.join(root, 'system.gitconfig');
    await fs.writeFile(
      systemConfig,
      `[filter "lfs"]\n\tsmudge = '${script}'\n\tclean = '${script}'\n\trequired = true\n`
    );
    const origin = path.join(root, 'origin');
    await fs.mkdir(origin, { recursive: true });
    const seed = (...args: string[]) =>
      execFileSync('git', args, { cwd: origin, env: SAFE_GIT_ENV, encoding: 'utf8' }).trim();
    seed('init', '-q', '-b', 'main');
    seed('config', 'uploadpack.allowFilter', 'true');
    await fs.writeFile(path.join(origin, '.gitattributes'), '*.bin filter=lfs\n');
    await fs.writeFile(
      path.join(origin, '.lfsconfig'),
      '[lfs]\n\turl = https://example.test/lfs-should-not-contact\n'
    );
    seed('add', '.gitattributes', '.lfsconfig');
    seed('commit', '-q', '-m', 'add lfs configuration');
    await fs.writeFile(path.join(origin, 'asset.bin'), LFS_POINTER);
    seed('add', 'asset.bin');
    seed('commit', '-q', '-m', 'add lfs pointer');
    seed('update-ref', 'refs/pull/12/head', 'HEAD');
    if (options.lfsFileOnMain === false) {
      // Keep the LFS-tracked file only on the review ref so the smudge filter
      // runs during review checkout, not during the initial clone.
      seed('reset', '--hard', 'HEAD~1');
    }
    return { root, marker, systemConfig, origin };
  }

  function poisonedRunGit(systemConfig: string) {
    return (args: string[], options?: ProcessOptions) =>
      processUtils.git(args, {
        ...options,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          ...options?.env,
          GIT_CONFIG_SYSTEM: systemConfig,
        },
        inheritEnv: false,
      });
  }

  it('clones and checks out an untrusted repository without running system LFS filters', async () => {
    const fixture = await createPoisonedOrigin();
    try {
      const directory = path.join(fixture.root, 'workspace');
      const harness = createHarness(timers({ cloneMs: 10_000 }), {
        allowFileProtocolForTest: true,
      });
      harness.setGit(poisonedRunGit(fixture.systemConfig));
      await harness.manager.prepare(
        routeSpec({
          directory,
          git: { url: `file://${fixture.origin}`, platform: 'github' },
        })
      );

      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
      expect(await fs.readFile(path.join(directory, 'asset.bin'), 'utf8')).toBe(LFS_POINTER);
      expect(await fs.stat(fixture.marker).catch(() => undefined)).toBeUndefined();
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it('checks out a synthetic review ref without running system LFS filters', async () => {
    const fixture = await createPoisonedOrigin({ lfsFileOnMain: false });
    try {
      const directory = path.join(fixture.root, 'review-workspace');
      const harness = createHarness(timers({ cloneMs: 10_000 }), {
        allowFileProtocolForTest: true,
      });
      harness.setGit(poisonedRunGit(fixture.systemConfig));
      await harness.manager.prepare(
        routeSpec({
          directory,
          createdOnPlatform: 'code-review',
          branch: 'refs/pull/12/head',
          git: { url: `file://${fixture.origin}`, platform: 'github' },
        })
      );

      expect(lastFrame(harness.frames)?.type).toBe('session.ready');
      expect(await fs.readFile(path.join(directory, 'asset.bin'), 'utf8')).toBe(LFS_POINTER);
      expect(await fs.stat(fixture.marker).catch(() => undefined)).toBeUndefined();
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });
});
