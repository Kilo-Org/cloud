import { describe, expect, it } from 'vitest';
import {
  deleteWorkspaceArtifactOutputSchema,
  getWorkspaceArtifactDownloadUrlOutputSchema,
  listWorkspaceArtifactsOutputSchema,
  validateWorkspaceArtifactPath,
  workspaceArtifactDeleteInputSchema,
  workspaceArtifactDownloadInputSchema,
  workspaceArtifactEntrySchema,
  workspaceArtifactRelativePathSchema,
  WORKSPACE_ARTIFACT_MAX_DEPTH,
  WORKSPACE_ARTIFACT_MAX_PATH_BYTES,
} from './cloud-agent-workspace-artifacts';

const entry = {
  relativePath: 'reports/weekly.pdf',
  contentHash: 'a'.repeat(64),
  sizeBytes: 1_024,
  contentType: 'application/pdf',
  updatedAt: 1_760_000_000_000,
};

describe('validateWorkspaceArtifactPath', () => {
  it('accepts nested regular relative paths', () => {
    expect(validateWorkspaceArtifactPath('reports/2026/summary.pdf')).toEqual({
      ok: true,
      relativePath: 'reports/2026/summary.pdf',
    });
  });

  it('rejects excluded segments and dot segments', () => {
    expect(validateWorkspaceArtifactPath('node_modules/pkg/index.js')).toEqual({
      ok: false,
      reason: 'excluded_segment',
    });
    expect(validateWorkspaceArtifactPath('src/__pycache__/x.pyc')).toEqual({
      ok: false,
      reason: 'excluded_segment',
    });
    expect(validateWorkspaceArtifactPath('venv/bin/python')).toEqual({
      ok: false,
      reason: 'excluded_segment',
    });
    expect(validateWorkspaceArtifactPath('reports/.hidden')).toEqual({
      ok: false,
      reason: 'excluded_segment',
    });
    expect(validateWorkspaceArtifactPath('.git/config')).toEqual({
      ok: false,
      reason: 'excluded_segment',
    });
  });

  it('rejects traversal, absolute, malformed, and control-character paths', () => {
    expect(validateWorkspaceArtifactPath('../secret')).toEqual({
      ok: false,
      reason: 'invalid_segment',
    });
    expect(validateWorkspaceArtifactPath('reports/../secret')).toEqual({
      ok: false,
      reason: 'invalid_segment',
    });
    expect(validateWorkspaceArtifactPath('/etc/passwd')).toEqual({
      ok: false,
      reason: 'invalid_segment',
    });
    expect(validateWorkspaceArtifactPath('reports//summary.pdf')).toEqual({
      ok: false,
      reason: 'invalid_segment',
    });
    expect(validateWorkspaceArtifactPath('reports\\summary.pdf')).toEqual({
      ok: false,
      reason: 'invalid_character',
    });
    expect(validateWorkspaceArtifactPath('reports/\u0000summary.pdf')).toEqual({
      ok: false,
      reason: 'invalid_character',
    });
    expect(validateWorkspaceArtifactPath('')).toEqual({ ok: false, reason: 'empty' });
  });

  it('rejects characters that make a name display as something else', () => {
    for (const spoofed of [
      'invoice\u202Efdp.exe',
      'report\u200B.pdf',
      'a\u2066b.txt',
      'line\u2028break.txt',
      'para\u2029break.txt',
    ]) {
      expect(validateWorkspaceArtifactPath(spoofed)).toEqual({
        ok: false,
        reason: 'invalid_character',
      });
    }
    expect(validateWorkspaceArtifactPath('rapport-été.pdf').ok).toBe(true);
  });

  it('rejects non-NFC paths, deep paths, and long paths', () => {
    expect(validateWorkspaceArtifactPath('reports/cafe\u0301.txt')).toEqual({
      ok: false,
      reason: 'not_nfc',
    });
    const deep = Array.from({ length: WORKSPACE_ARTIFACT_MAX_DEPTH + 1 }, () => 'dir').join('/');
    expect(validateWorkspaceArtifactPath(deep)).toEqual({ ok: false, reason: 'too_deep' });
    const long = `${'a'.repeat(WORKSPACE_ARTIFACT_MAX_PATH_BYTES)}/x`;
    expect(validateWorkspaceArtifactPath(long)).toEqual({ ok: false, reason: 'too_long' });
  });
});

