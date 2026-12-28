import { describe, expect, it } from 'bun:test';
import {
  classifyBitbucketPublicationToolPart,
  classifyGitLabPublicationToolPart,
  classifyPublicationToolPart,
  decidePublicationRecovery,
  isCodeReviewPublicationErrorCode,
  observeBitbucketSummaryWrite,
  observesPublicationToolCall,
  publicationSignalClass,
  summaryWriteErrorClass,
  summaryWriteStopSignal,
  type PublicationRecoveryDecision,
} from './publication-recovery.js';
import {
  CODE_REVIEW_PUBLICATION_ERROR_CODES,
  type CodeReviewPublicationErrorCode,
  type ReviewPublicationSummaryWriteErrorClass,
} from '../../src/shared/control-plane-protocol.js';
import type { ActivityTool } from './control-plane/harness-activity.js';

const TARGET = {
  platform: 'gitlab' as const,
  projectPath: 'acme/widgets',
  mergeRequestIid: 7,
};

function shellTool(
  command: string | undefined,
  exit: number | undefined,
  output?: string
): ActivityTool {
  return {
    callId: 'call_1',
    name: 'bash',
    status: 'completed',
    interactive: false,
    ...(command === undefined ? {} : { command }),
    ...(exit === undefined ? {} : { exit }),
    ...(output === undefined ? {} : { output }),
  };
}

describe('GitLab publication classification', () => {
  it('accepts a canonical note create and a note update', () => {
    expect(
      classifyGitLabPublicationToolPart(
        shellTool('glab api --method POST projects/acme/widgets/merge_requests/7/notes', 0),
        TARGET
      )
    ).toEqual({ kind: 'verified-gitlab' });
    expect(
      classifyGitLabPublicationToolPart(
        shellTool('glab api --method PUT projects/acme/widgets/merge_requests/7/notes/99', 0),
        TARGET
      )
    ).toEqual({ kind: 'verified-gitlab' });
  });

  it('accepts the v2 native shell name and an encoded or quoted project path', () => {
    expect(
      classifyGitLabPublicationToolPart(
        {
          ...shellTool(
            'glab api --method POST "projects/acme%2Fwidgets/merge_requests/7/notes"',
            0
          ),
          name: 'shell',
        },
        TARGET
      )
    ).toEqual({ kind: 'verified-gitlab' });
    expect(
      classifyGitLabPublicationToolPart(
        shellTool("glab api --method POST 'projects/acme/widgets/merge_requests/7/notes'", 0),
        TARGET
      )
    ).toEqual({ kind: 'verified-gitlab' });
  });

  it('accepts a backslash-newline continuation and trailing options', () => {
    expect(
      classifyGitLabPublicationToolPart(
        shellTool(
          'glab api --method POST projects/acme/widgets/merge_requests/7\\\n/notes --input /tmp/note.json',
          0
        ),
        TARGET
      )
    ).toEqual({ kind: 'verified-gitlab' });
  });

  it('accepts the create and update command exactly as the GitLab prompt posts it', () => {
    const create = [
      'glab api --method POST "projects/acme%2Fwidgets/merge_requests/7/notes" \\',
      '  -H "Content-Type: application/json" --input - << \'EOF\'',
      '{',
      '  "body": "<!-- kilo-review -->\\n## Code Review Summary\\n\\n**Status:** No Issues Found"',
      '}',
      'EOF',
    ].join('\n');
    expect(classifyGitLabPublicationToolPart(shellTool(create, 0), TARGET)).toEqual({
      kind: 'verified-gitlab',
    });

    const update = [
      'glab api --method PUT "projects/acme%2Fwidgets/merge_requests/7/notes/99" \\',
      '  -H "Content-Type: application/json" --input - << \'EOF\'',
      '{"body":"<!-- kilo-review -->\\n## Code Review Summary\\n\\nupdated"}',
      'EOF',
    ].join('\n');
    expect(classifyGitLabPublicationToolPart(shellTool(update, 0), TARGET)).toEqual({
      kind: 'verified-gitlab',
    });
  });

  it.each([
    ['a discussion', 'glab api --method POST projects/acme/widgets/merge_requests/7/discussions'],
    ['another project', 'glab api --method POST projects/other/repo/merge_requests/7/notes'],
    [
      'another merge request',
      'glab api --method POST projects/acme/widgets/merge_requests/8/notes',
    ],
    ['a read-only call', 'glab api projects/acme/widgets/merge_requests/7/notes'],
    ['a gh call', 'gh api repos/acme/widgets/issues/7/comments --input /tmp/x.json'],
    [
      'a shell chain',
      'glab api --method POST projects/acme/widgets/merge_requests/7/notes && echo done',
    ],
    [
      'an unterminated here-doc',
      "glab api --method POST projects/acme/widgets/merge_requests/7/notes <<'JSON'\n{}",
    ],
    [
      'a trailing command after a closed here-doc',
      "glab api --method POST projects/acme/widgets/merge_requests/7/notes << 'EOF'\n{}\nEOF\nglab api --method POST projects/other/repo/merge_requests/7/notes",
    ],
    [
      'the command text inside a here-doc payload',
      "cat << 'EOF'\nglab api --method POST projects/acme/widgets/merge_requests/7/notes\nEOF",
    ],
    [
      'a quoted payload',
      'echo "glab api --method POST projects/acme/widgets/merge_requests/7/notes"',
    ],
    [
      'a note id with no positive integer',
      'glab api --method PUT projects/acme/widgets/merge_requests/7/notes/abc',
    ],
  ])('ignores %s', (_label, command) => {
    expect(classifyGitLabPublicationToolPart(shellTool(command, 0), TARGET)).toBeNull();
  });

  it.each([
    ['a nonzero exit', 1],
    ['no exit', undefined],
  ])('ignores %s', (_label, exit) => {
    expect(
      classifyGitLabPublicationToolPart(
        shellTool('glab api --method POST projects/acme/widgets/merge_requests/7/notes', exit),
        TARGET
      )
    ).toBeNull();
  });

  it('ignores a completed tool with no command', () => {
    expect(classifyGitLabPublicationToolPart(shellTool(undefined, 0), TARGET)).toBeNull();
  });

  it('never reads a GitLab signal from the GitHub publication tool', () => {
    const githubTool: ActivityTool = {
      callId: 'call_mcp',
      name: 'code_review_publish_review_summary',
      status: 'completed',
      interactive: false,
      output: '{"verified":true,"commentId":99}',
    };
    expect(classifyGitLabPublicationToolPart(githubTool, TARGET)).toBeNull();
    expect(classifyPublicationToolPart(githubTool)).toEqual({ kind: 'verified', commentId: 99 });
  });
});

