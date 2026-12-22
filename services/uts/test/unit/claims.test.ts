import { describe, expect, it, vi } from 'vitest';
import {
  SignableClaimsSchema,
  UTS_ID_TOKEN_TYPE,
  UTS_MAX_TOKEN_LIFETIME_SECONDS,
  UTS_TOKEN_ALG,
  UTS_TOKEN_TYPE,
  type SignableClaims,
} from '../../src/keys/claims';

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

describe('UTS token contract aliases', () => {
  it('keep the public signer headers and lifetime caps', () => {
    expect(UTS_TOKEN_ALG).toBe('EdDSA');
    expect(UTS_TOKEN_TYPE).toBe('at+jwt');
    expect(UTS_ID_TOKEN_TYPE).toBe('JWT');
    expect(UTS_MAX_TOKEN_LIFETIME_SECONDS).toBe(3600);
  });

  it('derive signer headers and lifetime caps from the canonical contracts, not local literals', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof import('@kilocode/uts-contracts')>();
      return {
        ...actual,
        UTS_ID_TOKEN_JWT_TYPE: 'mock-JWT',
        UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS: 111,
        UTS_CI_TOKEN_MAX_LIFETIME_SECONDS: 222,
        UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS: 111,
        UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS: 222,
      };
    });
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof import('@kilocode/sts-contracts')>();
      return {
        ...actual,
        ACCESS_TOKEN_ALGORITHM: 'mock-alg',
        ACCESS_TOKEN_TYPE: 'mock-at+jwt',
      };
    });
    try {
      const contractsModule = await import('@kilocode/uts-contracts');
      const claimsModule = await import('../../src/keys/claims');
      expect(contractsModule.UTS_ACCESS_TOKEN_TYPE).toBe('mock-at+jwt');
      expect(claimsModule.UTS_TOKEN_ALG).toBe('mock-alg');
      expect(claimsModule.UTS_TOKEN_TYPE).toBe('mock-at+jwt');
      expect(claimsModule.UTS_ID_TOKEN_TYPE).toBe('mock-JWT');
      expect(claimsModule.UTS_MAX_TOKEN_LIFETIME_SECONDS).toBe(222);

      const workflowBound = claims({
        aud: 'kilo-gateway',
        scope: 'kilo-gateway:inference',
        exp: 1_800_000_222,
        act: { sub: 'cloud-agent-next' },
        req: 'cloud-agent-next',
        sid: '60223b50-29a9-491c-aa4e-22e9921874bf',
        workflow_grant: true,
        workflow_root: '96e54677-4ce1-448f-9bdd-d6fed6443364',
        target: 'workspace_60223b50-29a9-491c-aa4e-22e9921874bf',
      });
      expect(claimsModule.SignableClaimsSchema.safeParse(workflowBound).success).toBe(true);
      expect(
        claimsModule.SignableClaimsSchema.safeParse({ ...workflowBound, exp: 1_800_000_223 })
          .success
      ).toBe(false);

      const mcpBound = claims({
        aud: 'kilo-api',
        scope: 'kilo-api:mcp.call',
        exp: 1_800_000_111,
        act: { sub: 'cloud-agent-next' },
        req: 'cloud-agent-next',
        target: 'activeSessions.createWebTicket',
      });
      expect(claimsModule.SignableClaimsSchema.safeParse(mcpBound).success).toBe(true);
      expect(
        claimsModule.SignableClaimsSchema.safeParse({ ...mcpBound, exp: 1_800_000_112 }).success
      ).toBe(false);
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });
});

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
    expect(accepts({ ...bound, exp: 1_800_000_301 })).toBe(false);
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

  it('requires the exact kilo-gateway audience and inference scope on an automation lease', () => {
    const sid = '123e4567-e89b-12d3-a456-426614174000';
    const lease = claims({
      client_id: 'kilo-web',
      aud: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      exp: 1_800_000_300,
      act: { sub: 'cloud-agent-next' },
      req: 'cloud-agent-next',
      workflow_grant: true,
      workflow_root: '123e4567-e89b-12d3-a456-426614174001',
      workflow_source: '123e4567-e89b-12d3-a456-426614174002',
      automation_runtime: true,
      sid,
      target: `workspace_${sid}`,
    });
    expect(accepts(lease)).toBe(true);
    expect(accepts({ ...lease, aud: 'kilo-api' })).toBe(false);
    expect(accepts({ ...lease, aud: 'gateway' })).toBe(false);
    expect(accepts({ ...lease, scope: 'kilo-gateway:profile.read' })).toBe(false);
    expect(accepts({ ...lease, scope: 'kilo-api:profile.read' })).toBe(false);
  });

  it('refuses a lifetime over 5 minutes on a workflow lease', () => {
    const workflowBound = claims({
      aud: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      exp: 1_800_000_300,
      act: { sub: 'cloud-agent-next' },
      req: 'cloud-agent-next',
      sid: '123e4567-e89b-12d3-a456-426614174000',
      workflow_grant: true,
      workflow_root: '123e4567-e89b-12d3-a456-426614174001',
      target: 'workspace_123e4567-e89b-12d3-a456-426614174000',
    });
    expect(accepts(workflowBound)).toBe(true);
    expect(accepts({ ...workflowBound, exp: 1_800_000_301 })).toBe(false);
  });

  it('refuses a lifetime over 1 hour and an exp not after iat', () => {
    expect(accepts(claims({ exp: 1_800_003_600 }))).toBe(true);
    expect(accepts(claims({ exp: 1_800_003_601 }))).toBe(false);
    expect(accepts(claims({ exp: 1_800_000_000 }))).toBe(false);
  });
});
