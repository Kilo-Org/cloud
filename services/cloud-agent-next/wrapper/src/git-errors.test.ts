import { describe, expect, it } from 'bun:test';
import type { ControlPlaneGitFailureClass } from '../../src/shared/control-plane-protocol.js';
import {
  GIT_FAILURE_PROVENANCE_MAX_LENGTH,
  formatGitFailureProvenance,
  gitOperationError,
  isMissingRemoteRef,
} from './git-errors.js';
import type { ExecResult } from './utils.js';

function gitResult(stderr: string, exitCode = 128): ExecResult {
  return { stdout: '', stderr, exitCode };
}

const REAL_429 =
  "fatal: unable to access 'https://github.com/acme/private-repo.git/': The requested URL returned error: 429";
const TEXTUAL_RATE_LIMIT = 'fatal: unable to access repository: too many requests';
const UNMATCHED = 'fatal: some brand new git failure nobody classified';

const UNMATCHED_CLASS_CASES: Array<[ControlPlaneGitFailureClass, ExecResult]> = [
  [
    'repository_not_found',
    gitResult(
      'remote: Repository not found.\n' +
        "fatal: repository 'https://github.com/acme/private-repo.git/' not found"
    ),
  ],
  [
    'tls_or_handshake',
    gitResult(
      "fatal: unable to access 'https://github.com/acme/private-repo.git/': " +
        'SSL certificate problem: unable to get local issuer certificate'
    ),
  ],
  [
    'transport',
    {
      stdout: 'error: RPC failed; curl 56 Recv failure: Connection was reset',
      stderr: '',
      exitCode: 128,
    },
  ],
  [
    'local_worktree',
    gitResult("fatal: destination path 'acme-repo' already exists and is not an empty directory."),
  ],
  ['other', gitResult('fatal: connection helper reported an unexpected status')],
];

