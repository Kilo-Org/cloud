#!/usr/bin/env bun
import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { SYSTEM_GIT_CONFIG_ENV } from '../../src/shared/runtime-environment';
import {
  parseReviewOperations,
  reviewTarget,
  type ReviewOperation,
  type ReviewTarget,
} from './review-operations';

const limit = 1024 * 1024;
const trustedBins = ['/usr/bin', '/bin', '/usr/local/bin'];
const environment = {
  PATH: trustedBins.join(':'),
  LC_ALL: 'C',
  HOME: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0',
};
type Result = { stdout: string; stderr: string; code: number };
type Context = {
  root: string;
  cwd?: string;
  target?: ReviewTarget;
  forge?: { origin: string; authorization?: string };
  refresh?: (action: 'fetch' | 'pull') => Promise<Result>;
  timeoutMs?: number;
  // Only an in-process test can pin a local bare remote. Not part of the launch schema.
  localPromisorForTest?: string;
};
class ReviewProcessError extends Error {}

export function reviewExecutable(program: string) {
  if (!/^[a-z-]+$/.test(program)) throw new ReviewProcessError('Invalid review executable');
  for (const dir of trustedBins) {
    const file = join(dir, program);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Try the next trusted directory, never the caller's PATH.
    }
  }
  throw new ReviewProcessError(`Review executable not found in trusted directories: ${program}`);
}
function checkedPath(root: string, cwd: string, path: string, kind: 'cwd' | 'operand') {
  const full = resolve(cwd, path);
  if (
    (full !== root && !full.startsWith(root + '/')) ||
    full.slice(root.length).split('/').includes('.git')
  )
    throw new Error('Outside review workspace');

  // Let tools report missing operands, but never walk past a dangling symlink.
  let existing = full;
  let stat = lstatSync(existing, { throwIfNoEntry: false });
  while (!stat && kind === 'operand' && existing !== root) {
    existing = dirname(existing);
    stat = lstatSync(existing, { throwIfNoEntry: false });
  }
  if (!stat || stat.isSymbolicLink() || realpathSync(existing) !== existing)
    throw new Error('Outside review workspace');
  if (!stat.isDirectory() && !(kind === 'operand' && existing === full && stat.isFile()))
    throw new Error('Not a review file');
  return full;
}
function run(
  cwd: string,
  exe: string,
  argv: string[],
  input: string,
  timeout = 15000,
  env: NodeJS.ProcessEnv = environment
): Promise<Result> {
  const { promise, resolve, reject } = Promise.withResolvers<Result>();
  const child = spawn(reviewExecutable(exe), argv, {
    cwd,
    env,
    shell: false,
    timeout,
    killSignal: 'SIGKILL',
    stdio: 'pipe',
  });
  let total = 0;
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  function collect(dest: Buffer[], chunk: Buffer) {
    total += chunk.length;
    if (total > limit) {
      child.kill('SIGKILL');
      reject(new Error('Review output limit exceeded'));
    } else dest.push(chunk);
  }
  child.stdout.on('data', (b: Buffer) => collect(output, b));
  child.stderr.on('data', (b: Buffer) => collect(errors, b));
  child.on('error', reject);
  child.on('close', (code, signal) => {
    if (code === null) {
      reject(new ReviewProcessError(`Review process terminated by signal ${signal}`));
      return;
    }
    resolve({
      stdout: Buffer.concat(output).toString(),
      stderr: Buffer.concat(errors).toString(),
      code,
    });
  });
  child.stdin.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') reject(err);
  });
  child.stdin.end(input);
  return promise;
}
// Read config as data from the isolated directory. Never follow includes or load it into Git.
async function promisorEnvironment(root: string, dir: string, context: Context) {
  const config = join(root, '.git', 'config');
  if (!existsSync(config)) return environment;
  if (realpathSync(config) !== config || !lstatSync(config).isFile())
    throw new Error('Invalid review repository');
  const result = await run(
    dir,
    'git',
    [
      'config',
      '--file',
      config,
      '--no-includes',
      '--null',
      '--get-regexp',
      '^remote\\.origin\\.(url|promisor|partialclonefilter)$',
    ],
    '',
    context.timeoutMs
  );
  if (result.code === 1) return environment;
  if (result.code !== 0) throw new Error('Invalid review repository config');
  const origin = new Map<string, string>();
  for (const record of result.stdout.split('\0')) {
    if (!record) continue;
    const separator = record.indexOf('\n');
    const key = record.slice(0, separator);
    if (separator < 0 || origin.has(key)) throw new Error('Invalid review origin');
    origin.set(key, record.slice(separator + 1));
  }
  if (
    origin.get('remote.origin.promisor') !== 'true' ||
    origin.get('remote.origin.partialclonefilter') !== 'blob:none'
  )
    return environment;

  const raw = origin.get('remote.origin.url') ?? '';
  const url = URL.parse(raw);
  const local =
    context.localPromisorForTest !== undefined &&
    raw === pathToFileURL(realpathSync(context.localPromisorForTest)).href;
  if (
    !url ||
    (!local && (url.protocol !== 'https:' || !raw.startsWith('https://'))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[\s"\\]/.test(raw)
  )
    throw new Error('Invalid review promisor URL');
  writeFileSync(
    join(dir, 'config'),
    `[extensions]\npartialClone = origin\n[remote "origin"]\nurl = "${url.href}"\npromisor = true\npartialclonefilter = blob:none\n`
  );
  if (local) return { ...environment, GIT_ALLOW_PROTOCOL: 'file' };
  // Only lazy HTTPS fetches need the runtime's pinned helper, session home and egress settings.
  return {
    ...environment,
    ...SYSTEM_GIT_CONFIG_ENV,
    SESSION_HOME: process.env.SESSION_HOME || process.env.HOME,
    GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    GIT_ALLOW_PROTOCOL: 'https',
  };
}

async function inspectGit(root: string, cwd: string, argv: string[], context: Context) {
  const dir = mkdtempSync('/tmp/review-git-');
  try {
    for (const entry of ['HEAD', 'objects', 'refs', 'packed-refs', 'index', 'shallow']) {
      const src = join(root, '.git', entry);
      if (!existsSync(src)) continue;
      if (realpathSync(src) !== src) throw new Error('Invalid review repository');
      if (entry === 'HEAD') copyFileSync(src, join(dir, entry));
      else symlinkSync(src, join(dir, entry));
    }
    const env = await promisorEnvironment(root, dir, context);
    return await run(
      cwd,
      'git',
      [
        '--no-pager',
        '--no-optional-locks',
        '--literal-pathspecs',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.sshCommand=false',
        '-c',
        'protocol.ext.allow=never',
        '-c',
        'http.followRedirects=false',
        '-c',
        'submodule.recurse=false',
        ...argv,
      ],
      '',
      context.timeoutMs,
      { ...env, GIT_DIR: dir, GIT_WORK_TREE: root }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
async function request(
  context: Context,
  op: Extract<ReviewOperation, { endpoint: string }>,
  cwd: string
): Promise<Result> {
  const forge = context.forge;
  if (!forge) throw new Error('No review forge configured');
  const origin = new URL(forge.origin);
  if (
    origin.origin !== forge.origin ||
    (origin.protocol !== 'https:' &&
      !(origin.protocol === 'http:' && origin.hostname === '127.0.0.1'))
  )
    throw new Error('Invalid review forge');
  const prefix = context.target?.platform === 'gitlab' ? '/api/v4/' : '/';
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept:
      op.kind === 'read' && op.format ? `application/vnd.github.${op.format}` : 'application/json',
  });
  if (forge.authorization) headers.set('Authorization', forge.authorization);
  const paged = op.kind === 'read' && op.paginate;
  const chunks: Buffer[] = [];
  let size = 0;
  for (let page = 1; page <= 50; page++) {
    const url = forge.origin + prefix + op.endpoint + (paged ? `?per_page=100&page=${page}` : '');
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(20_000),
      redirect: 'error',
      method: op.kind === 'read' ? 'GET' : op.kind === 'inline' ? 'POST' : op.method,
      body: op.kind === 'read' ? undefined : JSON.stringify(op.body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Review forge returned ${response.status}`);
    }
    const reader = response.body?.getReader();
    if (reader)
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new Error('Review output limit exceeded');
        }
        chunks.push(Buffer.from(value));
      }
    if (
      !paged ||
      (!response.headers.get('x-next-page') &&
        !response.headers.get('link')?.includes('rel="next"'))
    ) {
      const stdout = Buffer.concat(chunks).toString();
      if (op.kind === 'read' && op.filter)
        return run(cwd, 'jq', ['-rc', op.filter], stdout, context.timeoutMs);
      return { stdout, stderr: '', code: 0 };
    }
    chunks.push(Buffer.from('\n'));
  }
  throw new Error('Too many review pages');
}
export async function executeReview(command: string, context: Context): Promise<Result> {
  const operations = parseReviewOperations(command, context.target);
  const root = realpathSync(context.root);
  const cwd = checkedPath(root, root, context.cwd ?? '.', 'cwd');
  for (const op of operations)
    if (op.kind === 'workspace')
      for (const path of op.paths) checkedPath(root, cwd, path, 'operand');
  let result: Result = { stdout: '', stderr: '', code: 0 };
  for (const op of operations) {
    switch (op.kind) {
      case 'workspace':
        result = await run(cwd, op.program, op.argv, result.stdout, context.timeoutMs);
        break;
      case 'git':
        result = await inspectGit(root, cwd, op.argv, context);
        break;
      case 'refresh':
        if (!context.refresh) throw new Error('Trusted refresh unavailable');
        result = await context.refresh(op.action);
        if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > limit)
          throw new Error('Review output limit exceeded');
        break;
      default:
        return request(context, op, cwd);
    }
    if (result.code !== 0) break;
  }
  return result;
}
// Launch state comes from the trusted dispatcher, never from the model's command.
if (import.meta.main) {
  try {
    const launch = z
      .strictObject({
        root: z.string(),
        target: reviewTarget.optional(),
        forge: z
          .strictObject({ origin: z.string(), authorization: z.string().optional() })
          .optional(),
      })
      .parse(JSON.parse(process.env.KILO_REVIEW_CONTEXT ?? ''));
    const [command] = z.tuple([z.string()]).parse(process.argv.slice(2));
    const result = await executeReview(command, { ...launch, cwd: process.cwd() });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.code;
  } catch (error) {
    console.error(
      error instanceof ReviewProcessError ? error.message : 'Review operation refused or failed'
    );
    process.exitCode = 2;
  }
}
