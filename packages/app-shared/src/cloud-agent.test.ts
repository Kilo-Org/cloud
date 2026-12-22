import { describe, expect, it } from 'vitest';
import {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_SESSION_ID_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
  KILO_SESSION_ID_PREFIX,
  RETIRED_CLOUD_AGENT_SESSION_PREFIXES,
  WORKSPACE_SESSION_ID_PREFIX,
  WORKTREE_ID_PREFIX,
} from '@kilocode/session-ingest-contracts';

import {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE,
  CLOUD_AGENT_MIN_BALANCE_DOLLARS,
  CLOUD_AGENT_MIN_BALANCE_MICRODOLLARS,
  cloudAgentFileLabel,
  getPromptMimeForExtension,
  isDeniedAttachmentExtension,
  meetsCloudAgentMinimumBalance,
  normalizeAttachmentExtension,
} from './cloud-agent';

describe('cloudAgentFileLabel', () => {
  it('strips a personal session workspace root', () => {
    expect(
      cloudAgentFileLabel(
        '/workspace/a7e4d40b-c28c-4df1-9a1e-f88e7eb467f1/sessions/ses_abc/README.md'
      )
    ).toBe('README.md');
  });

  it('strips an organization-scoped session workspace root', () => {
    expect(cloudAgentFileLabel('/workspace/org-1/user-1/sessions/ses_abc/src/nested/a.ts')).toBe(
      'src/nested/a.ts'
    );
  });

  it('strips a worktree workspace root', () => {
    expect(
      cloudAgentFileLabel('/workspace/user-1/worktrees/worktree_9b1deb4d/src/cli.test.ts')
    ).toBe('src/cli.test.ts');
  });

  it('strips the other generated session id prefixes', () => {
    expect(cloudAgentFileLabel('/workspace/user-1/sessions/sess_abc/src/a.ts')).toBe('src/a.ts');
    expect(cloudAgentFileLabel('/workspace/user-1/sessions/agent_abc/src/a.ts')).toBe('src/a.ts');
    expect(cloudAgentFileLabel('/workspace/user-1/sessions/workspace_abc/src/a.ts')).toBe(
      'src/a.ts'
    );
  });

  it('strips the isolated container root', () => {
    expect(cloudAgentFileLabel('/workspace/app/src/a.ts')).toBe('src/a.ts');
  });

  it('strips the public session namespace without losing the file suffix', () => {
    expect(cloudAgentFileLabel('/cloud-agent/sessions/ses_abc/src/nested/a.ts')).toBe(
      'src/nested/a.ts'
    );
    expect(cloudAgentFileLabel(String.raw`\cloud-agent\sessions\ses_abc\src\a.ts`)).toBe(
      'src/a.ts'
    );
  });

  it('strips a relative session or worktree prefix', () => {
    expect(cloudAgentFileLabel('sessions/ses_abc/src/a.ts')).toBe('src/a.ts');
    expect(cloudAgentFileLabel('worktrees/worktree_9b1deb4d/src/a.ts')).toBe('src/a.ts');
  });

  it('normalizes Windows separators', () => {
    expect(
      cloudAgentFileLabel(String.raw`/workspace/user-1/sessions/ses_abc\src\nested\a.ts`)
    ).toBe('src/nested/a.ts');
  });

  it('leaves an already repo-relative path untouched', () => {
    expect(cloudAgentFileLabel('src/a.ts')).toBe('src/a.ts');
  });

  it('keeps repos named sessions or worktrees when the id segment is not a Cloud Agent id', () => {
    expect(cloudAgentFileLabel('/workspace/app/sessions/handlers/a.ts')).toBe(
      'sessions/handlers/a.ts'
    );
    expect(cloudAgentFileLabel('/workspace/app/worktrees/helpers/a.ts')).toBe(
      'worktrees/helpers/a.ts'
    );
    expect(cloudAgentFileLabel('sessions/handlers/a.ts')).toBe('sessions/handlers/a.ts');
    expect(cloudAgentFileLabel('worktrees/helpers/a.ts')).toBe('worktrees/helpers/a.ts');
  });

  it('does not treat a directory that starts with app as the container root', () => {
    expect(cloudAgentFileLabel('/workspace/application/src/a.ts')).toBe(
      '/workspace/application/src/a.ts'
    );
  });

  it('keeps the leaf of a multi-repository environment path', () => {
    expect(cloudAgentFileLabel('/workspace/web/src/a.ts')).toBe('/workspace/web/src/a.ts');
    expect(cloudAgentFileLabel('/workspace/web/src/a.ts')).toContain('web/src/a.ts');
    expect(cloudAgentFileLabel('/workspace/api/x')).toContain('api/x');
  });

  it('does not relabel paths outside a session directory', () => {
    expect(cloudAgentFileLabel('/workspace')).toBe('/workspace');
    expect(cloudAgentFileLabel('/workspace/user-1/.cache/x')).toBe('/workspace/user-1/.cache/x');
    expect(cloudAgentFileLabel('/workspace/tmp/x')).toBe('/workspace/tmp/x');
  });

  it('labels workspace roots as the repo root', () => {
    expect(cloudAgentFileLabel('/workspace/user-1/sessions/ses_abc')).toBe('.');
    expect(cloudAgentFileLabel('/workspace/org-1/user-1/worktrees/worktree_9b1deb4d')).toBe('.');
    expect(cloudAgentFileLabel('/workspace/app')).toBe('.');
    expect(cloudAgentFileLabel('sessions/ses_abc')).toBe('.');
    expect(cloudAgentFileLabel('/cloud-agent/sessions/ses_abc')).toBe('.');
    expect(cloudAgentFileLabel('/cloud-agent/sessions/ses_abc/')).toBe('.');
  });

  it('leaves a path outside a cloud workspace untouched', () => {
    expect(cloudAgentFileLabel('/Users/me/project/src/a.ts')).toBe('/Users/me/project/src/a.ts');
  });

  it('derives path stripping from the canonical cloud agent id prefixes', () => {
    expect(KILO_SESSION_ID_PREFIX).toBe('ses_');
    expect(RETIRED_CLOUD_AGENT_SESSION_PREFIXES).toEqual(['sess_', 'agent_']);
    expect(WORKSPACE_SESSION_ID_PREFIX).toBe('workspace_');
    expect(WORKTREE_ID_PREFIX).toBe('worktree_');
    expect(CLOUD_AGENT_WORKSPACE_KIND_PATTERN).toBe('(?:sessions|worktrees)');
    expect(CLOUD_AGENT_PATH_ID_PREFIX_PATTERN).toBe('(?:ses_|sess_|agent_|workspace_|worktree_)');
    expect(CLOUD_AGENT_SESSION_ID_PATTERN).toMatch(/^workspace_\[0-9a-f\]/);

    const uuid = '12345678-1234-4234-8234-123456789abc';
    expect(
      cloudAgentFileLabel(
        `/workspace/user-1/sessions/${WORKSPACE_SESSION_ID_PREFIX}${uuid}/src/a.ts`
      )
    ).toBe('src/a.ts');
    expect(
      cloudAgentFileLabel(`/workspace/user-1/worktrees/${WORKTREE_ID_PREFIX}${uuid}/src/a.ts`)
    ).toBe('src/a.ts');
  });
});

