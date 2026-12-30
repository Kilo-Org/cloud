import 'server-only';

import { randomUUID } from 'node:crypto';
import { FactoryWorkflowBindingSchema } from '@kilocode/uts-contracts';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { v5 as uuidv5 } from 'uuid';
import * as z from 'zod';

export const APPROVAL_WINDOW_MS = 5 * 60 * 1000;
export const APPROVAL_RETENTION_MS = 24 * 60 * 60 * 1000;
const KFACTORY_CONSENT_NAMESPACE = '01a03776-7db6-45d8-9542-5f406f553c54';
export const canonicalUuid = z.uuid().refine(id => id === id.toLowerCase());
export const deploymentId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

const bindingSchema = z.strictObject({
  deployment: deploymentId,
  userId: z.string().min(1).max(255),
  organizationId: canonicalUuid,
  workflowRevision: z.int().positive(),
  factory: FactoryWorkflowBindingSchema.extend({
    workspaceId: canonicalUuid,
    workflowId: canonicalUuid,
    activationVersion: canonicalUuid,
  }),
});

const verificationRequestSchema = bindingSchema.extend({
  action: z.literal('verify'),
  grantId: canonicalUuid,
  integrationId: canonicalUuid,
});

export const handoffRequestSchema = z.discriminatedUnion('action', [
  bindingSchema.extend({ action: z.enum(['begin', 'status', 'revoke']) }),
  verificationRequestSchema,
]);

export type ApprovalBinding = z.infer<typeof bindingSchema>;
export type DispatchVerification = Omit<z.infer<typeof verificationRequestSchema>, 'action'>;

const repositorySchema = z.strictObject({
  liveInventory: z.literal(true).optional(),
  associationId: z.uuid(),
  installationId: z.uuid(),
  repositoryId: z.string().regex(/^[1-9][0-9]*$/),
});

export type ApprovalRepository = z.infer<typeof repositorySchema>;

const recordSchema = z.strictObject({
  binding: bindingSchema,
  repository: repositorySchema.nullable(),
  idempotencyKey: z.uuid(),
  expiresAt: z.int(),
  phase: z.enum(['pending', 'denied', 'refused', 'issuing', 'approved', 'revoking', 'revoked']),
  revision: z.uuid().optional(),
  ssoPolicyPin: z.string().optional(),
});

export type Approval = z.infer<typeof recordSchema>;
export type ApprovalPhase = Approval['phase'];

export function approvalPath(activation: string) {
  return `/kfactory-workflow-approval?request=${activation}`;
}

export function approvalKey(origin: string, deployment: string, activation: string) {
  return `factory:workflow-approval:v1:${origin}:${deployment}:${activation}`;
}

export function sameBinding(expected: ApprovalBinding, received: ApprovalBinding) {
  return (
    expected.deployment === received.deployment &&
    expected.userId === received.userId &&
    expected.organizationId === received.organizationId &&
    expected.workflowRevision === received.workflowRevision &&
    expected.factory.workspaceId === received.factory.workspaceId &&
    expected.factory.workflowId === received.factory.workflowId &&
    expected.factory.activationVersion === received.factory.activationVersion &&
    expected.factory.repository === received.factory.repository
  );
}

export function sameRepository(expected: ApprovalRepository | null, current: ApprovalRepository) {
  return (
    expected !== null &&
    expected.associationId === current.associationId &&
    expected.installationId === current.installationId &&
    expected.repositoryId === current.repositoryId
  );
}

export async function readApproval(key: string): Promise<Approval | null> {
  const redis = await getRedisClient();
  const value = await redis.eval<[string], string | null>(
    `local stored = redis.call('GET', KEYS[1])
     if not stored then return nil end
     local current = cjson.decode(stored)
     local now = redis.call('TIME')
     local nowMs = tonumber(now[1]) * 1000 + tonumber(now[2]) / 1000
     local retentionDeadline = current.expiresAt + tonumber(ARGV[1])
     if nowMs >= retentionDeadline then
       redis.call('DEL', KEYS[1])
       return nil
     end
     if redis.call('PTTL', KEYS[1]) == -1 then
       redis.call('PEXPIRE', KEYS[1], tostring(math.ceil(retentionDeadline - nowMs)))
     end
     return stored`,
    [key],
    [String(APPROVAL_RETENTION_MS)]
  );
  return value === null ? null : recordSchema.parse(JSON.parse(value));
}

