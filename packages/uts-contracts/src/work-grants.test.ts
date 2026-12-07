import { describe, expect, it } from 'vitest';
import { WebWorkGrantRevokeSchema } from './work-grants';

const uuid = (suffix: number) => `4b1d2c3e-5f6a-4b7c-8d9e-${String(suffix).padStart(12, '0')}`;

describe('WebWorkGrantRevokeSchema', () => {
  const grant_id = uuid(1);

  it('retires the root, installation and GitHub forge targets', () => {
    for (const target of [
      `security-config:${uuid(2)}`,
      `review-installation:${uuid(3)}`,
      `installation:${uuid(4)}`,
      `github-user-authorization:${uuid(5)}`,
    ])
      expect(WebWorkGrantRevokeSchema.safeParse({ grant_id, target }).success).toBe(true);
  });

  it('refuses the removed GitLab credential target', () => {
    expect(
      WebWorkGrantRevokeSchema.safeParse({
        grant_id,
        target: `gitlab-credential:${uuid(6)}`,
      }).success
    ).toBe(false);
  });
});
