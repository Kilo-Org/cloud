import { describe, expect, it } from 'bun:test';
import type { ControlPlaneReviewCheckoutDiagnostics } from '../../src/shared/control-plane-protocol.js';
import { checkoutSyntheticReviewRef, isSyntheticReviewRef } from './git-review-ref';
import type { ExecResult, ProcessOptions } from './utils';

const GITATTRIBUTES_ENTRY = `100644 blob ${'a'.repeat(40)}\t.gitattributes\0`;

function result(exitCode = 0, stdout = '', stderr = ''): ExecResult {
  return { exitCode, stdout, stderr };
}

function reviewGit(
  options: {
    checkout?: ExecResult;
    checkoutOutput?: string;
    attributes?: string;
    onCall?: (args: string[], processOptions?: ProcessOptions) => void;
  } = {}
) {
  return async (args: string[], processOptions?: ProcessOptions): Promise<ExecResult> => {
    options.onCall?.(args, processOptions);
    if (args[0] === 'fetch') return result();
    if (args[0] === '--no-lazy-fetch' && args[1] === 'ls-tree' && args.includes('-r')) {
      processOptions?.onOutput?.('stdout', 'blob\0blob\0tree\0');
      return result(0, 'blob\0blob\0tree\0');
    }
    if (args[0] === '--no-lazy-fetch' && args[1] === 'ls-tree')
      return result(0, GITATTRIBUTES_ENTRY);
    if (args[0] === '--no-lazy-fetch' && args[1] === 'cat-file')
      return result(0, options.attributes ?? '* filter=lfs\n');
    if (options.checkoutOutput !== undefined) {
      processOptions?.onOutput?.('stderr', options.checkoutOutput);
    }
    return options.checkout ?? result();
  };
}

