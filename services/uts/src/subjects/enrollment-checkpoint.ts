import {
  type AuthorityEnrollmentCheckpoint,
  type AuthorityEnrollmentRefusal,
  AuthorityEnrollmentCheckpointSchema,
  AuthorityEnrollmentCohortSchema,
  authorityEvidenceDigest,
  AuthorityEnrollmentSubjectSchema,
  OrgRoleSchema,
  SourceVersionSchema,
  SsoDomainSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';

const WorkosId = z.string().min(1).max(255);
const CheckpointRow = z.object({
  subject: AuthorityEnrollmentSubjectSchema,
  source_version: z.bigint().transform(Number).pipe(SourceVersionSchema),
  mailbox_domain: SsoDomainSchema,
  memberships: z.array(z.tuple([z.uuid(), OrgRoleSchema])).max(64),
  policies: z
    .array(
      z.tuple([
        z.uuid(),
        SourceVersionSchema,
        WorkosId.nullable(),
        z.enum(['off', 'optional', 'required']),
        z.array(WorkosId).max(16),
        z.array(SsoDomainSchema).max(100),
      ])
    )
    .max(64),
});

export type EnrollmentCheckpointRead = (
  expected: AuthorityEnrollmentCheckpoint
) => Promise<AuthorityEnrollmentCheckpoint | null>;

function decode(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function enrollmentCohort(env: Env) {
  const configured = env.UTS_AUTHORITY_ENROLLMENT_COHORT;
  if (
    env.UTS_ENVIRONMENT === 'development' ||
    env.UTS_AUTHORITY_SYNC_MODE !== 'on' ||
    env.UTS_CREDENTIAL_REMOVAL_SYNC_MODE !== 'on' ||
    env.UTS_AUTHORITY_HOLD_MODE !== 'on' ||
    env.UTS_ORGANIZATION_AUTHORITY_HOLD_MODE !== 'on' ||
    env.UTS_WEB_AUTHORITY_CALLERS !== 'on' ||
    configured === undefined ||
    configured.length > 20_000
  )
    return null;
  const cohort = AuthorityEnrollmentCohortSchema.safeParse(decode(configured));
  return cohort.success
    ? { epoch: cohort.data.epoch, subjects: new Set(cohort.data.subjects) }
    : null;
}

export function enrollmentCheckpointRead(
  env: Env,
  context: WaitUntil
): EnrollmentCheckpointRead | null {
  const cohort = enrollmentCohort(env);
  const binding = identityStoreBinding(env);
  if (!cohort || binding.kind !== 'ready') return null;
  const { epoch, subjects } = cohort;
  return async expected => {
    if (expected.epoch !== epoch || !subjects.has(expected.subject)) return null;
    const row = await withIdentityStore(
      binding.connectionString,
      context,
      store =>
        store.maybeOne(
          {
            text: 'SELECT * FROM uts.web_authority_enrollment_checkpoint($1::text, $2::bigint)',
            values: [expected.subject, expected.sourceVersion],
          },
          CheckpointRow
        ),
      { connectionTimeoutMillis: 2_000 }
    );
    if (
      row === null ||
      row.subject !== expected.subject ||
      row.source_version !== expected.sourceVersion
    )
      return null;
    for (const [, , , , connections, domains] of row.policies) {
      connections.sort();
      domains.sort();
    }
    const membershipDigest = await authorityEvidenceDigest(row.memberships);
    const policyDigest = await authorityEvidenceDigest([row.mailbox_domain, row.policies]);
    if (membershipDigest !== expected.membershipDigest || policyDigest !== expected.policyDigest)
      return null;
    return {
      epoch,
      subject: row.subject,
      sourceVersion: row.source_version,
      membershipDigest,
      policyDigest,
    };
  };
}

export async function readEnrollmentBody(request: Request, maxBytes: number): Promise<unknown> {
  if (
    request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
  ) {
    return null;
  }
  const text = await readBoundedText(request.body, maxBytes).catch(() => null);
  return text === null ? null : decode(text);
}

export async function enrollmentCheckpointResponse(
  request: Request,
  read: EnrollmentCheckpointRead
): Promise<Response> {
  const requestBody = AuthorityEnrollmentCheckpointSchema.safeParse(
    await readEnrollmentBody(request, 4096)
  );
  if (!requestBody.success) return jsonResponse({ error: 'invalid_request' }, 400);
  try {
    const confirmed = await read(requestBody.data);
    return confirmed === null
      ? jsonResponse({ error: 'checkpoint_not_attested' } satisfies AuthorityEnrollmentRefusal, 409)
      : jsonResponse(confirmed, 200);
  } catch {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '2' });
  }
}
