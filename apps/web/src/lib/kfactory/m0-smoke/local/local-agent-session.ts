import { spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSmoke, assertSmokeEqual } from '../runner';
import type { RecordingProxyRequest } from './local-recorder';
import type { DeviceCredential } from './local-identities';
import type { LocalFlowContext } from './local-context';

export type AgentScope = 'personal' | 'x';

export type AgentSessionResult = {
  name: string;
  scope: AgentScope;
  identityKey: 'a' | 'b';
  sessionId: string | null;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  workspace: string;
  home: string;
  logPath: string;
  output: string;
  requests: RecordingProxyRequest[];
  initialWorkspaceFiles: string[];
  initialHomeFiles: string[];
  postWorkspaceFiles: string[];
  skillMentioned: boolean;
};

const SKILL_RELATIVE_PATH = '.kilo/skills/kfactory-planning/SKILL.md';

const ESCAPE = String.fromCharCode(27);
const ANSI_PATTERN = new RegExp(`${ESCAPE}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, '').replace(/\r/g, '');
}

export function listFilesRecursive(root: string): string[] {
  const files: string[] = [];
  function walk(current: string): void {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(current, entry);
      const stats = statSync(full);
      if (stats.isDirectory()) walk(full);
      else files.push(path.relative(root, full));
    }
  }
  walk(root);
  return files.sort();
}

function resolveKiloBin(): string {
  const configured = process.env.KFACTORY_M0_KILO_BIN?.trim();
  if (configured) return configured;
  const defaultBin = path.join(os.homedir(), '.kilo/bin/kilo');
  return existsSync(defaultBin) ? defaultBin : 'kilo';
}

function resolveKiloAuthDir(): string {
  const configured = process.env.KFACTORY_M0_KILO_AUTH_DIR?.trim();
  return configured ?? path.join(os.homedir(), '.local/share/kilo');
}

function createIsolatedKiloHome(homeDir: string): void {
  const configDir = path.join(homeDir, '.config/kilo');
  const dataDir = path.join(homeDir, '.local/share/kilo');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  chmodSync(homeDir, 0o700);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const model =
    process.env.KFACTORY_M0_AGENT_MODEL?.trim() || 'kilo/~deepseek/deepseek-flash-latest';
  const configPath = path.join(configDir, 'kilo.json');
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        $schema: 'https://kilo.ai/config.json',
        model: 'kilo/kilo-auto/frontier',
        small_model: 'kilo/kilo-auto/small',
        default_agent: 'code',
        permission: { bash: { '*': 'allow' }, '*': { '*': 'allow' } },
        agent: { code: { model } },
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  );
  chmodSync(configPath, 0o600);
  const sourceAuthDir = resolveKiloAuthDir();
  for (const name of ['auth.json', 'account.json']) {
    const source = path.join(sourceAuthDir, name);
    const destination = path.join(dataDir, name);
    if (existsSync(source)) {
      copyFileSync(source, destination);
      chmodSync(destination, 0o600);
    }
  }
  if (!existsSync(path.join(dataDir, 'auth.json'))) {
    throw new Error('Local Kilo CLI auth.json was not found for isolated agent sessions');
  }
}

export function parseAgentScopes(value: string | undefined): AgentScope[] {
  if (value === undefined) return ['personal', 'x'];
  const tokens = value.split(',').map(item => item.trim());
  if (tokens.some(token => token !== 'personal' && token !== 'x')) {
    throw new Error('KFACTORY_M0_AGENT_SCOPES must list personal and/or x separated by commas');
  }
  return [...new Set(tokens)] as AgentScope[];
}

export const MAX_AGENT_OUTPUT_TAIL_CHARS = 64_000;

export function createBoundedOutputSpool(options: {
  logPath: string;
  token: string;
  sessionRoot: string;
  workspace: string;
  maxTailChars?: number;
}) {
  const maxTail = options.maxTailChars ?? MAX_AGENT_OUTPUT_TAIL_CHARS;
  const keepLength = options.token.length;
  writeFileSync(options.logPath, '');
  let carry = '';
  let tail = '';
  let skillSeen = false;

  function emit(text: string): string {
    if (!text) return '';
    const live = sanitizeLiveText(text, options.token, options.sessionRoot, options.workspace);
    const clean = stripAnsi(live);
    if (clean) {
      appendFileSync(options.logPath, clean);
      tail = (tail + clean).slice(-maxTail);
      if (/kfactory-planning/i.test(clean)) skillSeen = true;
    }
    return live;
  }

  function partialTokenSuffixLength(combined: string): number {
    if (keepLength === 0) return 0;
    const max = Math.min(keepLength - 1, combined.length);
    for (let length = max; length > 0; length -= 1) {
      if (combined.endsWith(options.token.slice(0, length))) return length;
    }
    return 0;
  }

  return {
    push(chunk: string): string {
      const combined = carry + chunk;
      const redactedComplete = keepLength
        ? combined.split(options.token).join('[redacted-token]')
        : combined;
      const hold = partialTokenSuffixLength(redactedComplete);
      const emitPart = redactedComplete.slice(0, redactedComplete.length - hold);
      carry = redactedComplete.slice(redactedComplete.length - hold);
      return emit(emitPart);
    },
    finish(): string {
      const remaining = carry;
      carry = '';
      return emit(remaining);
    },
    tail: (): string => tail,
    skillMentioned: (): boolean => skillSeen,
  };
}

export function agentScopeDetails(
  ctx: LocalFlowContext,
  scope: AgentScope
): { scopeHeaderId: string | null; label: string; orgId: string | null } {
  if (scope === 'personal') {
    return { scopeHeaderId: null, label: 'Personal workspace', orgId: null };
  }
  const orgId = ctx.identities.identities.organizations.x.id;
  return { scopeHeaderId: orgId, label: `organization X (${orgId})`, orgId };
}

function scopePromptText(scopeInfo: { scopeHeaderId: string | null; label: string }): string {
  if (scopeInfo.scopeHeaderId) {
    return [
      `Active workspace: ${scopeInfo.label}.`,
      `Send this exact header on EVERY KFactory HTTP request (reads, previews, writes, retries, downloads, pagination and journal): X-KiloCode-OrganizationId: ${scopeInfo.scopeHeaderId}`,
      'Do not access any other workspace and do not omit or duplicate that header.',
    ].join('\n');
  }
  return [
    'Active workspace: Personal.',
    'Do NOT send X-KiloCode-OrganizationId on any request.',
    'Do not access any organization workspace.',
  ].join('\n');
}

export function agentPromptPrefix(ctx: LocalFlowContext, scope: AgentScope): string {
  const scopeInfo = agentScopeDetails(ctx, scope);
  return [
    'You are running as a real local Kilo CLI planning agent against a local-only KFactory application.',
    'Use the installed published kfactory-planning@2 skill strictly and follow its workflow, safety, preview and idempotency rules.',
    'The KFactory API base URL is in KFACTORY_BASE_URL and a device-session bearer token is in KFACTORY_TOKEN. Use Authorization: Bearer $KFACTORY_TOKEN; never print, log, write or repeat the token.',
    'Call the HTTP API with curl or another shell client; never modify repository files, start Cloud workers, trigger delivery, create branches, repositories or pull requests.',
    scopePromptText(scopeInfo),
  ].join('\n');
}

export function assertAgentScopeHeaders(
  result: AgentSessionResult,
  orgId: string | null,
  label: string
): void {
  for (const request of result.requests) {
    if (orgId) {
      assertSmoke(
        request.organizationHeaders.length === 1 && request.organizationHeaders[0] === orgId,
        `${label} ${request.method} ${request.path} sent organization headers ${JSON.stringify(request.organizationHeaders)}`
      );
    } else {
      assertSmoke(
        request.organizationHeaders.length === 0,
        `${label} ${request.method} ${request.path} unexpectedly sent organization headers`
      );
    }
  }
}

export function requestPaths(result: AgentSessionResult): string[] {
  return result.requests.map(request => `${request.method} ${request.path}`);
}

export function hasRequest(
  result: AgentSessionResult,
  predicate: (request: RecordingProxyRequest) => boolean
): boolean {
  return result.requests.some(predicate);
}

export function isPreviewRequest(request: RecordingProxyRequest): boolean {
  return request.method === 'POST' && request.path.endsWith('/preview');
}

export function isWriteRequest(request: RecordingProxyRequest): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return false;
  if (isPreviewRequest(request)) return false;
  return true;
}

export async function runKiloAgentSession(
  ctx: LocalFlowContext,
  options: {
    name: string;
    scope: AgentScope;
    identityKey?: 'a' | 'b';
    prompt: string;
    timeoutMs?: number;
  }
): Promise<AgentSessionResult> {
  const identityKey = options.identityKey ?? 'a';
  const identity = ctx.identities.identities[identityKey];
  const slug = options.name.replace(/[^a-z0-9_-]/gi, '-');
  const sessionRoot = path.join(ctx.env.state.runDir, 'agent-sessions', slug);
  const workspace = path.join(sessionRoot, 'workspace');
  const home = path.join(sessionRoot, 'home');
  rmSync(sessionRoot, { recursive: true, force: true });
  try {
    mkdirSync(sessionRoot, { recursive: true, mode: 0o700 });
    chmodSync(sessionRoot, 0o700);
    mkdirSync(path.join(workspace, '.kilo/skills/kfactory-planning'), {
      recursive: true,
      mode: 0o700,
    });
    chmodSync(workspace, 0o700);
    const skillSource = path.join(
      ctx.env.options.repoRoot,
      'docs/kfactory-skills/kfactory-planning/SKILL.md'
    );
    copyFileSync(skillSource, path.join(workspace, SKILL_RELATIVE_PATH));
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    createIsolatedKiloHome(home);
    const initialWorkspaceFiles = listFilesRecursive(workspace);
    assertSmokeEqual(
      initialWorkspaceFiles.join(','),
      SKILL_RELATIVE_PATH,
      `${options.name}: clean workspace must contain only the published planning skill`
    );
    const initialHomeFiles = listFilesRecursive(home);
    assertSmoke(
      initialHomeFiles.every(file =>
        [
          '.config/kilo/kilo.json',
          '.local/share/kilo/auth.json',
          '.local/share/kilo/account.json',
        ].includes(file)
      ),
      `${options.name}: isolated Kilo home contained unexpected prior-session files`
    );

    const credential: DeviceCredential = await ctx.identities.createDeviceCredential(identity);
    const scopeInfo = agentScopeDetails(ctx, options.scope);
    ctx.proxy.clearRequests();
    const timeoutMs = options.timeoutMs ?? 360_000;
    const startedAt = Date.now();
    const logPath = path.join(ctx.env.state.evidenceDir, 'logs', `agent-${slug}.log`);
    const spool = createBoundedOutputSpool({
      logPath,
      token: credential.token,
      sessionRoot,
      workspace,
    });
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'development',
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local/share'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_STATE_HOME: path.join(home, '.local/state'),
      TERM: process.env.TERM ?? 'xterm-256color',
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      SHELL: existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh',
      TMPDIR: '/tmp',
      KILO_DISABLE_TELEMETRY: '1',
      KFACTORY_BASE_URL: ctx.proxy.url,
      KFACTORY_TOKEN: credential.token,
    };
    if (scopeInfo.orgId) env.KFACTORY_ORGANIZATION_ID = scopeInfo.orgId;
    const fullPrompt = `${agentPromptPrefix(ctx, options.scope)}\n\n${options.prompt}`;
    let timedOut = false;
    ctx.clearScreen?.();
    process.stdout.write(`\n---- agent session ${options.name} [${scopeInfo.label}] ----\n`);
    const kiloTail = await new Promise<{ code: number; timedOut: boolean }>(resolve => {
      const child = spawn(
        resolveKiloBin(),
        ['run', '--pure', '--auto', '--dir', workspace, fullPrompt],
        {
          cwd: workspace,
          env,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      let finished = false;
      let timer: NodeJS.Timeout | null = null;
      let killTimer: NodeJS.Timeout | null = null;
      let hardStopTimer: NodeJS.Timeout | null = null;
      const signalProcessGroup = (signal: NodeJS.Signals): void => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          child.kill(signal);
        }
      };
      const finish = (code: number, spawnError?: string): void => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (hardStopTimer) clearTimeout(hardStopTimer);
        if (spawnError) spool.push(`\nKilo CLI spawn error: ${spawnError}\n`);
        resolve({ code, timedOut });
      };
      timer = setTimeout(() => {
        if (finished) return;
        timedOut = true;
        signalProcessGroup('SIGTERM');
        killTimer = setTimeout(() => {
          if (!finished) signalProcessGroup('SIGKILL');
        }, 5000);
        killTimer.unref();
        hardStopTimer = setTimeout(() => {
          if (!finished) {
            signalProcessGroup('SIGKILL');
            finish(1);
          }
        }, 10_000);
        hardStopTimer.unref();
      }, timeoutMs);
      const consume = (chunk: Buffer, stream: NodeJS.WriteStream): void => {
        const live = spool.push(chunk.toString('utf8'));
        if (live) stream.write(live);
      };
      child.stdout.on('data', chunk => consume(Buffer.from(chunk), process.stdout));
      child.stderr.on('data', chunk => consume(Buffer.from(chunk), process.stderr));
      child.on('error', error => finish(1, error.message));
      child.on('close', code => finish(code ?? 1));
    });
    const trailing = spool.finish();
    if (trailing) process.stdout.write(trailing);
    const exitCode = kiloTail.code;
    timedOut = kiloTail.timedOut;
    const durationMs = Date.now() - startedAt;
    const postWorkspaceFiles = listFilesRecursive(workspace);
    const requests = ctx.proxy.requests().map(item => ({
      ...item,
      organizationHeaders: [...item.organizationHeaders],
    }));
    process.stdout.write(
      `---- agent session ${options.name} exit=${exitCode}${timedOut ? ' timeout' : ''} in ${durationMs}ms requests=${requests.length} ----\n`
    );
    return {
      name: options.name,
      scope: options.scope,
      identityKey,
      sessionId: credential.sessionId,
      exitCode,
      timedOut,
      durationMs,
      workspace,
      home,
      logPath,
      output: spool.tail(),
      requests,
      initialWorkspaceFiles,
      initialHomeFiles,
      postWorkspaceFiles,
      skillMentioned: spool.skillMentioned(),
    };
  } finally {
    rmSync(sessionRoot, { recursive: true, force: true });
  }
}

function sanitizeLiveText(
  text: string,
  token: string,
  sessionRoot: string,
  workspace: string
): string {
  let output = token ? text.split(token).join('[redacted-token]') : text;
  const home = os.homedir();
  const username = os.userInfo().username;
  output = output
    .replaceAll(`/private${workspace}`, '/workspace')
    .replaceAll(workspace, '/workspace')
    .replaceAll(`/private${sessionRoot}`, '/workspace')
    .replaceAll(sessionRoot, '/workspace')
    .replace(/\/private\/tmp\/kfactory-m0-local-[^\s"'`]+/g, '/workspace')
    .replace(/\/tmp\/kfactory-m0-local-[^\s"'`]+/g, '/workspace');
  if (home && home.length > 1) output = output.split(home).join('[home]');
  if (username && username.length > 2) output = output.split(username).join('local-user');
  return output;
}

const KILO_WORKSPACE_METADATA = new Set([
  '.kilo/.gitignore',
  '.kilo/package.json',
  '.kilo/package-lock.json',
]);

export function assertSessionCompleted(result: AgentSessionResult, label: string): void {
  assertSmoke(!result.timedOut, `${label} timed out`);
  assertSmokeEqual(result.exitCode, 0, `${label} exited with code ${result.exitCode}`);
  assertSmoke(result.output.trim().length > 20, `${label} produced no meaningful output`);
  const unexpectedFiles = result.postWorkspaceFiles.filter(
    file =>
      file !== SKILL_RELATIVE_PATH &&
      !KILO_WORKSPACE_METADATA.has(file) &&
      !file.startsWith('.kilo/node_modules/')
  );
  assertSmokeEqual(
    unexpectedFiles.join(','),
    '',
    `${label} wrote unexpected files inside the isolated workspace`
  );
  assertSmoke(
    result.postWorkspaceFiles.includes(SKILL_RELATIVE_PATH),
    `${label} lost the published skill file`
  );
}

export function assertFreshHome(result: AgentSessionResult, label: string): void {
  assertSmoke(
    result.initialHomeFiles.every(file =>
      [
        '.config/kilo/kilo.json',
        '.local/share/kilo/auth.json',
        '.local/share/kilo/account.json',
      ].includes(file)
    ),
    `${label} reused prior agent session storage`
  );
  assertSmoke(result.sessionId !== null, `${label} did not carry a device session id`);
}
