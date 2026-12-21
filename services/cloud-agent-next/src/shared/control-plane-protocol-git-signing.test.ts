import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  controlPlaneSessionCredentialsPayloadSchema,
  controlPlaneWrapperFrameSchema,
} from './control-plane-protocol.js';

const hello = {
  type: 'hello' as const,
  wrapperId: 'wrapper-1',
  allocationId: 'allocation-1',
  protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
};

const credentials = {
  sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  git: { token: 'kcp1.synthetic.github', platform: 'github' as const },
  kilo: { token: 'kcp1.synthetic.kilo' },
};

const signing = {
  publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample',
  email: 'user-1+user-1@users.noreply.github.com',
  signUrl: 'https://worker.example.com/api/git-sign',
};

describe('personal commit signing wire compatibility', () => {
  it('accepts a hello from a wrapper that did not negotiate signing', () => {
    const parsed = controlPlaneWrapperFrameSchema.safeParse(hello);
    expect(parsed.success).toBe(true);
  });

  it('accepts a hello that negotiated signing', () => {
    const parsed = controlPlaneWrapperFrameSchema.safeParse({
      ...hello,
      supportsGitSigning: true,
    });
    expect(parsed.success).toBe(true);
  });

  it('keeps the credentials projection valid without signing', () => {
    expect(controlPlaneSessionCredentialsPayloadSchema.safeParse(credentials).success).toBe(true);
  });

  it('carries signing only inside the strict git projection', () => {
    expect(
      controlPlaneSessionCredentialsPayloadSchema.safeParse({
        ...credentials,
        git: { ...credentials.git, signing },
      }).success
    ).toBe(true);
    expect(
      controlPlaneSessionCredentialsPayloadSchema.safeParse({
        ...credentials,
        git: { ...credentials.git, signing: { ...signing, extra: 'field' } },
      }).success
    ).toBe(false);
    expect(
      controlPlaneSessionCredentialsPayloadSchema.safeParse({
        ...credentials,
        git: { ...credentials.git, signing: { ...signing, signUrl: 'not-a-url' } },
      }).success
    ).toBe(false);
  });
});
