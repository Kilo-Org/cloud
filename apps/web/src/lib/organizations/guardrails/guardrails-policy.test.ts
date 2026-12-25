import {
  organization_group_memberships,
  organization_groups,
  organization_guardrails,
} from '@kilocode/db/schema';
import type {
  EnkryptOutputGuardrailSettings,
  OrganizationSettings,
} from '@kilocode/db/schema-types';
import { createEmptyEnkryptOutputDetectors } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  evaluateMcpConnect,
  getOrganizationGuardrailsPolicy,
  normalizeGuardrailConfig,
  normalizeMcpConnectTarget,
  resolveGuardrailsSettings,
  type AllowedMcpServer,
} from './guardrails-policy';

const remote = { kind: 'remote' as const, url: 'https://mcp.example.com/mcp' };
const pkg = {
  kind: 'package' as const,
  ecosystem: 'npm' as const,
  identifier: '@acme/server',
};

function allowed(
  config: AllowedMcpServer['config'],
  identityKey: string
): Pick<AllowedMcpServer, 'identityKey' | 'config'> {
  return { identityKey, config };
}

describe('resolveGuardrailsSettings', () => {
  const organization = (settings: object) => ({ id: 'org-1', settings }) as never;

  it('turns everything off for organizations without AI Guardrails', () => {
    expect(
      resolveGuardrailsSettings(
        organization({
          guardrails: {
            mcp: { enforcement: 'enforce' },
            skill: { enabled: true, scan_before_use: true },
          },
        })
      )
    ).toEqual({
      inputScan: { enabled: false, scanToolResults: false },
      outputScan: { enabled: false, buffersResponses: false },
      mcpEnforcement: 'off',
      skill: { enabled: false, scanBeforeUse: false },
    });
  });

  it('defaults to off with scanning before skill use', () => {
    expect(resolveGuardrailsSettings(organization({ kilo_encrypt: true }))).toEqual({
      inputScan: { enabled: false, scanToolResults: false },
      outputScan: { enabled: false, buffersResponses: false },
      mcpEnforcement: 'off',
      skill: { enabled: false, scanBeforeUse: true },
    });
  });

  it('reports saved settings', () => {
    expect(
      resolveGuardrailsSettings(
        organization({
          kilo_encrypt: true,
          guardrails: {
            mcp: { enforcement: 'shadow' },
            skill: { enabled: true, scan_before_use: false },
          },
          enkrypt: {
            input_guardrail: { enabled: true, scan_tool_results: false },
            output_guardrail: {
              enabled: true,
              detectors: {
                ...createEmptyEnkryptOutputDetectors(),
                pii: { enabled: true, action: 'log', groups: ['credentials'] },
              },
            },
          },
        })
      )
    ).toEqual({
      inputScan: { enabled: true, scanToolResults: true },
      outputScan: { enabled: false, buffersResponses: false },
      mcpEnforcement: 'shadow',
      skill: { enabled: true, scanBeforeUse: false },
    });
  });

  it('reports response scanning off even with a saved blocking output guardrail', () => {
    expect(
      resolveGuardrailsSettings(
        organization({
          kilo_encrypt: true,
          enkrypt: {
            output_guardrail: {
              enabled: true,
              detectors: {
                ...createEmptyEnkryptOutputDetectors(),
                toxicity: { enabled: true, action: 'block' },
              },
            },
          },
        })
      ).outputScan
    ).toEqual({ enabled: false, buffersResponses: false });
  });
});

