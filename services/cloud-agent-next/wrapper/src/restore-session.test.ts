import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { restoreSession, extractDiffs, seedSessionIngestRegistration } from './restore-session';
import { buildRestoreIncompleteReport } from './restore-outcome';
import { loadLibc, resetLibcForTest } from './control-plane/sandbox-files';
import { buildWorktreeKiloEnvironment } from './control/worktree-runtime';
import * as workloadIdentity from './control-plane/workload-identity';
import * as processUtils from './utils';

const SESSION_ID = 'ses_test123';

// Real session-ingest exports always carry a top-level `info` block with at
// least `id`. The orchestrator's malformed-snapshot guardrail keys off that
// field, so test fixtures must match real shape.
function snapshotInfo(id = SESSION_ID): { id: string; version: string } {
  return { id, version: '2' };
}

function makeSnapshot(
  diffs: Array<{ file: string; after: string; status: string }>,
  sessionId = SESSION_ID
): string {
  return JSON.stringify({
    info: snapshotInfo(sessionId),
    messages: [{ info: { summary: { diffs } } }],
  });
}

function makeSessionDiffSnapshot(patch: string): string {
  return JSON.stringify({
    info: snapshotInfo(),
    sessionDiff: [
      {
        file: 'src/index.ts',
        patch,
        additions: 1,
        deletions: 0,
        status: 'modified',
      },
    ],
    messages: [
      {
        info: {
          summary: {
            diffs: [{ file: 'legacy.txt', after: 'legacy content', status: 'modified' }],
          },
        },
      },
    ],
  });
}

function makeMultiMessageSnapshot(
  ...messageDiffs: Array<Array<{ file: string; after: string; status: string }>>
): string {
  return JSON.stringify({
    info: snapshotInfo(),
    messages: messageDiffs.map(diffs => ({ info: { summary: { diffs } } })),
  });
}

/** Wraps a fetch-like function with a no-op `preconnect` so it satisfies Bun's `typeof fetch`. */
function asFetch(
  fn: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>
): typeof fetch {
  return Object.assign(fn, { preconnect: fetch.preconnect });
}

function mockFetchOk(body: string): void {
  globalThis.fetch = asFetch(() =>
    Promise.resolve(
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
    )
  );
}

function mockFetchStatus(status: number, body = ''): void {
  globalThis.fetch = asFetch(() => Promise.resolve(new Response(body, { status })));
}

function writeMockKilo(binDir: string, exitCode: number): void {
  const script = `#!/bin/sh\nexit ${exitCode}\n`;
  const kiloPath = path.join(binDir, 'kilo');
  fs.writeFileSync(kiloPath, script, { mode: 0o755 });
}

function writeLoggingWrapper(dir: string, name: string, realPath: string, logPath: string): void {
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}
exec ${JSON.stringify(realPath)} "$@"
`;
  fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
}

/**
 * Wraps jq so sanitization invocations hang after writing a chunk (proving the
 * caller kills and awaits them on write failure) while extraction delegates to
 * the real jq binary.
 */
function writeHangingJqWrapper(
  dir: string,
  realPath: string,
  pidLogPath: string,
  sanitizeOutput: string
): void {
  const script = `#!/bin/sh
case "$*" in
  *sanitize_session*)
    printf '%s\\n' "$$" >> ${JSON.stringify(pidLogPath)}
    printf '%s\\n' ${JSON.stringify(sanitizeOutput)}
    exec sleep 30
    ;;
  *)
    exec ${JSON.stringify(realPath)} "$@"
    ;;
esac
`;
  fs.writeFileSync(path.join(dir, 'jq'), script, { mode: 0o755 });
}

function expectLoggedPidsExited(pidLogPath: string): void {
  const pids = fs.readFileSync(pidLogPath, 'utf8').trim().split('\n').filter(Boolean).map(Number);
  expect(pids.length).toBeGreaterThan(0);
  for (const pid of pids) {
    expect(() => process.kill(pid, 0)).toThrow();
  }
}

/** Captures the snapshot path passed to `kilo import` by copying it before exit. */
function writeCapturingMockKilo(binDir: string, capturePath: string): void {
  const script = `#!/bin/sh
if [ "$1" = "import" ] && [ -n "$2" ]; then
  printf '%s' "$2" > "${capturePath}.path"
  cp "$2" "${capturePath}"
fi
exit 0
`;
  const kiloPath = path.join(binDir, 'kilo');
  fs.writeFileSync(kiloPath, script, { mode: 0o755 });
}

function writeSlowMockKilo(binDir: string, startedMarker?: string): void {
  const script = `#!/bin/sh\n${startedMarker ? `: > "${startedMarker}"\n` : ''}exec sleep 30\n`;
  const kiloPath = path.join(binDir, 'kilo');
  fs.writeFileSync(kiloPath, script, { mode: 0o755 });
}

/**
 * Poll for a file's existence instead of watching events: fs.watch delivery
 * on macOS lags or drops events when the full suite runs under load.
 */
async function waitForFile(filePath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() > deadline) {
      throw new Error(`File did not appear within ${timeoutMs}ms: ${filePath}`);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function writeSignalTerminatedMockKilo(binDir: string): void {
  const script = '#!/bin/sh\nkill -TERM $$\n';
  const kiloPath = path.join(binDir, 'kilo');
  fs.writeFileSync(kiloPath, script, { mode: 0o755 });
}

function writeSignalIgnoringDescendantMockKilo(binDir: string, descendantMarker: string): void {
  const readyMarker = `${descendantMarker}.ready`;
  const script = `#!/bin/sh
trap '' TERM
sh -c '
  trap "" TERM
  printf ready > "$1"
  sleep 5
  printf alive > "$2"
  exec sleep 30
' sh "${readyMarker}" "${descendantMarker}" </dev/null >/dev/null 2>&1 &
trap 'exit 0' TERM
wait
`;
  const kiloPath = path.join(binDir, 'kilo');
  fs.writeFileSync(kiloPath, script, { mode: 0o755 });
}

async function rejected(operation: Promise<void>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  throw new Error('Expected operation to reject');
}

describe('seedSessionIngestRegistration', () => {
  let tmpDir: string;
  let dataHome: string;
  let registrationDirectory: string;
  const sessionId = 'root_01-kilo';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-ingest-test-'));
    dataHome = path.join(tmpDir, 'worktree data');
    registrationDirectory = path.join(dataHome, 'kilo', 'storage', 'session_share');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes only the pinned registration with restrictive permissions in the explicit data home', async () => {
    const home = path.join(tmpDir, 'unused-home');
    await seedSessionIngestRegistration(sessionId, {
      HOME: home,
      XDG_DATA_HOME: dataHome,
      KILOCODE_TOKEN: 'managed-token-must-not-persist',
      KILO_AUTH_CONTENT: '{"kilo":{"type":"api","key":"auth-must-not-persist"}}',
      SANDBOX_CONTROL_CREDENTIAL: 'control-must-not-persist',
    });

    const registrationPath = path.join(registrationDirectory, `${sessionId}.json`);
    const contents = fs.readFileSync(registrationPath, 'utf8');
    expect(JSON.parse(contents)).toEqual({
      id: sessionId,
      ingestPath: `/api/session/${sessionId}/ingest`,
    });
    expect(contents).not.toContain('must-not-persist');
    expect(fs.statSync(registrationPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(registrationDirectory).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(registrationDirectory)).toEqual([`${sessionId}.json`]);
    expect(fs.existsSync(home)).toBe(false);
  });

  it('gives the seeded registration tree to the workload user', async () => {
    const actualUid = process.getuid?.() ?? 0;
    const workload = {
      uid: actualUid === 10001 ? 10002 : 10001,
      gid: actualUid === 10002 ? 10003 : 10002,
      user: 'kilo-workload',
      home: path.join(tmpDir, 'workload-home'),
    };
    const getuidSpy = spyOn(process, 'getuid').mockReturnValue(0);
    const fstat = fs.fstatSync.bind(fs);
    const fchownCalls: Array<{ uid: number; gid: number; isDirectory: boolean }> = [];
    const fchownSpy = spyOn(fs, 'fchownSync').mockImplementation((fd, uid, gid) => {
      fchownCalls.push({ uid, gid, isDirectory: fstat(fd).isDirectory() });
    });
    try {
      await seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: dataHome }, undefined, {
        workload,
      });

      expect(
        fchownCalls.every(call => call.uid === workload.uid && call.gid === workload.gid)
      ).toBe(true);
      expect(fchownCalls.filter(call => call.isDirectory)).toHaveLength(4);
      expect(fchownCalls.filter(call => !call.isDirectory)).toHaveLength(1);
      expect(
        JSON.parse(fs.readFileSync(path.join(registrationDirectory, `${sessionId}.json`), 'utf8'))
      ).toEqual({
        id: sessionId,
        ingestPath: `/api/session/${sessionId}/ingest`,
      });
      expect(fs.statSync(registrationDirectory).mode & 0o777).toBe(0o700);
    } finally {
      fchownSpy.mockRestore();
      getuidSpy.mockRestore();
    }
  });

  it('isolates roots and data homes across concurrent and repeated seeds', async () => {
    const otherRoot = 'kilo_2';
    const otherDataHome = path.join(tmpDir, 'other-data');
    await Promise.all([
      seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: dataHome }),
      seedSessionIngestRegistration(otherRoot, { XDG_DATA_HOME: dataHome }),
      seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: dataHome }),
      seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: otherDataHome }),
    ]);

    expect(fs.readdirSync(registrationDirectory).sort()).toEqual([
      `${otherRoot}.json`,
      `${sessionId}.json`,
    ]);
    const otherDirectory = path.join(otherDataHome, 'kilo', 'storage', 'session_share');
    expect(fs.readdirSync(otherDirectory)).toEqual([`${sessionId}.json`]);
    for (const [directory, root] of [
      [registrationDirectory, sessionId],
      [registrationDirectory, otherRoot],
      [otherDirectory, sessionId],
    ]) {
      expect(JSON.parse(fs.readFileSync(path.join(directory, `${root}.json`), 'utf8'))).toEqual({
        id: root,
        ingestPath: `/api/session/${root}/ingest`,
      });
    }
  });

  it('accepts a 128-character safe session ID', async () => {
    const root = 'a'.repeat(128);
    await seedSessionIngestRegistration(root, { XDG_DATA_HOME: dataHome });
    expect(
      JSON.parse(fs.readFileSync(path.join(registrationDirectory, `${root}.json`), 'utf8'))
    ).toEqual({ id: root, ingestPath: `/api/session/${root}/ingest` });
  });

  it.each([
    '',
    '.',
    '..',
    '../root',
    '/root',
    'root/other',
    'root\\other',
    'root.json',
    'root?other',
    'root#other',
    'root\n',
    'root\r',
    'root\0',
    'røot',
    'a'.repeat(129),
  ])('rejects unsafe session ID %j before writing', async root => {
    expect(
      await rejected(seedSessionIngestRegistration(root, { XDG_DATA_HOME: dataHome }))
    ).toEqual(new Error('Invalid Kilo session ID for ingest registration'));
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it.each([undefined, '', 'relative/data', '../data', '~/.local/share'])(
    'rejects a missing or relative XDG_DATA_HOME %j',
    async invalidDataHome => {
      expect(
        await rejected(
          seedSessionIngestRegistration(sessionId, {
            HOME: tmpDir,
            XDG_DATA_HOME: invalidDataHome,
          })
        )
      ).toEqual(new Error('Ingest registration requires an explicit absolute XDG_DATA_HOME'));
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    }
  );

  it.each(['\0', '\r', '\n'])('rejects XDG_DATA_HOME containing %j', async character => {
    expect(
      await rejected(
        seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: `${dataHome}${character}` })
      )
    ).toEqual(new Error('Ingest registration requires an explicit absolute XDG_DATA_HOME'));
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it('does not fall back to process-global XDG_DATA_HOME', async () => {
    const previous = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = dataHome;
    try {
      expect(await rejected(seedSessionIngestRegistration(sessionId, {}))).toEqual(
        new Error('Ingest registration requires an explicit absolute XDG_DATA_HOME')
      );
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previous;
    }
  });

  it('propagates a storage-directory creation failure without replacing the blocker', async () => {
    fs.writeFileSync(dataHome, 'not a directory');
    expect(
      await rejected(seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: dataHome }))
    ).toBeInstanceOf(Error);
    expect(fs.readFileSync(dataHome, 'utf8')).toBe('not a directory');
    expect(fs.readdirSync(tmpDir)).toEqual(['worktree data']);
  });

  it('cleans temporary files when the final rename fails', async () => {
    const registrationPath = path.join(registrationDirectory, `${sessionId}.json`);
    fs.mkdirSync(registrationPath, { recursive: true });
    expect(
      await rejected(seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: dataHome }))
    ).toBeInstanceOf(Error);
    expect(fs.statSync(registrationPath).isDirectory()).toBe(true);
    expect(fs.readdirSync(registrationDirectory)).toEqual([`${sessionId}.json`]);
  });

  it('cleans a partial write and preserves the previous registration on write failure', async () => {
    fs.mkdirSync(registrationDirectory, { recursive: true });
    const registrationPath = path.join(registrationDirectory, `${sessionId}.json`);
    fs.writeFileSync(registrationPath, 'previous registration');
    const writeFile = fs.writeFileSync.bind(fs);
    const failure = new Error('registration write failed');
    const write = spyOn(fs, 'writeFileSync').mockImplementation((file, _data, options) => {
      writeFile(file, '{', options);
      throw failure;
    });
    try {
      expect(
        await rejected(seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: dataHome }))
      ).toBe(failure);
    } finally {
      write.mockRestore();
    }
    expect(fs.readFileSync(registrationPath, 'utf8')).toBe('previous registration');
    expect(fs.readdirSync(registrationDirectory)).toEqual([`${sessionId}.json`]);
  });

  it('does not create storage when already cancelled', async () => {
    const controller = new AbortController();
    const reason = new Error('workspace cancelled');
    controller.abort(reason);
    expect(
      await rejected(
        seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: dataHome }, controller.signal)
      )
    ).toBe(reason);
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it('cleans a completed temporary write without publishing after cancellation', async () => {
    fs.mkdirSync(registrationDirectory, { recursive: true });
    const registrationPath = path.join(registrationDirectory, `${sessionId}.json`);
    fs.writeFileSync(registrationPath, 'previous registration');
    const controller = new AbortController();
    const reason = new Error('workspace cancelled');
    const writeFile = fs.writeFileSync.bind(fs);
    const write = spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      writeFile(file, data, options);
      controller.abort(reason);
    });
    try {
      expect(
        await rejected(
          seedSessionIngestRegistration(sessionId, { XDG_DATA_HOME: dataHome }, controller.signal)
        )
      ).toBe(reason);
    } finally {
      write.mockRestore();
    }
    expect(fs.readFileSync(registrationPath, 'utf8')).toBe('previous registration');
    expect(fs.readdirSync(registrationDirectory)).toEqual([`${sessionId}.json`]);
  });
});