describe('Bitbucket publication classification', () => {
  const SCRATCH = '/tmp/bb-00000000-0000-4000-8000-000000000001/input.json';
  const TARGET = {
    pullRequestId: 42,
    expectedHeadSha: 'a'.repeat(40),
  };
  const SUMMARY_RESPONSE = JSON.stringify({
    id: 501,
    content: { raw: '## Code Review Summary\n\n**Status:** No Issues Found' },
    user: { kind: 'workspace_access_token' },
  });
  const INLINE_RESPONSE = JSON.stringify({
    id: 502,
    content: { raw: '**WARNING:** Changed line' },
    inline: { path: 'src/widget.ts', to: 42 },
    user: { kind: 'workspace_access_token' },
  });

  it('accepts the cue create and update commands', () => {
    expect(
      classifyBitbucketPublicationToolPart(
        shellTool(`bb comments create 42 --input - < ${SCRATCH}`, 0, SUMMARY_RESPONSE),
        TARGET
      )
    ).toEqual({ kind: 'verified-bitbucket' });
    expect(
      classifyBitbucketPublicationToolPart(
        shellTool(`bb comments update 42 99 --input - < ${SCRATCH}`, 0, SUMMARY_RESPONSE),
        TARGET
      )
    ).toEqual({ kind: 'verified-bitbucket' });
  });

  it('accepts the v2 native shell name and surrounding whitespace', () => {
    expect(
      classifyBitbucketPublicationToolPart(
        {
          ...shellTool(`  bb   comments create 42 --input -  <  ${SCRATCH}  `, 0, SUMMARY_RESPONSE),
          name: 'shell',
        },
        TARGET
      )
    ).toEqual({ kind: 'verified-bitbucket' });
  });

  it('ignores a create whose provider response is an inline finding', () => {
    expect(
      classifyBitbucketPublicationToolPart(
        shellTool(`bb comments create 42 --input - < ${SCRATCH}`, 0, INLINE_RESPONSE),
        TARGET
      )
    ).toBeNull();
  });

  it('accepts a create whose response carries the legacy summary marker', () => {
    const legacy = JSON.stringify({
      id: 506,
      content: { raw: 'Older review summary\n<!-- kilo-review:bitbucket:pr:42 -->' },
      user: { kind: 'workspace_access_token' },
    });
    expect(
      classifyBitbucketPublicationToolPart(
        shellTool(`bb comments create 42 --input - < ${SCRATCH}`, 0, legacy),
        TARGET
      )
    ).toEqual({ kind: 'verified-bitbucket' });
  });

  it.each([
    ['no output', undefined],
    ['unparseable output', 'not json'],
    [
      'a reply',
      JSON.stringify({ id: 503, parent: { id: 1 }, content: { raw: '## Code Review Summary' } }),
    ],
    [
      'a top-level body without the summary heading',
      JSON.stringify({ id: 504, content: { raw: 'A note about the pull request' } }),
    ],
    ['a response with no body', JSON.stringify({ id: 505, content: {} })],
  ])('ignores a create with %s', (_label, output) => {
    expect(
      classifyBitbucketPublicationToolPart(
        shellTool(`bb comments create 42 --input - < ${SCRATCH}`, 0, output),
        TARGET
      )
    ).toBeNull();
  });

  it.each([
    ['another pull request', `bb comments create 43 --input - < ${SCRATCH}`],
    ['an inline finding batch', `bb comments create-batch 42 --input - < ${SCRATCH}`],
    ['a missing redirect', 'bb comments create 42 --input -'],
    ['a here-doc instead of the cue path', 'bb comments create 42 --input - << EOF'],
    ['a scratch path outside the cue', 'bb comments create 42 --input - < /tmp/input.json'],
    ['a chained command', `bb comments create 42 --input - < ${SCRATCH} && echo done`],
    ['a pipe', `bb comments create 42 --input - < ${SCRATCH} | tee /tmp/x`],
    ['a second command line', `bb comments create 42 --input - < ${SCRATCH}\necho done`],
    [
      'the command text inside a here-doc payload',
      `cat << 'EOF'\nbb comments create 42 --input - < ${SCRATCH}\nEOF`,
    ],
    ['a comment id with no positive integer', `bb comments update 42 0 --input - < ${SCRATCH}`],
  ])('ignores %s', (_label, command) => {
    expect(
      classifyBitbucketPublicationToolPart(shellTool(command, 0, SUMMARY_RESPONSE), TARGET)
    ).toBeNull();
  });

  it.each([
    ['a nonzero exit', 1],
    ['no exit', undefined],
  ])('ignores %s', (_label, exit) => {
    expect(
      classifyBitbucketPublicationToolPart(
        shellTool(`bb comments create 42 --input - < ${SCRATCH}`, exit, SUMMARY_RESPONSE),
        TARGET
      )
    ).toBeNull();
  });

  it('ignores a completed tool with no command', () => {
    expect(classifyBitbucketPublicationToolPart(shellTool(undefined, 0), TARGET)).toBeNull();
  });

  it('never reads a Bitbucket signal from the GitHub publication tool', () => {
    const githubTool: ActivityTool = {
      callId: 'call_mcp',
      name: 'code_review_publish_review_summary',
      status: 'completed',
      interactive: false,
      output: '{"verified":true,"commentId":99}',
    };
    expect(classifyBitbucketPublicationToolPart(githubTool, TARGET)).toBeNull();
  });
});

