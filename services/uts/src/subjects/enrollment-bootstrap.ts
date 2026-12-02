import {
  AuthorityBootstrapRequestSchema,
  type AuthorityBootstrapReceipt,
  type AuthorityBootstrapRequest,
  UTS_AUTHORITY_ENROLLMENT_MAX_AGE_MS,
  authorityEvidenceDigest,
  bootstrapReceiptDigest,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { jsonResponse } from '../responses';
import { enrollmentCohort, readEnrollmentBody } from './enrollment-checkpoint';

export type EnrollmentBootstrapRecord = (
  request: AuthorityBootstrapRequest
) => Promise<AuthorityBootstrapReceipt | null>;

const Recorded = z.object({ recorded: z.boolean() });

export function enrollmentBootstrapRecord(
  env: Env,
  context: WaitUntil,
  config: UtsConfig
): EnrollmentBootstrapRecord | null {
  if (env.UTS_AUTHORITY_BOOTSTRAP_MODE !== 'on' || config.environment === 'development')
    return null;
  const cohort = enrollmentCohort(env);
  const binding = identityStoreBinding(env);
  if (!cohort || binding.kind !== 'ready') return null;
  return async request => {
    if (
      request.environment !== config.environment ||
      request.epoch !== cohort.epoch ||
      !cohort.subjects.has(request.subject)
    )
      return null;
    const { memberships, policies, mailboxDomain, ...reference } = request;
    const expiresAt = reference.issuedAt + UTS_AUTHORITY_ENROLLMENT_MAX_AGE_MS;
    if (Date.now() >= expiresAt || reference.issuedAt > Date.now()) return null;
    const [membershipDigest, policyDigest] = await Promise.all([
      authorityEvidenceDigest(memberships),
      authorityEvidenceDigest([mailboxDomain, policies]),
    ]);
    if (membershipDigest !== reference.membershipDigest || policyDigest !== reference.policyDigest)
      return null;
    const receiptBody = { ...reference, kind: 'web_authority_bootstrap_v1', expiresAt } as const;
    const receipt = { ...receiptBody, receiptDigest: await bootstrapReceiptDigest(receiptBody) };
    const result = await withIdentityStore(
      binding.connectionString,
      context,
      store =>
        store.maybeOne(
          {
            text: 'SELECT uts.record_web_authority_bootstrap($1, $2, $3, $4) AS recorded',
            values: [
              JSON.stringify(receipt),
              mailboxDomain,
              JSON.stringify(memberships),
              JSON.stringify(policies),
            ],
          },
          Recorded
        ),
      { connectionTimeoutMillis: 2_000 }
    );
    return result?.recorded === true && Date.now() < expiresAt ? receipt : null;
  };
}

export async function enrollmentBootstrapResponse(
  request: Request,
  record: EnrollmentBootstrapRecord
) {
  const body = AuthorityBootstrapRequestSchema.safeParse(await readEnrollmentBody(request, 65_536));
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  try {
    const receipt = await record(body.data);
    return receipt === null
      ? jsonResponse({ error: 'bootstrap_not_attested' }, 409)
      : jsonResponse(receipt, 200);
  } catch {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '2' });
  }
}
