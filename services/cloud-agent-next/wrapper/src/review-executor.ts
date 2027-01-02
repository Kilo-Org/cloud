#!/usr/bin/env bun
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  parseReviewOperations,
  reviewTarget,
  type ReviewOperation,
  type ReviewTarget,
} from './review-operations';

const limit = 1024 * 1024;
const environment = {
  PATH: '/usr/bin:/bin',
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
};
function checkedPath(root: string, cwd: string, path: string) {
  const full = resolve(cwd, path);
  if (
    (full !== root && !full.startsWith(root + '/')) ||
    full.slice(root.length).split('/').includes('.git') ||
    realpathSync(full) !== full
  )
    throw new Error('Outside review workspace');
  const stat = lstatSync(full);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('Not a review file');
  return full;
}
function run(
  cwd: string,
  exe: string,
  argv: string[],
  input: string,
  env: NodeJS.ProcessEnv = environment
): Promise<Result> {
  const { promise, resolve, reject } = Promise.withResolvers<Result>();
  const child = spawn('/usr/bin/' + exe, argv, {
    cwd,
    env,
    shell: false,
    timeout: 15000,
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
  child.on('close', code =>
    resolve({
      stdout: Buffer.concat(output).toString(),
      stderr: Buffer.concat(errors).toString(),
      code: code ?? 1,
    })
  );
  child.stdin.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') reject(err);
  });
  child.stdin.end(input);
  return promise;
}
// Give Git the wrapper-owned clone's data, but never load repository config, hooks or helpers.
async function inspectGit(root: string, cwd: string, argv: string[]) {
  const dir = mkdtempSync('/tmp/review-git-');
  try {
    for (const entry of ['HEAD', 'objects', 'refs', 'packed-refs', 'index', 'shallow']) {
      const src = join(root, '.git', entry);
      if (!existsSync(src)) continue;
      if (realpathSync(src) !== src) throw new Error('Invalid review repository');
      if (entry === 'HEAD') copyFileSync(src, join(dir, entry));
      else symlinkSync(src, join(dir, entry));
    }
    return await run(
      cwd,
      'git',
      [
        '--no-pager',
        '--no-optional-locks',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'submodule.recurse=false',
        ...argv,
      ],
      '',
      { ...environment, GIT_DIR: dir, GIT_WORK_TREE: root }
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
    Accept: op.kind === 'read' && op.patch ? 'application/vnd.github.patch' : 'application/json',
  });
  if (forge.authorization) headers.set('Authorization', forge.authorization);
  const paged = op.kind === 'read' && op.paginate;
  const signal = AbortSignal.timeout(20000);
  const chunks: Buffer[] = [];
  let size = 0;
  for (let page = 1; page <= 50; page++) {
    const url = forge.origin + prefix + op.endpoint + (paged ? `?per_page=100&page=${page}` : '');
    const response = await fetch(url, {
      headers,
      signal,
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
      if (op.kind === 'read' && op.filter) return run(cwd, 'jq', ['-rc', op.filter], stdout);
      return { stdout, stderr: '', code: 0 };
    }
    chunks.push(Buffer.from('\n'));
  }
  throw new Error('Too many review pages');
}
export async function executeReview(command: string, context: Context): Promise<Result> {
  const operations = parseReviewOperations(command, context.target);
  const root = realpathSync(context.root);
  const cwd = checkedPath(root, root, context.cwd ?? '.');
  for (const op of operations)
    if (op.kind === 'workspace') for (const path of op.paths) checkedPath(root, cwd, path);
  let result: Result = { stdout: '', stderr: '', code: 0 };
  for (const op of operations) {
    switch (op.kind) {
      case 'workspace':
        result = await run(cwd, op.program, op.argv, result.stdout);
        break;
      case 'git':
        result = await inspectGit(root, cwd, op.argv);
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
  } catch {
    console.error('Review operation refused or failed');
    process.exitCode = 1;
  }
}