describe('Bitbucket summary write stop signal', () => {
  const SCRATCH = '/tmp/bb-00000000-0000-4000-8000-000000000001/input.json';
  const TARGET = {
    pullRequestId: 42,
    expectedHeadSha: 'a'.repeat(40),
  };
  const SUMMARY_RESPONSE = JSON.stringify({
    id: 501,
    content: { raw: '## Code Review Summary\n\n**Status:** No Issues Found' },
  });
  const CREATE = `bb comments create 42 --input - < ${SCRATCH}`;

  it('records an attempted write that exited non-zero with its error class only', () => {
    const rawOutput = `${SUMMARY_RESPONSE}\nbb: diffstat_file_limit_exceeded\nbb: expected hint text\n`;
    const attempt = observeBitbucketSummaryWrite(shellTool(CREATE, 1, rawOutput), TARGET);
    expect(attempt).toEqual({ kind: 'create', exit: 'non-zero', errorClass: 'diffstat_limit' });
    expect(summaryWriteStopSignal(attempt)).toBe('attempted_exit_nonzero');
    expect(summaryWriteErrorClass(attempt)).toBe('diffstat_limit');
    expect(JSON.stringify(attempt)).not.toContain('Code Review Summary');
    expect(JSON.stringify(attempt)).not.toContain('bb:');
  });

  it.each([
    ['diffstat_file_limit_exceeded', 'diffstat_limit'],
    ['diffstat_page_entry_limit_exceeded', 'diffstat_limit'],
    ['diffstat_page_limit_exceeded', 'diffstat_limit'],
    ['diffstat_total_byte_limit_exceeded', 'diffstat_limit'],
    ['diffstat_pagination_cycle', 'diffstat_limit'],
    ['pagination_limit_exceeded', 'comment_list_limit'],
    ['invalid_input', 'invalid_input'],
    ['input_too_large', 'invalid_input'],
    ['summary_body_required', 'invalid_input'],
    ['invalid_command', 'invalid_input'],
    ['summary_already_exists', 'summary_exists'],
    ['comment_not_owned', 'comment_not_owned'],
    ['pull_request_not_writable', 'head_or_state_refusal'],
    ['review_head_changed', 'head_or_state_refusal'],
    ['repository_identity_mismatch', 'head_or_state_refusal'],
    ['invalid_environment', 'environment_error'],
    ['review_target_required', 'environment_error'],
    ['invalid_review_target', 'environment_error'],
    ['review_target_mismatch', 'environment_error'],
    ['token_expired', 'provider_status'],
    ['access_denied', 'provider_status'],
    ['resource_not_found', 'provider_status'],
    ['rate_limited', 'provider_status'],
    ['redirect_rejected', 'provider_status'],
    ['provider_request_failed', 'provider_status'],
    ['provider_response_too_large', 'provider_status'],
    ['invalid_provider_response', 'provider_status'],
    ['incomplete_diff_response', 'provider_status'],
    ['invalid_pagination', 'provider_status'],
    ['provider_unavailable', 'provider_unavailable'],
  ])('classifies the CLI code %s', (code, expected) => {
    expect(
      observeBitbucketSummaryWrite(shellTool(CREATE, 1, `bb: ${code}\nbb: hint`), TARGET)
    ).toEqual({
      kind: 'create',
      exit: 'non-zero',
      errorClass: expected as ReviewPublicationSummaryWriteErrorClass,
    });
  });

  it('classifies shell and file markers', () => {
    const cases: Array<[string, number, ReviewPublicationSummaryWriteErrorClass]> = [
      [`bash: ${SCRATCH}: No such file or directory`, 1, 'invalid_input'],
      [`/bin/bash: line 1: ${SCRATCH}: No such file or directory`, 1, 'invalid_input'],
      [`zsh: no such file or directory: ${SCRATCH}`, 1, 'invalid_input'],
      [`sh: 1: cannot open ${SCRATCH}: No such file`, 1, 'invalid_input'],
      [`sh: 1: cannot open ${SCRATCH}: Permission denied`, 1, 'environment_error'],
      [`bash: ${SCRATCH}: Permission denied`, 1, 'environment_error'],
      ['bash: bb: command not found', 127, 'environment_error'],
      ['/bin/sh: 1: bb: not found', 127, 'environment_error'],
      ['bash: /usr/local/bin/bb: No such file or directory', 127, 'environment_error'],
      [
        'bash: /usr/local/bin/bb: /usr/bin/env: bad interpreter: No such file or directory',
        127,
        'environment_error',
      ],
      ['', 127, 'environment_error'],
      ['', 126, 'environment_error'],
    ];
    for (const [output, exit, expected] of cases) {
      expect(observeBitbucketSummaryWrite(shellTool(CREATE, exit, output), TARGET)).toEqual({
        kind: 'create',
        exit: 'non-zero',
        errorClass: expected,
      });
    }
    const UPDATE = `bb comments update 42 99 --input - < ${SCRATCH}`;
    expect(
      observeBitbucketSummaryWrite(
        shellTool(UPDATE, 1, `bash: ${SCRATCH}: No such file or directory`),
        TARGET
      )
    ).toEqual({ kind: 'update', exit: 'non-zero', errorClass: 'invalid_input' });
  });

  it('requires a shell diagnostic naming the scratch path for the missing-file class', () => {
    const cases: Array<[string, number]> = [
      ['provider: No such file or directory', 1],
      [`No such file or directory: ${SCRATCH}`, 1],
      ['bash: /tmp/other/input.json: No such file or directory', 1],
      ['provider: command not found', 1],
      ['provider: permission denied', 1],
    ];
    for (const [output, exit] of cases) {
      expect(observeBitbucketSummaryWrite(shellTool(CREATE, exit, output), TARGET)).toEqual({
        kind: 'create',
        exit: 'non-zero',
        errorClass: 'unknown',
      });
    }
  });

  it('falls back to unknown for an unrecognized or inherited CLI code or raw output', () => {
    for (const code of ['new_code', 'constructor', '__proto__', 'toString']) {
      expect(
        observeBitbucketSummaryWrite(shellTool(CREATE, 1, `bb: ${code}\nbb: hint`), TARGET)
      ).toEqual({
        kind: 'create',
        exit: 'non-zero',
        errorClass: 'unknown',
      });
    }
    const raw = `provider says unexpected token secret-value\n${SUMMARY_RESPONSE}`;
    expect(observeBitbucketSummaryWrite(shellTool(CREATE, 1, raw), TARGET)).toEqual({
      kind: 'create',
      exit: 'non-zero',
      errorClass: 'unknown',
    });
    expect(observeBitbucketSummaryWrite(shellTool(CREATE, 1, undefined), TARGET)).toEqual({
      kind: 'create',
      exit: 'non-zero',
      errorClass: 'unknown',
    });
  });

  it('records an uncredited write that exited zero', () => {
    const attempt = observeBitbucketSummaryWrite(shellTool(CREATE, 0, 'not json'), TARGET);
    expect(attempt).toEqual({ kind: 'create', exit: 'zero' });
    expect(summaryWriteStopSignal(attempt)).toBe('attempted_exit_zero');
    expect(summaryWriteErrorClass(attempt)).toBeUndefined();
  });

  it('records a matching write whose completed tool reported no exit status', () => {
    const attempt = observeBitbucketSummaryWrite(shellTool(CREATE, undefined), TARGET);
    expect(attempt).toEqual({ kind: 'create', exit: 'absent' });
    expect(summaryWriteStopSignal(attempt)).toBe('attempted_no_exit');
    expect(summaryWriteErrorClass(attempt)).toBeUndefined();
  });

  it('records no attempt when no write to the trusted pull request was seen', () => {
    expect(
      observeBitbucketSummaryWrite(
        shellTool(`bb comments create 43 --input - < ${SCRATCH}`, 1, SUMMARY_RESPONSE),
        TARGET
      )
    ).toBeNull();
    expect(
      observeBitbucketSummaryWrite(
        shellTool(`bb comments list 42 --input - < ${SCRATCH}`, 0, SUMMARY_RESPONSE),
        TARGET
      )
    ).toBeNull();
    expect(summaryWriteStopSignal(null)).toBe('not_attempted');
  });

  it('credits a completed zero-exit write, so the turn records no stop signal', () => {
    expect(
      classifyBitbucketPublicationToolPart(shellTool(CREATE, 0, SUMMARY_RESPONSE), TARGET)
    ).toEqual({ kind: 'verified-bitbucket' });
  });
});

