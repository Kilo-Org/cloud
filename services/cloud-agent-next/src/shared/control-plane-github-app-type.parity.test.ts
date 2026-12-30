import { GITHUB_APP_TYPES, GitHubAppTypeSchema } from '@kilocode/worker-utils/github-authorization';
import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_GITHUB_APP_TYPES,
  controlPlaneGitHubAppTypeSchema,
} from './control-plane-protocol.js';

describe('control-plane GitHub App type mirror', () => {
  it('uses the same accepted app types as worker-utils', () => {
    expect(CONTROL_PLANE_GITHUB_APP_TYPES).toEqual(GITHUB_APP_TYPES);
    for (const appType of [...GITHUB_APP_TYPES, 'unknown']) {
      expect(controlPlaneGitHubAppTypeSchema.safeParse(appType).success).toBe(
        GitHubAppTypeSchema.safeParse(appType).success
      );
    }
  });
});
