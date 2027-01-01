import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_IDLE_TIMEOUT_MAX_MS,
  WORKSPACE_IDLE_TIMEOUT_MIN_MS,
  hasWorkspaceLayers,
  workspaceEnvironmentId,
  workspaceIdleTimeoutMs,
  workspaceSpecIdentityKey,
  workspaceSpecPayloadSchema,
  workspaceSpecRecordFromRow,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';

function spec(payerId: string) {
  return {
    mode: 'repository' as const,
    directory: 'worktree',
    owner: { userId: 'usr_owner', orgId: null },
    payer: { type: 'user' as const, id: payerId },
    provider: 'kilo-managed' as const,
    providerBinding: {},
    allocation: 'cloudflare-containers-standard-3',
    repositories: [{ fullName: 'acme/repo' }],
  };
}

describe('workspaceSpecPayloadSchema repositories', () => {
  it('accepts the maximum environment repository count and rejects one more', () => {
    const repositories = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ fullName: `acme/repo-${index}` }));
    expect(
      workspaceSpecPayloadSchema.safeParse({
        ...spec('usr_owner'),
        repositories: repositories(ENVIRONMENT_LIMITS.MAX_REPOSITORIES),
      }).success
    ).toBe(true);
    expect(
      workspaceSpecPayloadSchema.safeParse({
        ...spec('usr_owner'),
        repositories: repositories(ENVIRONMENT_LIMITS.MAX_REPOSITORIES + 1),
      }).success
    ).toBe(false);
  });
});

describe('workspaceSpecPayloadSchema payer', () => {
  it('accepts payer identifiers up to the canonical 256-character bound', () => {
    const id = 'a'.repeat(256);
    expect(workspaceSpecPayloadSchema.parse(spec(id)).payer).toEqual({ type: 'user', id });
  });

  it.each([[''], ['a'.repeat(257)]])('rejects invalid payer identifier %#', id => {
    expect(workspaceSpecPayloadSchema.safeParse(spec(id)).success).toBe(false);
  });
});

describe('stored workspace spec records', () => {
  it('keeps raw spec_json internal and uses it as the identity key', () => {
    const raw = JSON.stringify(workspaceSpecPayloadSchema.parse(spec('usr_owner')), null, 2);
    const record = workspaceSpecRecordFromRow({
      id: 'current',
      workspace_id: 'ws-1',
      contract: 'sandbox_v1',
      harness: 'kilo2',
      origin: null,
      idle_timeout_ms: null,
      spec_json: raw,
      prepare_spec_json: null,
      spec_revision: 1,
      desired_state: 'stopped',
      allocation_generation: null,
      prepare_attempt: 0,
      prepare_deadline_at: null,
      ready_generation: null,
      setup_executed_generation: null,
      last_error: null,
      updated_at: 1,
    });

    expect(record).not.toHaveProperty('specJson');
    expect(record).not.toHaveProperty('spec_json');
    expect(workspaceSpecIdentityKey(record)).toBe(raw);
  });
});

describe('workspace environment identity', () => {
  const pinnedId = '11111111-1111-4111-8111-111111111111';
  const staleMirrorId = '22222222-2222-4222-8222-222222222222';
  const pinned = {
    environmentId: pinnedId,
    owner: { type: 'user' as const, id: 'usr_owner' },
    configurationRevision: 1,
    repository: { platform: 'github' as const, repoFullName: 'acme/repo' },
  };

  it('prefers the pinned environment reference over a stale mirrored identifier', () => {
    const parsed = workspaceSpecPayloadSchema.parse({
      ...spec('usr_owner'),
      environment: pinned,
      environmentId: staleMirrorId,
    });
    expect(workspaceEnvironmentId(parsed)).toBe(pinnedId);
    expect(hasWorkspaceLayers(parsed)).toBe(true);
  });

  it('falls back to the legacy mirrored identifier for rows without a pinned reference', () => {
    const parsed = workspaceSpecPayloadSchema.parse({
      ...spec('usr_owner'),
      environmentId: staleMirrorId,
    });
    expect(workspaceEnvironmentId(parsed)).toBe(staleMirrorId);
    expect(hasWorkspaceLayers(parsed)).toBe(true);
  });
});

describe('workspace idle timeout accessor', () => {
  const parsed = workspaceSpecPayloadSchema.parse(spec('usr_owner'));
  const record = (idleTimeoutMs: number | null, specIdleTimeoutMs: number | null) =>
    ({
      idleTimeoutMs,
      spec: { ...parsed, idleTimeoutMs: specIdleTimeoutMs },
    }) as WorkspaceSpecRecord;

  it('prefers the table column over a stale spec copy', () => {
    expect(workspaceIdleTimeoutMs(record(WORKSPACE_IDLE_TIMEOUT_MAX_MS, 60_000))).toBe(
      WORKSPACE_IDLE_TIMEOUT_MAX_MS
    );
  });

  it('falls back to the spec copy for a legacy row with a null column', () => {
    expect(workspaceIdleTimeoutMs(record(null, 600_000))).toBe(600_000);
    expect(workspaceIdleTimeoutMs(null)).toBeNull();
  });

  it('validates the payload against the same canonical timeout bounds', () => {
    expect(WORKSPACE_IDLE_TIMEOUT_MIN_MS).toBe(60_000);
    expect(WORKSPACE_IDLE_TIMEOUT_MAX_MS).toBe(1_800_000);
    expect(
      workspaceSpecPayloadSchema.safeParse({ ...spec('usr_owner'), idleTimeoutMs: 59_999 }).success
    ).toBe(false);
    expect(
      workspaceSpecPayloadSchema.safeParse({ ...spec('usr_owner'), idleTimeoutMs: 60_000 }).success
    ).toBe(true);
    expect(
      workspaceSpecPayloadSchema.safeParse({ ...spec('usr_owner'), idleTimeoutMs: 1_800_000 })
        .success
    ).toBe(true);
    expect(
      workspaceSpecPayloadSchema.safeParse({ ...spec('usr_owner'), idleTimeoutMs: 1_800_001 })
        .success
    ).toBe(false);
  });
});