describe('provider-neutral recovery decision', () => {
  it('seals on a verified GitLab result and on an exhausted budget', () => {
    expect(
      decidePublicationRecovery({
        configured: true,
        turnFailed: false,
        signal: { kind: 'verified-gitlab' },
        budgetUsed: false,
      })
    ).toBe('seal');
    expect(
      decidePublicationRecovery({
        configured: true,
        turnFailed: false,
        signal: null,
        budgetUsed: true,
      })
    ).toBe('seal');
  });

  it('prompts once for an unverified GitLab result while the budget is unused', () => {
    expect(
      decidePublicationRecovery({
        configured: true,
        turnFailed: false,
        signal: null,
        budgetUsed: false,
      })
    ).toBe('prompt');
  });

  it('keeps every canonical publication error code aligned with its recovery policy', () => {
    const expected: Record<CodeReviewPublicationErrorCode, PublicationRecoveryDecision> = {
      locked: 'seal',
      rate_limited: 'seal',
      scan_limit: 'seal',
      forbidden: 'seal',
      misconfigured: 'seal',
      rejected_body: 'prompt',
      unverified: 'prompt',
    };
    for (const code of CODE_REVIEW_PUBLICATION_ERROR_CODES) {
      expect(
        decidePublicationRecovery({
          configured: true,
          turnFailed: false,
          signal: { kind: 'error', code },
          budgetUsed: false,
        })
      ).toBe(expected[code]);
      expect(
        decidePublicationRecovery({
          configured: true,
          turnFailed: false,
          signal: { kind: 'error', code },
          budgetUsed: true,
        })
      ).toBe('seal');
    }
    expect(
      decidePublicationRecovery({
        configured: true,
        turnFailed: false,
        signal: { kind: 'error', code: 'MCP process exited before responding' },
        budgetUsed: false,
      })
    ).toBe('prompt');
  });
});