describe('getOrganizationGuardrailsPolicy', () => {
  const outputGuardrail: EnkryptOutputGuardrailSettings = {
    enabled: true,
    detectors: {
      ...createEmptyEnkryptOutputDetectors(),
      toxicity: { enabled: true, action: 'block' },
    },
  };

  async function scopedOrganization(enabled: boolean) {
    const owner = await insertTestUser();
    const inGroup = await insertTestUser();
    const outsideGroup = await insertTestUser();
    const organization = await createTestOrganization(
      'Group Scoped Guardrails',
      owner.id,
      0,
      { kilo_encrypt: true },
      false
    );
    await addUserToOrganization(organization.id, inGroup.id, 'member');
    await addUserToOrganization(organization.id, outsideGroup.id, 'member');
    const [group] = await db
      .insert(organization_groups)
      .values({ organization_id: organization.id, name: 'Engineering' })
      .returning();
    const [otherGroup] = await db
      .insert(organization_groups)
      .values({ organization_id: organization.id, name: 'Support' })
      .returning();
    await db.insert(organization_group_memberships).values([
      { organization_id: organization.id, group_id: group.id, kilo_user_id: inGroup.id },
      { organization_id: organization.id, group_id: otherGroup.id, kilo_user_id: outsideGroup.id },
    ]);
    const settings: OrganizationSettings = {
      kilo_encrypt: true,
      enkrypt: {
        input_guardrail: { enabled, group_id: group.id },
        output_guardrail: outputGuardrail,
      },
    };
    return { organization: { id: organization.id, settings }, inGroup, outsideGroup };
  }

  it('scans input only for members of the group the input guardrail is limited to', async () => {
    const { organization, inGroup, outsideGroup } = await scopedOrganization(true);

    await expect(getOrganizationGuardrailsPolicy(organization, inGroup.id)).resolves.toMatchObject({
      inputScan: { enabled: true, scanToolResults: true },
      outputScan: { enabled: false, buffersResponses: false },
    });
    await expect(
      getOrganizationGuardrailsPolicy(organization, outsideGroup.id)
    ).resolves.toMatchObject({
      inputScan: { enabled: false, scanToolResults: false },
      outputScan: { enabled: false, buffersResponses: false },
    });
  });

  it('scans input for every member when the input guardrail is not limited to a group', async () => {
    const { organization, outsideGroup } = await scopedOrganization(true);
    const unscoped = {
      ...organization,
      settings: {
        ...organization.settings,
        enkrypt: {
          ...organization.settings.enkrypt,
          input_guardrail: { enabled: true, group_id: null },
        },
      },
    };

    await expect(getOrganizationGuardrailsPolicy(unscoped, outsideGroup.id)).resolves.toMatchObject(
      { inputScan: { enabled: true, scanToolResults: true } }
    );
  });

  it('keeps input scanning off for group members while the input guardrail is disabled', async () => {
    const { organization, inGroup } = await scopedOrganization(false);

    await expect(getOrganizationGuardrailsPolicy(organization, inGroup.id)).resolves.toMatchObject({
      inputScan: { enabled: false, scanToolResults: false },
    });
  });

  it('overlaps the group membership and MCP allow-list queries when both apply', async () => {
    const { organization, inGroup } = await scopedOrganization(true);
    await db.insert(organization_guardrails).values({
      organization_id: organization.id,
      type: 'mcp',
      identity_key: 'npm:@acme/server',
      name: 'Acme',
      config: {
        kind: 'package',
        ecosystem: 'npm',
        identifier: '@acme/server',
        version_spec: '>=1.2.0',
        min_version: '1.2.0',
      },
      source: { registry: 'custom', id: null },
    });
    const withMcp = {
      ...organization,
      settings: {
        ...organization.settings,
        guardrails: { mcp: { enforcement: 'shadow' as const } },
      },
    };
    const originalQuery = pool.query.bind(pool) as unknown as (...args: unknown[]) => unknown;
    let activeQueries = 0;
    let maxActiveQueries = 0;
    let queryCount = 0;
    let releaseFirstQuery!: () => void;
    const firstQueryGate = new Promise<void>(resolve => {
      releaseFirstQuery = resolve;
    });
    const fallback = setTimeout(() => releaseFirstQuery(), 100);
    const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
      const call = ++queryCount;
      activeQueries += 1;
      maxActiveQueries = Math.max(maxActiveQueries, activeQueries);
      if (call === 2) releaseFirstQuery();
      return (async () => {
        try {
          if (call === 1) await firstQueryGate;
          return await originalQuery(...args);
        } finally {
          activeQueries -= 1;
        }
      })();
    }) as unknown as typeof pool.query);

    try {
      const policy = await getOrganizationGuardrailsPolicy(withMcp, inGroup.id);

      expect(queryCount).toBe(2);
      expect(maxActiveQueries).toBe(2);
      expect(policy.mcp.allowedServers).toHaveLength(1);
    } finally {
      clearTimeout(fallback);
      querySpy.mockRestore();
    }
  });

  it('skips both queries when input scanning is disabled and MCP guardrails are off', async () => {
    const { organization, inGroup } = await scopedOrganization(false);
    const originalQuery = pool.query.bind(pool);
    const querySpy = jest
      .spyOn(pool, 'query')
      .mockImplementation(((...args: unknown[]) =>
        (originalQuery as (...input: unknown[]) => unknown)(
          ...args
        )) as unknown as typeof pool.query);

    try {
      await getOrganizationGuardrailsPolicy(organization, inGroup.id);

      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      querySpy.mockRestore();
    }
  });

  it('skips the group query for an unscoped input guardrail', async () => {
    const { organization, inGroup } = await scopedOrganization(true);
    const unscoped = {
      ...organization,
      settings: {
        ...organization.settings,
        enkrypt: {
          ...organization.settings.enkrypt,
          input_guardrail: { enabled: true, group_id: null },
        },
      },
    };
    const originalQuery = pool.query.bind(pool);
    const querySpy = jest
      .spyOn(pool, 'query')
      .mockImplementation(((...args: unknown[]) =>
        (originalQuery as (...input: unknown[]) => unknown)(
          ...args
        )) as unknown as typeof pool.query);

    try {
      await getOrganizationGuardrailsPolicy(unscoped, inGroup.id);

      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      querySpy.mockRestore();
    }
  });
});

