import { describe, expect, it } from 'vitest';
import { SignableClaimsSchema, type SignableClaims } from '../../src/keys/claims';

function claims(overrides: Partial<SignableClaims> = {}): SignableClaims {
  return {
    iss: 'https://uts.kiloapps.io',
    exp: 1_800_000_600,
    aud: 'gateway',
    sub: 'user-1',
    client_id: 'kilo-cli',
    iat: 1_800_000_000,
    jti: '24fe3a4b-f063-43c9-85a2-22ea9733801c',
    scope: 'gateway:models.read',
    env: 'production',
    ...overrides,
  };
}

const accepts = (input: unknown) => SignableClaimsSchema.safeParse(input).success;

describe('SignableClaimsSchema', () => {
  it('accepts the RFC 9068 claims with the Kilo claims and a nested actor chain', () => {
    const parsed = SignableClaimsSchema.parse(
      claims({
        org: '9c29d4fa-ef23-4f90-b2d8-d0bb2215bdac',
        req: 'cloud-agent',
        sid: '60223b50-29a9-491c-aa4e-22e9921874bf',
        auth_time: 1_799_999_000,
        amr: ['passkey'],
        act: { sub: 'service:a', client_id: 'a', act: { sub: 'service:b' } },
      })
    );
    expect(parsed.act).toEqual({ sub: 'service:a', client_id: 'a', act: { sub: 'service:b' } });
  });

  it('refuses a second audience, a scope list, a scope of another audience and an unknown claim', () => {
    expect(accepts({ ...claims(), aud: ['gateway', 'mcp'] })).toBe(false);
    expect(accepts(claims({ scope: 'gateway:models.read gateway:models.write' }))).toBe(false);
    expect(accepts(claims({ scope: 'mcp:tools.call' }))).toBe(false);
    expect(accepts({ ...claims(), extra: 1 })).toBe(false);
    expect(accepts({ ...claims(), act: { sub: 'service:a', extra: 1 } })).toBe(false);
  });

  it('admits only exact signed purpose/provider pairs on bot inference leases', () => {
    const bound = claims({
      aud: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      exp: 1_800_000_300,
      act: { sub: 'cloud-agent-next' },
      req: 'cloud-agent-next',
      sid: '60223b50-29a9-491c-aa4e-22e9921874bf',
      workflow_grant: true,
      workflow_root: '96e54677-4ce1-448f-9bdd-d6fed6443364',
      target: 'workspace_60223b50-29a9-491c-aa4e-22e9921874bf',
    });
    for (const [bot_purpose, bot_provider] of [
      ['slack-bot', 'slack'],
      ['github-bot', 'github'],
      ['discord-bot', 'discord'],
    ] as const) {
      expect(accepts({ ...bound, bot_purpose, bot_provider })).toBe(true);
      expect(accepts({ ...bound, bot_purpose })).toBe(false);
    }
    expect(accepts({ ...bound, bot_purpose: 'slack-bot', bot_provider: 'discord' })).toBe(false);
    expect(accepts({ ...claims(), bot_purpose: 'slack-bot', bot_provider: 'slack' })).toBe(false);
  });

  it('admits a delegation id only on a personal Cloud Agent gateway inference lease', () => {
    const lease = claims({
      aud: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      exp: 1_800_000_300,
      act: { sub: 'cloud-agent-next' },
      sid: '60223b50-29a9-491c-aa4e-22e9921874bf',
      dlg: '96e54677-4ce1-448f-9bdd-d6fed6443364',
    });
    expect(accepts(lease)).toBe(true);
    expect(accepts({ ...lease, dlg: 'lease-1' })).toBe(false);
    expect(accepts({ ...lease, act: { sub: 'kilo-mcp' } })).toBe(false);
    expect(accepts({ ...lease, req: 'cloud-agent-next' })).toBe(false);
    expect(accepts(claims({ dlg: '96e54677-4ce1-448f-9bdd-d6fed6443364' }))).toBe(false);
  });

  it('refuses a lifetime over 1 hour and an exp not after iat', () => {
    expect(accepts(claims({ exp: 1_800_003_600 }))).toBe(true);
    expect(accepts(claims({ exp: 1_800_003_601 }))).toBe(false);
    expect(accepts(claims({ exp: 1_800_000_000 }))).toBe(false);
  });
});