describe('gitOperationError provenance', () => {
  it('distinguishes a real HTTP 429 from a textual rate-limit match', () => {
    const real = gitOperationError(gitResult(REAL_429), 'clone', undefined, 'managed');
    const textual = gitOperationError(gitResult(TEXTUAL_RATE_LIMIT), 'clone', undefined, 'managed');

    // Classification itself is unchanged: both are git_rate_limited.
    expect(real.subtype).toBe('git_rate_limited');
    expect(textual.subtype).toBe('git_rate_limited');

    expect(real.gitFailure).toBe(
      'matcher=git_rate_limited http=429 operation=clone route=managed termination=nonzero_exit'
    );
    expect(textual.gitFailure).toBe(
      'matcher=git_rate_limited http=none operation=clone route=managed termination=nonzero_exit'
    );
  });

  it('does not read a 429 from clone progress object counts', () => {
    const error = gitOperationError(
      gitResult(
        'remote: Enumerating objects: 429, done.\n' +
          'remote: Total 429 (delta 12), reused 100 (delta 30), pack-reused 0\n' +
          'fatal: the remote end hung up unexpectedly'
      ),
      'clone',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('git_network_failed');
    expect(error.gitFailure).toBe(
      'matcher=git_network_failed http=none operation=clone route=managed termination=nonzero_exit'
    );
  });

  it('reports an unmatched failure with no status', () => {
    const error = gitOperationError(gitResult(UNMATCHED), 'clone', undefined, 'direct');

    expect(error.subtype).toBe('workspace_setup_unknown');
    expect(error.gitFailure).toBe(
      'matcher=unmatched http=none operation=clone route=direct termination=nonzero_exit errorClass=other'
    );
    expect(error.gitFailureEvidence).toEqual({
      matcher: 'unmatched',
      operation: 'clone',
      route: 'direct',
      termination: 'nonzero_exit',
      errorClass: 'other',
    });
  });

  it.each(UNMATCHED_CLASS_CASES)(
    'classifies an unmatched git failure as %s',
    (expectedClass, result) => {
      const error = gitOperationError(result, 'clone', undefined, 'managed');

      expect(error.subtype).toBe('workspace_setup_unknown');
      expect(error.gitFailure).toContain(` errorClass=${expectedClass}`);
      expect(error.gitFailureEvidence).toEqual({
        matcher: 'unmatched',
        operation: 'clone',
        route: 'managed',
        termination: 'nonzero_exit',
        errorClass: expectedClass,
      });
      expect(JSON.stringify(error.gitFailureEvidence)).not.toMatch(
        /github\.com|private-repo|acme-repo|connection helper/
      );
    }
  );

  it('keeps an HTTP 400 RPC rejection in the other class', () => {
    const error = gitOperationError(
      gitResult('error: RPC failed; HTTP 400 curl 22 The requested URL returned error: 400'),
      'clone',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('workspace_setup_unknown');
    expect(error.gitFailureEvidence).toMatchObject({
      matcher: 'unmatched',
      errorClass: 'other',
      httpStatus: 400,
    });
  });

  it('keeps a permission failure on a path containing a TLS phrase as local_worktree', () => {
    const error = gitOperationError(
      gitResult('error: unable to create file docs/ssl certificate.md: Permission denied', 1),
      'checkout',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('workspace_setup_unknown');
    expect(error.gitFailureEvidence).toMatchObject({
      matcher: 'unmatched',
      operation: 'checkout',
      errorClass: 'local_worktree',
    });
  });

  it('classifies an OpenSSL server certificate verification failure as tls_or_handshake', () => {
    const error = gitOperationError(
      gitResult(
        "fatal: unable to access 'https://github.com/acme/private-repo.git/': " +
          'server certificate verification failed. CAfile: none CRLfile: none'
      ),
      'clone',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('workspace_setup_unknown');
    expect(error.gitFailureEvidence).toMatchObject({
      matcher: 'unmatched',
      operation: 'clone',
      errorClass: 'tls_or_handshake',
    });
  });

  it('classifies a GnuTLS server verification failure as tls_or_handshake', () => {
    const error = gitOperationError(
      gitResult(
        "fatal: unable to access 'https://github.com/acme/private-repo.git/': " +
          'server verification failed: certificate signer not trusted'
      ),
      'clone',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('workspace_setup_unknown');
    expect(error.gitFailureEvidence).toMatchObject({
      matcher: 'unmatched',
      operation: 'clone',
      errorClass: 'tls_or_handshake',
    });
  });

  it('ignores class words inside a quoted path', () => {
    const error = gitOperationError(
      gitResult(
        "fatal: pathspec 'docs/connection refused.md' did not match any file(s) known to git",
        1
      ),
      'checkout',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('workspace_setup_unknown');
    expect(error.gitFailureEvidence).toMatchObject({ errorClass: 'other' });
  });

  it('reports the remote HTTP status of an unmatched 4xx refusal', () => {
    const error = gitOperationError(
      gitResult(
        "fatal: unable to access 'https://github.com/acme/private-repo.git/': The requested URL returned error: 404"
      ),
      'clone',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('workspace_setup_unknown');
    expect(error.gitFailure).toBe(
      'matcher=unmatched http=404 operation=clone route=managed termination=nonzero_exit errorClass=repository_not_found'
    );
    expect(error.gitFailureEvidence).toEqual({
      matcher: 'unmatched',
      operation: 'clone',
      route: 'managed',
      termination: 'nonzero_exit',
      errorClass: 'repository_not_found',
      httpStatus: 404,
    });
  });

  it.each([500, 502, 503, 504])(
    'classifies a real remote HTTP %i refusal as a remote server error',
    status => {
      const error = gitOperationError(
        gitResult(
          `fatal: unable to access 'https://github.com/acme/private-repo.git/': The requested URL returned error: ${status}`
        ),
        'clone',
        undefined,
        'managed'
      );

      expect(error.subtype).toBe('git_remote_server_error');
      expect(error.gitFailure).toBe(
        `matcher=git_remote_server_error http=${status} operation=clone route=managed termination=nonzero_exit`
      );
      expect(error.gitFailureEvidence).toBeUndefined();
    }
  );

  it('classifies a checkout refusal with a remote 5xx as a remote server error', () => {
    const error = gitOperationError(
      gitResult(
        "fatal: unable to access 'https://github.com/acme/private-repo.git/': The requested URL returned error: 503"
      ),
      'checkout',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('git_remote_server_error');
    expect(error.gitFailure).toBe(
      'matcher=git_remote_server_error http=503 operation=checkout route=managed termination=nonzero_exit'
    );
  });

  it('does not read a 5xx-like number from clone progress as a remote status', () => {
    const error = gitOperationError(
      gitResult(
        'remote: Enumerating objects: 500, done.\n' +
          'remote: Total 503 (delta 12), reused 100 (delta 30), pack-reused 0\n' +
          'fatal: the remote end hung up unexpectedly'
      ),
      'clone',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('git_network_failed');
    expect(error.gitFailureEvidence).toBeUndefined();
  });

  it('keeps the classifier evidence off a matched subtype', () => {
    const error = gitOperationError(gitResult(REAL_429), 'clone', undefined, 'managed');

    expect(error.subtype).toBe('git_rate_limited');
    expect(error.gitFailureEvidence).toBeUndefined();
  });

  describe('truncated pack transfer', () => {
    const TRUNCATED_PACK_TRANSFER =
      'error: RPC failed; curl 18 transfer closed with outstanding read data remaining\n' +
      'fatal: early EOF\n' +
      'fatal: fetch-pack: invalid index-pack output';

    it.each(['clone', 'checkout'] as const)(
      'classifies the paired truncated-transfer output during %s as a network failure',
      operation => {
        const error = gitOperationError(
          gitResult(TRUNCATED_PACK_TRANSFER),
          operation,
          undefined,
          'managed'
        );

        expect(error.subtype).toBe('git_network_failed');
        expect(error.gitFailure).toBe(
          `matcher=git_network_failed http=none operation=${operation} route=managed termination=nonzero_exit`
        );
      }
    );

    it.each([
      ['early EOF alone', 'fatal: early EOF'],
      ['invalid index-pack output alone', 'fatal: fetch-pack: invalid index-pack output'],
      ['bad object', 'fatal: pack has bad object at offset 123'],
      ['corrupt pack', 'fatal: pack is corrupt'],
      [
        'explicit corruption beside the paired output',
        `${TRUNCATED_PACK_TRANSFER}\nfatal: pack has bad object at offset 123`,
      ],
    ])('keeps %s on git_pack_corrupt', (_name, stderr) => {
      const error = gitOperationError(gitResult(stderr), 'checkout', undefined, 'managed');

      expect(error.subtype).toBe('git_pack_corrupt');
      expect(error.gitFailure).toBe(
        'matcher=git_pack_corrupt http=none operation=checkout route=managed termination=nonzero_exit'
      );
    });
  });

  it('reports a git process timeout', () => {
    const error = gitOperationError(
      { stdout: '', stderr: '', exitCode: 124, terminationReason: 'timeout' },
      'clone',
      undefined,
      'direct'
    );

    expect(error.subtype).toBe('git_clone_timeout');
    expect(error.gitFailure).toBe(
      'matcher=timeout http=none operation=clone route=direct termination=timeout'
    );
  });

  it('reports the checkout conflict branch for a checkout operation', () => {
    const error = gitOperationError(
      gitResult('error: Your local changes would be overwritten by checkout', 1),
      'checkout',
      undefined,
      'unknown'
    );

    expect(error.subtype).toBe('git_checkout_conflict');
    expect(error.gitFailure).toBe(
      'matcher=checkout_conflict http=none operation=checkout route=unknown termination=nonzero_exit'
    );
  });

  it('defaults an unspecified route to unknown instead of guessing managed or direct', () => {
    const error = gitOperationError(gitResult(TEXTUAL_RATE_LIMIT), 'clone');

    expect(error.gitFailure).toContain('route=unknown');
  });

  it('classifies the exact smart-HTTP IP allow-list refusal before the generic 403', () => {
    const error = gitOperationError(
      gitResult(
        'remote: The repository owner has an IP allow list enabled, and 203.0.113.7 is not permitted to access this repository.\n' +
          "fatal: unable to access 'https://github.com/acme/private-repo.git/': The requested URL returned error: 403"
      ),
      'clone',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('git_ip_allow_list_blocked');
    expect(error.gitFailure).toBe(
      'matcher=git_ip_allow_list_blocked http=none operation=clone route=managed termination=nonzero_exit'
    );
  });

  it('classifies the IP allow-list refusal when git prints no address', () => {
    const error = gitOperationError(
      gitResult(
        'ERROR: The repository owner has an IP allow list enabled, and is not permitted to access this repository.\n' +
          'fatal: Could not read from remote repository.'
      ),
      'clone',
      undefined,
      'direct'
    );

    expect(error.subtype).toBe('git_ip_allow_list_blocked');
  });

  it('does not classify a generic 403 as the IP allow-list refusal', () => {
    const error = gitOperationError(
      gitResult(
        "fatal: unable to access 'https://github.com/acme/private-repo.git/': The requested URL returned error: 403"
      ),
      'clone',
      undefined,
      'managed'
    );

    expect(error.subtype).toBe('workspace_setup_unknown');
  });

  it('emits an allowlisted, bounded summary with no raw output, URL, path or token', () => {
    const token = 'ghs_supersecrettokenvalue';
    const url = 'https://github.com/acme/private-repo.git';
    const error = gitOperationError(
      gitResult(
        `fatal: unable to access '${url}/': The requested URL returned error: 429 token ${token}`
      ),
      'clone',
      undefined,
      'managed'
    );

    const summary = error.gitFailure ?? '';
    expect(summary).toBe(
      'matcher=git_rate_limited http=429 operation=clone route=managed termination=nonzero_exit'
    );
    expect(summary).not.toContain(url);
    expect(summary).not.toContain('github.com');
    expect(summary).not.toContain('private-repo');
    expect(summary).not.toContain(token);
    expect(summary.length).toBeLessThanOrEqual(GIT_FAILURE_PROVENANCE_MAX_LENGTH);
    // Behavior unchanged: the detailed failure message still carries diagnostics.
    expect(error.detail).toContain('output:');
  });

  it.each([
    [{ exitCode: 124, terminationReason: 'timeout' as const }, 'timeout'],
    [{ exitCode: 124, terminationReason: 'inactivity_timeout' as const }, 'inactivity_timeout'],
    [{ exitCode: 124, terminationReason: 'hard_timeout' as const }, 'hard_timeout'],
    [{ exitCode: 124, terminationReason: 'abort' as const }, 'abort'],
    [{ exitCode: 128 }, 'nonzero_exit'],
  ])('names the process termination class of a git failure: %#', (fields, expected) => {
    const error = gitOperationError(
      {
        stdout: '',
        stderr: 'fatal: unrelated classification output',
        ...fields,
      },
      'checkout',
      undefined,
      'managed'
    );

    expect(error.gitFailure).toContain(` termination=${expected}`);
    expect(error.gitFailure).not.toContain('unrelated classification output');
  });

  it.each([
    ["fatal: couldn't find remote ref feature", 128],
    ['fatal: could not find remote ref feature', 128],
    ['fatal: cannot find remote ref feature', 128],
    ["fatal: can't find remote ref feature", 128],
    ['fatal: can’t find remote ref feature', 128],
    ['fatal: unable to find remote ref feature', 128],
    ['fatal: no such remote ref refs/heads/feature', 128],
    ['fatal: remote ref refs/heads/feature not found', 128],
    ['fatal: remote ref refs/heads/feature does not exist', 128],
    ["error: couldn't find remote ref refs/pull/1/head", 1],
  ])('treats a missing remote ref refusal as missing: %s', (output, exitCode) => {
    expect(isMissingRemoteRef({ stdout: '', stderr: output, exitCode })).toBe(true);
    expect(isMissingRemoteRef({ stdout: output, stderr: '', exitCode })).toBe(true);
  });

  it.each([
    '',
    'fatal: Authentication failed for https://github.com/acme/private-repo.git/',
    'error: RPC failed; curl 56 Recv failure: Connection was reset',
    'fatal: the remote end hung up unexpectedly',
  ])('does not classify an unrelated fetch failure as a missing remote ref: %s', output => {
    expect(isMissingRemoteRef({ stdout: output, stderr: '', exitCode: 128 })).toBe(false);
    expect(isMissingRemoteRef({ stdout: '', stderr: output, exitCode: 128 })).toBe(false);
  });

  it('bounds every allowlisted field combination', () => {
    const summary = formatGitFailureProvenance({
      matcher: 'git_authentication_failed',
      operation: 'checkout',
      route: 'unknown',
      termination: 'inactivity_timeout',
      httpStatus: 429,
    });

    expect(summary).toContain('termination=inactivity_timeout');
    expect(summary.length).toBeLessThanOrEqual(GIT_FAILURE_PROVENANCE_MAX_LENGTH);
  });
});