describe('normalizeMcpConnectTarget', () => {
  it('normalizes to the same identity key the allow list uses', () => {
    expect(
      normalizeMcpConnectTarget({
        kind: 'remote',
        url: 'https://MCP.example.com/mcp/?token=1',
      })
    ).toEqual({
      target: remote,
      identityKey: 'remote:https://mcp.example.com/mcp',
    });
    expect(
      normalizeMcpConnectTarget({
        kind: 'package',
        ecosystem: 'pypi',
        identifier: 'My_Server',
      })?.identityKey
    ).toBe('pypi:my-server');
  });

  it.each([
    { kind: 'remote' as const, url: 'http://mcp.example.com/mcp' },
    { kind: 'remote' as const, url: 'https://user:secret@mcp.example.com/mcp' },
    {
      kind: 'remote' as const,
      url: `https://mcp.example.com/${'a'.repeat(600)}`,
    },
    {
      kind: 'package' as const,
      ecosystem: 'npm' as const,
      identifier: 'not a package',
    },
  ])('rejects a target that can never be allowlisted: %j', input => {
    expect(normalizeMcpConnectTarget(input)).toBeNull();
  });
});

describe('evaluateMcpConnect', () => {
  const remoteTarget = normalizeMcpConnectTarget(remote);
  const packageTarget = normalizeMcpConnectTarget(pkg);
  const allowedServers = [
    allowed({ kind: 'remote', url: remote.url }, 'remote:https://mcp.example.com/mcp'),
    allowed(
      {
        kind: 'package',
        ecosystem: 'npm',
        identifier: '@acme/server',
        version_spec: '^2.0.0 || >=3.0.3',
      },
      'npm:@acme/server'
    ),
  ];

  const evaluate = (
    params: Omit<Parameters<typeof evaluateMcpConnect>[0], 'mcpEnforcement'>,
    mcpEnforcement: 'shadow' | 'enforce' = 'enforce'
  ) => evaluateMcpConnect({ ...params, mcpEnforcement });

  it('allows a server on the list', () => {
    expect(evaluate({ allowedServers, target: remoteTarget })).toEqual({
      decision: 'allowed',
    });
  });

  it('admits any query for an entry without one, and only its own query otherwise', () => {
    const connect = (query: string) =>
      normalizeMcpConnectTarget({ kind: 'remote', url: `${remote.url}${query}` });
    expect(evaluate({ allowedServers, target: connect('?project=a') })).toEqual({
      decision: 'allowed',
    });

    const projectA = connect('?project=a');
    if (projectA?.target.kind !== 'remote') throw new Error('Expected a remote target');
    const onlyProjectA = [allowed(projectA.target, projectA.identityKey)];
    const decide = (query: string) =>
      evaluate({ allowedServers: onlyProjectA, target: connect(query) }).decision;
    expect(decide('?project=a')).toBe('allowed');
    expect(decide('?project=b')).toBe('denied');
    expect(decide('')).toBe('denied');
  });

  it('denies a server that is not on the list', () => {
    expect(evaluate({ allowedServers: [], target: remoteTarget })).toEqual({
      decision: 'denied',
      reason: 'not_allowed',
    });
  });

  it('denies a target that can never be allowlisted', () => {
    expect(evaluate({ allowedServers, target: null })).toEqual({
      decision: 'denied',
      reason: 'unsupported_target',
    });
  });

  it('asks the client to check the range when it reports no version', () => {
    expect(evaluate({ allowedServers, target: packageTarget })).toEqual({
      decision: 'allowed',
      versionCheck: 'client',
      versionSpec: '^2.0.0 || >=3.0.3',
    });
  });

  it('treats a blank reported version as absent', () => {
    expect(evaluate({ allowedServers, target: packageTarget, version: '   ' })).toEqual({
      decision: 'allowed',
      versionCheck: 'client',
      versionSpec: '^2.0.0 || >=3.0.3',
    });
  });

  it('checks the resolved version against the allowed range', () => {
    expect(
      evaluate({
        allowedServers,
        target: packageTarget,
        version: '2.0.1',
      })
    ).toEqual({ decision: 'allowed', versionCheck: 'server' });
    expect(
      evaluate({
        allowedServers,
        target: packageTarget,
        version: '3.1.0',
      })
    ).toEqual({ decision: 'allowed', versionCheck: 'server' });
    expect(
      evaluate({
        allowedServers,
        target: packageTarget,
        version: '1.9.0',
      })
    ).toEqual({
      decision: 'denied',
      reason: 'below_min_version',
      versionReason: 'version_not_allowed',
      versionCheck: 'server',
    });
  });

  it('treats a prerelease as lower than its release', () => {
    expect(
      evaluate({
        allowedServers,
        target: packageTarget,
        version: '2.0.0rc1',
      })
    ).toEqual({
      decision: 'denied',
      reason: 'below_min_version',
      versionReason: 'version_not_allowed',
      versionCheck: 'server',
    });
  });

  it('denies a tag, which is not a resolved version', () => {
    expect(
      evaluate({
        allowedServers,
        target: packageTarget,
        version: 'latest',
      })
    ).toEqual({
      decision: 'denied',
      reason: 'below_min_version',
      versionReason: 'invalid_version',
      versionCheck: 'server',
    });
  });

  it('distinguishes an invalid stored policy from an invalid client version', () => {
    const invalidPolicy = [
      allowed(
        {
          kind: 'package',
          ecosystem: 'npm',
          identifier: '@acme/server',
          version_spec: 'not a range',
        },
        'npm:@acme/server'
      ),
    ];
    expect(
      evaluate({ allowedServers: invalidPolicy, target: packageTarget, version: '2.0.0' })
    ).toEqual({
      decision: 'denied',
      reason: 'below_min_version',
      versionReason: 'invalid_policy',
      versionCheck: 'server',
    });
    expect(evaluate({ allowedServers: invalidPolicy, target: packageTarget })).toEqual({
      decision: 'denied',
      reason: 'below_min_version',
      versionReason: 'invalid_policy',
      versionCheck: 'server',
    });
  });

  it('treats a legacy 0.0.0 minimum as any version', () => {
    const legacyAny = [
      allowed(
        {
          kind: 'package',
          ecosystem: 'npm',
          identifier: '@acme/server',
          version_spec: null,
          min_version: '0.0.0',
        },
        'npm:@acme/server'
      ),
    ];
    expect(
      evaluate({ allowedServers: legacyAny, target: packageTarget, version: '0.0.1' })
    ).toEqual({ decision: 'allowed' });
    expect(evaluate({ allowedServers: legacyAny, target: packageTarget })).toEqual({
      decision: 'allowed',
    });
    expect(
      evaluate({ allowedServers: legacyAny, target: packageTarget, version: '0.0.0' })
    ).toEqual({ decision: 'allowed' });
  });

  it('fails closed when a legacy minimum cannot be converted', () => {
    const legacy = [
      allowed(
        {
          kind: 'package',
          ecosystem: 'npm',
          identifier: '@acme/server',
          version_spec: null,
          min_version: 'latest',
        },
        'npm:@acme/server'
      ),
    ];
    const denied = {
      decision: 'denied',
      reason: 'below_min_version',
      versionReason: 'invalid_policy',
      versionCheck: 'server',
    };
    expect(evaluate({ allowedServers: legacy, target: packageTarget })).toEqual(denied);
    expect(evaluate({ allowedServers: legacy, target: packageTarget, version: '1.0.0' })).toEqual(
      denied
    );
  });

  it('enforces a legacy min_version when no range is stored', () => {
    const legacy = [
      allowed(
        {
          kind: 'package',
          ecosystem: 'npm',
          identifier: '@acme/server',
          version_spec: null,
          min_version: '2.0.0',
        },
        'npm:@acme/server'
      ),
    ];
    expect(evaluate({ allowedServers: legacy, target: packageTarget, version: '1.9.0' })).toEqual({
      decision: 'denied',
      reason: 'below_min_version',
      versionReason: 'version_not_allowed',
      versionCheck: 'server',
    });
    expect(evaluate({ allowedServers: legacy, target: packageTarget, version: '2.0.1' })).toEqual({
      decision: 'allowed',
      versionCheck: 'server',
    });
  });

  it('allows any resolved version when the server has no range', () => {
    const anyVersion = [
      allowed(
        {
          kind: 'package',
          ecosystem: 'npm',
          identifier: '@acme/server',
          version_spec: null,
        },
        'npm:@acme/server'
      ),
    ];
    expect(
      evaluate({ allowedServers: anyVersion, target: packageTarget, version: '0.0.1' })
    ).toEqual({ decision: 'allowed' });
  });

  it('does not ask the client to enforce a range while auditing', () => {
    expect(evaluate({ allowedServers, target: packageTarget }, 'shadow')).toEqual({
      decision: 'allowed',
    });
  });
});

