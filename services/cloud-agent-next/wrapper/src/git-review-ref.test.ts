import { describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  checkoutSyntheticReviewRef,
  isSyntheticReviewRef,
  type ReviewCheckoutProbe,
  type ReviewCheckoutSnapshot,
  type ReviewCheckoutTimings,
} from './git-review-ref';
import { git as realGit, type ExecResult, type ProcessOptions } from './utils';

const GITATTRIBUTES_ENTRY = `100644 blob ${'a'.repeat(40)}\t.gitattributes\0`;

const REAL_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_LFS_SKIP_SMUDGE: '1',
};

function result(exitCode = 0, stdout = '', stderr = ''): ExecResult {
  return { exitCode, stdout, stderr };
}

async function requireGit(cwd: string, args: string[]): Promise<ExecResult> {
  const result = await realGit(args, {
    cwd,
    timeoutMs: 10_000,
    env: REAL_GIT_ENV,
    inheritEnv: false,
  });
  if (result.exitCode !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${result.stderr}`);
  return result;
}

function reviewGit(
  options: {
    checkout?: ExecResult;
    checkoutOutputs?: string[];
    attributes?: string;
    probeGate?: Promise<void>;
    onCall?: (args: string[], processOptions?: ProcessOptions) => void;
  } = {}
) {
  return async (args: string[], processOptions?: ProcessOptions): Promise<ExecResult> => {
    options.onCall?.(args, processOptions);
    if (args[0] === 'fetch') return result();
    if (args[0] === '--no-lazy-fetch') {
      if (options.probeGate !== undefined) await options.probeGate;
      if (args[1] === 'ls-tree' && args.includes('-r')) {
        processOptions?.onOutput?.('stdout', 'blob\0blob\0tree\0');
        return result(0, 'blob\0blob\0tree\0');
      }
      if (args[1] === 'ls-tree') return result(0, GITATTRIBUTES_ENTRY);
      if (args[1] === 'cat-file') return result(0, options.attributes ?? '* filter=lfs\n');
    }
    for (const output of options.checkoutOutputs ?? []) {
      processOptions?.onOutput?.('stderr', output);
    }
    return options.checkout ?? result();
  };
}

async function collectDiagnostics(
  runGit: (args: string[], processOptions?: ProcessOptions) => Promise<ExecResult>
): Promise<{ timings: ReviewCheckoutTimings; probe: ReviewCheckoutProbe }> {
  let snapshot: ReviewCheckoutSnapshot | undefined;
  let probe: ReviewCheckoutProbe | undefined;
  const settled = Promise.withResolvers<ReviewCheckoutProbe>();
  await checkoutSyntheticReviewRef({
    runGit,
    workspacePath: '/workspace',
    branchName: 'refs/pull/7/head',
    onReviewCheckout: value => {
      snapshot = value;
    },
    onReviewCheckoutProbe: value => {
      probe = value;
      settled.resolve(value);
    },
  });
  if (snapshot === undefined) throw new Error('missing checkout timings');
  return { timings: snapshot().timings, probe: probe ?? (await settled.promise) };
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

  it('checks out the stored expected head commit when the pull ref is missing', async () => {
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const calls: string[][] = [];
    const probeCalls: string[][] = [];
    const probeSettled = Promise.withResolvers<ReviewCheckoutProbe>();
    let snapshot: ReviewCheckoutSnapshot | undefined;
    await checkoutSyntheticReviewRef({
      runGit: async args => {
        if (args[0] === '--no-lazy-fetch' && args[1] === 'ls-tree') {
          probeCalls.push(args);
          return result();
        }
        calls.push(args);
        if (args[0] === 'fetch') {
          return result(128, '', "fatal: couldn't find remote ref refs/pull/404/head");
        }
        if (args[0] === '--no-lazy-fetch' && args[1] === 'rev-parse') {
          return result(0, `${expectedHeadSha}\n`);
        }
        return result();
      },
      workspacePath: '/workspace',
      branchName: 'refs/pull/404/head',
      expectedHeadSha,
      onReviewCheckout: value => {
        snapshot = value;
      },
      onReviewCheckoutProbe: value => probeSettled.resolve(value),
    });

    expect(calls).toEqual([
      ['fetch', '--progress', 'origin', 'refs/pull/404/head'],
      ['--no-lazy-fetch', 'rev-parse', '--verify', '--quiet', `${expectedHeadSha}^{commit}`],
      ['checkout', '--progress', '-B', 'refs/pull/404/head', expectedHeadSha],
    ]);
    expect(await probeSettled.promise).toEqual({
      treeEntryCount: 0,
      rootLfsRule: 'not_declared',
    });
    expect(probeCalls.length).toBeGreaterThan(0);
    for (const args of probeCalls) {
      expect(args).toContain(expectedHeadSha);
      expect(args).not.toContain('FETCH_HEAD');
    }
    expect(snapshot?.().timings).toMatchObject({
      reviewRefFetchMs: expect.any(Number),
      checkoutMs: expect.any(Number),
      expectedHeadFallback: 'used',
    });
  });

  it('keeps the primary FETCH_HEAD checkout when the pull ref fetch succeeds', async () => {
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const calls: string[][] = [];
    await checkoutSyntheticReviewRef({
      runGit: async args => {
        calls.push(args);
        return result();
      },
      workspacePath: '/workspace',
      branchName: 'refs/pull/404/head',
      expectedHeadSha,
    });

    expect(calls).toEqual([
      ['fetch', '--progress', 'origin', 'refs/pull/404/head'],
      ['checkout', '--progress', '-B', 'refs/pull/404/head', 'FETCH_HEAD'],
    ]);
  });

  it.each([1, 128])(
    'does not deepen complete or broken history (merge-base exit %i)',
    async exitCode => {
      const fetches: string[][] = [];
      const checkout = checkoutSyntheticReviewRef({
        workspacePath: '/workspace',
        branchName: 'refs/pull/42/head',
        singleBranchClone: true,
        reviewBaseBranch: 'release',
        runGit: async args => {
          if (args[0] === 'fetch') fetches.push(args);
          if (args.includes('merge-base')) return result(exitCode);
          if (args.includes('--is-shallow-repository')) return result(0, 'false\n');
          return result();
        },
      });
      const failure = await checkout.catch((error: unknown) => error);
      if (exitCode === 1) expect(failure).toBeUndefined();
      else expect(failure).toMatchObject({ message: 'Repository checkout failed' });
      expect(fetches).toHaveLength(1);
      expect(fetches[0]).toContain('refs/pull/42/head');
    }
  );

  it.each([
    ['an invalid SHA', 'abc123'],
    ['an uppercase SHA', 'A'.repeat(40)],
    ['a short SHA', 'a'.repeat(39)],
  ])(
    'keeps git_branch_missing for %s without local verification',
    async (_label, expectedHeadSha) => {
      const calls: string[][] = [];
      let failure: unknown;
      try {
        await checkoutSyntheticReviewRef({
          runGit: async args => {
            calls.push(args);
            return result(128, '', "fatal: couldn't find remote ref refs/pull/404/head");
          },
          workspacePath: '/workspace',
          branchName: 'refs/pull/404/head',
          expectedHeadSha,
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({
        subtype: 'git_branch_missing',
        retryable: false,
        detail: expect.stringContaining("couldn't find remote ref"),
      });
      expect(calls).toEqual([['fetch', '--progress', 'origin', 'refs/pull/404/head']]);
    }
  );

  it.each([
    ['an absent commit', (): ExecResult => result(128, '', 'fatal: Needed a single revision')],
    ['a resolved commit ID mismatch', (): ExecResult => result(0, `${'b'.repeat(40)}\n`)],
    [
      'a failed verification',
      (): ExecResult => ({
        stdout: '',
        stderr: 'fatal: verification failed',
        exitCode: 124,
        terminationReason: 'hard_timeout',
      }),
    ],
  ])(
    'keeps git_branch_missing when local verification returns %s',
    async (_label, verificationResult) => {
      const expectedHeadSha = 'a'.repeat(40);
      const calls: string[][] = [];
      let failure: unknown;
      let snapshot: ReviewCheckoutSnapshot | undefined;
      try {
        await checkoutSyntheticReviewRef({
          runGit: async args => {
            calls.push(args);
            if (args[0] === 'fetch') {
              return result(128, '', "fatal: couldn't find remote ref refs/pull/404/head");
            }
            return verificationResult();
          },
          workspacePath: '/workspace',
          branchName: 'refs/pull/404/head',
          expectedHeadSha,
          onReviewCheckout: value => {
            snapshot = value;
          },
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({
        subtype: 'git_branch_missing',
        retryable: false,
        detail: expect.stringContaining("couldn't find remote ref"),
      });
      expect(calls).toEqual([
        ['fetch', '--progress', 'origin', 'refs/pull/404/head'],
        ['--no-lazy-fetch', 'rev-parse', '--verify', '--quiet', `${expectedHeadSha}^{commit}`],
      ]);
      expect(snapshot?.().timings).toEqual({
        reviewRefFetchMs: expect.any(Number),
        checkoutMs: 0,
        expectedHeadFallback: 'verification_failed',
      });
    }
  );

  it('classifies a missing remote ref reported only on stdout', async () => {
    const calls: string[][] = [];
    let failure: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: async args => {
          calls.push(args);
          if (args[0] === 'fetch') {
            return result(128, "fatal: couldn't find remote ref refs/pull/404/head", '');
          }
          return result();
        },
        workspacePath: '/workspace',
        branchName: 'refs/pull/404/head',
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      subtype: 'git_branch_missing',
      retryable: false,
      detail: expect.stringContaining("output: fatal: couldn't find remote ref"),
    });
    expect(calls).toEqual([['fetch', '--progress', 'origin', 'refs/pull/404/head']]);
  });

  it('keeps a missing GitLab merge-request ref without using the GitHub head fallback', async () => {
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const calls: string[][] = [];
    let failure: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: async args => {
          calls.push(args);
          if (args[0] === 'fetch') {
            return result(128, '', "fatal: couldn't find remote ref refs/merge-requests/7/head");
          }
          return result(0, `${expectedHeadSha}\n`);
        },
        workspacePath: '/workspace',
        branchName: 'refs/merge-requests/7/head',
        expectedHeadSha,
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      subtype: 'git_branch_missing',
      retryable: false,
      detail: expect.stringContaining("couldn't find remote ref"),
    });
    expect(calls).toEqual([['fetch', '--progress', 'origin', 'refs/merge-requests/7/head']]);
  });

  it('keeps git_branch_missing for a no-such-remote-ref fetch failure without fallback', async () => {
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const calls: string[][] = [];
    let failure: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: async args => {
          calls.push(args);
          if (args[0] === 'fetch') {
            return result(128, '', 'fatal: no such remote ref refs/merge-requests/7/head');
          }
          return result(0, `${expectedHeadSha}\n`);
        },
        workspacePath: '/workspace',
        branchName: 'refs/merge-requests/7/head',
        expectedHeadSha,
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      subtype: 'git_branch_missing',
      retryable: false,
      detail: expect.stringContaining('output: fatal: no such remote ref'),
    });
    expect(calls).toEqual([['fetch', '--progress', 'origin', 'refs/merge-requests/7/head']]);
  });

  it('rejects a mismatched-width tag name in a real SHA-1 repository', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-review-ref-real-'));
    const workspace = path.join(root, 'workspace');
    const remote = path.join(root, 'remote.git');
    try {
      await fs.mkdir(workspace);
      await fs.mkdir(remote);
      await requireGit(workspace, ['init', '--object-format=sha1', '-q']);
      await requireGit(workspace, ['commit', '--allow-empty', '-m', 'initial']);
      const tagName = 'a'.repeat(64);
      await requireGit(workspace, ['tag', tagName, 'HEAD']);
      await requireGit(remote, ['init', '--bare', '--object-format=sha1', '-q']);
      await requireGit(workspace, ['remote', 'add', 'origin', remote]);

      let failure: unknown;
      try {
        await checkoutSyntheticReviewRef({
          runGit: (args, options) =>
            realGit(args, {
              ...options,
              cwd: workspace,
              timeoutMs: 10_000,
              env: REAL_GIT_ENV,
              inheritEnv: false,
            }),
          workspacePath: workspace,
          branchName: 'refs/pull/7/head',
          expectedHeadSha: tagName,
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({
        subtype: 'git_branch_missing',
        retryable: false,
        detail: expect.stringContaining("couldn't find remote ref"),
      });
      const created = await realGit(
        ['show-ref', '--verify', '--quiet', 'refs/heads/refs/pull/7/head'],
        { cwd: workspace, timeoutMs: 10_000, env: REAL_GIT_ENV, inheritEnv: false }
      );
      expect(created.exitCode).not.toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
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

  it('checks out FETCH_HEAD within the base bounds and reports timings and probe', async () => {
    const calls: { args: string[]; options?: ProcessOptions }[] = [];
    const { timings, probe } = await collectDiagnostics(
      reviewGit({ onCall: (args, processOptions) => calls.push({ args, options: processOptions }) })
    );

    const fetch = calls.find(call => call.args[0] === 'fetch');
    const checkout = calls.find(call => call.args[0] === 'checkout');
    expect(fetch?.args).toEqual(['fetch', '--progress', 'origin', 'refs/pull/7/head']);
    expect(checkout?.args).toEqual([
      'checkout',
      '--progress',
      '-B',
      'refs/pull/7/head',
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
    expect(timings).toMatchObject({
      reviewRefFetchMs: expect.any(Number),
      checkoutMs: expect.any(Number),
    });
    expect(probe).toEqual({ treeEntryCount: 3, rootLfsRule: 'declared' });
  });

  it('probes only local metadata with lazy fetching disabled', async () => {
    const calls: string[][] = [];
    await collectDiagnostics(reviewGit({ onCall: args => calls.push(args) }));

    const probes = calls.filter(args => args[0] === '--no-lazy-fetch');
    expect(probes).toEqual([
      ['--no-lazy-fetch', 'ls-tree', '-r', '-z', '--format=%(objecttype)', 'FETCH_HEAD'],
      ['--no-lazy-fetch', 'ls-tree', '-z', 'FETCH_HEAD', '--', '.gitattributes'],
      ['--no-lazy-fetch', 'cat-file', 'blob', 'a'.repeat(40)],
    ]);
    expect(calls.some(args => args.includes('-l'))).toBe(false);
  });

  it('reports timings and the settled probe when the checkout hits its timeout', async () => {
    let snapshot: ReviewCheckoutSnapshot | undefined;
    let probe: ReviewCheckoutProbe | undefined;
    const settled = Promise.withResolvers<ReviewCheckoutProbe>();
    let failure: unknown;
    try {
      await checkoutSyntheticReviewRef({
        runGit: reviewGit({
          checkout: { exitCode: 124, stdout: '', stderr: '', terminationReason: 'hard_timeout' },
        }),
        workspacePath: '/workspace',
        branchName: 'refs/pull/7/head',
        onReviewCheckout: value => {
          snapshot = value;
        },
        onReviewCheckoutProbe: value => {
          probe = value;
          settled.resolve(value);
        },
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ subtype: 'git_checkout_timeout' });
    expect(snapshot?.().timings).toMatchObject({
      reviewRefFetchMs: expect.any(Number),
      checkoutMs: expect.any(Number),
    });
    expect(probe ?? (await settled.promise)).toEqual({
      treeEntryCount: 3,
      rootLfsRule: 'declared',
    });
  });

  it('does not wait for a slow probe before returning the checkout result', async () => {
    let snapshot: ReviewCheckoutSnapshot | undefined;
    let probeSettled = false;
    const probeGate = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<ReviewCheckoutProbe>();
    await checkoutSyntheticReviewRef({
      runGit: reviewGit({ probeGate: probeGate.promise }),
      workspacePath: '/workspace',
      branchName: 'refs/pull/7/head',
      onReviewCheckout: value => {
        snapshot = value;
      },
      onReviewCheckoutProbe: value => {
        probeSettled = true;
        settled.resolve(value);
      },
    });

    expect(probeSettled).toBe(false);
    expect(snapshot?.().timings).toBeDefined();
    probeGate.resolve();
    expect((await settled.promise).rootLfsRule).toBe('declared');
    expect(probeSettled).toBe(true);
  });

  it('keeps a slow probe from changing the checkout timeout classification', async () => {
    let snapshot: ReviewCheckoutSnapshot | undefined;
    let probeSettled = false;
    let failure: unknown;
    const probeGate = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<ReviewCheckoutProbe>();
    try {
      await checkoutSyntheticReviewRef({
        runGit: reviewGit({
          probeGate: probeGate.promise,
          checkout: { exitCode: 124, stdout: '', stderr: '', terminationReason: 'hard_timeout' },
        }),
        workspacePath: '/workspace',
        branchName: 'refs/pull/7/head',
        onReviewCheckout: value => {
          snapshot = value;
        },
        onReviewCheckoutProbe: value => {
          probeSettled = true;
          settled.resolve(value);
        },
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ subtype: 'git_checkout_timeout' });
    expect(probeSettled).toBe(false);
    expect(snapshot?.().timings).toBeDefined();
    probeGate.resolve();
    expect((await settled.promise).rootLfsRule).toBe('declared');
    expect(probeSettled).toBe(true);
  });

  it('records the last phase before the UI report throttle', async () => {
    const { timings } = await collectDiagnostics(
      reviewGit({ checkoutOutputs: ['Receiving objects: 10%', 'Updating files: 5%'] })
    );

    expect(timings.checkoutPhase).toBe('updating_files');
  });

  const lfsCases: Array<[string, 'declared' | 'not_declared' | 'unknown']> = [
    ['*.bin filter=lfs\n', 'declared'],
    ['*.bin filter=lfs -text\n', 'declared'],
    ['# *.bin filter=lfs\n', 'not_declared'],
    ['*.bin filter=lfs-custom\n', 'not_declared'],
    ['*.bin diff=lfs\n', 'not_declared'],
    ['filter=lfs\n', 'not_declared'],
  ];
  it.each(lfsCases)('parses the root LFS rule %j as %s', async (attributes, expected) => {
    const { probe } = await collectDiagnostics(reviewGit({ attributes }));
    expect(probe.rootLfsRule).toBe(expected);
  });

  it('fetches branch heads bloblessly for a single-branch missing pull-ref fallback when expectedHeadSha is not on default branch', async () => {
    const expectedHeadSha = 'a'.repeat(40);
    const gitCalls: string[][] = [];
    let branchHeadsFetched = false;
    let snapshot: ReviewCheckoutSnapshot | undefined;
    await checkoutSyntheticReviewRef({
      runGit: async args => {
        gitCalls.push(args);
        if (args[0] === 'fetch' && args.includes('refs/pull/42/head')) {
          return {
            exitCode: 128,
            stdout: '',
            stderr: "fatal: couldn't find remote ref refs/pull/42/head",
          };
        }
        if (
          args[0] === 'fetch' &&
          args.includes('--filter=blob:none') &&
          args.includes('+refs/heads/*:refs/remotes/origin/*')
        ) {
          branchHeadsFetched = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args.includes('rev-parse') && args.includes(`${expectedHeadSha}^{commit}`)) {
          return branchHeadsFetched
            ? { exitCode: 0, stdout: `${expectedHeadSha}\n`, stderr: '' }
            : { exitCode: 128, stdout: '', stderr: 'fatal: Needed a single revision' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      workspacePath: '/workspace',
      branchName: 'refs/pull/42/head',
      expectedHeadSha,
      singleBranchClone: true,
      onReviewCheckout: value => {
        snapshot = value;
      },
    });
    expect(branchHeadsFetched).toBe(true);
    expect(gitCalls).toContainEqual([
      'fetch',
      '--progress',
      '--no-tags',
      '--filter=blob:none',
      'origin',
      '+refs/heads/*:refs/remotes/origin/*',
    ]);
    expect(gitCalls).toContainEqual([
      'checkout',
      '--progress',
      '-B',
      'refs/pull/42/head',
      expectedHeadSha,
    ]);
    expect(snapshot?.().timings.expectedHeadFallback).toBe('used');
  });
});