describe('restoreSession', () => {
  let tmpDir: string;
  let workspace: string;
  let binDir: string;
  let savedEnv: Record<string, string | undefined>;
  let originalFetch: typeof globalThis.fetch;

  function snapshotDirectories(): string[] {
    return fs.readdirSync(tmpDir).filter(entry => entry.startsWith('kilo-session-export-'));
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-test-'));
    workspace = path.join(tmpDir, 'workspace');
    binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    writeMockKilo(binDir, 0);

    savedEnv = {
      KILO_SESSION_INGEST_URL: process.env.KILO_SESSION_INGEST_URL,
      KILOCODE_TOKEN: process.env.KILOCODE_TOKEN,
      KILOCODE_TOKEN_FILE: process.env.KILOCODE_TOKEN_FILE,
      SANDBOX_CONTROL_CREDENTIAL: process.env.SANDBOX_CONTROL_CREDENTIAL,
      RESTORE_PROCESS_ONLY: process.env.RESTORE_PROCESS_ONLY,
      KILO_RUNTIME_CLI_PATH: process.env.KILO_RUNTIME_CLI_PATH,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
    };

    process.env.KILO_SESSION_INGEST_URL = 'http://localhost:9999';
    process.env.KILOCODE_TOKEN = 'test-token';
    delete process.env.KILOCODE_TOKEN_FILE;
    delete process.env.KILO_RUNTIME_CLI_PATH;
    process.env.PATH = `${binDir}:${process.env.PATH}`;
    process.env.TMPDIR = tmpDir;

    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    globalThis.fetch = originalFetch;

    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });

  it('returns error when KILO_SESSION_INGEST_URL is missing', async () => {
    delete process.env.KILO_SESSION_INGEST_URL;
    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('KILO_SESSION_INGEST_URL');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
  });

  it('returns error when KILOCODE_TOKEN is missing', async () => {
    delete process.env.KILOCODE_TOKEN;
    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('KILOCODE_TOKEN');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
  });

  it('imports history with the selected runtime CLI when the global CLI cannot run', async () => {
    const selected = '/opt/kilo-cloud/cli/' + 'a'.repeat(64) + '/kilo';
    const selectedBin = path.join(tmpDir, 'selected-bin');
    const capturedSnapshot = path.join(tmpDir, 'selected-import.json');
    fs.mkdirSync(selectedBin);
    writeCapturingMockKilo(selectedBin, capturedSnapshot);
    writeMockKilo(binDir, 42);
    process.env.KILO_RUNTIME_CLI_PATH = selected;
    mockFetchStatus(200, makeSnapshot([]));
    const runProcess = processUtils.runProcess;
    const processSpy = spyOn(processUtils, 'runProcess').mockImplementation(
      (command, args, options) =>
        runProcess(command === selected ? path.join(selectedBin, 'kilo') : command, args, options)
    );
    try {
      const { env, config } = buildWorktreeKiloEnvironment(workspace, path.join(tmpDir, 'home'), {
        scopeId: 'selected_runtime_restore',
        token: 'synthetic-guest-token',
        targets: {
          backendBaseUrl: 'https://backend.example.test',
          providerBaseUrl: 'https://provider.example.test',
          sessionIngestBaseUrl: 'https://ingest.example.test',
        },
      });
      expect(env.KILO_RUNTIME_CLI_PATH).toBeUndefined();
      const result = await restoreSession(SESSION_ID, workspace, undefined, { env, config });
      expect(result.ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(capturedSnapshot, 'utf8')).info.id).toBe(SESSION_ID);
    } finally {
      processSpy.mockRestore();
    }
  });

  it('uses the supplied worktree auth for download and import without inheriting wrapper credentials', async () => {
    process.env.KILOCODE_TOKEN = 'actual-managed-token';
    process.env.SANDBOX_CONTROL_CREDENTIAL = 'actual-control-credential';
    process.env.RESTORE_PROCESS_ONLY = 'wrapper-only-value';
    const capturePath = path.join(tmpDir, 'import-env.json');
    const home = path.join(tmpDir, 'worktree-home');
    const kilo = {
      scopeId: 'worktree_restore',
      token: 'opaque-guest-token',
      targets: {
        backendBaseUrl: 'https://backend.example.test',
        providerBaseUrl: 'https://provider.example.test',
        sessionIngestBaseUrl: 'https://ingest.example.test/worktree',
      },
    };
    const { env, config } = buildWorktreeKiloEnvironment(
      workspace,
      home,
      kilo,
      {
        RESTORE_CAPTURE_PATH: capturePath,
      },
      {
        PATH: process.env.PATH ?? '',
      }
    );
    fs.writeFileSync(
      path.join(binDir, 'kilo'),
      `#!${process.execPath}
await Bun.write(process.env.RESTORE_CAPTURE_PATH, JSON.stringify({
  cwd: process.cwd(),
  args: process.argv.slice(2),
  HOME: process.env.HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  KILOCODE_TOKEN: process.env.KILOCODE_TOKEN,
  KILO_AUTH_CONTENT: process.env.KILO_AUTH_CONTENT,
  KILO_CONFIG_CONTENT: process.env.KILO_CONFIG_CONTENT,
  OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT,
  SANDBOX_CONTROL_CREDENTIAL: process.env.SANDBOX_CONTROL_CREDENTIAL,
  RESTORE_PROCESS_ONLY: process.env.RESTORE_PROCESS_ONLY,
  ingestRegistration: await Bun.file(process.env.XDG_DATA_HOME + '/kilo/storage/session_share/${SESSION_ID}.json').json(),
}));
`,
      { mode: 0o755 }
    );
    const requests: Array<{ url: string; authorization: string | null }> = [];
    globalThis.fetch = asFetch((url, init) => {
      requests.push({
        url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      return Promise.resolve(new Response(makeSnapshot([]), { status: 200 }));
    });

    await seedSessionIngestRegistration(SESSION_ID, env);
    expect((await restoreSession(SESSION_ID, workspace, undefined, { env, config })).ok).toBe(true);
    expect(requests).toEqual([
      {
        url: `${kilo.targets.sessionIngestBaseUrl}/api/session/${SESSION_ID}/export`,
        authorization: `Bearer ${kilo.token}`,
      },
    ]);
    const imported = JSON.parse(fs.readFileSync(capturePath, 'utf8')) as Record<string, unknown>;
    const importArgs = imported.args as string[];
    expect(importArgs[0]).toBe('import');
    expect(importArgs[1]).toMatch(/kilo-session-export-.*\/snapshot\.json$/);
    expect(imported).toMatchObject({
      cwd: fs.realpathSync(workspace),
      HOME: home,
      XDG_DATA_HOME: env.XDG_DATA_HOME,
      KILOCODE_TOKEN: kilo.token,
      KILO_AUTH_CONTENT: env.KILO_AUTH_CONTENT,
      KILO_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      ingestRegistration: { id: SESSION_ID, ingestPath: `/api/session/${SESSION_ID}/ingest` },
    });
    expect(JSON.stringify(imported)).not.toContain('actual-');
    expect(process.env.KILOCODE_TOKEN).toBe('actual-managed-token');
    expect(process.env.SANDBOX_CONTROL_CREDENTIAL).toBe('actual-control-credential');
  });

  it('does not fall back to process-global auth when an explicit restore environment omits it', async () => {
    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: { KILO_SESSION_INGEST_URL: 'https://ingest.example.test' },
    });
    expect(result).toEqual({
      ok: false,
      error: 'missing env vars: KILOCODE_TOKEN',
      code: null,
      step: 'download',
    });
  });

  it('reads KILOCODE_TOKEN_FILE when KILOCODE_TOKEN is missing', async () => {
    const tokenPath = path.join(tmpDir, 'restore-token');
    fs.writeFileSync(tokenPath, 'file-token\n');
    delete process.env.KILOCODE_TOKEN;
    process.env.KILOCODE_TOKEN_FILE = tokenPath;

    const authorization: { value: string | null } = { value: null };
    globalThis.fetch = asFetch((_, init) => {
      authorization.value = new Headers(init?.headers).get('Authorization');
      return Promise.resolve(
        new Response(makeSnapshot([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    });

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    expect(authorization.value).toBe('Bearer file-token');
  });

  it('returns download error when KILOCODE_TOKEN_FILE cannot be read', async () => {
    delete process.env.KILOCODE_TOKEN;
    process.env.KILOCODE_TOKEN_FILE = path.join(tmpDir, 'missing-token');

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('failed to read KILOCODE_TOKEN_FILE');
      expect(result.step).toBe('download');
    }
  });

  it('returns error mentioning both vars when both are missing', async () => {
    delete process.env.KILO_SESSION_INGEST_URL;
    delete process.env.KILOCODE_TOKEN;
    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('KILO_SESSION_INGEST_URL');
      expect(result.error).toContain('KILOCODE_TOKEN');
    }
  });

  it('returns 404 error when snapshot not found', async () => {
    mockFetchStatus(404);
    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(404);
      expect(result.step).toBe('download');
    }
  });

  it('returns 502 error on server errors', async () => {
    mockFetchStatus(500);
    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(502);
      expect(result.step).toBe('download');
    }
  });

  it('returns an upstream failure for unauthorized snapshot responses', async () => {
    mockFetchStatus(401);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: false,
      error: 'download failed status=401',
      code: 502,
      step: 'download',
    });
  });

  it('returns a fixed download error when fetch throws', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      globalThis.fetch = asFetch(() => Promise.reject(new Error('network token secret')));
      const result = await restoreSession(SESSION_ID, workspace);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('snapshot download failed');
        expect(result.error).not.toContain('network token secret');
        expect(result.code).toBeNull();
        expect(result.step).toBe('download');
      }
      const logs = errorSpy.mock.calls.map(args => String(args[0]));
      expect(logs).toContain('restore-session: snapshot download failed');
      expect(logs.every(message => !message.includes('network token secret'))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('aborts during download without starting import and removes its temp directory', async () => {
    const downloadStarted = Promise.withResolvers<AbortSignal>();
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);
    globalThis.fetch = asFetch((_input, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Expected download signal');
      downloadStarted.resolve(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const controller = new AbortController();
    const restoring = restoreSession(SESSION_ID, workspace, undefined, {
      signal: controller.signal,
    });

    try {
      const signal = await downloadStarted.promise;
      expect(signal.aborted).toBe(false);
      expect(snapshotDirectories()).toHaveLength(1);
      controller.abort();
      const result = await restoring;

      expect(signal.aborted).toBe(true);
      expect(result).toEqual({
        ok: false,
        error: 'snapshot download failed',
        code: null,
        step: 'download',
      });
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      controller.abort();
      await restoring;
    }
  });

  it('settles with a timeout and removes its temp directory when the body stalls', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    let cancelCalled = false;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise<void>(() => {});
            },
            cancel() {
              cancelCalled = true;
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const startedAt = Date.now();
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        downloadTimeoutMs: 50,
      });

      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(result).toEqual({
        ok: false,
        error: 'snapshot download timed out',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
      expect(errorSpy.mock.calls.map(args => String(args[0]))).toContain(
        'restore-session: snapshot download timed out timeoutMs=50'
      );
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('rejects a stalled complete empty export instead of accepting it as end of body', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    const emptyExport = new TextEncoder().encode('{"info":{},"messages":[],"sessionDiff":[]}');
    let cancelCalled = false;
    let enqueued = false;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!enqueued) {
                enqueued = true;
                controller.enqueue(emptyExport);
              }
              return new Promise<void>(() => {});
            },
            cancel() {
              cancelCalled = true;
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        downloadTimeoutMs: 50,
      });

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download timed out',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('does not accept a stream close on abort as end of body', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    const emptyExport = new TextEncoder().encode('{"info":{},"messages":[],"sessionDiff":[]}');
    let cancelCalled = false;
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
    let enqueued = false;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
      },
      pull(controller) {
        if (!enqueued) {
          enqueued = true;
          controller.enqueue(emptyExport);
        }
        return new Promise<void>(() => {});
      },
    });
    globalThis.fetch = asFetch((_input, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Expected download signal');
      signal.addEventListener('abort', () => controllerRef?.close(), { once: true });
      const realBody = new Response(source, { status: 200 }).body;
      if (!realBody) throw new Error('Expected response body');
      const reader = realBody.getReader();
      const realCancel = reader.cancel.bind(reader);
      reader.cancel = () => {
        cancelCalled = true;
        return realCancel();
      };
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: { getReader: () => reader },
      } as unknown as Response);
    });
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        downloadTimeoutMs: 50,
      });

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download timed out',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('treats the same empty export bytes on a closed response as not found', async () => {
    mockFetchOk('{"info":{},"messages":[],"sessionDiff":[]}');
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: false,
      error: 'snapshot not found (404)',
      code: 404,
      step: 'download',
    });
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  });

  it('returns the download failure when the caller aborts after headers while the body stalls', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    const readStarted = Promise.withResolvers<void>();
    let cancelCalled = false;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              readStarted.resolve();
              return new Promise<void>(() => {});
            },
            cancel() {
              cancelCalled = true;
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);
    const controller = new AbortController();
    const restoring = restoreSession(SESSION_ID, workspace, undefined, {
      signal: controller.signal,
    });

    try {
      await readStarted.promise;
      controller.abort();
      const result = await restoring;

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download failed',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
      expect(errorSpy.mock.calls.map(args => String(args[0]))).toContain(
        'restore-session: snapshot download aborted'
      );
    } finally {
      errorSpy.mockRestore();
      controller.abort();
      await restoring;
    }
  }, 2_000);

  it('rejects a snapshot whose streamed bytes exceed the cap', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    let cancelCalled = false;
    let pullCount = 0;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pullCount += 1;
              controller.enqueue(new Uint8Array(64));
            },
            cancel() {
              cancelCalled = true;
              return new Promise<void>(() => {});
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        maxSnapshotBytes: 128,
      });

      expect(result).toEqual({
        ok: false,
        error: 'snapshot exceeded byte cap',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      const pullsAtCancel = pullCount;
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(pullCount).toBe(pullsAtCancel);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
      expect(errorSpy.mock.calls.map(args => String(args[0]))).toContain(
        'restore-session: snapshot download failed reason=streamed_bytes bytes=192 cap=128'
      );
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('rejects a declared Content-Length over the cap without awaiting a stalled cancel', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    let cancelCalled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8));
      },
      cancel() {
        cancelCalled = true;
        return new Promise<void>(() => {});
      },
    });
    const response = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '1024' }),
      body,
    } as unknown as Response;
    globalThis.fetch = asFetch(() => Promise.resolve(response));
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const startedAt = Date.now();
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        maxSnapshotBytes: 512,
      });

      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(result).toEqual({
        ok: false,
        error: 'snapshot exceeded byte cap',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
      expect(errorSpy.mock.calls.map(args => String(args[0]))).toContain(
        'restore-session: snapshot download failed reason=content_length bytes=1024 cap=512'
      );
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('fails as stalled when headers never arrive and idle is shorter than the overall deadline', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    globalThis.fetch = asFetch((_input, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Expected download signal');
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const startedAt = Date.now();
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 50,
        downloadTimeoutMs: 5_000,
      });

      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(result).toEqual({
        ok: false,
        error: 'snapshot download stalled',
        code: null,
        step: 'download',
      });
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
      const logs = errorSpy.mock.calls.map(args => String(args[0]));
      expect(logs).toContain('restore-session: snapshot download stalled idleTimeoutMs=50');
      expect(logs).not.toContain('restore-session: snapshot download timed out timeoutMs=5000');
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('restarts the idle deadline at headers and then fails as stalled', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    let cancelCalled = false;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise<void>(() => {});
            },
            cancel() {
              cancelCalled = true;
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 50,
        downloadTimeoutMs: 5_000,
      });

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download stalled',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('fails as stalled when the stream closes on idle after a chunk', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    const chunk = new TextEncoder().encode('{"info":{},"messages":[],"sessionDiff":[]}');
    let cancelCalled = false;
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
    let enqueued = false;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
      },
      pull(controller) {
        if (!enqueued) {
          enqueued = true;
          controller.enqueue(chunk);
        }
        return new Promise<void>(() => {});
      },
    });
    globalThis.fetch = asFetch((_input, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Expected download signal');
      signal.addEventListener('abort', () => controllerRef?.close(), { once: true });
      const realBody = new Response(source, { status: 200 }).body;
      if (!realBody) throw new Error('Expected response body');
      const reader = realBody.getReader();
      const realCancel = reader.cancel.bind(reader);
      reader.cancel = () => {
        cancelCalled = true;
        return realCancel();
      };
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: { getReader: () => reader },
      } as unknown as Response);
    });
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 50,
        downloadTimeoutMs: 5_000,
      });

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download stalled',
        code: null,
        step: 'download',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).not.toBe('snapshot not found (404)');
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('does not extend the idle deadline for empty chunks', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(0));
              return new Promise<void>(resolve => setTimeout(resolve, 10));
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 50,
        downloadTimeoutMs: 5_000,
      });

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download stalled',
        code: null,
        step: 'download',
      });
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('fails as stalled when empty chunks are enqueued without yielding', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    let cancelCalled = false;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(0));
            },
            cancel() {
              cancelCalled = true;
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const startedAt = Date.now();
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 40,
        downloadTimeoutMs: 5_000,
      });

      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(result).toEqual({
        ok: false,
        error: 'snapshot download stalled',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  }, 2_000);

  it('times out when a chunk write never settles', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    let cancelCalled = false;
    const originalOpen = fs.promises.open;
    fs.promises.open = (async (...args: Parameters<typeof originalOpen>) => {
      const handle = await originalOpen(...args);
      handle.write = (() => new Promise(() => {})) as typeof handle.write;
      return handle;
    }) as typeof originalOpen;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel() {
              cancelCalled = true;
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const startedAt = Date.now();
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 60_000,
        downloadTimeoutMs: 50,
      });

      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(result).toEqual({
        ok: false,
        error: 'snapshot download timed out',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      fs.promises.open = originalOpen;
      errorSpy.mockRestore();
    }
  }, 10_000);

  it('cancels the body reader when a chunk write throws', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    let cancelCalled = false;
    const originalOpen = fs.promises.open;
    fs.promises.open = (async (...args: Parameters<typeof originalOpen>) => {
      const handle = await originalOpen(...args);
      handle.write = (() => Promise.reject(new Error('disk full'))) as typeof handle.write;
      return handle;
    }) as typeof originalOpen;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel() {
              cancelCalled = true;
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 60_000,
        downloadTimeoutMs: 60_000,
      });

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download failed',
        code: null,
        step: 'download',
      });
      expect(cancelCalled).toBe(true);
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      fs.promises.open = originalOpen;
      errorSpy.mockRestore();
    }
  }, 10_000);

  it('times out when non-empty chunks keep the idle deadline alive until the overall deadline', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(1));
              return new Promise<void>(resolve => setTimeout(resolve, 5));
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 300,
        downloadTimeoutMs: 500,
      });

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download timed out',
        code: null,
        step: 'download',
      });
      expect(errorSpy.mock.calls.map(args => String(args[0]))).toContain(
        'restore-session: snapshot download timed out timeoutMs=500'
      );
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  }, 10_000);

  it('restarts the idle deadline before a slow accepted write', async () => {
    const snapshot = makeSnapshot([
      { file: 'src/index.ts', after: 'slow write', status: 'modified' },
    ]);
    const bytes = new TextEncoder().encode(snapshot);
    let phase = 0;
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (phase === 0) {
                phase = 1;
                return new Promise<void>(resolve =>
                  setTimeout(() => {
                    controller.enqueue(bytes);
                    resolve();
                  }, 275)
                );
              }
              controller.close();
            },
          }),
          { status: 200 }
        )
      )
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const realOpen = fs.promises.open.bind(fs.promises);
    let firstWrite = true;
    const open = spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      return {
        read: (
          buffer: Buffer,
          offset?: number | null,
          length?: number | null,
          position?: number | null
        ) => handle.read(buffer, offset ?? null, length ?? null, position ?? null),
        write: async (
          buffer: Uint8Array,
          offset?: number | null,
          length?: number | null,
          position?: number | null
        ) => {
          if (firstWrite) {
            firstWrite = false;
            await new Promise<void>(resolve => setTimeout(resolve, 275));
          }
          return handle.write(buffer, offset ?? null, length ?? null, position ?? null);
        },
        close: () => handle.close(),
      } as unknown as fs.promises.FileHandle;
    });

    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        idleTimeoutMs: 500,
        downloadTimeoutMs: 20_000,
      });

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
      expect(JSON.parse(fs.readFileSync(capturePath, 'utf8'))).toEqual(JSON.parse(snapshot));
    } finally {
      open.mockRestore();
    }
  }, 10_000);

  it('times out when the fetch never settles even after its signal aborts', async () => {
    globalThis.fetch = asFetch(() => new Promise<Response>(() => {}));
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      downloadTimeoutMs: 50,
      idleTimeoutMs: 60_000,
    });

    expect(result).toEqual({
      ok: false,
      error: 'snapshot download timed out',
      code: null,
      step: 'download',
    });
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  }, 10_000);

  it('fails as caller aborted when the fetch never settles after caller abort', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    globalThis.fetch = asFetch(() => new Promise<Response>(() => {}));
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);
    const controller = new AbortController();
    const restoring = restoreSession(SESSION_ID, workspace, undefined, {
      signal: controller.signal,
      downloadTimeoutMs: 60_000,
      idleTimeoutMs: 60_000,
    });

    try {
      await new Promise(resolve => setTimeout(resolve, 50));
      controller.abort();
      const result = await restoring;

      expect(result).toEqual({
        ok: false,
        error: 'snapshot download failed',
        code: null,
        step: 'download',
      });
      expect(errorSpy.mock.calls.map(args => String(args[0]))).toContain(
        'restore-session: snapshot download aborted'
      );
      expect(fs.existsSync(capturePath)).toBe(false);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
      controller.abort();
      await restoring;
    }
  }, 10_000);

  it('restarts the idle deadline when headers arrive', async () => {
    const snapshot = makeSnapshot([
      { file: 'src/header.ts', after: 'header restart', status: 'modified' },
    ]);
    const bytes = new TextEncoder().encode(snapshot);
    globalThis.fetch = asFetch(
      () =>
        new Promise<Response>(resolve => {
          setTimeout(() => {
            resolve(
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    setTimeout(() => {
                      controller.enqueue(bytes);
                      controller.close();
                    }, 275);
                  },
                }),
                { status: 200 }
              )
            );
          }, 275);
        })
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      idleTimeoutMs: 500,
      downloadTimeoutMs: 20_000,
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(JSON.parse(fs.readFileSync(capturePath, 'utf8'))).toEqual(JSON.parse(snapshot));
  }, 10_000);

  it('treats a null body as zero bytes and continues into validation', async () => {
    const response = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: null,
    } as unknown as Response;
    globalThis.fetch = asFetch(() => Promise.resolve(response));
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: false,
      error: 'snapshot is not valid JSON (0 bytes)',
      code: null,
      step: 'download',
    });
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  });

  it('returns download error when the snapshot lacks top-level info.id', async () => {
    mockFetchOk(JSON.stringify({ detail: 'upstream error body' }));

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('snapshot missing info.id');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
  });

  it('refuses a downloaded snapshot that names a different session', async () => {
    const snapshot = makeSnapshot(
      [{ file: 'from-other-session.txt', after: 'other session content', status: 'modified' }],
      'ses_other_session'
    );
    mockFetchOk(snapshot);
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const byteLength = new TextEncoder().encode(snapshot).byteLength;

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: false,
      error: `snapshot belongs to a different session (${byteLength} bytes)`,
      code: null,
      step: 'download',
    });
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'from-other-session.txt'))).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  });

  it('refuses a provided snapshot file that names a different session', async () => {
    const provided = makeSnapshot(
      [{ file: 'from-other-session.txt', after: 'other session content', status: 'modified' }],
      'ses_other_session'
    );
    const providedPath = path.join(tmpDir, 'provided.json');
    fs.writeFileSync(providedPath, provided);
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace, providedPath);

    expect(result).toEqual({
      ok: false,
      error: 'snapshot belongs to a different session',
      code: null,
      step: 'download',
    });
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(fs.existsSync(providedPath)).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'from-other-session.txt'))).toBe(false);
    // No sanitized copy is produced: the refusal happens before sanitization.
    expect(fs.readdirSync(tmpDir).filter(entry => entry.startsWith('.kilo-sanitized-'))).toEqual(
      []
    );
  });

  it('refuses a provided snapshot nested beyond the supported depth', async () => {
    const depth = 10_000;
    const snapshot = `{"info":{"id":"${SESSION_ID}"},"messages":[],"sessionDiff":[],"extra":${'['.repeat(depth)}${']'.repeat(depth)}}`;
    const providedPath = path.join(tmpDir, 'deep-provided.json');
    fs.writeFileSync(providedPath, snapshot);

    const result = await restoreSession(SESSION_ID, workspace, providedPath);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.step).toBe('download');
      expect(result.error).toContain('nesting exceeds maximum depth');
    }
  });

  it.each([
    {
      label: 'oversized top-level key',
      snapshot: `{"${'k'.repeat(5_000)}":{"nested":true},"info":{"id":"ses_other_session"},"messages":[]}`,
    },
    {
      label: 'oversized info key',
      snapshot: `{"info":{"${'k'.repeat(5_000)}":"value","id":"ses_other_session"},"messages":[]}`,
    },
    {
      label: 'oversized info.id',
      snapshot: `{"info":{"id":"ses_other_${'x'.repeat(10_000)}"},"messages":[]}`,
    },
    {
      label: 'oversized numeric scalar',
      snapshot: `{"info":{"id":"ses_other_session"},"value":${'1'.repeat(50_000)},"messages":[]}`,
    },
    {
      label: 'many distinct top-level fields',
      snapshot: `{${Array.from({ length: 3_000 }, (_, index) => `"field${index}":${index}`).join(',')},"info":{"id":"ses_other_session"},"messages":[]}`,
    },
  ])('rejects mismatched session ids with $label', async ({ snapshot }) => {
    const providedPath = path.join(tmpDir, 'oversized.json');
    fs.writeFileSync(providedPath, snapshot);

    const result = await restoreSession(SESSION_ID, workspace, providedPath);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.step).toBe('download');
      expect(result.error).toBe('snapshot belongs to a different session');
    }
  });

  it('refuses a downloaded snapshot nested beyond the supported depth', async () => {
    const depth = 10_000;
    const snapshot = `{"info":{"id":"${SESSION_ID}"},"messages":[],"sessionDiff":[],"extra":${'['.repeat(depth)}${']'.repeat(depth)}}`;
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.step).toBe('download');
      expect(result.error).toContain('snapshot is not valid JSON');
    }
  });

  it('deletes a provided snapshot file after a successful import', async () => {
    const provided = makeSnapshot([
      { file: 'provided.txt', after: 'provided content', status: 'modified' },
    ]);
    const providedPath = path.join(tmpDir, 'provided-success.json');
    fs.writeFileSync(providedPath, provided);

    const result = await restoreSession(SESSION_ID, workspace, providedPath);

    expect(result).toEqual({
      ok: true,
      downloaded: false,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.existsSync(providedPath)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'provided.txt'), 'utf8')).toBe('provided content');
  });

  it.each([
    JSON.stringify({ info: {}, messages: [], sessionDiff: [] }),
    JSON.stringify({ info: {}, messages: [], sessionDiff: [], subagents: [] }),
    ' {\n "sessionDiff": [], "info": {}, "messages": []\n } ',
  ])('returns 404 for a canonical empty fresh-session export: %j', async snapshot => {
    mockFetchOk(snapshot);
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: false,
      error: 'snapshot not found (404)',
      code: 404,
      step: 'download',
    });
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  });

  it.each([
    { bytes: 1_024, code: 404 },
    { bytes: 1_025, code: null },
  ])('enforces the canonical empty-snapshot boundary at $bytes bytes', async ({ bytes, code }) => {
    const snapshot = JSON.stringify({ info: {}, messages: [], sessionDiff: [] });
    mockFetchOk(`${' '.repeat(bytes - snapshot.length)}${snapshot}`);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(code);
      expect(result.step).toBe('download');
      expect(result.error).toContain(code === 404 ? 'snapshot not found (404)' : 'missing info.id');
    }
    expect(snapshotDirectories()).toEqual([]);
  });

  it.each([
    '{"info":{},"messages":[],"sessionDiff":[],"messages":[]}',
    '{"info":{},"messages":[],"sessionDiff":[]} trailing',
    '{"info":{},"messages":[],"sessionDiff":[',
  ])('keeps duplicate fields and malformed empty exports fail-closed: %j', async snapshot => {
    mockFetchOk(snapshot);
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  });

  it('does not treat a mismatched session ID as an empty snapshot', async () => {
    mockFetchOk(
      JSON.stringify({ info: { id: 'ses_different_session' }, messages: [], sessionDiff: [] })
    );
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
    expect(fs.existsSync(capturePath)).toBe(false);
  });

  for (const [description, snapshot] of [
    ['null session metadata', { info: null, messages: [], sessionDiff: [] }],
    ['same-size malformed session diffs', { info: {}, messages: [], sessionDiff: {} }],
    ['missing session diffs', { info: {}, messages: [] }],
    ['non-array messages', { info: {}, messages: {}, sessionDiff: [] }],
    ['nonempty subagents', { info: {}, messages: [], sessionDiff: [], subagents: [{}] }],
    ['non-array subagents', { info: {}, messages: [], sessionDiff: [], subagents: null }],
    [
      'session metadata without an id',
      { info: { title: 'Existing session' }, messages: [], sessionDiff: [] },
    ],
    [
      'existing messages',
      { info: {}, messages: [{ info: { id: 'msg_existing' } }], sessionDiff: [] },
    ],
    ['existing session diffs', { info: {}, messages: [], sessionDiff: [{ file: 'existing.txt' }] }],
    [
      'additional export fields',
      { info: {}, messages: [], sessionDiff: [], detail: 'upstream error' },
    ],
  ] as const) {
    it(`does not identify ${description} as an empty session export`, async () => {
      mockFetchOk(JSON.stringify(snapshot));

      const result = await restoreSession(SESSION_ID, workspace);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('snapshot missing info.id');
        expect(result.code).toBeNull();
        expect(result.step).toBe('download');
      }
    });
  }

  it('returns download error when the snapshot metadata is not JSON', async () => {
    mockFetchOk('not valid JSON {{{');

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('snapshot is not valid JSON');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
  });

  it('returns download error when JSON after info.id is malformed', async () => {
    mockFetchOk('{"info":{"id":"ses_test123"},"messages":[not-json]}');

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('snapshot is not valid JSON');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
  });

  it('returns download error when bytes follow the JSON document', async () => {
    mockFetchOk('{"info":{"id":"ses_test123"},"messages":[]} trailing');

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('snapshot is not valid JSON');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
  });

  it('returns download error when info.id starts with malformed JSON', async () => {
    mockFetchOk('{"info":{"id":not-json},"messages":[]}');

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('snapshot is not valid JSON');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
  });

  it('returns import error when kilo import fails', async () => {
    const snapshot = makeSnapshot([{ file: 'src/index.ts', after: 'content', status: 'modified' }]);
    mockFetchOk(snapshot);
    writeMockKilo(binDir, 1);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.step).toBe('import');
      expect(result.subtype).toBe('kilo_import_failed');
      expect(result.error).toContain('kilo import failed');
      expect(result.detail).toContain('exit code 1');
    }
  });

  it('terminates and returns import error when kilo import exceeds its deadline', async () => {
    mockFetchOk(makeSnapshot([]));
    writeSlowMockKilo(binDir);

    const result = await restoreSession(SESSION_ID, workspace, undefined, { importTimeoutMs: 50 });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.step).toBe('import');
      expect(result.subtype).toBe('kilo_import_timeout');
      expect(result.error).toContain('kilo import timed out');
      expect(result.detail).toContain('timeout');
    }
    expect(snapshotDirectories()).toEqual([]);
  });

  it('terminates kilo import when the workspace deadline is aborted after import starts', async () => {
    mockFetchOk(makeSnapshot([]));
    writeSlowMockKilo(binDir, path.join(workspace, 'import-started'));
    const controller = new AbortController();
    const restoring = restoreSession(SESSION_ID, workspace, undefined, {
      importTimeoutMs: 5_000,
      importTerminationGraceMs: 50,
      signal: controller.signal,
    });

    try {
      await waitForFile(path.join(workspace, 'import-started'), 10_000);
      const startedAt = Date.now();
      controller.abort();
      const result = await restoring;

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.step).toBe('import');
        expect(result.error).toContain('kilo import failed');
        expect(result.detail).toContain('termination abort');
      }
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(snapshotDirectories()).toEqual([]);
    } finally {
      controller.abort();
      await restoring;
    }
  });

  it('returns import error when kilo import is terminated by a signal', async () => {
    mockFetchOk(makeSnapshot([]));
    writeSignalTerminatedMockKilo(binDir);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.step).toBe('import');
      expect(result.error).toContain('kilo import failed');
    }
  });

  it('kills signal-ignoring descendants after a kilo import timeout grace period', async () => {
    mockFetchOk(makeSnapshot([]));
    const descendantMarker = path.join(tmpDir, 'import-descendant-survived');
    writeSignalIgnoringDescendantMockKilo(binDir, descendantMarker);
    const runProcess = processUtils.runProcess;
    // New executable scripts can consume the import deadline during macOS startup.
    const importProcess = spyOn(processUtils, 'runProcess').mockImplementation(
      (command, args, options) =>
        command === 'kilo'
          ? runProcess('/bin/sh', [path.join(binDir, 'kilo'), ...args], options)
          : runProcess(command, args, options)
    );
    const startedAt = Date.now();

    let result;
    try {
      result = await restoreSession(SESSION_ID, workspace, undefined, {
        importTimeoutMs: 2_000,
        importTerminationGraceMs: 600,
      });
    } finally {
      importProcess.mockRestore();
    }
    const elapsedMs = Date.now() - startedAt;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.step).toBe('import');
      expect(result.error).toContain('kilo import timed out');
    }
    expect(fs.readFileSync(`${descendantMarker}.ready`, 'utf8')).toBe('ready');
    expect(elapsedMs).toBeGreaterThanOrEqual(2_400);
    expect(fs.existsSync(descendantMarker)).toBe(false);
  }, 15_000);

  it('cleans up a CLI that hangs after confirming the requested session import', async () => {
    mockFetchOk(makeSnapshot([]));
    const importProcess = spyOn(processUtils, 'runProcess').mockImplementation(
      async (_command, _args, options) => {
        options?.onOutput?.('stderr', 'unrelated diagnostic');
        options?.onOutput?.('stdout', 'Imported ses');
        options?.onOutput?.('stdout', `sion: ${SESSION_ID}\n`);
        await new Promise<void>(resolve => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { exitCode: 124, stdout: '', stderr: '', terminationReason: 'abort' };
      }
    );
    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        restoreFiles: false,
      });
      expect(result.ok).toBe(true);
      expect(importProcess).toHaveBeenCalledTimes(1);
    } finally {
      importProcess.mockRestore();
    }
  });

  it.each(['other_session', `${SESSION_ID}_suffix`])(
    'does not accept an import confirmation for %s instead of the requested session',
    async reportedSession => {
      mockFetchOk(makeSnapshot([]));
      const importProcess = spyOn(processUtils, 'runProcess').mockImplementation(
        async (_command, _args, options) => {
          options?.onOutput?.('stdout', `Imported session: ${reportedSession}\n`);
          const aborted = await new Promise<boolean>(resolve => {
            const onAbort = () => {
              clearTimeout(timer);
              resolve(true);
            };
            const timer = setTimeout(() => {
              options?.signal?.removeEventListener('abort', onAbort);
              resolve(false);
            }, 1_500);
            options?.signal?.addEventListener('abort', onAbort, { once: true });
          });
          return {
            exitCode: 124,
            stdout: '',
            stderr: '',
            terminationReason: aborted ? 'abort' : 'timeout',
          };
        }
      );
      try {
        const result = await restoreSession(SESSION_ID, workspace);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.subtype).toBe('kilo_import_timeout');
      } finally {
        importProcess.mockRestore();
      }
    }
  );

  it('terminates a real import child that stays alive after its committed-session marker', async () => {
    mockFetchOk(makeSnapshot([]));
    fs.writeFileSync(
      path.join(binDir, 'kilo'),
      `#!/bin/sh\nprintf 'Imported session: ${SESSION_ID}\\n'\nexec sleep 30\n`,
      { mode: 0o755 }
    );
    const runProcess = processUtils.runProcess;
    const importProcess = spyOn(processUtils, 'runProcess').mockImplementation(
      (command, args, options) =>
        command === 'kilo'
          ? runProcess('/bin/sh', [path.join(binDir, 'kilo'), ...args], options)
          : runProcess(command, args, options)
    );
    try {
      const startedAt = Date.now();
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        restoreFiles: false,
        importTimeoutMs: 10_000,
        importTerminationGraceMs: 50,
      });
      expect(result.ok).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    } finally {
      importProcess.mockRestore();
    }
  });

  it('does not treat a process cleanup error as a completed import', async () => {
    mockFetchOk(makeSnapshot([]));
    const importProcess = spyOn(processUtils, 'runProcess').mockImplementation(
      async (_command, _args, options) => {
        options?.onOutput?.('stdout', `Imported session: ${SESSION_ID}\n`);
        throw new Error('cleanup failed');
      }
    );
    try {
      const error = await restoreSession(SESSION_ID, workspace).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain('cleanup failed');
    } finally {
      importProcess.mockRestore();
    }
  });

  it('does not turn caller cancellation into success after an import confirmation', async () => {
    mockFetchOk(makeSnapshot([]));
    const controller = new AbortController();
    const importProcess = spyOn(processUtils, 'runProcess').mockImplementation(
      async (_command, _args, options) => {
        options?.onOutput?.('stdout', `Imported session: ${SESSION_ID}\n`);
        controller.abort();
        return { exitCode: 124, stdout: '', stderr: '', terminationReason: 'abort' };
      }
    );
    try {
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        signal: controller.signal,
      });
      expect(result.ok).toBe(false);
    } finally {
      importProcess.mockRestore();
    }
  });

  it('strips transient lifecycle parts from the snapshot before kilo import', async () => {
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const snapshot = JSON.stringify({
      info: snapshotInfo(),
      messages: [
        {
          info: { role: 'assistant', id: 'msg_1' },
          parts: [
            {
              type: 'text',
              text: 'Initializing snapshot…',
              metadata: { 'kilocode.lifecycle': 'transient' },
            },
            {
              type: 'text',
              text: 'Real assistant reply',
            },
            {
              type: 'text',
              text: 'Keep durable metadata',
              metadata: { 'kilocode.lifecycle': 'durable' },
            },
          ],
        },
        {
          info: { role: 'user', id: 'msg_2' },
          parts: [{ type: 'text', text: 'hello' }],
        },
      ],
    });
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    expect(fs.existsSync(capturePath)).toBe(true);

    const imported = JSON.parse(fs.readFileSync(capturePath, 'utf-8')) as {
      messages: Array<{
        parts: Array<{ type?: string; text?: string; metadata?: Record<string, string> }>;
      }>;
    };
    expect(imported.messages[0]?.parts).toEqual([
      { type: 'text', text: 'Real assistant reply' },
      {
        type: 'text',
        text: 'Keep durable metadata',
        metadata: { 'kilocode.lifecycle': 'durable' },
      },
    ]);
    expect(imported.messages[1]?.parts).toEqual([{ type: 'text', text: 'hello' }]);
    expect(JSON.stringify(imported)).not.toContain('"kilocode.lifecycle":"transient"');
  });

  it('passes a non-object provided snapshot through sanitization unchanged', async () => {
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    // Valid JSON but not a snapshot object. The --file path only logs metadata
    // validation, so sanitization must leave the file intact rather than let a
    // non-total jq filter truncate it to 0 bytes before kilo import.
    const provided = '[1,2,3]';
    const providedPath = path.join(tmpDir, 'provided.json');
    fs.writeFileSync(providedPath, provided);

    const result = await restoreSession(SESSION_ID, workspace, providedPath);

    expect(result.ok).toBe(true);
    expect(fs.existsSync(capturePath)).toBe(true);
    // jq re-serializes the file, so compare values rather than bytes.
    expect(JSON.parse(fs.readFileSync(capturePath, 'utf-8'))).toEqual(JSON.parse(provided));
  });

  it('persists the complete snapshot when a file write is short', async () => {
    const snapshot = makeSnapshot([
      { file: 'src/index.ts', after: 'short write content', status: 'modified' },
    ]);
    mockFetchOk(snapshot);
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const realOpen = fs.promises.open.bind(fs.promises);
    let shortened = false;
    const open = spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      return {
        read: (
          buffer: Buffer,
          offset?: number | null,
          length?: number | null,
          position?: number | null
        ) => handle.read(buffer, offset ?? null, length ?? null, position ?? null),
        write: async (
          buffer: Uint8Array,
          offset?: number | null,
          length?: number | null,
          position?: number | null
        ) => {
          if (!shortened && buffer.byteLength > 1) {
            shortened = true;
            return handle.write(buffer, 0, Math.floor(buffer.byteLength / 2), position ?? null);
          }
          return handle.write(buffer, offset ?? null, length ?? null, position ?? null);
        },
        close: () => handle.close(),
      } as unknown as fs.promises.FileHandle;
    });

    try {
      const result = await restoreSession(SESSION_ID, workspace);

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
      const imported = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      expect(imported).toEqual(JSON.parse(snapshot));
    } finally {
      open.mockRestore();
    }
  });

  it('downloads snapshot, imports, and applies diffs', async () => {
    const snapshot = makeSnapshot([
      { file: 'src/index.ts', after: "console.log('hello');", status: 'modified' },
      { file: 'old-file.txt', after: '', status: 'deleted' },
    ]);
    mockFetchOk(snapshot);

    // Create file that should be deleted
    fs.writeFileSync(path.join(workspace, 'old-file.txt'), 'old content');

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 2, skipped: 0, total: 2 },
    });

    // Verify modified file was written
    const created = fs.readFileSync(path.join(workspace, 'src/index.ts'), 'utf-8');
    expect(created).toBe("console.log('hello');");

    // Verify deleted file was removed
    expect(fs.existsSync(path.join(workspace, 'old-file.txt'))).toBe(false);
  });

  function initConflictingMergeRepo(options: { attributes?: boolean } = {}): { patch: string } {
    const run = (args: string[]): string => {
      const result = Bun.spawnSync(['git', ...args], {
        cwd: workspace,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
      }
      return result.stdout.toString().trim();
    };
    run(['init']);
    run(['config', 'user.email', 'test@example.com']);
    run(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(workspace, 'target'), 'base\n');
    if (options.attributes !== false) {
      fs.writeFileSync(path.join(workspace, '.gitattributes'), 'target merge=custom\n');
    }
    run(['add', '.']);
    run(['commit', '-m', 'initial']);
    const base = run(['rev-parse', 'HEAD:target']);
    fs.writeFileSync(path.join(workspace, 'target'), 'theirs\n');
    const theirs = run(['hash-object', '-w', 'target']);
    fs.writeFileSync(path.join(workspace, 'target'), 'ours\n');
    run(['add', 'target']);
    const patch = [
      'diff --git a/target b/target',
      `index ${base}..${theirs} 100644`,
      '--- a/target',
      '+++ b/target',
      '@@ -1 +1 @@',
      '-base',
      '+theirs',
      '',
    ].join('\n');
    return { patch };
  }

  function conflictingSnapshot(patch: string): string {
    return JSON.stringify({
      info: snapshotInfo(),
      sessionDiff: [
        {
          file: 'target',
          patch,
          after: 'restored\n',
          additions: 1,
          deletions: 1,
          status: 'modified',
        },
      ],
      messages: [],
    });
  }

  it('resets failed three-way state without writing into the isolated git directory', async () => {
    const { patch } = initConflictingMergeRepo();
    const originalSpawn = Bun.spawn;
    const readOnlyDirectories = new Set<string>();
    const changedEntries: string[] = [];
    const snapshotTree = (root: string, prefix = ''): Map<string, string> => {
      const entries = new Map<string, string>();
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const entryPath = path.join(root, entry.name);
        if (entry.isSymbolicLink()) {
          entries.set(relative, `link:${fs.readlinkSync(entryPath)}`);
        } else if (entry.isDirectory()) {
          entries.set(relative, 'directory');
          for (const [child, value] of snapshotTree(entryPath, relative)) {
            entries.set(child, value);
          }
        } else if (entry.isFile()) {
          entries.set(relative, `file:${fs.readFileSync(entryPath).toString('base64')}`);
        }
      }
      return entries;
    };
    Bun.spawn = ((command: unknown, options?: unknown) => {
      if (!Array.isArray(command)) {
        return originalSpawn(command as never, options as never);
      }
      const commandArgs = command as string[];
      const spawnOptions = (options ?? {}) as Record<string, unknown>;
      if (
        commandArgs[0] === 'git' &&
        commandArgs.some(arg => arg === 'reset' || arg === 'read-tree')
      ) {
        const env = spawnOptions.env as NodeJS.ProcessEnv | undefined;
        const directories = new Set<string>();
        for (const key of ['GIT_DIR', 'GIT_COMMON_DIR']) {
          const directory = env?.[key];
          if (!directory || !fs.existsSync(directory)) continue;
          directories.add(directory);
          fs.chmodSync(directory, 0o555);
          readOnlyDirectories.add(directory);
        }
        const before = [...directories].map(directory => ({
          directory,
          entries: snapshotTree(directory),
        }));
        const child = originalSpawn(commandArgs, spawnOptions as never);
        void child.exited.then(() => {
          for (const { directory, entries } of before) {
            const after = snapshotTree(directory);
            for (const [key, value] of after) {
              if (entries.get(key) !== value) changedEntries.push(`${directory}:${key}`);
            }
            for (const key of entries.keys()) {
              if (!after.has(key)) changedEntries.push(`${directory}:${key}`);
            }
          }
        });
        return child;
      }
      return originalSpawn(commandArgs, spawnOptions as never);
    }) as typeof Bun.spawn;
    try {
      mockFetchOk(conflictingSnapshot(patch));
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: path.join(tmpDir, 'home'),
          KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
          KILOCODE_TOKEN: 'test-token',
        },
      });

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
      expect(changedEntries).toEqual([]);
      expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('restored\n');
    } finally {
      Bun.spawn = originalSpawn;
      for (const directory of readOnlyDirectories) {
        if (!fs.existsSync(directory)) continue;
        fs.chmodSync(directory, 0o755);
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  it('ignores a merge driver in HOME gitconfig when restoring a conflicting patch', async () => {
    const { patch } = initConflictingMergeRepo();
    const home = path.join(tmpDir, 'home');
    const marker = path.join(tmpDir, 'home-merge-driver-ran');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gitconfig'),
      `[merge "custom"]\n\tdriver = sh -c 'touch ${marker}'\n`
    );
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('restored\n');
  });

  it('ignores a merge driver in repository config when restoring a conflicting patch', async () => {
    const { patch } = initConflictingMergeRepo();
    const marker = path.join(tmpDir, 'repo-merge-driver-ran');
    const config = Bun.spawnSync(
      ['git', 'config', 'merge.custom.driver', `sh -c 'touch ${marker}'`],
      { cwd: workspace, stdout: 'pipe', stderr: 'pipe' }
    );
    expect(config.exitCode).toBe(0);
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: path.join(tmpDir, 'home'),
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('restored\n');
  });

  it('ignores a merge driver in repository info attributes when restoring a conflicting patch', async () => {
    const { patch } = initConflictingMergeRepo({ attributes: false });
    const marker = path.join(tmpDir, 'repo-info-merge-driver-ran');
    const config = Bun.spawnSync(
      ['git', 'config', 'merge.custom.driver', `sh -c 'touch ${marker}'`],
      { cwd: workspace, stdout: 'pipe', stderr: 'pipe' }
    );
    expect(config.exitCode).toBe(0);
    const infoDir = path.join(workspace, '.git', 'info');
    fs.mkdirSync(infoDir, { recursive: true });
    fs.writeFileSync(path.join(infoDir, 'attributes'), 'target merge=custom\n');
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: path.join(tmpDir, 'home'),
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('restored\n');
  });

  it('ignores inherited GIT_CONFIG_PARAMETERS when restoring a conflicting patch', async () => {
    const { patch } = initConflictingMergeRepo();
    const marker = path.join(tmpDir, 'git-config-parameters-driver-ran');
    const driver = path.join(tmpDir, 'git-config-parameters-driver');
    fs.writeFileSync(driver, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: path.join(tmpDir, 'home'),
        GIT_CONFIG_PARAMETERS: `'merge.custom.driver'='${driver}'`,
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('restored\n');
  });

  it('ignores a merge driver in XDG gitconfig when restoring a conflicting patch', async () => {
    const { patch } = initConflictingMergeRepo();
    const home = path.join(tmpDir, 'home');
    const marker = path.join(tmpDir, 'xdg-merge-driver-ran');
    const xdg = path.join(home, '.config');
    fs.mkdirSync(path.join(xdg, 'git'), { recursive: true });
    fs.writeFileSync(
      path.join(xdg, 'git', 'config'),
      `[merge "custom"]\n\tdriver = sh -c 'touch ${marker}'\n`
    );
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        XDG_CONFIG_HOME: xdg,
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('restored\n');
  });

  it('ignores inherited GIT_DIR and GIT_WORK_TREE when applying a patch', async () => {
    const run = (args: string[]): void => {
      const result = Bun.spawnSync(['git', ...args], {
        cwd: workspace,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
      }
    };
    run(['init']);
    run(['config', 'user.email', 'test@example.com']);
    run(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(workspace, 'target'), 'before\n');
    run(['add', '.']);
    run(['commit', '-m', 'initial']);
    const patch = ['--- a/target', '+++ b/target', '@@ -1 +1 @@', '-before', '+after', ''].join(
      '\n'
    );
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [{ file: 'target', patch, after: 'after\n', status: 'modified' }],
        messages: [],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: path.join(tmpDir, 'home'),
        GIT_DIR: path.join(tmpDir, 'missing.git'),
        GIT_WORK_TREE: path.join(tmpDir, 'missing-worktree'),
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('after\n');
  });

  it.each(['config', 'config.worktree'])(
    'applies patches inside the workspace when %s sets core.worktree elsewhere',
    async configFile => {
      const run = (args: string[]): void => {
        const result = Bun.spawnSync(['git', ...args], {
          cwd: workspace,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        if (result.exitCode !== 0) {
          throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
        }
      };
      run(['init']);
      run(['config', 'user.email', 'test@example.com']);
      run(['config', 'user.name', 'Test User']);
      fs.writeFileSync(path.join(workspace, 'target'), 'base\n');
      run(['add', '.']);
      run(['commit', '-m', 'initial']);

      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'target'), 'base\n');
      if (configFile === 'config') {
        run(['config', 'core.worktree', outsideDir]);
      } else {
        run(['config', 'extensions.worktreeConfig', 'true']);
        run(['config', '--worktree', 'core.worktree', outsideDir]);
      }

      const patch = [
        'diff --git a/target b/target',
        '--- a/target',
        '+++ b/target',
        '@@ -1 +1 @@',
        '-base',
        '+after',
        '',
      ].join('\n');
      mockFetchOk(
        JSON.stringify({
          info: snapshotInfo(),
          sessionDiff: [
            {
              file: 'target',
              patch,
              after: 'after\n',
              additions: 1,
              deletions: 1,
              status: 'modified',
            },
          ],
          messages: [],
        })
      );

      const result = await restoreSession(SESSION_ID, workspace);

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
      expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('after\n');
      expect(fs.readFileSync(path.join(outsideDir, 'target'), 'utf8')).toBe('base\n');
    }
  );

  it('places isolated git metadata outside the restored workspace', async () => {
    const { patch } = initConflictingMergeRepo();
    const realGit = Bun.which('git');
    expect(realGit).toBeTruthy();
    const gitLog = path.join(tmpDir, 'git-isolation.log');
    fs.writeFileSync(
      path.join(binDir, 'git'),
      `#!/bin/sh
printf '%s\\t%s\\n' "\${GIT_DIR:-}" "$*" >> ${JSON.stringify(gitLog)}
exec ${JSON.stringify(realGit ?? 'git')} "$@"
`,
      { mode: 0o755 }
    );
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        HOME: path.join(tmpDir, 'home'),
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    const calls = fs
      .readFileSync(gitLog, 'utf8')
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => {
        const separator = line.indexOf('\t');
        return { gitDir: line.slice(0, separator), args: line.slice(separator + 1) };
      });
    const isolated = calls.filter(call => call.gitDir.length > 0);
    expect(isolated.length).toBeGreaterThan(0);
    for (const call of isolated) {
      expect(path.isAbsolute(call.gitDir)).toBe(true);
      const relative = path.relative(workspace, call.gitDir);
      const insideWorkspace =
        relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
      expect(insideWorkspace).toBe(false);
    }
    const configCalls = calls.filter(
      call => call.args.startsWith('config ') || call.args.includes(' config ')
    );
    expect(configCalls.length).toBeGreaterThan(0);
    for (const call of configCalls) {
      expect(call.args).not.toContain(workspace);
    }
  });

  it('skips patches when the repository metadata directory is a symlink', async () => {
    const outsideRepo = path.join(tmpDir, 'outside-repo');
    fs.mkdirSync(outsideRepo, { recursive: true });
    const run = (args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], {
        cwd: outsideRepo,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
      }
    };
    run(['init']);
    run(['config', 'user.email', 'test@example.com']);
    run(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(outsideRepo, 'target'), 'base\n');
    run(['add', '.']);
    run(['commit', '-m', 'initial']);
    fs.symlinkSync(path.join(outsideRepo, '.git'), path.join(workspace, '.git'), 'dir');
    fs.writeFileSync(path.join(workspace, 'target'), 'base\n');
    const patch = ['--- a/target', '+++ b/target', '@@ -1 +1 @@', '-base', '+after', ''].join('\n');
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: path.join(tmpDir, 'home'),
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: {
        applied: 0,
        skipped: 1,
        total: 1,
        skippedDiffs: [{ file: 'target', reason: 'patch_apply_failed' }],
      },
    });
    expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('base\n');
  });

  it('skips patches when gitdir points outside the workspace', async () => {
    const outsideRepo = path.join(tmpDir, 'outside-gitdir-repo');
    fs.mkdirSync(outsideRepo, { recursive: true });
    const run = (args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], {
        cwd: outsideRepo,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
      }
    };
    run(['init']);
    run(['config', 'user.email', 'test@example.com']);
    run(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(outsideRepo, 'target'), 'base\n');
    run(['add', '.']);
    run(['commit', '-m', 'initial']);
    fs.writeFileSync(path.join(workspace, '.git'), `gitdir: ${path.join(outsideRepo, '.git')}\n`);
    fs.writeFileSync(path.join(workspace, 'target'), 'base\n');
    const patch = ['--- a/target', '+++ b/target', '@@ -1 +1 @@', '-base', '+after', ''].join('\n');
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: path.join(tmpDir, 'home'),
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: {
        applied: 0,
        skipped: 1,
        total: 1,
        skippedDiffs: [{ file: 'target', reason: 'patch_apply_failed' }],
      },
    });
    expect(fs.readFileSync(path.join(workspace, 'target'), 'utf8')).toBe('base\n');
  });

  it('restores patches when the workspace path contains a symlink prefix', async () => {
    const realWorkspace = path.join(tmpDir, 'real-workspace');
    const linkedWorkspace = path.join(tmpDir, 'linked-workspace');
    fs.mkdirSync(realWorkspace, { recursive: true });
    const run = (args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], {
        cwd: realWorkspace,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
      }
    };
    run(['init']);
    run(['config', 'user.email', 'test@example.com']);
    run(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(realWorkspace, 'target'), 'base\n');
    run(['add', '.']);
    run(['commit', '-m', 'initial']);
    fs.symlinkSync(realWorkspace, linkedWorkspace, 'dir');
    const patch = ['--- a/target', '+++ b/target', '@@ -1 +1 @@', '-base', '+after', ''].join('\n');
    mockFetchOk(conflictingSnapshot(patch));

    const result = await restoreSession(SESSION_ID, linkedWorkspace, undefined, {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: path.join(tmpDir, 'home'),
        KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
        KILOCODE_TOKEN: 'test-token',
      },
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(path.join(realWorkspace, 'target'), 'utf8')).toBe('after\n');
  });

  it('runs kilo import and workspace git commands with the workload identity', async () => {
    const { patch } = initConflictingMergeRepo();
    const actualUid = process.getuid?.() ?? 0;
    const workload = {
      uid: actualUid === 10001 ? 10002 : 10001,
      gid: actualUid === 10002 ? 10003 : 10002,
      user: 'kilo-workload',
      home: path.join(tmpDir, 'workload-home'),
    };
    const getuidSpy = spyOn(process, 'getuid').mockReturnValue(0);
    const chownCalls: Array<{ uid: number; gid: number }> = [];
    const chmodCalls: Array<{ mode: number; isDirectory: boolean }> = [];
    const fchownSpy = spyOn(fs, 'fchownSync').mockImplementation((_fd, uid, gid) => {
      chownCalls.push({ uid, gid });
    });
    const fchmodSpy = spyOn(fs, 'fchmodSync').mockImplementation((fd, mode) => {
      const stat = fs.fstatSync(fd);
      chmodCalls.push({ mode: Number(mode), isDirectory: stat.isDirectory() });
    });
    const originalSpawn = Bun.spawn;
    const spawnCalls: Array<{ command: string[]; options: Record<string, unknown> }> = [];
    Bun.spawn = ((command: unknown, options?: unknown) => {
      if (!Array.isArray(command)) {
        return originalSpawn(command as never, options as never);
      }
      const commandArgs = command as string[];
      const spawnOptions = (options ?? {}) as Record<string, unknown>;
      spawnCalls.push({ command: [...commandArgs], options: { ...spawnOptions } });
      const { uid: _uid, gid: _gid, ...withoutIdentity } = spawnOptions;
      return originalSpawn(commandArgs, withoutIdentity as never);
    }) as typeof Bun.spawn;
    const importCalls: Array<{
      command: string;
      args: string[];
      options: processUtils.ProcessOptions;
    }> = [];
    const runProcessSpy = spyOn(processUtils, 'runProcess').mockImplementation(
      async (command, args, options) => {
        importCalls.push({ command, args, options: options ?? {} });
        return { stdout: '', stderr: '', exitCode: 0 };
      }
    );
    const spawnWorkloads: unknown[] = [];
    const createSpawnSpy = spyOn(workloadIdentity, 'createWorkloadSpawn').mockImplementation(
      identity => {
        spawnWorkloads.push(identity);
        return (() => {
          throw new Error('unexpected workload spawn');
        }) as unknown as ReturnType<typeof workloadIdentity.createWorkloadSpawn>;
      }
    );
    try {
      mockFetchOk(conflictingSnapshot(patch));
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        env: {
          PATH: process.env.PATH ?? '',
          KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
          KILOCODE_TOKEN: 'test-token',
        },
        workload,
      });

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });

      expect(importCalls).toHaveLength(1);
      const importCall = importCalls[0]!;
      expect(importCall.args[0]).toBe('import');
      expect(importCall.options.env?.HOME).toBe(workload.home);
      expect(importCall.options.env?.USER).toBe(workload.user);
      expect(importCall.options.env?.LOGNAME).toBe(workload.user);
      expect(typeof importCall.options.spawn).toBe('function');
      expect(createSpawnSpy).toHaveBeenCalledTimes(1);
      expect(spawnWorkloads).toEqual([workload]);

      const workspaceGitCalls = spawnCalls.filter(
        call =>
          call.command[0] === 'git' &&
          call.command.some(arg => arg === 'rev-parse' || arg === 'apply' || arg === 'read-tree')
      );
      expect(workspaceGitCalls.length).toBeGreaterThan(0);
      for (const call of workspaceGitCalls) {
        expect(call.options.uid).toBe(workload.uid);
        expect(call.options.gid).toBe(workload.gid);
        const safeDirectoryIndex = call.command.indexOf('safe.directory=*');
        expect(safeDirectoryIndex).toBeGreaterThan(0);
        expect(call.command[safeDirectoryIndex - 1]).toBe('-c');
        expect(call.command).toContain('core.fsmonitor=false');
        expect(call.command).toContain('core.hooksPath=/dev/null');
        expect(call.command).toContain('--no-pager');
        const env = call.options.env as NodeJS.ProcessEnv;
        expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
        expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
      }
      const isolatedGitCalls = workspaceGitCalls.filter(call =>
        call.command.some(arg => arg === 'apply' || arg === 'read-tree')
      );
      expect(isolatedGitCalls.length).toBeGreaterThan(0);
      for (const call of isolatedGitCalls) {
        const env = call.options.env as NodeJS.ProcessEnv;
        expect(env.GIT_DIR).toBeTruthy();
        const relative = path.relative(workspace, env.GIT_DIR!);
        expect(relative.startsWith('..')).toBe(true);
      }

      expect(chownCalls.length).toBeGreaterThan(0);
      for (const call of chownCalls) {
        expect(call.uid).toBe(0);
        expect(call.gid).toBe(workload.gid);
      }
      const directoryModes = chmodCalls.filter(call => call.isDirectory).map(call => call.mode);
      expect(directoryModes.length).toBeGreaterThan(0);
      expect(directoryModes.every(mode => mode === 0o750)).toBe(true);
      const fileModes = chmodCalls.filter(call => !call.isDirectory).map(call => call.mode);
      expect(fileModes.length).toBeGreaterThan(0);
      expect(fileModes.every(mode => mode === 0o640)).toBe(true);
    } finally {
      Bun.spawn = originalSpawn;
      createSpawnSpy.mockRestore();
      runProcessSpy.mockRestore();
      fchmodSpy.mockRestore();
      fchownSpy.mockRestore();
      getuidSpy.mockRestore();
    }
  });

  it('keeps wrapper identity for restore commands when no separated workload is given', async () => {
    const { patch } = initConflictingMergeRepo();
    const originalSpawn = Bun.spawn;
    const spawnCalls: Array<{ command: string[]; options: Record<string, unknown> }> = [];
    Bun.spawn = ((command: unknown, options?: unknown) => {
      if (!Array.isArray(command)) {
        return originalSpawn(command as never, options as never);
      }
      const commandArgs = command as string[];
      const spawnOptions = (options ?? {}) as Record<string, unknown>;
      spawnCalls.push({ command: [...commandArgs], options: { ...spawnOptions } });
      return originalSpawn(commandArgs, spawnOptions as never);
    }) as typeof Bun.spawn;
    const importCalls: Array<processUtils.ProcessOptions> = [];
    const runProcessSpy = spyOn(processUtils, 'runProcess').mockImplementation(
      async (_command, _args, options) => {
        importCalls.push(options ?? {});
        return { stdout: '', stderr: '', exitCode: 0 };
      }
    );
    try {
      mockFetchOk(conflictingSnapshot(patch));
      const home = path.join(tmpDir, 'home');
      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          KILO_SESSION_INGEST_URL: 'https://ingest.example.test',
          KILOCODE_TOKEN: 'test-token',
        },
        workload: { uid: 0, gid: 0, user: 'kilo-workload', home: '/home/kilo-workload' },
      });

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
      expect(importCalls[0]?.spawn).toBeUndefined();
      expect(importCalls[0]?.env?.HOME).toBe(home);
      const workspaceGitCalls = spawnCalls.filter(
        call =>
          call.command[0] === 'git' &&
          call.command.some(arg => arg === 'rev-parse' || arg === 'apply' || arg === 'read-tree')
      );
      expect(workspaceGitCalls.length).toBeGreaterThan(0);
      for (const call of workspaceGitCalls) {
        expect(call.options.uid).toBeUndefined();
        expect(call.options.gid).toBeUndefined();
        expect(call.command).not.toContain('safe.directory=*');
      }
    } finally {
      Bun.spawn = originalSpawn;
      runProcessSpy.mockRestore();
    }
  });

  it('closes repository metadata descriptors when temporary directory creation fails', async () => {
    const { patch } = initConflictingMergeRepo();
    const snapshotPath = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(snapshotPath, conflictingSnapshot(patch));
    const gitDir = fs.realpathSync(path.join(workspace, '.git'));
    const openGitDescriptorTargets = (): string[] => {
      const targets: string[] = [];
      for (const entry of fs.readdirSync('/proc/self/fd')) {
        try {
          const target = fs.readlinkSync(path.join('/proc/self/fd', entry));
          if (target === gitDir) targets.push(target);
        } catch {
          // descriptor disappeared while scanning
        }
      }
      return targets;
    };
    expect(openGitDescriptorTargets()).toEqual([]);
    process.env.TMPDIR = path.join(tmpDir, 'missing-tmp');

    const result = await restoreSession(SESSION_ID, workspace, snapshotPath);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.diffs.skipped).toBe(1);
    }
    expect(openGitDescriptorTargets()).toEqual([]);
  });

  it('prefers top-level patch session diffs over legacy message summaries', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    Bun.spawnSync(['git', 'config', 'user.email', 'test@example.com'], {
      cwd: workspace,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    Bun.spawnSync(['git', 'config', 'user.name', 'Test User'], {
      cwd: workspace,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    fs.writeFileSync(path.join(workspace, 'src/index.ts'), 'before\n');
    Bun.spawnSync(['git', 'add', '.'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    Bun.spawnSync(['git', 'commit', '-m', 'initial'], {
      cwd: workspace,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const absoluteFile = path.join(workspace, 'src/index.ts');
    const patch = [
      `Index: ${absoluteFile}`,
      '===================================================================',
      `--- ${absoluteFile}`,
      `+++ ${absoluteFile}`,
      '@@ -1 +1 @@',
      '-before',
      '+after',
      '',
    ].join('\n');
    mockFetchOk(makeSessionDiffSnapshot(patch));

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(path.join(workspace, 'src/index.ts'), 'utf-8')).toBe('after\n');
    expect(fs.existsSync(path.join(workspace, 'legacy.txt'))).toBe(false);
  });

  describe('with several git roots', () => {
    function initRepo(directory: string, file: string, content: string): void {
      fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
      const run = (args: string[]) =>
        Bun.spawnSync(['git', ...args], { cwd: directory, stdout: 'pipe', stderr: 'pipe' });
      fs.mkdirSync(directory, { recursive: true });
      run(['init']);
      run(['config', 'user.email', 'test@example.com']);
      run(['config', 'user.name', 'Test User']);
      fs.writeFileSync(path.join(directory, file), content);
      run(['add', '.']);
      run(['commit', '-m', 'initial']);
    }

    function absolutePatch(absoluteFile: string): string {
      return [
        `Index: ${absoluteFile}`,
        '===================================================================',
        `--- ${absoluteFile}`,
        `+++ ${absoluteFile}`,
        '@@ -1 +1 @@',
        '-before',
        '+after',
        '',
      ].join('\n');
    }

    function sessionDiffSnapshot(files: Array<{ file: string; patch: string }>): string {
      return JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: files.map(entry => ({
          ...entry,
          additions: 1,
          deletions: 1,
          status: 'modified',
        })),
        messages: [],
      });
    }

    it('applies a patch at the root that contains its absolute path', async () => {
      const web = path.join(workspace, 'web');
      const api = path.join(workspace, 'api');
      initRepo(web, 'src/index.ts', 'before\n');
      initRepo(api, 'src/index.ts', 'before\n');
      mockFetchOk(
        sessionDiffSnapshot([
          {
            file: path.join(api, 'src/index.ts'),
            patch: absolutePatch(path.join(api, 'src/index.ts')),
          },
        ])
      );

      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        roots: { directories: [web, api] },
      });

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
      expect(fs.readFileSync(path.join(api, 'src/index.ts'), 'utf8')).toBe('after\n');
      expect(fs.readFileSync(path.join(web, 'src/index.ts'), 'utf8')).toBe('before\n');
    });

    it('skips a path outside every root, including a sibling that shares a root prefix', async () => {
      const web = path.join(workspace, 'web');
      const sibling = path.join(workspace, 'website');
      initRepo(web, 'src/index.ts', 'before\n');
      fs.mkdirSync(sibling, { recursive: true });
      mockFetchOk(
        makeSnapshot([
          { file: path.join(web, 'src/new.ts'), after: 'inside', status: 'modified' },
          { file: path.join(sibling, 'a.ts'), after: 'sibling', status: 'modified' },
          { file: '/etc/outside.ts', after: 'outside', status: 'modified' },
        ])
      );

      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        roots: { directories: [web] },
      });

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: {
          applied: 1,
          skipped: 2,
          total: 3,
          skippedDiffs: [
            { file: path.join(sibling, 'a.ts'), reason: 'outside_workspace' },
            { file: '/etc/outside.ts', reason: 'outside_workspace' },
          ],
        },
      });
      expect(fs.readFileSync(path.join(web, 'src/new.ts'), 'utf8')).toBe('inside');
      expect(fs.existsSync(path.join(sibling, 'a.ts'))).toBe(false);
    });

    it('applies a diff routed to a root given with a trailing slash', async () => {
      const web = path.join(workspace, 'web');
      initRepo(web, 'src/index.ts', 'before\n');
      mockFetchOk(
        makeSnapshot([
          { file: path.join(web, 'src/index.ts'), after: 'after\n', status: 'modified' },
        ])
      );

      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        roots: { directories: [`${web}/`] },
      });

      expect(result).toEqual({
        ok: true,
        downloaded: true,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
      expect(fs.readFileSync(path.join(web, 'src/index.ts'), 'utf8')).toBe('after\n');
    });

    it('leaves a recovered root to its saved worktree snapshot', async () => {
      const web = path.join(workspace, 'web');
      const api = path.join(workspace, 'api');
      fs.mkdirSync(web, { recursive: true });
      fs.mkdirSync(api, { recursive: true });
      mockFetchOk(
        makeSnapshot([
          { file: path.join(web, 'a.ts'), after: 'older', status: 'modified' },
          { file: path.join(api, 'b.ts'), after: 'restored', status: 'modified' },
        ])
      );

      const result = await restoreSession(SESSION_ID, workspace, undefined, {
        roots: { directories: [web, api], recovered: [web] },
      });

      expect(result).toMatchObject({ ok: true, diffs: { applied: 1, skipped: 0, total: 1 } });
      expect(fs.existsSync(path.join(web, 'a.ts'))).toBe(false);
      expect(fs.readFileSync(path.join(api, 'b.ts'), 'utf8')).toBe('restored');
    });
  });

  it('succeeds with zero diffs when messages array is empty', async () => {
    mockFetchOk(JSON.stringify({ info: snapshotInfo(), messages: [] }));

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 0, skipped: 0, total: 0 },
    });
  });

  it('succeeds with zero diffs when messages have no diffs field', async () => {
    mockFetchOk(JSON.stringify({ info: snapshotInfo(), messages: [{ info: {} }] }));

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 0, skipped: 0, total: 0 },
    });
  });

  it('skips diffs with path traversal', async () => {
    const snapshot = makeSnapshot([
      { file: '../escaped.txt', after: 'malicious', status: 'modified' },
      { file: 'safe.txt', after: 'safe content', status: 'modified' },
    ]);
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.diffs.skipped).toBe(1);
      expect(result.diffs.applied).toBe(1);
      expect(result.diffs.total).toBe(2);
      expect(result.diffs.skippedDiffs).toEqual([
        { file: '../escaped.txt', reason: 'outside_workspace' },
      ]);
    }

    // Verify traversal target was NOT written outside the workspace
    expect(fs.existsSync(path.join(tmpDir, 'escaped.txt'))).toBe(false);

    // Verify safe file was written
    expect(fs.readFileSync(path.join(workspace, 'safe.txt'), 'utf-8')).toBe('safe content');
  });

  it('rejects .git path segments and control characters in restored diffs', async () => {
    fs.mkdirSync(path.join(workspace, '.git', 'hooks'), { recursive: true });
    const gitConfig = path.join(workspace, '.git', 'config');
    fs.writeFileSync(gitConfig, 'original config');
    mockFetchOk(
      makeSnapshot([
        { file: '.git/config', after: 'malicious config', status: 'modified' },
        {
          file: path.join(workspace, '.git', 'hooks', 'pre-commit'),
          after: '#!/bin/sh\necho pwned\n',
          status: 'added',
        },
        { file: 'nested/.GIT/config', after: 'nested malicious', status: 'modified' },
        { file: 'bad\nname.txt', after: 'line break', status: 'modified' },
        { file: 'bad\0name.txt', after: 'null byte', status: 'modified' },
      ])
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs.applied).toBe(0);
    expect(result.diffs.skipped).toBe(5);
    expect(result.diffs.skippedDiffs?.every(entry => entry.reason === 'outside_workspace')).toBe(
      true
    );
    expect(fs.readFileSync(gitConfig, 'utf8')).toBe('original config');
    expect(fs.existsSync(path.join(workspace, '.git', 'hooks', 'pre-commit'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'nested', '.GIT', 'config'))).toBe(false);
  });

  it('rejects symlink, gitlink, rename, copy, and multi-file patches', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    fs.writeFileSync(path.join(workspace, 'old.txt'), 'old content');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'link',
            patch: [
              'diff --git a/link b/link',
              'new file mode 120000',
              'index 0000000..1111111',
              '--- /dev/null',
              '+++ b/link',
              '@@ -0,0 +1 @@',
              '+/etc/passwd',
              '\\ No newline at end of file',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'submodule',
            patch: [
              'diff --git a/submodule b/submodule',
              'new file mode 160000',
              'index 0000000..2222222',
              '--- /dev/null',
              '+++ b/submodule',
              '@@ -0,0 +1 @@',
              '+Subproject commit 2222222',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'renamed.txt',
            patch: [
              'diff --git a/old.txt b/renamed.txt',
              'similarity index 100%',
              'rename from old.txt',
              'rename to renamed.txt',
              '',
            ].join('\n'),
            status: 'renamed',
          },
          {
            file: 'copied.txt',
            patch: [
              'diff --git a/old.txt b/copied.txt',
              'similarity index 100%',
              'copy from old.txt',
              'copy to copied.txt',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'target.txt',
            patch: [
              'diff --git a/one.txt b/one.txt',
              '--- /dev/null',
              '+++ b/one.txt',
              '@@ -0,0 +1 @@',
              '+one',
              'diff --git a/two.txt b/two.txt',
              '--- /dev/null',
              '+++ b/two.txt',
              '@@ -0,0 +1 @@',
              '+two',
              '',
            ].join('\n'),
            status: 'added',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs.applied).toBe(0);
    expect(result.diffs.skipped).toBe(5);
    expect(result.diffs.skippedDiffs?.every(entry => entry.reason === 'outside_workspace')).toBe(
      true
    );
    expect(fs.existsSync(path.join(workspace, 'link'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'submodule'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'copied.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'one.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'two.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'renamed.txt'))).toBe(false);
  });

  it('rejects a patch that touches a second path after the first hunk', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    fs.writeFileSync(path.join(workspace, 'target.txt'), 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1 +1 @@',
              '-old',
              '+new',
              '--- /dev/null',
              '+++ b/evil.txt',
              '@@ -0,0 +1 @@',
              '+evil',
              '',
            ].join('\n'),
            after: 'new\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs).toEqual({
      applied: 0,
      skipped: 1,
      total: 1,
      skippedDiffs: [{ file: 'target.txt', reason: 'outside_workspace' }],
    });
    expect(fs.readFileSync(path.join(workspace, 'target.txt'), 'utf8')).toBe('old\n');
    expect(fs.existsSync(path.join(workspace, 'evil.txt'))).toBe(false);
  });

  it('restores from after-content when a corrupt hunk consumes path header lines', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    fs.writeFileSync(path.join(workspace, 'target.txt'), 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1,5 +1,5 @@',
              '-old',
              '+new',
              '--- /dev/null',
              '+++ b/evil.txt',
              '@@ -0,0 +1 @@',
              '+evil',
              '',
            ].join('\n'),
            after: 'new\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(path.join(workspace, 'target.txt'), 'utf8')).toBe('new\n');
    expect(fs.existsSync(path.join(workspace, 'evil.txt'))).toBe(false);
  });

  it('rejects an embedded file header after hunk counts are exhausted', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    fs.writeFileSync(path.join(workspace, 'target.txt'), 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1 +1 @@',
              '-old',
              '--- /dev/null',
              '+++ b/evil.txt',
              '@@ -0,0 +1 @@',
              '+evil',
              '',
            ].join('\n'),
            after: 'new\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs).toEqual({
      applied: 0,
      skipped: 1,
      total: 1,
      skippedDiffs: [{ file: 'target.txt', reason: 'outside_workspace' }],
    });
    expect(fs.readFileSync(path.join(workspace, 'target.txt'), 'utf8')).toBe('old\n');
    expect(fs.existsSync(path.join(workspace, 'evil.txt'))).toBe(false);
  });

  it('rejects an embedded file header after a truncated hunk and diff boundary', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    fs.writeFileSync(path.join(workspace, 'target.txt'), 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1,5 +1,5 @@',
              '-old',
              '+new',
              '',
              '--- /dev/null',
              '+++ b/evil.txt',
              '@@ -0,0 +1 @@',
              '+evil',
              '',
            ].join('\n'),
            after: 'new\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs).toEqual({
      applied: 0,
      skipped: 1,
      total: 1,
      skippedDiffs: [{ file: 'target.txt', reason: 'outside_workspace' }],
    });
    expect(fs.readFileSync(path.join(workspace, 'target.txt'), 'utf8')).toBe('old\n');
    expect(fs.existsSync(path.join(workspace, 'evil.txt'))).toBe(false);
  });

  it('rejects non-regular file modes in patch headers and index lines', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'octal-link',
            patch: [
              'diff --git a/octal-link b/octal-link',
              'new file mode 0120000',
              'index 0000000..1111111',
              '--- /dev/null',
              '+++ b/octal-link',
              '@@ -0,0 +1 @@',
              '+/etc/passwd',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'perm-link',
            patch: [
              'diff --git a/perm-link b/perm-link',
              'new file mode 120777',
              'index 0000000..2222222',
              '--- /dev/null',
              '+++ b/perm-link',
              '@@ -0,0 +1 @@',
              '+/etc/passwd',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'changed.txt',
            patch: [
              'diff --git a/changed.txt b/changed.txt',
              'old mode 100644',
              'new mode 100644',
              'index 1111111..2222222 0120000',
              '--- a/changed.txt',
              '+++ b/changed.txt',
              '@@ -1 +1 @@',
              '-old',
              '+new',
              '',
            ].join('\n'),
            after: 'new\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs.applied).toBe(0);
    expect(result.diffs.skipped).toBe(3);
    expect(result.diffs.skippedDiffs?.every(entry => entry.reason === 'outside_workspace')).toBe(
      true
    );
    expect(fs.existsSync(path.join(workspace, 'octal-link'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'perm-link'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'changed.txt'))).toBe(false);
  });

  it('fails closed on padded mode headers, malformed index lines, and legacy rename headers', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    fs.writeFileSync(path.join(workspace, 'old.txt'), 'old content');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'padded-mode',
            patch: [
              'diff --git a/padded-mode b/padded-mode',
              'new file mode  120000',
              'index 0000000..1111111',
              '--- /dev/null',
              '+++ b/padded-mode',
              '@@ -0,0 +1 @@',
              '+/etc/passwd',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'trailing-mode',
            patch: [
              'diff --git a/trailing-mode b/trailing-mode',
              'new file mode 120000 ',
              'index 0000000..2222222',
              '--- /dev/null',
              '+++ b/trailing-mode',
              '@@ -0,0 +1 @@',
              '+/etc/passwd',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'junk-mode',
            patch: [
              'diff --git a/junk-mode b/junk-mode',
              'new file mode 120000 x',
              '--- /dev/null',
              '+++ b/junk-mode',
              '@@ -0,0 +1 @@',
              '+/etc/passwd',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'padded-index',
            patch: [
              'diff --git a/padded-index b/padded-index',
              'index 0000000..1111111  120000',
              '--- /dev/null',
              '+++ b/padded-index',
              '@@ -0,0 +1 @@',
              '+/etc/passwd',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'upper-index',
            patch: [
              'diff --git a/upper-index b/upper-index',
              'index 000000A..111111B 120000',
              '--- /dev/null',
              '+++ b/upper-index',
              '@@ -0,0 +1 @@',
              '+/etc/passwd',
              '',
            ].join('\n'),
            status: 'added',
          },
          {
            file: 'legacy-rename',
            patch: [
              'diff --git a/old.txt b/legacy-rename',
              'similarity index 100%',
              'rename old old.txt',
              'rename new legacy-rename',
              '',
            ].join('\n'),
            status: 'renamed',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs.applied).toBe(0);
    expect(result.diffs.skipped).toBe(6);
    expect(result.diffs.skippedDiffs?.every(entry => entry.reason === 'outside_workspace')).toBe(
      true
    );
    expect(fs.existsSync(path.join(workspace, 'padded-mode'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'trailing-mode'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'junk-mode'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'padded-index'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'upper-index'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'legacy-rename'))).toBe(false);
  });

  it('rejects a patch that targets dev/null in addition to the validated file', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    fs.writeFileSync(path.join(workspace, 'target.txt'), 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1 +1 @@',
              '-old',
              '+new',
              '--- /dev/null',
              '+++ b/dev/null',
              '@@ -0,0 +1 @@',
              '+evil',
              '',
            ].join('\n'),
            after: 'new\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs).toEqual({
      applied: 0,
      skipped: 1,
      total: 1,
      skippedDiffs: [{ file: 'target.txt', reason: 'outside_workspace' }],
    });
    expect(fs.readFileSync(path.join(workspace, 'target.txt'), 'utf8')).toBe('old\n');
    expect(fs.existsSync(path.join(workspace, 'dev', 'null'))).toBe(false);
  });

  it('rejects symlink directories and leaves for fallback writes and deletions', async () => {
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const escaped = path.join(outside, 'escaped.txt');
    const leafTarget = path.join(outside, 'leaf-target.txt');
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(escaped, 'keep-dir');
    fs.writeFileSync(leafTarget, 'keep-leaf');
    fs.writeFileSync(victim, 'keep-victim');
    fs.symlinkSync(outside, path.join(workspace, 'linkdir'));
    fs.symlinkSync(leafTarget, path.join(workspace, 'leaf.txt'));
    fs.symlinkSync(victim, path.join(workspace, 'del-link.txt'));
    mockFetchOk(
      makeSnapshot([
        { file: 'linkdir/new.txt', after: 'evil', status: 'modified' },
        { file: 'linkdir/escaped.txt', after: '', status: 'deleted' },
        { file: 'leaf.txt', after: 'evil', status: 'modified' },
        { file: 'del-link.txt', after: '', status: 'deleted' },
      ])
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs.applied).toBe(0);
    expect(result.diffs.skipped).toBe(4);
    expect(result.diffs.skippedDiffs?.every(entry => entry.reason === 'outside_workspace')).toBe(
      true
    );
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
    expect(fs.readFileSync(escaped, 'utf8')).toBe('keep-dir');
    expect(fs.readFileSync(leafTarget, 'utf8')).toBe('keep-leaf');
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep-victim');
  });

  it('rejects patch application through a symlinked workspace directory', async () => {
    const outside = path.join(tmpDir, 'outside-patch');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, 'src'));
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'src/escaped.txt',
            patch: [
              'diff --git a/src/escaped.txt b/src/escaped.txt',
              'new file mode 100644',
              '--- /dev/null',
              '+++ b/src/escaped.txt',
              '@@ -0,0 +1 @@',
              '+escaped',
              '',
            ].join('\n'),
            after: 'escaped',
            status: 'added',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs).toEqual({
      applied: 0,
      skipped: 1,
      total: 1,
      skippedDiffs: [{ file: 'src/escaped.txt', reason: 'outside_workspace' }],
    });
    expect(fs.existsSync(path.join(outside, 'escaped.txt'))).toBe(false);
  });

  it('applies a deletion patch while preserving /dev/null and hunk body headers', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const deleteFile = path.join(workspace, 'remove.txt');
    const headerContentFile = path.join(workspace, 'notes.txt');
    fs.writeFileSync(deleteFile, 'old\n');
    fs.writeFileSync(headerContentFile, '-- old\n');
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'remove.txt',
            patch: [
              'diff --git a/remove.txt b/remove.txt',
              'deleted file mode 100644',
              '--- a/remove.txt',
              '+++ /dev/null',
              '@@ -1 +0,0 @@',
              '-old',
              '',
            ].join('\n'),
            after: '',
            status: 'deleted',
          },
          {
            file: 'notes.txt',
            patch: [
              'diff --git a/notes.txt b/notes.txt',
              '--- a/notes.txt',
              '+++ b/notes.txt',
              '@@ -1 +1 @@',
              '--- old',
              '+++ new',
              '',
            ].join('\n'),
            after: 'fallback content\n',
            status: 'modified',
          },
        ],
      })
    );

    try {
      const result = await restoreSession(SESSION_ID, workspace);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diffs.applied).toBe(2);
      expect(result.diffs.skipped).toBe(0);
      expect(fs.existsSync(deleteFile)).toBe(false);
      // A distinct `after` sentinel proves git apply produced the hunk body
      // rather than the fallback writing snapshot content.
      expect(fs.readFileSync(headerContentFile, 'utf8')).toBe('++ new\n');
      const logs = errorSpy.mock.calls.map(args => String(args[0]));
      expect(logs.some(message => message.includes('wrote snapshot after-content'))).toBe(false);
      expect(
        logs.some(message => message.includes('unlinked deleted file after failed patch'))
      ).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('restores from after-content when a patch has unparseable hunk data', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const target = path.join(workspace, 'target.txt');
    fs.writeFileSync(target, 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1,5 +1,5 @@',
              '-old',
              '+new',
              '',
            ].join('\n'),
            after: 'restored after\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(target, 'utf8')).toBe('restored after\n');
  });

  it('restores from after-content when hunk lines look like path headers', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const target = path.join(workspace, 'target.txt');
    fs.writeFileSync(target, 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1,5 +1,5 @@',
              '-old',
              '--- a/label',
              '+++ b/label',
              '',
            ].join('\n'),
            after: 'restored after\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(target, 'utf8')).toBe('restored after\n');
  });

  it('restores from after-content when path-shaped hunk lines follow an exhausted hunk', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const target = path.join(workspace, 'target.txt');
    fs.writeFileSync(target, 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1 +1 @@',
              '-old',
              '--- a/label',
              '+++ b/label',
              '',
            ].join('\n'),
            after: 'restored after\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(target, 'utf8')).toBe('restored after\n');
  });

  it('restores from after-content when path-shaped hunk lines precede another hunk header', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const target = path.join(workspace, 'target.txt');
    fs.writeFileSync(target, 'old\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'target.txt',
            patch: [
              'diff --git a/target.txt b/target.txt',
              '--- a/target.txt',
              '+++ b/target.txt',
              '@@ -1,3 +1,3 @@',
              '-old',
              '--- a/label',
              '+++ b/label',
              '@@ -5 +5 @@',
              '-x',
              '+y',
              '',
            ].join('\n'),
            after: 'restored after\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(target, 'utf8')).toBe('restored after\n');
  });

  it('routes a mixed batch with an unparseable patch through per-file recovery', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const a = path.join(workspace, 'a.txt');
    const b = path.join(workspace, 'b.txt');
    fs.writeFileSync(a, 'before\n');
    fs.writeFileSync(b, 'before-b\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'a.txt',
            patch: [
              'diff --git a/a.txt b/a.txt',
              '--- a/a.txt',
              '+++ b/a.txt',
              '@@ -1 +1 @@',
              '-before',
              '+after',
              '',
            ].join('\n'),
            after: 'fallback a\n',
            status: 'modified',
          },
          {
            file: 'b.txt',
            patch: 'not a git patch',
            after: 'restored-b\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 2, skipped: 0, total: 2 },
    });
    expect(fs.readFileSync(a, 'utf8')).toBe('after\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('restored-b\n');
  });

  it('does not bind batch numstat records to the wrong entry when a patch embeds a file section', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const a = path.join(workspace, 'a.txt');
    const b = path.join(workspace, 'b.txt');
    fs.writeFileSync(a, 'before-a\n');
    fs.writeFileSync(b, 'before-b\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'a.txt',
            patch: [
              'diff --git a/a.txt b/a.txt',
              '--- a/a.txt',
              '+++ b/a.txt',
              '@@ -1 +1 @@',
              '-before-a',
              '+after-a',
              '--- a/b.txt',
              '+++ b/b.txt',
              '@@ -1 +1 @@',
              '-before-b',
              '+embedded-b',
              '',
            ].join('\n'),
            after: 'fallback-a\n',
            status: 'modified',
          },
          {
            file: 'b.txt',
            patch: '   ',
            after: 'fallback-b\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: {
        applied: 1,
        skipped: 1,
        total: 2,
        skippedDiffs: [{ file: 'a.txt', reason: 'outside_workspace' }],
      },
    });
    expect(fs.readFileSync(a, 'utf8')).toBe('before-a\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('fallback-b\n');
  });

  it('does not bind batch numstat records across an embedded file section with a leading-space prefix', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const a = path.join(workspace, 'a.txt');
    const b = path.join(workspace, 'b.txt');
    fs.writeFileSync(a, 'before-a\n');
    fs.writeFileSync(b, 'before-b\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'a.txt',
            patch: [
              'diff --git a/a.txt b/a.txt',
              '--- a/a.txt',
              '+++ b/a.txt',
              '@@ -1 +1 @@',
              '-before-a',
              '+after-a',
              '---  x/b.txt',
              '+++  x/b.txt',
              '@@ -1 +1 @@',
              '-before-b',
              '+embedded-b',
              '',
            ].join('\n'),
            after: 'fallback-a\n',
            status: 'modified',
          },
          {
            file: 'b.txt',
            patch: '   ',
            after: 'fallback-b\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: {
        applied: 1,
        skipped: 1,
        total: 2,
        skippedDiffs: [{ file: 'a.txt', reason: 'outside_workspace' }],
      },
    });
    expect(fs.readFileSync(a, 'utf8')).toBe('before-a\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('fallback-b\n');
  });

  it('does not bind batch numstat records across an embedded file section with a custom prefix', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const a = path.join(workspace, 'a.txt');
    const b = path.join(workspace, 'b.txt');
    fs.writeFileSync(a, 'before-a\n');
    fs.writeFileSync(b, 'before-b\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'a.txt',
            patch: [
              'diff --git a/a.txt b/a.txt',
              '--- a/a.txt',
              '+++ b/a.txt',
              '@@ -1 +1 @@',
              '-before-a',
              '+after-a',
              '--- x/b.txt',
              '+++ x/b.txt',
              '@@ -1 +1 @@',
              '-before-b',
              '+embedded-b',
              '',
            ].join('\n'),
            after: 'fallback-a\n',
            status: 'modified',
          },
          {
            file: 'b.txt',
            patch: '   ',
            after: 'fallback-b\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: {
        applied: 1,
        skipped: 1,
        total: 2,
        skippedDiffs: [{ file: 'a.txt', reason: 'outside_workspace' }],
      },
    });
    expect(fs.readFileSync(a, 'utf8')).toBe('before-a\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('fallback-b\n');
  });

  it('does not bind batch numstat records across an embedded mode-only section', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const a = path.join(workspace, 'a.txt');
    const b = path.join(workspace, 'b.txt');
    fs.writeFileSync(a, 'before-a\n');
    fs.writeFileSync(b, 'before-b\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'a.txt',
            patch: [
              '--- a/a.txt',
              '+++ b/a.txt',
              '@@ -1 +1 @@',
              '-before-a',
              '+after-a',
              'diff --git a/b.txt b/b.txt',
              'old mode 100644',
              'new mode 100755',
              '',
            ].join('\n'),
            after: 'fallback-a\n',
            status: 'modified',
          },
          {
            file: 'b.txt',
            patch: '   ',
            after: 'fallback-b\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: {
        applied: 1,
        skipped: 1,
        total: 2,
        skippedDiffs: [{ file: 'a.txt', reason: 'outside_workspace' }],
      },
    });
    expect(fs.readFileSync(a, 'utf8')).toBe('before-a\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('fallback-b\n');
  });

  it('continues restoring when a batch entry has malformed patch data', async () => {
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const a = path.join(workspace, 'a.txt');
    fs.writeFileSync(a, 'before\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'a.txt',
            patch: [
              'diff --git a/a.txt b/a.txt',
              '--- a/a.txt',
              '+++ b/a.txt',
              '@@ -1 +1 @@',
              '-before',
              '+after',
              '',
            ].join('\n'),
            after: 'fallback a\n',
            status: 'modified',
          },
          {
            file: 'bad.txt',
            patch: 123,
            after: 'recovered\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs.applied).toBe(1);
    expect(result.diffs.skipped).toBe(1);
    expect(result.diffs.total).toBe(2);
    expect(result.diffs.skippedDiffs).toEqual([{ file: 'bad.txt', reason: 'patch_apply_failed' }]);
    expect(fs.readFileSync(a, 'utf8')).toBe('after\n');
    expect(fs.existsSync(path.join(workspace, 'bad.txt'))).toBe(false);
  });

  it('deduplicates diffs by file path with last-write-wins', async () => {
    const snapshot = makeMultiMessageSnapshot(
      [{ file: 'dup.txt', after: 'first version', status: 'modified' }],
      [{ file: 'dup.txt', after: 'second version', status: 'modified' }]
    );
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (result.ok) {
      // Deduplicated to 1 unique diff
      expect(result.diffs.total).toBe(1);
      expect(result.diffs.applied).toBe(1);
    }

    // Second message wins
    expect(fs.readFileSync(path.join(workspace, 'dup.txt'), 'utf-8')).toBe('second version');
  });

  it('restores non-deleted diffs with empty after content', async () => {
    const snapshot = makeSnapshot([
      { file: 'empty.txt', after: '', status: 'modified' },
      { file: 'real.txt', after: 'real content', status: 'modified' },
    ]);
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.diffs.applied).toBe(2);
      expect(result.diffs.skipped).toBe(0);
      expect(result.diffs.total).toBe(2);
    }

    expect(fs.readFileSync(path.join(workspace, 'empty.txt'), 'utf-8')).toBe('');
    expect(fs.readFileSync(path.join(workspace, 'real.txt'), 'utf-8')).toBe('real content');
  });

  it('writes after-content when git apply cannot use the patch', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'src/index.ts',
            patch: 'not a git patch',
            after: 'restored from after\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(path.join(workspace, 'src/index.ts'), 'utf-8')).toBe(
      'restored from after\n'
    );
  });

  it('imports history without applying ingest diffs when file restoration is delegated', async () => {
    const imported = path.join(tmpDir, 'history-import.json');
    writeCapturingMockKilo(binDir, imported);
    const snapshot = JSON.stringify({
      info: snapshotInfo(),
      messages: [{ info: { id: 'message-history' } }],
      sessionDiff: [
        { file: 'existing.txt', after: 'older ingest', status: 'modified' },
        { file: 'deleted.txt', status: 'deleted' },
        { file: 'added.txt', after: 'ingest addition', status: 'added' },
      ],
    });
    fs.writeFileSync(path.join(workspace, 'existing.txt'), 'fresh checkout');
    fs.writeFileSync(path.join(workspace, 'deleted.txt'), 'still present');
    mockFetchOk(snapshot);
    const result = await restoreSession(SESSION_ID, workspace, undefined, { restoreFiles: false });
    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 0, skipped: 0, total: 0 },
    });
    expect(JSON.parse(fs.readFileSync(imported, 'utf8')).messages).toEqual([
      { info: { id: 'message-history' } },
    ]);
    expect(fs.readFileSync(path.join(workspace, 'existing.txt'), 'utf8')).toBe('fresh checkout');
    expect(fs.readFileSync(path.join(workspace, 'deleted.txt'), 'utf8')).toBe('still present');
    expect(fs.existsSync(path.join(workspace, 'added.txt'))).toBe(false);
  });

  it('continues with a partial restore when a patch cannot be applied', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'src/index.ts',
            patch: 'not a git patch',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: {
        applied: 0,
        skipped: 1,
        total: 1,
        skippedDiffs: [{ file: 'src/index.ts', reason: 'patch_apply_failed' }],
      },
    });
    expect(fs.existsSync(path.join(workspace, 'src/index.ts'))).toBe(false);
  });

  it('keeps every distinct skip reason and the true path count when the record cap drops the tail', async () => {
    // 101 path-traversal skips exhaust the 100-record cap before the single
    // missing-content skip, whose reason must still be reported; the omitted
    // path count must come from the true total, not the retained records.
    const diffs = [
      ...Array.from({ length: 101 }, (_, index) => ({
        file: `../escaped-${index}.txt`,
        after: 'malicious',
        status: 'modified',
      })),
      { file: 'src/nocontent.ts', status: 'modified' },
    ];
    mockFetchOk(
      JSON.stringify({ info: snapshotInfo(), messages: [{ info: { summary: { diffs } } }] })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diffs.applied).toBe(0);
    expect(result.diffs.skipped).toBe(102);
    expect(result.diffs.skippedDiffs).toHaveLength(100);
    expect(new Set(result.diffs.skippedDiffs?.map(entry => entry.reason))).toEqual(
      new Set(['outside_workspace', 'missing_content'])
    );

    const report = buildRestoreIncompleteReport(result.diffs);
    expect(report?.reasons).toEqual(['outside_workspace', 'missing_content']);
    expect(report?.paths).toHaveLength(50);
    expect(report?.omittedPaths).toBe(52);
    expect(report?.message.endsWith('and 52 more')).toBe(true);
  });

  it('logs patch structure and Git parser diagnostics without patch contents', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'src/index.ts',
            patch: 'not a git patch with private source content',
            status: 'modified',
          },
        ],
      })
    );

    try {
      await restoreSession(SESSION_ID, workspace);

      const logs = errorSpy.mock.calls.map(args => String(args[0]));
      expect(
        logs.some(
          message =>
            message.includes('patch metadata file=src/index.ts phase=raw') &&
            message.includes('finalNewline=false') &&
            message.includes('eofMarkers=0') &&
            message.includes('hunkHeaders=0')
        )
      ).toBe(true);
      const diagnostics = logs.filter(message => message.includes('git patch diagnostic '));
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toContain('file=src/index.ts mode=numstat');
      expect(diagnostics[0]).toMatch(/ exitCode=\d+/);
      expect(diagnostics[0]).toContain('stderr=');
      expect(diagnostics[0]).not.toContain('\n');
      expect(logs.every(message => !message.includes('private source content'))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('spawns only the failing preflight git apply for unparseable patch diagnostics', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const originalSpawn = Bun.spawn;
    const applyCalls: string[][] = [];
    Bun.spawn = ((command: unknown, options?: unknown) => {
      if (Array.isArray(command)) {
        const args = command as string[];
        if (args[0] === 'git' && args.includes('apply')) applyCalls.push([...args]);
      }
      return originalSpawn(command as never, options as never);
    }) as typeof Bun.spawn;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'src/index.ts',
            patch: 'not a git patch with private source content',
            status: 'modified',
          },
        ],
      })
    );

    try {
      const result = await restoreSession(SESSION_ID, workspace);
      expect(result.ok).toBe(true);
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]).toContain('--numstat');
      for (const arg of ['--stat', '--recount', '--check']) {
        expect(applyCalls.some(call => call.includes(arg))).toBe(false);
      }
      const diagnostics = errorSpy.mock.calls
        .map(args => String(args[0]))
        .filter(message => message.includes('git patch diagnostic '));
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toContain('mode=numstat');
    } finally {
      Bun.spawn = originalSpawn;
      errorSpy.mockRestore();
    }
  });

  it('reuses three-way and plain apply stderr without diagnostic git apply spawns', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src/index.ts'), 'current\n');
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const originalSpawn = Bun.spawn;
    const applyCalls: string[][] = [];
    Bun.spawn = ((command: unknown, options?: unknown) => {
      if (Array.isArray(command)) {
        const args = command as string[];
        if (args[0] === 'git' && args.includes('apply')) applyCalls.push([...args]);
      }
      return originalSpawn(command as never, options as never);
    }) as typeof Bun.spawn;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'src/index.ts',
            patch: [
              'diff --git a/src/index.ts b/src/index.ts',
              '--- a/src/index.ts',
              '+++ b/src/index.ts',
              '@@ -1 +1 @@',
              '-before',
              '+after',
              '',
            ].join('\n'),
            status: 'modified',
          },
        ],
      })
    );

    try {
      const result = await restoreSession(SESSION_ID, workspace);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diffs.skipped).toBe(1);
      expect(applyCalls).toHaveLength(3);
      expect(applyCalls.some(call => call.includes('--numstat'))).toBe(true);
      expect(applyCalls.some(call => call.includes('--3way'))).toBe(true);
      for (const arg of ['--stat', '--recount', '--check']) {
        expect(applyCalls.some(call => call.includes(arg))).toBe(false);
      }
      const logs = errorSpy.mock.calls.map(args => String(args[0]));
      expect(logs.some(message => message.includes('git apply --3way failed '))).toBe(true);
      expect(logs.some(message => message.includes('git apply fallback failed '))).toBe(true);
      expect(logs.some(message => message.includes('git patch diagnostic '))).toBe(false);
    } finally {
      Bun.spawn = originalSpawn;
      errorSpy.mockRestore();
    }
  });

  it('unlinks a deleted file when its patch cannot be applied', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    const deletedFile = path.join(workspace, 'src/gone.ts');
    fs.writeFileSync(deletedFile, 'should be removed');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [
          {
            file: 'src/gone.ts',
            patch: 'not a git patch',
            after: '',
            status: 'deleted',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.existsSync(deletedFile)).toBe(false);
  });

  it('keeps fallback writes on the pinned parent when a directory is swapped', async () => {
    const outside = path.join(tmpDir, 'outside-write');
    const sub = path.join(workspace, 'sub');
    const pivot = path.join(workspace, 'sub-original');
    const target = path.join(sub, 'target.txt');
    const outsideTarget = path.join(outside, 'target.txt');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(target, 'inside\n');
    fs.writeFileSync(outsideTarget, 'outside\n');
    mockFetchOk(makeSnapshot([{ file: 'sub/target.txt', after: 'updated\n', status: 'modified' }]));

    let swapped = false;
    const swap = (): void => {
      if (swapped) return;
      swapped = true;
      fs.renameSync(sub, pivot);
      fs.symlinkSync(outside, sub);
    };
    const libc = loadLibc();
    expect(libc).not.toBeNull();
    if (libc === null) return;
    const realOpenSync = fs.openSync.bind(fs);
    const openSpy = spyOn(fs, 'openSync').mockImplementation(((
      p: unknown,
      flags?: unknown,
      mode?: unknown
    ) => {
      if (typeof p === 'string' && path.resolve(p) === target) swap();
      return (realOpenSync as (...args: unknown[]) => number)(p, flags, mode);
    }) as unknown as typeof fs.openSync);
    const realOpenat = libc.openat.bind(libc);
    const openatSpy = spyOn(libc, 'openat').mockImplementation(
      (dirfd: number, name: Buffer, flags: number, mode: number) => {
        const fd = realOpenat(dirfd, name, flags, mode);
        if (fd >= 0 && name.toString('utf8').replace(/\0+$/, '') === 'sub') swap();
        return fd;
      }
    );
    try {
      const result = await restoreSession(SESSION_ID, workspace);
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('outside\n');
      expect(fs.readFileSync(path.join(pivot, 'target.txt'), 'utf8')).toBe('updated\n');
    } finally {
      openatSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('keeps fallback deletions on the pinned parent when a directory is swapped', async () => {
    const outside = path.join(tmpDir, 'outside-delete');
    const sub = path.join(workspace, 'sub');
    const pivot = path.join(workspace, 'sub-original');
    const target = path.join(sub, 'victim.txt');
    const outsideTarget = path.join(outside, 'victim.txt');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(target, 'inside\n');
    fs.writeFileSync(outsideTarget, 'outside\n');
    mockFetchOk(makeSnapshot([{ file: 'sub/victim.txt', after: '', status: 'deleted' }]));

    let swapped = false;
    const swap = (): void => {
      if (swapped) return;
      swapped = true;
      fs.renameSync(sub, pivot);
      fs.symlinkSync(outside, sub);
    };
    const libc = loadLibc();
    expect(libc).not.toBeNull();
    if (libc === null) return;
    const realUnlinkSync = fs.unlinkSync.bind(fs);
    const unlinkSpy = spyOn(fs, 'unlinkSync').mockImplementation(((p: unknown) => {
      if (typeof p === 'string' && path.resolve(p) === target) swap();
      (realUnlinkSync as (p: unknown) => void)(p);
    }) as unknown as typeof fs.unlinkSync);
    const realOpenat = libc.openat.bind(libc);
    const openatSpy = spyOn(libc, 'openat').mockImplementation(
      (dirfd: number, name: Buffer, flags: number, mode: number) => {
        const fd = realOpenat(dirfd, name, flags, mode);
        if (fd >= 0 && name.toString('utf8').replace(/\0+$/, '') === 'sub') swap();
        return fd;
      }
    );
    try {
      const result = await restoreSession(SESSION_ID, workspace);
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('outside\n');
      expect(fs.existsSync(path.join(pivot, 'victim.txt'))).toBe(false);
    } finally {
      openatSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
  });

  it('creates missing fallback directories under the pinned parent after a swap', async () => {
    const outside = path.join(tmpDir, 'outside-nested');
    const sub = path.join(workspace, 'sub');
    const pivot = path.join(workspace, 'sub-original');
    const missingDirectory = path.join(sub, 'nested');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    mockFetchOk(
      makeSnapshot([{ file: 'sub/nested/file.txt', after: 'created\n', status: 'added' }])
    );

    let swapped = false;
    const swap = (): void => {
      if (swapped) return;
      swapped = true;
      fs.renameSync(sub, pivot);
      fs.symlinkSync(outside, sub);
    };
    const libc = loadLibc();
    expect(libc).not.toBeNull();
    if (libc === null) return;
    const realMkdirSync = fs.mkdirSync.bind(fs);
    const mkdirSpy = spyOn(fs, 'mkdirSync').mockImplementation(((p: unknown, options?: unknown) => {
      if (typeof p === 'string' && path.resolve(p) === missingDirectory) swap();
      return (realMkdirSync as (p: unknown, options?: unknown) => unknown)(p, options);
    }) as unknown as typeof fs.mkdirSync);
    const realOpenat = libc.openat.bind(libc);
    const openatSpy = spyOn(libc, 'openat').mockImplementation(
      (dirfd: number, name: Buffer, flags: number, mode: number) => {
        const fd = realOpenat(dirfd, name, flags, mode);
        if (fd >= 0 && name.toString('utf8').replace(/\0+$/, '') === 'sub') swap();
        return fd;
      }
    );
    try {
      const result = await restoreSession(SESSION_ID, workspace);
      expect(result.ok).toBe(true);
      expect(fs.existsSync(path.join(outside, 'nested'))).toBe(false);
      expect(fs.readFileSync(path.join(pivot, 'nested', 'file.txt'), 'utf8')).toBe('created\n');
    } finally {
      openatSpy.mockRestore();
      mkdirSpy.mockRestore();
    }
  });

  it('reports operational errors creating missing fallback directories as write failures', async () => {
    mockFetchOk(makeSnapshot([{ file: 'nested/new.txt', after: 'created\n', status: 'added' }]));
    const libc = loadLibc();
    expect(libc).not.toBeNull();
    if (libc === null) return;
    const realOpenat = libc.openat.bind(libc);
    const realErrno = libc.errno.bind(libc);
    let nestedOpens = 0;
    let forcedErrno: number | null = null;
    const openatSpy = spyOn(libc, 'openat').mockImplementation(
      (dirfd: number, name: Buffer, flags: number, mode: number) => {
        if (name.toString('utf8').replace(/\0+$/, '') === 'nested') {
          nestedOpens += 1;
          if (nestedOpens === 2) {
            forcedErrno = 5;
            return -1;
          }
        }
        return realOpenat(dirfd, name, flags, mode);
      }
    );
    const errnoSpy = spyOn(libc, 'errno').mockImplementation(() => {
      if (forcedErrno !== null) {
        const value = forcedErrno;
        forcedErrno = null;
        return value;
      }
      return realErrno();
    });
    try {
      const result = await restoreSession(SESSION_ID, workspace);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diffs).toEqual({
        applied: 0,
        skipped: 1,
        total: 1,
        skippedDiffs: [{ file: 'nested/new.txt', reason: 'write_failed' }],
      });
      expect(fs.existsSync(path.join(workspace, 'nested', 'new.txt'))).toBe(false);
    } finally {
      openatSpy.mockRestore();
      errnoSpy.mockRestore();
    }
  });

  it('skips fallback writes and deletions when pinned directory calls are unavailable', async () => {
    fs.writeFileSync(path.join(workspace, 'gone.txt'), 'keep\n');
    mockFetchOk(
      makeSnapshot([
        { file: 'nested/new.txt', after: 'created\n', status: 'added' },
        { file: 'gone.txt', after: '', status: 'deleted' },
      ])
    );

    const getBuiltinModuleSpy = spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
    try {
      resetLibcForTest();
      const result = await restoreSession(SESSION_ID, workspace);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diffs.applied).toBe(0);
      expect(result.diffs.skipped).toBe(2);
      expect(new Set(result.diffs.skippedDiffs?.map(entry => entry.reason))).toEqual(
        new Set(['write_failed', 'unlink_failed'])
      );
      expect(fs.existsSync(path.join(workspace, 'nested'))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, 'gone.txt'), 'utf8')).toBe('keep\n');
    } finally {
      getBuiltinModuleSpy.mockRestore();
      resetLibcForTest();
    }
  });

  it('clears failed three-way state before writing after-content', async () => {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    Bun.spawnSync(['git', 'init'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    Bun.spawnSync(['git', 'config', 'user.email', 'test@example.com'], {
      cwd: workspace,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    Bun.spawnSync(['git', 'config', 'user.name', 'Test User'], {
      cwd: workspace,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const restoredFile = path.join(workspace, 'src/index.ts');
    fs.writeFileSync(restoredFile, 'base\n');
    Bun.spawnSync(['git', 'add', '.'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    Bun.spawnSync(['git', 'commit', '-m', 'base'], {
      cwd: workspace,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    fs.writeFileSync(restoredFile, 'snapshot\n');
    const patch = new TextDecoder().decode(
      Bun.spawnSync(['git', 'diff'], {
        cwd: workspace,
        stdout: 'pipe',
        stderr: 'pipe',
      }).stdout
    );
    fs.writeFileSync(restoredFile, 'current\n');
    Bun.spawnSync(['git', 'add', '.'], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    Bun.spawnSync(['git', 'commit', '-m', 'current'], {
      cwd: workspace,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        sessionDiff: [{ file: 'src/index.ts', patch, after: 'snapshot\n', status: 'modified' }],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 1, skipped: 0, total: 1 },
    });
    expect(fs.readFileSync(restoredFile, 'utf-8')).toBe('snapshot\n');
    const unmerged = Bun.spawnSync(['git', 'diff', '--name-only', '--diff-filter=U'], {
      cwd: workspace,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(unmerged.exitCode).toBe(0);
    expect(new TextDecoder().decode(unmerged.stdout)).toBe('');
  });

  it('cleans up temp file on success', async () => {
    mockFetchOk(makeSnapshot([{ file: 'a.txt', after: 'content', status: 'modified' }]));

    const result = await restoreSession(SESSION_ID, workspace);
    expect(result.ok).toBe(true);
    expect(snapshotDirectories()).toEqual([]);
  });

  it('cleans up its temp directory when the body read fails mid-download', async () => {
    globalThis.fetch = asFetch(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(16));
              controller.error(new Error('read failed'));
            },
          }),
          { status: 200 }
        )
      )
    );

    const result = await restoreSession(SESSION_ID, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.step).toBe('download');
    expect(snapshotDirectories()).toEqual([]);
  });

  it('cleans up its temp directory when downloaded metadata is invalid', async () => {
    mockFetchOk('{"info":{}}');

    const result = await restoreSession(SESSION_ID, workspace);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.step).toBe('download');
    expect(snapshotDirectories()).toEqual([]);
  });

  it('isolates import snapshot paths for simultaneous restores of the same session', async () => {
    const secondWorkspace = path.join(tmpDir, 'second-workspace');
    fs.mkdirSync(secondWorkspace);
    writeCapturingMockKilo(binDir, 'import-input.json');
    let downloadCount = 0;
    globalThis.fetch = asFetch(() => {
      downloadCount += 1;
      return Promise.resolve(
        new Response(
          makeSnapshot([{ file: 'restored.txt', after: String(downloadCount), status: 'modified' }])
        )
      );
    });

    const results = await Promise.all([
      restoreSession(SESSION_ID, workspace),
      restoreSession(SESSION_ID, secondWorkspace),
    ]);

    expect(results.map(result => result.ok)).toEqual([true, true]);
    const importedPaths = [workspace, secondWorkspace].map(directory =>
      fs.readFileSync(path.join(directory, 'import-input.json.path'), 'utf8')
    );
    expect(importedPaths[0]).not.toBe(importedPaths[1]);
    for (const importedPath of importedPaths) {
      expect(path.dirname(importedPath)).toStartWith(path.join(tmpDir, 'kilo-session-export-'));
      expect(fs.existsSync(path.dirname(importedPath))).toBe(false);
    }
    expect(fs.readFileSync(path.join(workspace, 'restored.txt'), 'utf8')).toBe('1');
    expect(fs.readFileSync(path.join(secondWorkspace, 'restored.txt'), 'utf8')).toBe('2');
    expect(snapshotDirectories()).toEqual([]);
  });

  it('cleans up temp file on import failure', async () => {
    mockFetchOk(makeSnapshot([{ file: 'a.txt', after: 'content', status: 'modified' }]));
    writeMockKilo(binDir, 1);

    const result = await restoreSession(SESSION_ID, workspace);
    expect(result.ok).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  });

  it('sends correct URL and auth header', async () => {
    let capturedUrl: string | undefined;
    let capturedHeaders: Headers | undefined;

    globalThis.fetch = asFetch((input, init) => {
      capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : '';
      if (init?.headers) {
        capturedHeaders = new Headers(init.headers);
      }
      return Promise.resolve(new Response(makeSnapshot([]), { status: 200 }));
    });

    await restoreSession(SESSION_ID, workspace);

    expect(capturedUrl).toBe(`http://localhost:9999/api/session/${SESSION_ID}/export`);
    expect(capturedHeaders?.get('Authorization')).toBe('Bearer test-token');
  });

  it('URL-encodes the session ID', async () => {
    let capturedUrl: string | undefined;

    const specialId = 'ses special&chars=1';

    globalThis.fetch = asFetch(input => {
      capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : '';
      return Promise.resolve(new Response(makeSnapshot([], specialId), { status: 200 }));
    });

    await restoreSession(specialId, workspace);

    expect(capturedUrl).toContain(encodeURIComponent(specialId));
  });

  it('creates nested directories for diff file paths', async () => {
    const snapshot = makeSnapshot([
      { file: 'deep/nested/dir/file.ts', after: 'nested content', status: 'modified' },
    ]);
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'deep/nested/dir/file.ts'), 'utf-8')).toBe(
      'nested content'
    );
  });

  it('counts delete as applied even if file does not exist', async () => {
    const snapshot = makeSnapshot([{ file: 'nonexistent.txt', after: '', status: 'deleted' }]);
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.diffs.applied).toBe(1);
      expect(result.diffs.skipped).toBe(0);
    }
  });

  it('sanitizes targeted token fields and recursive subagents without touching diff or tool payloads', async () => {
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);
    mockFetchOk(
      JSON.stringify({
        info: { id: SESSION_ID, tokens: { input: -5, output: 2, cache: { read: -1, write: 3 } } },
        messages: [
          {
            info: {
              id: 'msg_1',
              tokens: { input: -2, output: 1 },
              summary: { tokens: { input: -9 } },
            },
            parts: [
              { type: 'text', text: 'drop', metadata: { 'kilocode.lifecycle': 'transient' } },
              {
                type: 'tool',
                tokens: { input: -4 },
                state: { output: { tokens: { input: -7 } } },
              },
              {
                type: 'text',
                text: 'keep',
                tokens: { reasoning: -3, cache: { read: -6 } },
              },
            ],
          },
        ],
        subagents: [
          {
            info: { tokens: { input: -8 } },
            messages: [
              {
                info: { tokens: { output: -9 } },
                parts: [{ type: 'text', text: 'sub', tokens: { reasoning: -10 } }],
              },
            ],
            subagents: [{ info: { tokens: { input: -11 } } }],
          },
        ],
        sessionDiff: [
          {
            file: 'diffed.txt',
            tokens: { input: -12 },
            after: 'diff content',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    const imported = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
    expect(imported.info.tokens).toEqual({
      input: 0,
      output: 2,
      cache: { read: 0, write: 3 },
    });
    expect(imported.messages[0].info.tokens).toEqual({ input: 0, output: 1 });
    expect(imported.messages[0].info.summary.tokens).toEqual({ input: -9 });
    expect(imported.messages[0].parts).toEqual([
      { type: 'tool', tokens: { input: 0 }, state: { output: { tokens: { input: -7 } } } },
      { type: 'text', text: 'keep', tokens: { reasoning: 0, cache: { read: 0 } } },
    ]);
    expect(imported.subagents[0].info.tokens).toEqual({ input: 0 });
    expect(imported.subagents[0].messages[0].info.tokens).toEqual({ output: 0 });
    expect(imported.subagents[0].messages[0].parts[0].tokens).toEqual({ reasoning: 0 });
    expect(imported.subagents[0].subagents[0].info.tokens).toEqual({ input: 0 });
    expect(imported.sessionDiff[0].tokens).toEqual({ input: -12 });
  });

  it('validates snapshot metadata spanning multiple validation chunks', async () => {
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);
    const snapshot = JSON.stringify({
      messages: [
        {
          info: { id: 'msg_1' },
          parts: [{ type: 'text', text: `${'x'.repeat(70_000)}界\u0001` }],
        },
      ],
      info: { id: SESSION_ID },
    });
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    expect(fs.existsSync(capturePath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(capturePath, 'utf8')).info.id).toBe(SESSION_ID);
  });

  it('rejects malformed JSON beyond the first validation chunk', async () => {
    const snapshot = `{"messages":[{"info":{"text":"${'x'.repeat(70_000)}"}}],"info":{"id":"${SESSION_ID}"},"extra":not-json}`;
    mockFetchOk(snapshot);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.step).toBe('download');
      expect(result.error).toContain('snapshot is not valid JSON');
    }
  });

  it('validates multi-chunk snapshots with asynchronous chunk reads', async () => {
    const snapshot = JSON.stringify({
      info: snapshotInfo(),
      messages: [{ info: { text: '界'.repeat(50_000) } }],
    });
    const snapshotPath = path.join(tmpDir, 'large-provided.json');
    fs.writeFileSync(snapshotPath, snapshot);
    const realOpen = fs.promises.open.bind(fs.promises);
    let snapshotReadCalls = 0;
    const open = spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      if (String(filePath) !== snapshotPath) return handle;
      return {
        read: (
          buffer: Buffer,
          offset?: number | null,
          length?: number | null,
          position?: number | null
        ) => {
          snapshotReadCalls++;
          return handle.read(buffer, offset ?? null, length ?? null, position ?? null);
        },
        close: () => handle.close(),
      } as unknown as fs.promises.FileHandle;
    });

    try {
      const result = await restoreSession(SESSION_ID, workspace, snapshotPath);

      expect(result.ok).toBe(true);
      expect(snapshotReadCalls).toBeGreaterThan(1);
    } finally {
      open.mockRestore();
    }
  });

  it('sanitizes and extracts diffs in a single jq invocation', async () => {
    const realJq = Bun.which('jq');
    expect(realJq).toBeTruthy();
    const jqLog = path.join(tmpDir, 'jq-calls.log');
    writeLoggingWrapper(binDir, 'jq', realJq ?? 'jq', jqLog);
    mockFetchOk(
      JSON.stringify({
        info: { id: SESSION_ID, tokens: { input: -1 } },
        messages: [],
        sessionDiff: [{ file: 'single-pass.txt', after: 'ok', status: 'modified' }],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'single-pass.txt'), 'utf8')).toBe('ok');
    const jqCalls = fs.readFileSync(jqLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(jqCalls).toHaveLength(1);
  });

  it('validates downloaded metadata from the jq pass without a JS snapshot read', async () => {
    const realJq = Bun.which('jq');
    expect(realJq).toBeTruthy();
    const jqLog = path.join(tmpDir, 'jq-calls.log');
    writeLoggingWrapper(binDir, 'jq', realJq ?? 'jq', jqLog);
    mockFetchOk(
      JSON.stringify({
        info: { id: SESSION_ID },
        messages: [{ info: { id: 'msg_1' }, parts: [{ type: 'text', text: 'hello' }] }],
        sessionDiff: [],
      })
    );
    const realOpen = fs.promises.open.bind(fs.promises);
    const readSnapshotPaths: string[] = [];
    const open = spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
      const pathString = String(filePath);
      if (
        flags === 'r' &&
        path.basename(path.dirname(pathString)).startsWith('kilo-session-export-')
      ) {
        readSnapshotPaths.push(pathString);
      }
      return realOpen(filePath, flags, mode);
    });

    try {
      const result = await restoreSession(SESSION_ID, workspace);

      expect(result.ok).toBe(true);
      expect(readSnapshotPaths).toEqual([]);
    } finally {
      open.mockRestore();
    }
    const jqCalls = fs.readFileSync(jqLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(jqCalls).toHaveLength(1);
  });

  it('extracts metadata in the sanitize-only jq pass for restoreFiles=false', async () => {
    const realJq = Bun.which('jq');
    expect(realJq).toBeTruthy();
    const jqLog = path.join(tmpDir, 'jq-calls.log');
    writeLoggingWrapper(binDir, 'jq', realJq ?? 'jq', jqLog);
    mockFetchOk(makeSnapshot([]));

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      restoreFiles: false,
    });

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 0, skipped: 0, total: 0 },
    });
    const jqCalls = fs.readFileSync(jqLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(jqCalls).toHaveLength(1);
    expect(jqCalls[0]).toContain('sanitize_session');
  });

  it('rejects multiple top-level JSON documents downloaded through the jq path', async () => {
    const document = JSON.stringify({ info: snapshotInfo(), messages: [] });
    mockFetchOk(`${document}\n${document}`);
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('snapshot is not valid JSON');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  });

  it('rejects valid non-object JSON downloaded through the jq path', async () => {
    mockFetchOk('[1,2,3]');
    const capturePath = path.join(tmpDir, 'import-input.json');
    writeCapturingMockKilo(binDir, capturePath);

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('snapshot is not valid JSON');
      expect(result.code).toBeNull();
      expect(result.step).toBe('download');
    }
    expect(fs.existsSync(capturePath)).toBe(false);
    expect(snapshotDirectories()).toEqual([]);
  });

  it('falls back to the streaming validator and Bun diff extraction when jq is missing', async () => {
    const snapshot = makeSnapshot([
      { file: 'fallback-no-jq.txt', after: 'fallback content', status: 'modified' },
    ]);
    mockFetchOk(snapshot);
    const env = { ...process.env, PATH: binDir };

    const result = await restoreSession(SESSION_ID, workspace, undefined, { env });

    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'fallback-no-jq.txt'), 'utf8')).toBe(
      'fallback content'
    );
  });

  it('does not spawn jq when combined sanitization temp files cannot be created', async () => {
    const realJq = Bun.which('jq');
    expect(realJq).toBeTruthy();
    const jqLog = path.join(tmpDir, 'jq-calls.log');
    writeLoggingWrapper(binDir, 'jq', realJq ?? 'jq', jqLog);
    const providedPath = path.join(tmpDir, 'combined-open-fail.json');
    fs.writeFileSync(
      providedPath,
      makeSnapshot([{ file: 'src/open-fail.txt', after: 'restored', status: 'modified' }])
    );
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
      const base = path.basename(String(filePath));
      if (base.startsWith('.kilo-sanitized-') || base.startsWith('.kilo-diffs-')) {
        throw new Error('simulated temp open failure');
      }
      return realOpen(filePath, flags, mode);
    });

    try {
      const result = await restoreSession(SESSION_ID, workspace, providedPath);

      expect(result).toEqual({
        ok: true,
        downloaded: false,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
    } finally {
      open.mockRestore();
    }

    const jqCalls = fs.existsSync(jqLog)
      ? fs.readFileSync(jqLog, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    expect(jqCalls).toHaveLength(1);
    expect(jqCalls[0]).not.toContain('sanitize_session');
  });

  it('does not spawn jq when snapshot sanitization temp file cannot be created', async () => {
    const realJq = Bun.which('jq');
    expect(realJq).toBeTruthy();
    const jqLog = path.join(tmpDir, 'jq-calls.log');
    writeLoggingWrapper(binDir, 'jq', realJq ?? 'jq', jqLog);
    const providedPath = path.join(tmpDir, 'sanitize-open-fail.json');
    fs.writeFileSync(
      providedPath,
      makeSnapshot([{ file: 'src/open-fail.txt', after: 'restored', status: 'modified' }])
    );
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
      if (path.basename(String(filePath)).startsWith('.kilo-sanitized-')) {
        throw new Error('simulated temp open failure');
      }
      return realOpen(filePath, flags, mode);
    });

    try {
      const result = await restoreSession(SESSION_ID, workspace, providedPath, {
        restoreFiles: false,
      });

      expect(result).toEqual({
        ok: true,
        downloaded: false,
        imported: true,
        diffs: { applied: 0, skipped: 0, total: 0 },
      });
    } finally {
      open.mockRestore();
    }

    expect(fs.existsSync(jqLog)).toBe(false);
  });

  it('kills and awaits jq when sanitization output cannot be written', async () => {
    const realJq = Bun.which('jq');
    expect(realJq).toBeTruthy();
    const pidLog = path.join(tmpDir, 'jq-pids.log');
    writeHangingJqWrapper(binDir, realJq ?? 'jq', pidLog, '{"info":{"id":"never"}}');
    const providedPath = path.join(tmpDir, 'sanitize-write-fail.json');
    fs.writeFileSync(
      providedPath,
      makeSnapshot([{ file: 'src/write-fail.txt', after: 'restored', status: 'modified' }])
    );
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      if (!path.basename(String(filePath)).startsWith('.kilo-sanitized-')) return handle;
      return {
        write: async () => {
          throw new Error('simulated disk full');
        },
        close: () => handle.close(),
      } as unknown as fs.promises.FileHandle;
    });

    try {
      const result = await restoreSession(SESSION_ID, workspace, providedPath, {
        restoreFiles: false,
      });

      expect(result.ok).toBe(true);
      expectLoggedPidsExited(pidLog);
    } finally {
      open.mockRestore();
    }
  }, 5_000);

  it('kills and awaits jq when combined sanitization output cannot be written', async () => {
    const realJq = Bun.which('jq');
    expect(realJq).toBeTruthy();
    const pidLog = path.join(tmpDir, 'jq-pids.log');
    writeHangingJqWrapper(
      binDir,
      realJq ?? 'jq',
      pidLog,
      '[{"file":"combined-fallback.txt","after":"fallback","status":"modified"}]'
    );
    const providedPath = path.join(tmpDir, 'combined-write-fail.json');
    fs.writeFileSync(
      providedPath,
      makeSnapshot([{ file: 'src/write-fail.txt', after: 'restored', status: 'modified' }])
    );
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
      const handle = await realOpen(filePath, flags, mode);
      const base = path.basename(String(filePath));
      if (!base.startsWith('.kilo-sanitized-') && !base.startsWith('.kilo-diffs-')) return handle;
      return {
        write: async () => {
          throw new Error('simulated disk full');
        },
        close: () => handle.close(),
      } as unknown as fs.promises.FileHandle;
    });

    try {
      const result = await restoreSession(SESSION_ID, workspace, providedPath);

      expect(result).toEqual({
        ok: true,
        downloaded: false,
        imported: true,
        diffs: { applied: 1, skipped: 0, total: 1 },
      });
      expectLoggedPidsExited(pidLog);
    } finally {
      open.mockRestore();
    }
  }, 5_000);

  it('preserves an existing file at the sanitization temp path when open fails', async () => {
    const providedPath = path.join(tmpDir, 'existing-temp.json');
    fs.writeFileSync(
      providedPath,
      makeSnapshot([{ file: 'src/existing-temp.txt', after: 'restored', status: 'modified' }])
    );
    const fixedNow = 1_700_000_000_000;
    const tempPath = path.join(
      tmpDir,
      `.kilo-sanitized-${path.basename(providedPath)}-${process.pid}-${fixedNow}`
    );
    fs.writeFileSync(tempPath, 'do-not-delete');
    const now = spyOn(Date, 'now').mockReturnValue(fixedNow);

    try {
      const result = await restoreSession(SESSION_ID, workspace, providedPath, {
        restoreFiles: false,
      });

      expect(result.ok).toBe(true);
      expect(fs.readFileSync(tempPath, 'utf8')).toBe('do-not-delete');
    } finally {
      now.mockRestore();
    }
  });

  it('batches multiple patches for one workspace root into a single git apply', async () => {
    const realGit = Bun.which('git');
    expect(realGit).toBeTruthy();
    const runGit = (args: string[]) =>
      Bun.spawnSync(['git', ...args], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    runGit(['init']);
    runGit(['config', 'user.email', 'test@example.com']);
    runGit(['config', 'user.name', 'Test User']);
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src/a.ts'), 'before\n');
    fs.writeFileSync(path.join(workspace, 'src/b.ts'), 'before\n');
    runGit(['add', '.']);
    runGit(['commit', '-m', 'initial']);
    const absolutePatch = (file: string, after: string) => {
      const absoluteFile = path.join(workspace, file);
      return [
        `Index: ${absoluteFile}`,
        '===================================================================',
        `--- ${absoluteFile}`,
        `+++ ${absoluteFile}`,
        '@@ -1 +1 @@',
        '-before',
        `+${after}`,
        '',
      ].join('\n');
    };
    const gitLog = path.join(tmpDir, 'git-calls.log');
    writeLoggingWrapper(binDir, 'git', realGit ?? 'git', gitLog);
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        messages: [],
        sessionDiff: [
          { file: 'src/a.ts', patch: absolutePatch('src/a.ts', 'after-a'), status: 'modified' },
          { file: 'src/b.ts', patch: absolutePatch('src/b.ts', 'after-b'), status: 'modified' },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 2, skipped: 0, total: 2 },
    });
    expect(fs.readFileSync(path.join(workspace, 'src/a.ts'), 'utf8')).toBe('after-a\n');
    expect(fs.readFileSync(path.join(workspace, 'src/b.ts'), 'utf8')).toBe('after-b\n');
    const calls = fs.readFileSync(gitLog, 'utf8').trim().split('\n');
    const applyCalls = calls.filter(line => {
      const args = line.split(' ');
      return args.includes('apply') && !args.includes('--numstat');
    });
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]).toContain(' apply --whitespace=nowarn');
    expect(calls.filter(line => line.split(' ').includes('--numstat'))).toHaveLength(1);
  });

  it('kills the batch git apply before sending EOF when streaming fails mid-patch', async () => {
    const realGit = Bun.which('git');
    expect(realGit).toBeTruthy();
    const startedPath = path.join(tmpDir, 'batch-started');
    const receivedPath = path.join(tmpDir, 'batch-received');
    const eofPath = path.join(tmpDir, 'batch-eof');
    const pidLog = path.join(tmpDir, 'git-pids.log');
    const gitScript = `#!/bin/sh
matched=0
prev=""
for arg in "$@"; do
  if [ "$prev" = "apply" ] && [ "$arg" = "--whitespace=nowarn" ]; then
    matched=1
    break
  fi
  prev="$arg"
done
if [ "$matched" = "1" ]; then
  printf '%s\\n' "$$" >> ${JSON.stringify(pidLog)}
  printf started > ${JSON.stringify(startedPath)}
  cat > ${JSON.stringify(receivedPath)}
  printf eof > ${JSON.stringify(eofPath)}
  exit 0
fi
exec ${JSON.stringify(realGit ?? 'git')} "$@"
`;
    fs.writeFileSync(path.join(binDir, 'git'), gitScript, { mode: 0o755 });
    const bigPatch = [
      'Index: src/big.ts',
      '--- a/src/big.ts',
      '+++ b/src/big.ts',
      '@@ -1 +1 @@',
      `-${'x'.repeat(400_000)}`,
      '+after-big',
      '',
    ].join('\n');
    const smallPatch = [
      'Index: src/small.ts',
      '--- a/src/small.ts',
      '+++ b/src/small.ts',
      '@@ -1 +1 @@',
      '-before-small',
      '+after-small',
      '',
    ].join('\n');
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        messages: [],
        sessionDiff: [
          { file: 'src/big.ts', patch: bigPatch, after: 'after-big\n', status: 'modified' },
          { file: 'src/small.ts', patch: smallPatch, after: 'after-small\n', status: 'modified' },
        ],
      })
    );
    const controller = new AbortController();
    let threw = false;
    Object.defineProperty(controller.signal, 'throwIfAborted', {
      configurable: true,
      value: () => {
        if (!threw && fs.existsSync(startedPath)) {
          threw = true;
          throw new Error('simulated mid-stream write failure');
        }
      },
    });

    const result = await restoreSession(SESSION_ID, workspace, undefined, {
      signal: controller.signal,
    });

    expect(result.ok).toBe(true);
    expect(fs.existsSync(startedPath)).toBe(true);
    expect(fs.existsSync(eofPath)).toBe(false);
    expectLoggedPidsExited(pidLog);
  }, 5_000);

  it('falls back to per-file patch recovery when the atomic batch fails', async () => {
    const realGit = Bun.which('git');
    expect(realGit).toBeTruthy();
    const runGit = (args: string[]) =>
      Bun.spawnSync(['git', ...args], { cwd: workspace, stdout: 'pipe', stderr: 'pipe' });
    runGit(['init']);
    runGit(['config', 'user.email', 'test@example.com']);
    runGit(['config', 'user.name', 'Test User']);
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src/a.ts'), 'before\n');
    runGit(['add', '.']);
    runGit(['commit', '-m', 'initial']);
    const absoluteFile = path.join(workspace, 'src/a.ts');
    const validPatch = [
      `Index: ${absoluteFile}`,
      '===================================================================',
      `--- ${absoluteFile}`,
      `+++ ${absoluteFile}`,
      '@@ -1 +1 @@',
      '-before',
      '+after-batch-fallback',
      '',
    ].join('\n');
    const gitLog = path.join(tmpDir, 'git-calls.log');
    writeLoggingWrapper(binDir, 'git', realGit ?? 'git', gitLog);
    mockFetchOk(
      JSON.stringify({
        info: snapshotInfo(),
        messages: [],
        sessionDiff: [
          { file: 'src/a.ts', patch: validPatch, status: 'modified' },
          {
            file: 'src/broken.ts',
            patch: [
              'Index: src/broken.ts',
              '--- a/src/broken.ts',
              '+++ b/src/broken.ts',
              '@@ -1 +1 @@',
              '-missing',
              '+broken',
              '',
            ].join('\n'),
            after: 'restored-after\n',
            status: 'modified',
          },
        ],
      })
    );

    const result = await restoreSession(SESSION_ID, workspace);

    expect(result).toEqual({
      ok: true,
      downloaded: true,
      imported: true,
      diffs: { applied: 2, skipped: 0, total: 2 },
    });
    expect(fs.readFileSync(path.join(workspace, 'src/a.ts'), 'utf8')).toBe(
      'after-batch-fallback\n'
    );
    expect(fs.readFileSync(path.join(workspace, 'src/broken.ts'), 'utf8')).toBe('restored-after\n');
    const calls = fs.readFileSync(gitLog, 'utf8').trim().split('\n');
    const applyCalls = calls.filter(line => {
      const args = line.split(' ');
      return args.includes('apply') && !args.includes('--numstat');
    });
    expect(applyCalls.length).toBeGreaterThan(1);
    expect(applyCalls[0]).toContain(' apply --whitespace=nowarn');
    expect(applyCalls.slice(1).some(line => line.includes('--3way'))).toBe(true);
    expect(calls.filter(line => line.split(' ').includes('--numstat'))).toHaveLength(1);
  });
});