describe('Cloud Agent attachment contract', () => {
  it('publishes the canonical attachment limits, shapes, and deny list', () => {
    expect(CLOUD_AGENT_ATTACHMENT_MAX_COUNT).toBe(5);
    expect(CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES).toBe(20 * 1024 * 1024);
    expect(CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX.test('pdf')).toBe(true);
    expect(CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX.test('PDF')).toBe(false);
    expect(CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION).toBe('bin');
    expect(CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME).toBe('application/octet-stream');
    expect(CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS).toContain('exe');
    expect(isDeniedAttachmentExtension('EXE')).toBe(true);
    expect(isDeniedAttachmentExtension('pdf')).toBe(false);
  });

  it('derives MIME lookups and normalization from the canonical extension table', () => {
    expect(CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME.html).toBe('text/plain');
    expect(CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME.png).toBe('image/png');
    expect(getPromptMimeForExtension('PDF')).toBe('application/pdf');
    expect(getPromptMimeForExtension('bin')).toBe('application/octet-stream');
    expect(normalizeAttachmentExtension('pdf')).toBe('pdf');
    expect(normalizeAttachmentExtension('PDF')).toBe('bin');
    expect(normalizeAttachmentExtension('bad.extension')).toBe('bin');
    for (const denied of CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS) {
      expect(Object.hasOwn(CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME, denied)).toBe(false);
    }
  });
});

describe('Cloud Agent minimum balance contract', () => {
  it('derives the microdollar floor and refusal message from the dollar threshold', () => {
    expect(CLOUD_AGENT_MIN_BALANCE_DOLLARS).toBe(1);
    expect(CLOUD_AGENT_MIN_BALANCE_MICRODOLLARS).toBe(1_000_000);
    expect(CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE).toBe(
      'Insufficient credits: $1 minimum required'
    );
  });

  it('admits the threshold exactly and refuses below it', () => {
    expect(meetsCloudAgentMinimumBalance(CLOUD_AGENT_MIN_BALANCE_DOLLARS)).toBe(true);
    expect(meetsCloudAgentMinimumBalance(CLOUD_AGENT_MIN_BALANCE_DOLLARS - 0.01)).toBe(false);
  });
});