describe('workspaceArtifactRelativePathSchema', () => {
  it('accepts a nested relative path', () => {
    expect(workspaceArtifactRelativePathSchema.safeParse('reports/2026/summary.pdf').success).toBe(
      true
    );
  });

  it.each([
    '../escape.txt',
    'reports/../../escape.txt',
    '/etc/passwd',
    'reports//summary.pdf',
    'reports\\summary.pdf',
    '.git/config',
    '',
  ])('rejects %j', path => {
    expect(workspaceArtifactRelativePathSchema.safeParse(path).success).toBe(false);
  });

  it('guards the download and delete inputs with the same contract', () => {
    const download = { cloudAgentSessionId: 'workspace_1', relativePath: '../escape.txt' };
    expect(workspaceArtifactDownloadInputSchema.safeParse(download).success).toBe(false);
    expect(
      workspaceArtifactDeleteInputSchema.safeParse({ ...download, expectedHash: 'a'.repeat(64) })
        .success
    ).toBe(false);
    expect(
      workspaceArtifactDownloadInputSchema.safeParse({
        cloudAgentSessionId: 'workspace_1',
        relativePath: 'reports/weekly.pdf',
      }).success
    ).toBe(true);
  });
});

describe('workspace artifact schemas', () => {
  it('accepts a list response with entries', () => {
    expect(listWorkspaceArtifactsOutputSchema.parse({ revision: 3, entries: [entry] })).toEqual({
      revision: 3,
      entries: [entry],
    });
  });

  it('allows an empty list at revision zero', () => {
    expect(listWorkspaceArtifactsOutputSchema.parse({ revision: 0, entries: [] })).toEqual({
      revision: 0,
      entries: [],
    });
  });

  it('drops the per-file expiry sent by older Workers', () => {
    expect(
      listWorkspaceArtifactsOutputSchema.parse({
        revision: 3,
        entries: [{ ...entry, expiresAt: entry.updatedAt + 1_000 }],
      })
    ).toEqual({ revision: 3, entries: [entry] });
  });

  it('rejects a malformed content hash', () => {
    expect(
      workspaceArtifactEntrySchema.safeParse({ ...entry, contentHash: 'not-a-hash' }).success
    ).toBe(false);
  });

  it('rejects unexpected fields', () => {
    expect(
      listWorkspaceArtifactsOutputSchema.safeParse({
        revision: 1,
        entries: [{ ...entry, objectKey: 'sandbox/object' }],
      }).success
    ).toBe(false);
  });

  it('accepts download URLs and expiry', () => {
    expect(
      getWorkspaceArtifactDownloadUrlOutputSchema.parse({
        url: 'https://example.com/download',
        expiresAt: 1_760_000_300_000,
      })
    ).toEqual({ url: 'https://example.com/download', expiresAt: 1_760_000_300_000 });
  });

  it('rejects download URLs the browser must not navigate to', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://example.com/download',
    ]) {
      expect(
        getWorkspaceArtifactDownloadUrlOutputSchema.safeParse({ url, expiresAt: 1 }).success
      ).toBe(false);
    }
    expect(
      getWorkspaceArtifactDownloadUrlOutputSchema.safeParse({
        url: 'http://127.0.0.1:8899/bucket/key',
        expiresAt: 1,
      }).success
    ).toBe(true);
  });

  it('accepts every delete status', () => {
    for (const status of ['deleted', 'absent', 'hash_mismatch'] as const) {
      expect(deleteWorkspaceArtifactOutputSchema.parse({ status, revision: 4 })).toEqual({
        status,
        revision: 4,
      });
    }
  });
});