describe('normalizeGuardrailConfig', () => {
  const packageConfig = (minVersion: string | null) => ({
    kind: 'package' as const,
    ecosystem: 'npm' as const,
    identifier: '@acme/server',
    version_spec: null,
    min_version: minVersion,
  });

  it('keeps a 0.0.0 legacy minimum as an unrestricted policy', () => {
    expect(normalizeGuardrailConfig(packageConfig('0.0.0'))).toMatchObject({
      version_spec: null,
      min_version: '0.0.0',
    });
  });

  it('converts a usable legacy minimum to its range', () => {
    expect(normalizeGuardrailConfig(packageConfig('1.2.3'))).toMatchObject({
      version_spec: '>=1.2.3',
      min_version: '1.2.3',
    });
  });

  it('marks an unusable legacy minimum as invalid without exposing a sentinel', () => {
    expect(normalizeGuardrailConfig(packageConfig('latest'))).toMatchObject({
      version_spec: null,
      version_spec_invalid: true,
      min_version: 'latest',
    });
  });

  it('flags a stored range that is not valid', () => {
    expect(
      normalizeGuardrailConfig({
        kind: 'package',
        ecosystem: 'npm',
        identifier: '@acme/server',
        version_spec: 'not a range',
      })
    ).toMatchObject({
      version_spec: 'not a range',
      version_spec_invalid: true,
      min_version: null,
    });
  });

  it('keeps a stored floor when the range is invalid', () => {
    expect(
      normalizeGuardrailConfig({
        kind: 'package',
        ecosystem: 'npm',
        identifier: '@acme/server',
        version_spec: 'not a range',
        min_version: '1.2.3',
      })
    ).toMatchObject({
      version_spec: 'not a range',
      version_spec_invalid: true,
      min_version: '1.2.3',
    });
  });

  it('keeps a stored floor when the range admits no version', () => {
    expect(
      normalizeGuardrailConfig({
        kind: 'package',
        ecosystem: 'npm',
        identifier: '@acme/server',
        version_spec: '>=5.0.0 <1.0.0',
        min_version: '1.2.3',
      })
    ).toMatchObject({
      version_spec: '>=5.0.0 <1.0.0',
      version_spec_invalid: undefined,
      min_version: '1.2.3',
    });
  });

  it('derives the minimum version from the range instead of a stale stored floor', () => {
    expect(
      normalizeGuardrailConfig({
        kind: 'package',
        ecosystem: 'npm',
        identifier: '@acme/server',
        version_spec: '^2.0.0 || >=3.0.3',
        min_version: '1.0.0',
      })
    ).toMatchObject({
      version_spec: '^2.0.0 || >=3.0.3',
      min_version: '2.0.0',
      version_spec_invalid: undefined,
    });
  });
});