export async function insertApproval(
  key: string,
  binding: ApprovalBinding,
  repository: ApprovalRepository | null
): Promise<Approval> {
  const now = Date.now();
  const expiresAt = now + APPROVAL_WINDOW_MS;
  const record = recordSchema.parse({
    binding,
    repository,
    idempotencyKey: uuidv5(key, KFACTORY_CONSENT_NAMESPACE),
    expiresAt,
    phase: repository === null ? 'revoking' : 'pending',
    revision: randomUUID(),
  });
  const redis = await getRedisClient();
  const retentionDeadline = expiresAt + APPROVAL_RETENTION_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (
      await redis.set(key, JSON.stringify(record), {
        nx: true,
        px: retentionDeadline - Date.now(),
      })
    )
      return record;
    const existing = await readApproval(key);
    if (existing !== null) return existing;
  }
  throw new Error('KFactory approval record disappeared');
}

export function transitionApproval(key: string, from: Approval, phase: ApprovalPhase) {
  return updateApproval(key, from, { phase });
}

export function startApprovalIssuance(key: string, from: Approval, ssoPolicyPin: string) {
  return updateApproval(key, from, { phase: 'issuing', ssoPolicyPin });
}

export async function pinApprovalRepository(
  key: string,
  from: Approval,
  current: ApprovalRepository
): Promise<Approval | null> {
  const repository = from.repository;
  if (!repository || !sameRepository(repository, current)) return null;
  if (!current.liveInventory) return repository.liveInventory ? null : from;
  if (repository.liveInventory) return from;
  return updateApproval(key, from, { repository: { ...repository, liveInventory: true } });
}

async function updateApproval(
  key: string,
  from: Approval,
  changes: Partial<Pick<Approval, 'phase' | 'repository' | 'ssoPolicyPin'>>
): Promise<Approval | null> {
  const redis = await getRedisClient();
  const next = recordSchema.parse({ ...from, ...changes, revision: randomUUID() });
  // The phase, expiry and grant ID also fence records written before revisions existed.
  const changed = await redis.eval<
    [string, string, string, string, string, string, string],
    number
  >(
    `local stored = redis.call('GET', KEYS[1])
     if not stored then return 0 end
     local current = cjson.decode(stored)
     if (current.revision or '') ~= ARGV[1] or current.phase ~= ARGV[2]
        or current.expiresAt ~= tonumber(ARGV[3]) or current.idempotencyKey ~= ARGV[4] then
       return 0
     end
     local now = redis.call('TIME')
     local nowMs = tonumber(now[1]) * 1000 + tonumber(now[2]) / 1000
     local retentionDeadline = current.expiresAt + tonumber(ARGV[7])
     if nowMs >= retentionDeadline then return 0 end
     if ARGV[5] == 'issuing' and nowMs >= current.expiresAt then return 0 end
     local remaining = retentionDeadline - nowMs
     if remaining <= 0 then return 0 end
     redis.call('SET', KEYS[1], ARGV[6], 'PX', tostring(math.ceil(remaining)))
     return 1`,
    [key],
    [
      from.revision ?? '',
      from.phase,
      String(from.expiresAt),
      from.idempotencyKey,
      changes.phase ?? '',
      JSON.stringify(next),
      String(APPROVAL_RETENTION_MS),
    ]
  );
  return changed === 1 ? next : null;
}

export async function revokeApproval(
  key: string,
  approval: Approval,
  revokeGrant: (approval: Approval) => Promise<boolean>
): Promise<'revoked' | 'revoking'> {
  let record: Approval | null = approval;
  for (let attempt = 0; attempt < 3 && record; attempt++) {
    if (record.phase === 'revoked') return 'revoked';
    if (record.phase === 'revoking') {
      // Only a confirmed UTS revocation or tombstone settles withdrawal.
      if (!(await revokeGrant(record))) return 'revoking';
      await transitionApproval(key, record, 'revoked');
      return 'revoked';
    }
    const changed = await transitionApproval(key, record, 'revoking');
    record = changed ?? (await readApproval(key));
    if (record && !sameBinding(record.binding, approval.binding)) return 'revoking';
  }
  return 'revoking';
}