describe('git review refs', () => {
  it('recognizes provider-owned pull and merge-request refs only', () => {
    expect(isSyntheticReviewRef('refs/pull/123/head')).toBe(true);
    expect(isSyntheticReviewRef('refs/merge-requests/99/head')).toBe(true);
    expect(isSyntheticReviewRef('feature/review')).toBe(false);
    expect(isSyntheticReviewRef('refs/pull/not-a-number/head')).toBe(false);
  });

  it('fetches and checks out the exact review ref with bounded safe diagnostics', async () => {
    const calls: { args: string[]; options?: { cwd?: string; signal?: AbortSignal } }[] = [];
    const progress: string[] = [];
    const controller = new AbortController();
    const secret = 'review-token';
    const errorOutput = `\u001b[31mfatal: couldn't find remote ref refs/pull/404/head ${secret}\u001b[0m`;

    let first: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: async (args, options) => {
          calls.push({ args, options });
          options?.onOutput?.('stderr', 'Receiving objects: 42%');
          return {
            stdout: '',
            stderr: errorOutput,
            exitCode: 128,
          };
        },
        workspacePath: '/workspace',
        branchName: 'refs/pull/404/head',
        signal: controller.signal,
        onProgress: message => progress.push(message),
        redact: value => value.replaceAll(secret, '[redacted]'),
      });
    } catch (error) {
      first = error;
    }
    expect(first).toMatchObject({
      subtype: 'git_branch_missing',
      retryable: false,
      detail: expect.stringContaining("output: fatal: couldn't find remote ref"),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['fetch', '--progress', 'origin', 'refs/pull/404/head']);
    expect(calls[0]?.options).toMatchObject({
      cwd: '/workspace',
      signal: controller.signal,
    });
    expect(progress).toEqual(['Fetching review branch... Receiving objects: 42%']);
    let missing: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: async () => ({ stdout: '', stderr: errorOutput, exitCode: 128 }),
        workspacePath: '/workspace',
        branchName: 'refs/pull/404/head',
        redact: value => value.replaceAll(secret, '[redacted]'),
      });
    } catch (error) {
      missing = error;
    }
    if (!(missing instanceof Error) || typeof missing !== 'object')
      throw new Error('Missing expected review-ref failure');
    const detail = 'detail' in missing ? String(missing.detail) : '';
    expect(detail).not.toContain(secret);
    expect(detail).toContain('[redacted]');
    expect(detail).not.toContain('\u001b[');
  });

  it('carries the diagnostic route class into a classified fetch failure', async () => {
    let failure: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: async () => ({
          stdout: '',
          stderr:
            "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 429",
          exitCode: 128,
        }),
        workspacePath: '/workspace',
        branchName: 'refs/pull/404/head',
        route: 'managed',
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      subtype: 'git_rate_limited',
      gitFailure:
        'matcher=git_rate_limited http=429 operation=checkout route=managed termination=nonzero_exit',
    });
  });

  it('checks out FETCH_HEAD after a successful fetch within the base bounds', async () => {
    const calls: { args: string[]; options?: ProcessOptions }[] = [];
    const diagnostics: ControlPlaneReviewCheckoutDiagnostics[] = [];
    await checkoutSyntheticReviewRef({
      runGit: reviewGit({
        checkoutOutput: 'Updating files: 50%',
        onCall: (args, processOptions) => calls.push({ args, options: processOptions }),
      }),
      workspacePath: '/workspace',
      branchName: 'refs/merge-requests/99/head',
      onReviewCheckout: value => diagnostics.push(value),
    });

    const fetch = calls.find(call => call.args[0] === 'fetch');
    const checkout = calls.find(call => call.args[0] === 'checkout');
    expect(fetch?.args).toEqual(['fetch', '--progress', 'origin', 'refs/merge-requests/99/head']);
    expect(checkout?.args).toEqual([
      'checkout',
      '--progress',
      '-B',
      'refs/merge-requests/99/head',
      'FETCH_HEAD',
    ]);
    // The fetch prints progress, so a silent fetch is a stall.
    expect(fetch?.options).toMatchObject({
      inactivityTimeoutMs: 120_000,
      hardTimeoutMs: 300_000,
    });
    // The checkout downloads a blobless clone's missing blobs through a
    // promisor fetch that prints no progress under a pipe, so only its
    // wall-clock bound applies.
    expect(checkout?.options).toMatchObject({ hardTimeoutMs: 300_000 });
    expect(checkout?.options).not.toHaveProperty('inactivityTimeoutMs');
    expect(diagnostics).toEqual([
      {
        treeEntryCount: 3,
        rootLfsRule: 'declared',
        reviewRefFetchMs: expect.any(Number),
        checkoutMs: expect.any(Number),
        checkoutPhase: 'updating_files',
      },
    ]);
  });

  it('probes only local metadata with lazy fetching disabled', async () => {
    const calls: string[][] = [];
    await checkoutSyntheticReviewRef({
      runGit: reviewGit({ onCall: args => calls.push(args) }),
      workspacePath: '/workspace',
      branchName: 'refs/pull/7/head',
      onReviewCheckout: () => undefined,
    });

    const probes = calls.filter(args => args[0] === '--no-lazy-fetch');
    expect(probes).toEqual([
      ['--no-lazy-fetch', 'ls-tree', '-r', '-z', '--format=%(objecttype)', 'FETCH_HEAD'],
      ['--no-lazy-fetch', 'ls-tree', '-z', 'FETCH_HEAD', '--', '.gitattributes'],
      ['--no-lazy-fetch', 'cat-file', 'blob', 'a'.repeat(40)],
    ]);
    expect(calls.some(args => args.includes('-l'))).toBe(false);
  });

  it('collects diagnostics when the checkout hits its timeout', async () => {
    const diagnostics: ControlPlaneReviewCheckoutDiagnostics[] = [];
    let failure: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: reviewGit({
          checkout: { exitCode: 124, stdout: '', stderr: '', terminationReason: 'hard_timeout' },
        }),
        workspacePath: '/workspace',
        branchName: 'refs/pull/7/head',
        onReviewCheckout: value => diagnostics.push(value),
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ subtype: 'git_checkout_timeout' });
    expect(diagnostics).toEqual([
      {
        treeEntryCount: 3,
        rootLfsRule: 'declared',
        reviewRefFetchMs: expect.any(Number),
        checkoutMs: expect.any(Number),
      },
    ]);
  });

  it('does not collect diagnostics for a non-timeout checkout failure', async () => {
    const diagnostics: ControlPlaneReviewCheckoutDiagnostics[] = [];
    let failure: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: reviewGit({ checkout: result(128, '', 'fatal: checkout failed') }),
        workspacePath: '/workspace',
        branchName: 'refs/pull/7/head',
        onReviewCheckout: value => diagnostics.push(value),
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ subtype: 'workspace_setup_unknown' });
    expect(diagnostics).toEqual([]);
  });

  it('reports an unknown root LFS rule when the attributes blob is not local', async () => {
    const diagnostics: ControlPlaneReviewCheckoutDiagnostics[] = [];
    await checkoutSyntheticReviewRef({
      runGit: async (args, processOptions) => {
        if (args[0] === 'fetch') return result();
        if (args[0] === '--no-lazy-fetch' && args.includes('-r')) return result();
        if (args[0] === '--no-lazy-fetch' && args[1] === 'ls-tree')
          return result(0, GITATTRIBUTES_ENTRY);
        if (args[0] === '--no-lazy-fetch' && args[1] === 'cat-file')
          return result(128, '', 'bad file');
        processOptions?.onOutput?.('stderr', 'Updating files: 10%');
        return result();
      },
      workspacePath: '/workspace',
      branchName: 'refs/pull/7/head',
      onReviewCheckout: value => diagnostics.push(value),
    });

    expect(diagnostics[0]).toMatchObject({ rootLfsRule: 'unknown' });
  });
});
