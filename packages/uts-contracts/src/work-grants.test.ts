import { describe, expect, it } from 'vitest';
import { WebWorkGrantRevokeSchema, WorkGrantDeriveSchema } from './work-grants';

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

describe('resource targets', () => {
  it('refuses an uppercase case variant of a target UTS matches by exact text', () => {
    const upper = 'review-attempt:4B1D2C3E-5F6A-4B7C-8D9E-0000000000AB';
    const derive = { grant_id: uuid(1), scope: 'cloud-agent-next:review-session.start' };
    expect(
      WorkGrantDeriveSchema.safeParse({ ...derive, target: upper.toLowerCase() }).success
    ).toBe(true);
    expect(WorkGrantDeriveSchema.safeParse({ ...derive, target: upper }).success).toBe(false);
    for (const target of [
      `security-config:${uuid(2)}`,
      `review-installation:${uuid(3)}`,
      `installation:${uuid(4)}`,
      `github-user-authorization:${uuid(5)}`,
    ]) {
      const variant = target.replace('4b1d2c3e', '4B1D2C3E');
      expect(
        WebWorkGrantRevokeSchema.safeParse({ grant_id: uuid(1), target: variant }).success
      ).toBe(false);
    }
  });
});
