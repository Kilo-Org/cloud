/* eslint-disable import/no-nodejs-modules, max-lines, max-params, no-new-func, typescript/no-implied-eval -- vitest-only contract check that executes the Android batch planner under Node, never bundled into the app */
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

// The Android module is not built on this host, so this suite reads and
// executes the pure Kotlin batch logic it ships alongside source contracts.
const STORE_SOURCE = readFileSync(
  new URL(
    'android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
    import.meta.url
  ),
  'utf8'
);
const QUEUE_URL = new URL(
  'android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetRevocationQueue.kt',
  import.meta.url
);

/** The body of the braced block `declaration` opens in `source`, braces balanced. */
function kotlinBlock(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  expect(start, `${declaration} is not declared`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open, index + 1);
      }
    }
  }
  throw new Error(`${declaration} is never closed`);
}

/** Removes every `synchronized(this) { ... }` block, tracking nested braces. */
function withoutSynchronizedBlocks(source: string): string {
  let result = '';
  let cursor = 0;
  const marker = 'synchronized(this)';
  let start = source.indexOf(marker, cursor);
  while (start >= 0) {
    result += source.slice(cursor, start);
    const open = source.indexOf('{', start);
    let depth = 0;
    let end = open;
    while (end < source.length) {
      if (source[end] === '{') {
        depth += 1;
      } else if (source[end] === '}') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
      end += 1;
    }
    cursor = end + 1;
    start = source.indexOf(marker, cursor);
  }
  return result + source.slice(cursor);
}

type KotlinFunction = { name: string; params: string[]; body: string };

/** Extracts a block-bodied Kotlin function so the test can execute its logic. */
function extractKotlinFunction(source: string, name: string): KotlinFunction {
  const declaration = new RegExp(`\\bfun\\s+${name}\\s*\\(`).exec(source);
  if (!declaration) {
    throw new Error(`Missing Kotlin function ${name}`);
  }
  const openParams = declaration.index + declaration[0].length - 1;
  let depth = 0;
  let closeParams = -1;
  for (let index = openParams; index < source.length; index += 1) {
    if (source[index] === '(') {
      depth += 1;
    }
    if (source[index] === ')') {
      depth -= 1;
      if (depth === 0) {
        closeParams = index;
        break;
      }
    }
  }
  if (closeParams === -1) {
    throw new Error(`Unclosed parameters for ${name}`);
  }
  const params = source
    .slice(openParams + 1, closeParams)
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => {
      const colon = part.indexOf(':');
      return (colon === -1 ? part : part.slice(0, colon)).trim();
    });
  const openBody = source.indexOf('{', closeParams + 1);
  const between = source.slice(closeParams + 1, openBody);
  if (openBody === -1 || between.includes('=')) {
    throw new Error(`Unsupported Kotlin function header for ${name}`);
  }
  let braces = 0;
  let closeBody = -1;
  for (let index = openBody; index < source.length; index += 1) {
    if (source[index] === '{') {
      braces += 1;
    }
    if (source[index] === '}') {
      braces -= 1;
      if (braces === 0) {
        closeBody = index;
        break;
      }
    }
  }
  if (closeBody === -1) {
    throw new Error(`Unclosed body for ${name}`);
  }
  return { name, params, body: source.slice(openBody + 1, closeBody) };
}

