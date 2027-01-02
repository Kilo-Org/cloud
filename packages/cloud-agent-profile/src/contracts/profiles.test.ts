import { agent_environment_profile_skills } from '@kilocode/db/schema';
import { SKILL_SOURCE_TYPES } from '@kilocode/db/schema-types';
import { describe, expect, test } from 'vitest';
import {
  combinedProfileMetadataResultSchema,
  combinedProfilesResultSchema,
  profileAgentResponseSchema,
  profileMcpServerResponseSchema,
  profileMetadataSchema,
  profileMetadataWithOwnerSchema,
  profileResponseSchema,
  profileResponseWithOwnerSchema,
  profileSkillResponseSchema,
  profileSummarySchema,
  profileSummaryWithOwnerSchema,
  profileVarResponseSchema,
} from './profiles';

const ID = '00000000-0000-4000-8000-000000000001';
const TIMESTAMP = '2026-01-01T00:00:00.000Z';

const summary = {
  id: ID,
  name: 'Default',
  description: null,
  isDefault: false,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  varCount: 1,
  commandCount: 2,
  mcpServerCount: 3,
  skillCount: 4,
  agentCount: 5,
  kiloCommandCount: 6,
  instructionCount: 7,
};

const metadata = {
  id: ID,
  name: 'Default',
  description: null,
  isDefault: false,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

const profile = {
  id: ID,
  name: 'Default',
  description: null,
  isDefault: false,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  lastUsedAt: TIMESTAMP,
  vars: [],
  commands: [],
  mcpServers: [],
  skills: [],
  agents: [],
  kiloCommands: [],
  instructions: [],
};

describe('profileSummarySchema', () => {
  test('accepts the full summary contract', () => {
    expect(profileSummarySchema.parse(summary)).toEqual(summary);
  });

  test('requires every collection count, including instructionCount', () => {
    const withoutInstructionCount: Record<string, unknown> = { ...summary };
    delete withoutInstructionCount.instructionCount;
    expect(profileSummarySchema.safeParse(withoutInstructionCount).success).toBe(false);
  });

  test('requires a UUID profile id', () => {
    expect(profileSummarySchema.safeParse({ ...summary, id: 'profile-1' }).success).toBe(false);
  });
});

describe('profileSummaryWithOwnerSchema', () => {
  test('adds the owner type to the summary', () => {
    expect(profileSummaryWithOwnerSchema.parse({ ...summary, ownerType: 'organization' })).toEqual({
      ...summary,
      ownerType: 'organization',
    });
  });

  test('rejects an unknown owner type', () => {
    expect(profileSummaryWithOwnerSchema.safeParse({ ...summary, ownerType: 'team' }).success).toBe(
      false
    );
  });
});

describe('profileResponseSchema', () => {
  test('accepts nullable and ISO datetime lastUsedAt', () => {
    expect(profileResponseSchema.parse(profile)).toEqual(profile);
    expect(profileResponseSchema.parse({ ...profile, lastUsedAt: null }).lastUsedAt).toBeNull();
  });

  test('rejects a non-ISO lastUsedAt', () => {
    expect(profileResponseSchema.safeParse({ ...profile, lastUsedAt: 'yesterday' }).success).toBe(
      false
    );
  });

  test('rejects a response missing a collection', () => {
    const withoutInstructions: Record<string, unknown> = { ...profile };
    delete withoutInstructions.instructions;
    expect(profileResponseSchema.safeParse(withoutInstructions).success).toBe(false);
  });
});

describe('profileResponseWithOwnerSchema', () => {
  test('requires the owner type', () => {
    expect(profileResponseWithOwnerSchema.safeParse(profile).success).toBe(false);
    expect(profileResponseWithOwnerSchema.parse({ ...profile, ownerType: 'user' })).toEqual({
      ...profile,
      ownerType: 'user',
    });
  });
});

describe('profileMcpServerResponseSchema', () => {
  const base = {
    id: ID,
    name: 'server',
    enabled: true,
    timeout: null,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  };

  test('accepts local and remote config fragments', () => {
    expect(
      profileMcpServerResponseSchema.parse({
        ...base,
        type: 'local',
        config: { command: ['npx', 'server'], environment: { TOKEN: '••••' } },
      }).type
    ).toBe('local');
    expect(
      profileMcpServerResponseSchema.parse({
        ...base,
        type: 'remote',
        config: { url: 'https://example.com/mcp', headers: { Authorization: '••••' } },
      }).type
    ).toBe('remote');
  });

  test('rejects configs that are neither local nor remote', () => {
    expect(
      profileMcpServerResponseSchema.safeParse({
        ...base,
        type: 'local',
        config: {},
      }).success
    ).toBe(false);
  });
});

describe('profileVarResponseSchema', () => {
  test('keeps the optional network delivery policy', () => {
    const parsed = profileVarResponseSchema.parse({
      delivery: 'network',
      allowedHosts: ['example.com'],
      locations: null,
      key: 'API_KEY',
      value: '••••',
      isSecret: true,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    });
    expect(parsed.delivery).toBe('network');
    expect(parsed.allowedHosts).toEqual(['example.com']);
  });
});

describe('profileSkillResponseSchema', () => {
  const skill = {
    id: ID,
    name: 'deploy',
    description: null,
    sourceUrl: null,
    rawMarkdown: '# Deploy',
    files: {},
    enabled: true,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  };

  test('derives allowed source types from the single canonical tuple', () => {
    expect(SKILL_SOURCE_TYPES).toEqual(['marketplace', 'custom', 'skills-sh']);
    expect(agent_environment_profile_skills.source_type.enumValues).toEqual([
      ...SKILL_SOURCE_TYPES,
    ]);
    expect(profileSkillResponseSchema.shape.sourceType.options).toEqual([...SKILL_SOURCE_TYPES]);

    for (const sourceType of ['marketplace', 'custom', 'skills-sh']) {
      expect(profileSkillResponseSchema.safeParse({ ...skill, sourceType }).success).toBe(true);
    }
    expect(profileSkillResponseSchema.safeParse({ ...skill, sourceType: 'unknown' }).success).toBe(
      false
    );
  });
});

describe('profileAgentResponseSchema', () => {
  test('validates config with the stored agent config schema', () => {
    const base = {
      id: ID,
      slug: 'reviewer',
      name: 'Reviewer',
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    };
    expect(
      profileAgentResponseSchema.parse({ ...base, config: { model: 'gpt', variant: 'fast' } })
        .config
    ).toEqual({ model: 'gpt', variant: 'fast' });
    expect(
      profileAgentResponseSchema.safeParse({ ...base, config: { variant: 'fast' } }).success
    ).toBe(false);
  });

  test('keeps stored configs with maps beyond current write bounds readable', () => {
    const base = {
      id: ID,
      slug: 'reviewer',
      name: 'Reviewer',
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    };
    const config = {
      options: { entries: Array.from({ length: 3_000 }, () => null) },
    };
    expect(profileAgentResponseSchema.safeParse({ ...base, config }).success).toBe(true);
  });
});

describe('profileMetadataSchema', () => {
  test('accepts metadata without collection counts', () => {
    expect(profileMetadataSchema.parse(metadata)).toEqual(metadata);
  });

  test('strips collection counts from metadata-shaped input', () => {
    expect(profileMetadataSchema.parse(summary)).toEqual(metadata);
  });

  test('requires owner type on metadata with owner', () => {
    expect(profileMetadataWithOwnerSchema.parse({ ...metadata, ownerType: 'user' })).toEqual({
      ...metadata,
      ownerType: 'user',
    });
    expect(profileMetadataWithOwnerSchema.safeParse(metadata).success).toBe(false);
  });
});

describe('combinedProfileMetadataResultSchema', () => {
  test('groups org and personal metadata with a nullable effective default', () => {
    const withOwner = { ...metadata, ownerType: 'organization' as const };
    expect(
      combinedProfileMetadataResultSchema.parse({
        orgProfiles: [withOwner],
        personalProfiles: [],
        effectiveDefaultId: null,
      })
    ).toEqual({
      orgProfiles: [withOwner],
      personalProfiles: [],
      effectiveDefaultId: null,
    });
  });

  test('requires owner types on each profile', () => {
    expect(
      combinedProfileMetadataResultSchema.safeParse({
        orgProfiles: [metadata],
        personalProfiles: [],
        effectiveDefaultId: null,
      }).success
    ).toBe(false);
  });
});

describe('combinedProfilesResultSchema', () => {
  test('groups org and personal summaries with a nullable effective default', () => {
    const withOwner = { ...summary, ownerType: 'organization' as const };
    expect(
      combinedProfilesResultSchema.parse({
        orgProfiles: [withOwner],
        personalProfiles: [],
        effectiveDefaultId: null,
      })
    ).toEqual({
      orgProfiles: [withOwner],
      personalProfiles: [],
      effectiveDefaultId: null,
    });
  });

  test('requires owner types on each profile', () => {
    expect(
      combinedProfilesResultSchema.safeParse({
        orgProfiles: [summary],
        personalProfiles: [],
        effectiveDefaultId: null,
      }).success
    ).toBe(false);
  });
});
