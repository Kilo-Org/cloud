import { describe, expect, it } from 'bun:test';
import {
  classifyGitLabPublicationToolPart,
  classifyPublicationToolPart,
  decidePublicationRecovery,
  observesPublicationToolCall,
  publicationSignalClass,
} from './publication-recovery.js';
import type { ActivityTool } from './control-plane/harness-activity.js';

const TARGET = {
  platform: 'gitlab' as const,
  projectPath: 'acme/widgets',
  mergeRequestIid: 7,
};

function shellTool(command: string | undefined, exit: number | undefined): ActivityTool {
  return {
    callId: 'call_1',
    name: 'bash',
    status: 'completed',
    interactive: false,
    ...(command === undefined ? {} : { command }),
    ...(exit === undefined ? {} : { exit }),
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
});

describe('publication signal telemetry class', () => {
  it('reports a verified result without its comment id', () => {
    expect(publicationSignalClass({ kind: 'verified', commentId: 99 }, true, false)).toEqual({
      signal: 'verified',
    });
    expect(publicationSignalClass({ kind: 'verified-gitlab' }, false, false)).toEqual({
      signal: 'verified',
    });
  });

  it('keeps a terminal publish code and never raw error text', () => {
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
