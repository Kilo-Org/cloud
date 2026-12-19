import { describe, expect, it } from 'vitest';
import * as publicArtifacts from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import {
  validateWorkspaceArtifactPath,
  workspaceArtifactContentType,
  workspaceArtifactObjectKey,
  workspaceArtifactRelativePathSchema,
  workspaceArtifactReserveInputSchema,
  WORKSPACE_ARTIFACT_EXCLUDED_SEGMENTS,
  WORKSPACE_ARTIFACT_MAX_DEPTH,
  WORKSPACE_ARTIFACT_MAX_FILES,
  WORKSPACE_ARTIFACT_MAX_PATH_BYTES,
} from './workspace-artifacts.js';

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

describe('standalone wrapper artifact rules', () => {
  const deepPath = Array.from({ length: WORKSPACE_ARTIFACT_MAX_DEPTH + 1 }, () => 'dir').join('/');
  const longPath = `${'a'.repeat(WORKSPACE_ARTIFACT_MAX_PATH_BYTES)}/x`;
  const atDepthPath = Array.from({ length: WORKSPACE_ARTIFACT_MAX_DEPTH }, () => 'dir').join('/');
  // 1022 one-byte characters plus one two-byte character is exactly the limit.
  const atBytesPath = `${'a'.repeat(WORKSPACE_ARTIFACT_MAX_PATH_BYTES - 2)}é`;
  // 1025 bytes: one over the limit, with all characters inside it.
  const overBytesPath = `${'é'.repeat(WORKSPACE_ARTIFACT_MAX_PATH_BYTES / 2)}a`;
  // 1026 bytes but only 513 characters, so a character-length copy accepts it.
  const overBytesMultibytePath = 'é'.repeat(WORKSPACE_ARTIFACT_MAX_PATH_BYTES / 2 + 1);
  /**
   * The wrapper bundle cannot resolve workspace packages, so its shared module
   * owns a copy of the path rules. This table proves the copy and the public
   * contract answer the same for every refusal class, the exact limits and a
   * valid path.
   */
  const cases: string[] = [
    'reports/2026/summary.pdf',
    'rapport-été.pdf',
    '',
    '../secret',
    'reports/../secret',
    'reports/./summary.pdf',
    '.',
    '/etc/passwd',
    'reports//summary.pdf',
    'reports\\summary.pdf',
    'reports/\u0000summary.pdf',
    '.git/config',
    'reports/.hidden',
    'node_modules/pkg/index.js',
    'src/__pycache__/x.pyc',
    'venv/bin/python',
    'invoice\u202Efdp.exe',
    'report\u200B.pdf',
    'line\u2028break.txt',
    'para\u2029break.txt',
    'reports/cafe\u0301.txt',
    deepPath,
    longPath,
    atDepthPath,
    atBytesPath,
    overBytesPath,
    overBytesMultibytePath,
  ];

  it('accepts exactly the depth and byte limits on both copies', () => {
    expect(new TextEncoder().encode(atBytesPath).byteLength).toBe(
      WORKSPACE_ARTIFACT_MAX_PATH_BYTES
    );
    expect(atBytesPath.length).toBeLessThan(WORKSPACE_ARTIFACT_MAX_PATH_BYTES);
    expect(validateWorkspaceArtifactPath(atDepthPath).ok).toBe(true);
    expect(publicArtifacts.validateWorkspaceArtifactPath(atDepthPath).ok).toBe(true);
    expect(validateWorkspaceArtifactPath(atBytesPath).ok).toBe(true);
    expect(publicArtifacts.validateWorkspaceArtifactPath(atBytesPath).ok).toBe(true);
  });

  it('refuses the exact dot segment and a multibyte path over the byte limit on both copies', () => {
    for (const path of ['reports/./summary.pdf', '.']) {
      expect(validateWorkspaceArtifactPath(path)).toEqual({
        ok: false,
        reason: 'invalid_segment',
      });
      expect(publicArtifacts.validateWorkspaceArtifactPath(path)).toEqual({
        ok: false,
        reason: 'invalid_segment',
      });
    }
    expect(validateWorkspaceArtifactPath(overBytesMultibytePath)).toEqual({
      ok: false,
      reason: 'too_long',
    });
    expect(publicArtifacts.validateWorkspaceArtifactPath(overBytesMultibytePath)).toEqual({
      ok: false,
      reason: 'too_long',
    });
    expect(new TextEncoder().encode(overBytesPath).byteLength).toBe(
      WORKSPACE_ARTIFACT_MAX_PATH_BYTES + 1
    );
    expect(validateWorkspaceArtifactPath(overBytesPath)).toEqual({
      ok: false,
      reason: 'too_long',
    });
    expect(publicArtifacts.validateWorkspaceArtifactPath(overBytesPath)).toEqual({
      ok: false,
      reason: 'too_long',
    });
  });

  it('matches the public validator on every case', () => {
    for (const path of cases) {
      expect(validateWorkspaceArtifactPath(path), path).toEqual(
        publicArtifacts.validateWorkspaceArtifactPath(path)
      );
    }
  });

  it('matches the public schema acceptance on every case', () => {
    for (const path of cases) {
      expect(workspaceArtifactRelativePathSchema.safeParse(path).success, path).toBe(
        publicArtifacts.workspaceArtifactRelativePathSchema.safeParse(path).success
      );
    }
  });

  it('keeps the standalone constants aligned with the public API', () => {
    expect(WORKSPACE_ARTIFACT_MAX_FILES).toBe(publicArtifacts.WORKSPACE_ARTIFACT_MAX_FILES);
    expect(WORKSPACE_ARTIFACT_MAX_PATH_BYTES).toBe(
      publicArtifacts.WORKSPACE_ARTIFACT_MAX_PATH_BYTES
    );
    expect(WORKSPACE_ARTIFACT_MAX_DEPTH).toBe(publicArtifacts.WORKSPACE_ARTIFACT_MAX_DEPTH);
    expect(WORKSPACE_ARTIFACT_EXCLUDED_SEGMENTS).toEqual(
      publicArtifacts.WORKSPACE_ARTIFACT_EXCLUDED_SEGMENTS
    );
  });
});

describe('workspace artifact helpers', () => {
  it('maps file extensions to content types and falls back to octet-stream', () => {
    expect(workspaceArtifactContentType('reports/summary.PDF')).toBe('application/pdf');
    expect(workspaceArtifactContentType('images/photo.png')).toBe('image/png');
    expect(workspaceArtifactContentType('archive.unknown')).toBe('application/octet-stream');
  });

  it('builds a per-sandbox object key', () => {
    expect(workspaceArtifactObjectKey('sbx_1', 'object-1')).toBe('sbx_1/object-1');
  });

  it('accepts an optional validated content hash on reserve input', () => {
    const hash = 'a'.repeat(64);
    expect(
      workspaceArtifactReserveInputSchema.safeParse({
        relativePath: 'report.txt',
        sizeBytes: 4,
      }).success
    ).toBe(true);
    expect(
      workspaceArtifactReserveInputSchema.safeParse({
        relativePath: 'report.txt',
        sizeBytes: 4,
        contentHash: hash,
      }).success
    ).toBe(true);
    for (const contentHash of ['not-a-hash', 'A'.repeat(64), `${hash}0`]) {
      expect(
        workspaceArtifactReserveInputSchema.safeParse({
          relativePath: 'report.txt',
          sizeBytes: 4,
          contentHash,
        }).success
      ).toBe(false);
    }
  });
});
