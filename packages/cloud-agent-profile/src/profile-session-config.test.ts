import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import type { ProfileOwner } from './types';
import {
  mergeExplicitProfileConfiguration,
  mergeProfileConfiguration,
} from './profile-session-config';

const getBindingForRepo = vi.hoisted(() => vi.fn());
const getDefaultProfileId = vi.hoisted(() => vi.fn());
const getEffectiveDefaultProfileId = vi.hoisted(() => vi.fn());
const getVarsForSession = vi.hoisted(() => vi.fn());
const getCommandsForSession = vi.hoisted(() => vi.fn());
const getMcpServersForSession = vi.hoisted(() => vi.fn());
const getSkillsForSession = vi.hoisted(() => vi.fn());
const getAgentsForSession = vi.hoisted(() => vi.fn());
const getKiloCommandsForSession = vi.hoisted(() => vi.fn());
const getInstructionsForSession = vi.hoisted(() => vi.fn());

vi.mock('./repo-binding-service', () => ({ getBindingForRepo }));
vi.mock('./profile-service', () => ({ getDefaultProfileId, getEffectiveDefaultProfileId }));
vi.mock('./profile-vars-service', () => ({ getVarsForSession }));
vi.mock('./profile-commands-service', () => ({ getCommandsForSession }));
vi.mock('./profile-mcp-service', () => ({ getMcpServersForSession }));
vi.mock('./profile-skills-service', () => ({ getSkillsForSession }));
vi.mock('./profile-agents-service', () => ({ getAgentsForSession }));
vi.mock('./profile-kilo-commands-service', () => ({ getKiloCommandsForSession }));
vi.mock('./profile-instructions-service', () => ({ getInstructionsForSession }));

const OWNER: ProfileOwner = { type: 'user', id: 'user-1' };
const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const DEFAULT_PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const BINDING_PROFILE_ID = '33333333-3333-4333-8333-333333333333';

function environmentVar(key: string, value: string) {
  return {
    key,
    value,
    isSecret: false,
    delivery: 'env',
    allowedHosts: null,
    locations: null,
  };
}

/**
 * The profile row lookups the merge makes with `select`. The fake answers one
 * profile id; the merge's own variable/command reads are mocked above.
 */
function fakeDb() {
  const limit = vi.fn(async () => [{ id: PROFILE_ID }]);
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  const transaction = vi.fn(async (callback: (tx: unknown) => unknown) => callback({}));
  return { select, transaction } as unknown as WorkerDb;
}

beforeEach(() => {
  vi.clearAllMocks();
  getBindingForRepo.mockResolvedValue(null);
  getDefaultProfileId.mockResolvedValue(null);
  getEffectiveDefaultProfileId.mockResolvedValue(null);
  getVarsForSession.mockImplementation(async (_db: unknown, profileId: string) =>
    profileId === PROFILE_ID
      ? [environmentVar('EXPLICIT_VAR', 'explicit')]
      : profileId === DEFAULT_PROFILE_ID
        ? [environmentVar('DEFAULT_VAR', 'default')]
        : profileId === BINDING_PROFILE_ID
          ? [environmentVar('BINDING_VAR', 'binding')]
          : []
  );
  getCommandsForSession.mockResolvedValue([]);
  getMcpServersForSession.mockResolvedValue([]);
  getSkillsForSession.mockResolvedValue([]);
  getAgentsForSession.mockResolvedValue({ agents: [], skippedSlugs: [] });
  getKiloCommandsForSession.mockResolvedValue([]);
  getInstructionsForSession.mockResolvedValue([]);
});

describe('explicit-profile-only resolution', () => {
  it('resolves no profile when the caller names none, even with a binding and a default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);

    const merged = await mergeExplicitProfileConfiguration(fakeDb(), {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged).toMatchObject({
      envVars: undefined,
      setupCommands: undefined,
      mcpServers: undefined,
      skills: undefined,
      agents: undefined,
    });
    expect(merged.resolvedProfileId).toBeUndefined();
    expect(getBindingForRepo).not.toHaveBeenCalled();
    expect(getDefaultProfileId).not.toHaveBeenCalled();
    expect(getEffectiveDefaultProfileId).not.toHaveBeenCalled();
    expect(getVarsForSession).not.toHaveBeenCalled();
  });

  it('uses only the named profile and still skips the binding and the default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);

    const merged = await mergeExplicitProfileConfiguration(fakeDb(), {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(merged.envVars).toEqual({ EXPLICIT_VAR: 'explicit' });
    expect(getBindingForRepo).not.toHaveBeenCalled();
    expect(getDefaultProfileId).not.toHaveBeenCalled();
    expect(getVarsForSession).toHaveBeenCalledTimes(1);
    expect(getVarsForSession).toHaveBeenCalledWith(expect.anything(), PROFILE_ID);
  });

  it('keeps the environment layer under the explicit profile', async () => {
    const merged = await mergeExplicitProfileConfiguration(fakeDb(), {
      profileId: PROFILE_ID,
      owner: OWNER,
      environment: {
        envVars: { ENVIRONMENT_VAR: 'environment' },
        setupCommands: ['environment-setup'],
        startCommands: ['environment-start'],
      },
    });

    expect(merged.envVars).toEqual({
      ENVIRONMENT_VAR: 'environment',
      EXPLICIT_VAR: 'explicit',
    });
    expect(merged.setupCommands).toEqual(['environment-setup']);
    expect(merged.startCommands).toEqual(['environment-start']);
    expect(merged.environmentSetupCommandCount).toBe(1);
    expect(getBindingForRepo).not.toHaveBeenCalled();
    expect(getDefaultProfileId).not.toHaveBeenCalled();
  });
});

describe('the Web and session resolution', () => {
  it('still layers the repository binding and the owner default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);

    const merged = await mergeProfileConfiguration(fakeDb(), {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(getBindingForRepo).toHaveBeenCalledWith(expect.anything(), OWNER, 'o/r', 'github');
    expect(getDefaultProfileId).toHaveBeenCalledWith(expect.anything(), OWNER);
    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', DEFAULT_VAR: 'default' });
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
  });

  it('does not consult the default when the caller names a profile, but keeps the binding', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);

    const merged = await mergeProfileConfiguration(fakeDb(), {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(getBindingForRepo).toHaveBeenCalledTimes(1);
    expect(getDefaultProfileId).not.toHaveBeenCalled();
    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', EXPLICIT_VAR: 'explicit' });
    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
  });
});