describe('publication signal telemetry class', () => {
  it('reports a verified result without its comment id', () => {
    expect(publicationSignalClass({ kind: 'verified', commentId: 99 }, true, false)).toEqual({
      signal: 'verified',
    });
    expect(publicationSignalClass({ kind: 'verified-gitlab' }, false, false)).toEqual({
      signal: 'verified',
    });
    expect(publicationSignalClass({ kind: 'verified-bitbucket' }, false, false)).toEqual({
      signal: 'verified',
    });
  });

  it('recognizes every canonical publication error code and no raw error text', () => {
    for (const code of CODE_REVIEW_PUBLICATION_ERROR_CODES) {
      expect(isCodeReviewPublicationErrorCode(code)).toBe(true);
    }
    expect(isCodeReviewPublicationErrorCode('MCP process exited before responding')).toBe(false);
    expect(isCodeReviewPublicationErrorCode('')).toBe(false);
  });

  it('keeps a terminal publish code and never raw error text', () => {
    for (const code of CODE_REVIEW_PUBLICATION_ERROR_CODES) {
      expect(publicationSignalClass({ kind: 'error', code }, true, false)).toEqual({
        signal: 'error',
        code,
      });
    }
    expect(publicationSignalClass({ kind: 'error', code: 'rate_limited' }, true, false)).toEqual({
      signal: 'error',
      code: 'rate_limited',
    });
    expect(
      publicationSignalClass(
        { kind: 'error', code: 'MCP process exited before responding' },
        true,
        false
      )
    ).toEqual({ signal: 'error', code: 'unverified' });
  });

  it('distinguishes a review with no call from an observed or incomplete one', () => {
    expect(publicationSignalClass(null, false, false)).toEqual({ signal: 'absent' });
    expect(publicationSignalClass(null, true, false)).toEqual({
      signal: 'error',
      code: 'unverified',
    });
    expect(publicationSignalClass(null, false, true)).toEqual({
      signal: 'error',
      code: 'unverified',
    });
  });

  it('observes the publish call in a non-terminal status', () => {
    expect(
      observesPublicationToolCall({
        callId: 'call_1',
        name: 'code_review_publish_review_summary',
        status: 'running',
        interactive: false,
      })
    ).toBe(true);
    expect(
      observesPublicationToolCall({
        callId: 'call_2',
        name: 'bash',
        status: 'completed',
        interactive: false,
        command: 'gh pr comment 1 --body x',
        exit: 0,
      })
    ).toBe(false);
  });
});