describe('extractDiffs', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-diffs-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extracts diffs from a valid snapshot', async () => {
    const filePath = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        messages: [
          {
            info: {
              summary: { diffs: [{ file: 'a.ts', after: 'content-a', status: 'modified' }] },
            },
          },
          { info: { summary: { diffs: [{ file: 'b.ts', after: 'content-b', status: 'added' }] } } },
        ],
      })
    );

    const diffs = await extractDiffs(filePath);
    expect(diffs).toEqual([
      { file: 'a.ts', after: 'content-a', status: 'modified' },
      { file: 'b.ts', after: 'content-b', status: 'added' },
    ]);
  });

  it('deduplicates by file path with last-write-wins', async () => {
    const filePath = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        messages: [
          {
            info: { summary: { diffs: [{ file: 'dup.ts', after: 'first', status: 'modified' }] } },
          },
          {
            info: { summary: { diffs: [{ file: 'dup.ts', after: 'second', status: 'modified' }] } },
          },
        ],
      })
    );

    const diffs = await extractDiffs(filePath);
    expect(diffs).toHaveLength(1);
    expect(diffs?.[0]?.after).toBe('second');
  });

  it('returns empty array when no diffs exist', async () => {
    const filePath = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(filePath, JSON.stringify({ messages: [{ info: {} }] }));

    const diffs = await extractDiffs(filePath);
    expect(diffs).toEqual([]);
  });

  it('does not start diff extraction after the workspace deadline expires', async () => {
    const filePath = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(filePath, JSON.stringify({ messages: [] }));
    const controller = new AbortController();
    const deadlineError = new Error('workspace deadline reached');
    controller.abort(deadlineError);
    let caughtError: unknown;

    try {
      await extractDiffs(filePath, controller.signal);
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBe(deadlineError);
  });

  it('returns null on invalid JSON', async () => {
    const filePath = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(filePath, 'not valid json {{{');

    const diffs = await extractDiffs(filePath);
    expect(diffs).toBeNull();
  });

  it('returns null when file does not exist', async () => {
    const diffs = await extractDiffs(path.join(tmpDir, 'nonexistent.json'));
    expect(diffs).toBeNull();
  });

  it('returns null when file is empty', async () => {
    const filePath = path.join(tmpDir, 'empty.json');
    fs.writeFileSync(filePath, '');

    const diffs = await extractDiffs(filePath);
    expect(diffs).toBeNull();
  });

  it('extracts diffs larger than the stdout pipe buffer without deadlocking', async () => {
    const largeContent = 'x'.repeat(512 * 1024);
    const filePath = path.join(tmpDir, 'large.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        sessionDiff: [{ file: 'large.ts', after: largeContent, status: 'modified' }],
      })
    );

    const diffs = await extractDiffs(filePath);
    expect(diffs).toEqual([{ file: 'large.ts', after: largeContent, status: 'modified' }]);
  });

  it('handles malformed snapshot shapes in the fallback path without throwing', async () => {
    const cases = [
      'null',
      '[]',
      JSON.stringify({ messages: {} }),
      JSON.stringify({ messages: [null] }),
      JSON.stringify({ messages: [{ info: { summary: { diffs: {} } } }] }),
      JSON.stringify({ sessionDiff: {} }),
    ];
    // Force the Bun fallback by making `jq` unresolvable.
    const env = { PATH: path.join(tmpDir, 'no-jq') };

    for (const [index, content] of cases.entries()) {
      const filePath = path.join(tmpDir, `malformed-${index}.json`);
      fs.writeFileSync(filePath, content);
      const diffs = await extractDiffs(filePath, undefined, env);
      expect(diffs).toEqual([]);
    }
  });
});
