import { describe, expect, it } from 'vitest';
import * as publicArtifacts from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import {
  validateWorkspaceArtifactPath,
  workspaceArtifactContentType,
  workspaceArtifactObjectKey,
  workspaceArtifactRelativePathSchema,
  WORKSPACE_ARTIFACT_MAX_FILES,
  WORKSPACE_ARTIFACT_MAX_PATH_BYTES,
} from './workspace-artifacts.js';

describe('workspace artifact helpers', () => {
  it('uses the shared artifact path contract', () => {
    expect(validateWorkspaceArtifactPath).toBe(publicArtifacts.validateWorkspaceArtifactPath);
    expect(workspaceArtifactRelativePathSchema).toBe(
      publicArtifacts.workspaceArtifactRelativePathSchema
    );
    expect(WORKSPACE_ARTIFACT_MAX_FILES).toBe(publicArtifacts.WORKSPACE_ARTIFACT_MAX_FILES);
    expect(WORKSPACE_ARTIFACT_MAX_PATH_BYTES).toBe(
      publicArtifacts.WORKSPACE_ARTIFACT_MAX_PATH_BYTES
    );
  });

  it('maps file extensions to content types and falls back to octet-stream', () => {
    expect(workspaceArtifactContentType('reports/summary.PDF')).toBe('application/pdf');
    expect(workspaceArtifactContentType('images/photo.png')).toBe('image/png');
    expect(workspaceArtifactContentType('archive.unknown')).toBe('application/octet-stream');
  });

  it('builds a per-sandbox object key', () => {
    expect(workspaceArtifactObjectKey('sbx_1', 'object-1')).toBe('sbx_1/object-1');
  });
});