/** Translates the deliberately small Kotlin subset used by the batch helpers to JS. */
function translateKotlinFunction(fn: KotlinFunction): string {
  let body = fn.body;
  body = body.replaceAll(/\bmutableSetOf<String>\(\)/g, 'new Set()');
  body = body.replaceAll(/\bval\s+/g, 'const ');
  body = body.replaceAll(/\bfor\s*\(\s*(\w+)\s+in\s+([^)]+)\)\s*\{/g, 'for (const $1 of $2) {');
  body = body.replaceAll(/(\b\w+)\.contains\(/g, '$1.has(');
  body = body.replaceAll(/(\b\w+)\.isEmpty\(\)/g, '($1.size === 0)');
  body = body.replaceAll(/(\b\w+)\.isNotEmpty\(\)/g, '($1.size > 0)');
  const unsupported = /\b(?:val|var|fun|when)\b|\.(?:contains|isEmpty|isNotEmpty)\(/.exec(body);
  if (unsupported) {
    throw new Error(`Unsupported Kotlin construct in ${fn.name}: ${unsupported[0]}`);
  }
  return `function ${fn.name}(${fn.params.join(', ')}) {${body}}`;
}

type BatchPlan = {
  remaining: Set<string>;
  write: boolean;
  remove: boolean;
  retry: boolean;
};

type BatchHelpers = {
  skipCommit: (revoked: Set<string>, failed: boolean, interrupted: boolean) => boolean;
  commit: (
    snapshot: Set<string>,
    revoked: Set<string>,
    failed: boolean,
    interrupted: boolean
  ) => BatchPlan;
};

type CommitFactory = (
  remaining: Set<string>,
  write: boolean,
  remove: boolean,
  retry: boolean
) => BatchPlan;

function loadBatchHelpers(source: string): BatchHelpers {
  const skipCommit = translateKotlinFunction(extractKotlinFunction(source, 'skipCommit'));
  const commit = translateKotlinFunction(extractKotlinFunction(source, 'commit'));
  const factory = new Function(
    'Commit',
    `'use strict';\n${skipCommit}\n${commit}\nreturn { skipCommit, commit };`
  ) as (createCommit: CommitFactory) => BatchHelpers;
  return factory((remaining, write, remove, retry) => ({ remaining, write, remove, retry }));
}

type DrainOutcome = { revoked: Set<string>; failed: boolean; interrupted: boolean };
type FakeStore = {
  queue: Set<string> | null;
  reads: number;
  encrypts: number;
  commits: number;
  removed: boolean;
};

/** Runs the store's read -> batch plan -> single commit/retry sequence over a fake queue. */
function runStorePass(
  helpers: BatchHelpers,
  initial: string[],
  outcome: DrainOutcome,
  queuedDuringDrain: string[] = []
) {
  const store: FakeStore = {
    queue: new Set(initial),
    reads: 0,
    encrypts: 0,
    commits: 0,
    removed: false,
  };
  const read = (): Set<string> | null => {
    store.reads += 1;
    return store.queue === null ? null : new Set(store.queue);
  };
  const first = read();
  if (first === null || first.size === 0) {
    return { store, succeeded: true, plan: null };
  }
  for (const id of queuedDuringDrain) {
    store.queue?.add(id);
  }
  if (helpers.skipCommit(outcome.revoked, outcome.failed, outcome.interrupted)) {
    return { store, succeeded: false, plan: null };
  }
  const latest = read();
  let plan: BatchPlan | null = null;
  let succeeded = !outcome.failed && !outcome.interrupted;
  if (latest !== null) {
    plan = helpers.commit(latest, outcome.revoked, outcome.failed, outcome.interrupted);
    if (plan.write) {
      if (plan.remove) {
        store.queue = null;
        store.removed = true;
      } else {
        store.queue = new Set(plan.remaining);
        store.encrypts += 1;
      }
      store.commits += 1;
    }
    succeeded = !plan.retry;
  }
  return { store, succeeded, plan };
}

const revokeBody = kotlinBlock(STORE_SOURCE, 'fun revokeRetired(context: Context): Boolean {');

describe('HomeWidgetRevocationQueue executable batch planning', () => {
  const helpers = loadBatchHelpers(readFileSync(QUEUE_URL, 'utf8'));

  it('removes revoked grants in one commit and keeps failed and concurrently queued grants', () => {
    const result = runStorePass(
      helpers,
      ['grant-ok', 'grant-failed'],
      { revoked: new Set(['grant-ok']), failed: true, interrupted: false },
      ['grant-new']
    );
    expect(result.plan).toMatchObject({ write: true, remove: false, retry: true });
    expect(result.plan?.remaining).toEqual(new Set(['grant-failed', 'grant-new']));
    expect(result.store.reads).toBe(2);
    expect(result.store.commits).toBe(1);
    expect(result.store.encrypts).toBe(1);
    expect(result.store.removed).toBe(false);
    expect(result.store.queue).toEqual(new Set(['grant-failed', 'grant-new']));
    expect(result.succeeded).toBe(false);
  });

  it('all-failed pass skips the second read and write and retries', () => {
    const result = runStorePass(helpers, ['grant-failed'], {
      revoked: new Set(),
      failed: true,
      interrupted: false,
    });
    expect(result.plan).toBeNull();
    expect(result.store.reads).toBe(1);
    expect(result.store.commits).toBe(0);
    expect(result.store.encrypts).toBe(0);
    expect(result.store.removed).toBe(false);
    expect(result.store.queue).toEqual(new Set(['grant-failed']));
    expect(result.succeeded).toBe(false);
  });

  it('fully drained pass removes the queue key in a single commit', () => {
    const result = runStorePass(helpers, ['grant-a', 'grant-b'], {
      revoked: new Set(['grant-a', 'grant-b']),
      failed: false,
      interrupted: false,
    });
    expect(result.plan).toMatchObject({ write: true, remove: true, retry: false });
    expect(result.store.reads).toBe(2);
    expect(result.store.commits).toBe(1);
    expect(result.store.encrypts).toBe(0);
    expect(result.store.removed).toBe(true);
    expect(result.store.queue).toBeNull();
    expect(result.succeeded).toBe(true);
  });

  it('interrupted pass still commits completed revocations and asks for another pass', () => {
    const result = runStorePass(helpers, ['grant-a', 'grant-b'], {
      revoked: new Set(['grant-a']),
      failed: true,
      interrupted: true,
    });
    expect(result.plan).toMatchObject({ write: true, remove: false, retry: true });
    expect(result.plan?.remaining).toEqual(new Set(['grant-b']));
    expect(result.store.commits).toBe(1);
    expect(result.store.encrypts).toBe(1);
    expect(result.store.queue).toEqual(new Set(['grant-b']));
    expect(result.succeeded).toBe(false);
  });
});

describe('HomeWidgetRevocationQueue source contracts', () => {
  it('drains revocations with bounded concurrency and waits for started workers after interruption', () => {
    expect(existsSync(QUEUE_URL)).toBe(true);
    const queueSource = readFileSync(QUEUE_URL, 'utf8');

    expect(queueSource).toContain('const val MAX_CONCURRENCY = 4');
    expect(queueSource).toMatch(
      /Executors\.newFixedThreadPool\(minOf\(MAX_CONCURRENCY, tasks\.size\)\)/
    );
    expect(queueSource).toMatch(/ids\.size == 1\)\s*return drainOne/);
    expect(queueSource).toContain(
      'executor.awaitTermination(Long.MAX_VALUE, TimeUnit.NANOSECONDS)'
    );
    expect(queueSource).toMatch(
      /catch \(_: InterruptedException\) \{\s*interrupted = true\s*executor\.shutdownNow\(\)\s*\}/
    );
    expect(queueSource).toMatch(
      /finally\s*\{\s*executor\.shutdownNow\(\)\s*if \(interrupted\) Thread\.currentThread\(\)\.interrupt\(\)\s*\}/
    );
    expect(queueSource).toContain('runCatching { revoke(task.id) }');
    expect(queueSource).toMatch(/onSuccess = \{ ok ->\s*if \(ok\) \{\s*Outcome\.REVOKED/);
    expect(queueSource).toMatch(/null -> failed = true/);
    expect(queueSource).not.toContain('Collections.synchronizedSet');

    const preInterrupt = queueSource.indexOf('if (Thread.currentThread().isInterrupted) {');
    const executor = queueSource.indexOf('Executors.newFixedThreadPool');
    expect(preInterrupt).toBeGreaterThanOrEqual(0);
    expect(preInterrupt).toBeLessThan(executor);

    expect(revokeBody).toContain('HomeWidgetRevocationQueue.drain(ids)');
    expect(withoutSynchronizedBlocks(revokeBody)).toContain('HomeWidgetRevocationQueue.drain(ids)');
  });

  it('commits revoked grants once through the batch plan inside a single lock', () => {
    expect(revokeBody).not.toContain('for (id in queue.keys())');
    expect(revokeBody).toContain(
      'HomeWidgetRevocationQueue.skipCommit(result.revoked, result.failed, result.interrupted)'
    );
    expect(revokeBody).toContain('HomeWidgetRevocationQueue.commit(');
    expect(revokeBody).toContain('snapshot = latest.keys().asSequence().toSet()');
    expect(revokeBody).toContain('if (commit.remove) edit.remove("protectedRevocations")');
    expect(revokeBody).toContain('edit.putString("protectedRevocations", protect(remaining))');
    expect(revokeBody).toContain('check(edit.commit())');
    expect(revokeBody.match(/readProtected\(context, "protectedRevocations"\)/g)?.length ?? 0).toBe(
      2
    );
    expect(revokeBody.match(/\.commit\(\)/g)?.length ?? 0).toBe(1);
    expect(revokeBody.match(/protect\(/g)?.length ?? 0).toBe(1);

    const skip = revokeBody.indexOf('HomeWidgetRevocationQueue.skipCommit');
    const lock = revokeBody.indexOf('synchronized(this)', skip);
    const read = revokeBody.indexOf('readProtected(context, "protectedRevocations")', lock);
    const plan = revokeBody.indexOf('HomeWidgetRevocationQueue.commit(', lock);
    const edit = revokeBody.indexOf('if (commit.write)', plan);
    const commit = revokeBody.indexOf('check(edit.commit())', edit);
    expect(skip).toBeGreaterThanOrEqual(0);
    expect(lock).toBeGreaterThan(skip);
    expect(read).toBeGreaterThan(lock);
    expect(plan).toBeGreaterThan(read);
    expect(edit).toBeGreaterThan(plan);
    expect(commit).toBeGreaterThan(edit);
    expect(revokeBody).toContain('return !retry');
  });

  it('clears the thread interrupt status around the batched commit and restores it afterwards', () => {
    const drain = revokeBody.indexOf('HomeWidgetRevocationQueue.drain(ids)');
    const clear = revokeBody.indexOf('val wasInterrupted = Thread.interrupted()');
    const commitLock = revokeBody.indexOf('synchronized(this)', clear);
    const commit = revokeBody.indexOf('check(edit.commit())');
    const restore = revokeBody.indexOf('Thread.currentThread().interrupt()', commit);

    expect(clear).toBeGreaterThanOrEqual(0);
    expect(clear).toBeGreaterThan(drain);
    expect(commitLock).toBeGreaterThan(clear);
    expect(commit).toBeGreaterThan(commitLock);
    expect(restore).toBeGreaterThan(commit);

    // Decrypting, re-encrypting and committing all run with the interrupt flag cleared.
    expect(revokeBody).toMatch(
      /val wasInterrupted = Thread\.interrupted\(\)\s*try\s*\{[\s\S]*?synchronized\(this\)\s*\{[\s\S]*?readProtected\(context, "protectedRevocations"\)[\s\S]*?protect\(remaining\)[\s\S]*?check\(edit\.commit\(\)\)[\s\S]*?return !retry\s*\}\s*finally\s*\{\s*if \(wasInterrupted\) Thread\.currentThread\(\)\.interrupt\(\)\s*\}/
    );
  });
});
