import {
  AuthorityImportAdmissionRequestSchema,
  AuthorityImportFinalizationSchema,
  AuthorityImportReceiptRequestSchema,
  AuthorityImportReceiptSchema,
  SourceVersionSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { jsonResponse } from '../responses';
import { enrollmentCohort, readEnrollmentBody } from './enrollment-checkpoint';

export type EnrollmentImportHandler = (
  request: Request,
  action: 'admission' | 'finalization' | 'receipt',
  workload: string
) => Promise<Response>;

const Accepted = z.object({ accepted: z.boolean() });
const noStore = { 'Cache-Control': 'no-store' };
const StoredReceipt = AuthorityImportReceiptSchema.extend({
  sourceVersion: z.bigint().transform(Number).pipe(SourceVersionSchema),
});

export function enrollmentImportHandler(
  env: Env,
  context: WaitUntil,
  config: UtsConfig
): EnrollmentImportHandler | null {
  const cohort = enrollmentCohort(env);
  const binding = identityStoreBinding(env);
  if (!cohort || binding.kind !== 'ready' || config.environment === 'development') return null;

  return async (request, action, workload) => {
    if (workload !== 'web') return jsonResponse({ error: 'insufficient_scope' }, 403, noStore);
    const body = await readEnrollmentBody(request, action === 'admission' ? 65_536 : 4096);
    try {
      if (action === 'finalization') {
        const parsed = AuthorityImportFinalizationSchema.safeParse(body);
        if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400, noStore);
        const ref = parsed.data;
        const finalized =
          ref.epoch === cohort.epoch &&
          cohort.subjects.has(ref.subject) &&
          (await withIdentityStore(binding.connectionString, context, store =>
            store.maybeOne(
              {
                text: 'SELECT uts.finalize_enrolled_bulk_import($1, $2, $3, $4, $5, $6, $7) AS accepted',
                values: [
                  config.environment,
                  workload,
                  ref.subject,
                  ref.epoch,
                  ref.sourceVersion,
                  ref.requestId,
                  ref.receiptDigest,
                ],
              },
              Accepted
            )
          ));
        return finalized && finalized.accepted
          ? jsonResponse(ref, 200, noStore)
          : jsonResponse({ error: 'enrollment_not_finalized' }, 409, noStore);
      }

      if (action === 'receipt') {
        const parsed = AuthorityImportReceiptRequestSchema.safeParse(body);
        if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400, noStore);
        const receipt = await withIdentityStore(binding.connectionString, context, store =>
          store.maybeOne(
            {
              text: `SELECT subject, epoch,
                source_version AS "sourceVersion",
                snapshot_digest AS "snapshotDigest",
                applied
              FROM uts.read_enrolled_bulk_import($1, $2)`,
              values: [config.environment, parsed.data.subject],
            },
            StoredReceipt
          )
        );
        return jsonResponse(
          receipt ? { kind: 'present', receipt } : { kind: 'absent' },
          200,
          noStore
        );
      }

      const parsed = AuthorityImportAdmissionRequestSchema.safeParse(body);
      if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400, noStore);
      const results = await withIdentityStore(binding.connectionString, context, async store => {
        const results = [];
        for (const ref of parsed.data.admissions) {
          const admitted =
            ref.epoch === cohort.epoch &&
            cohort.subjects.has(ref.subject) &&
            (await store.maybeOne(
              {
                text: 'SELECT uts.reserve_enrolled_bulk_import($1, $2, $3, $4, $5, $6) AS accepted',
                values: [
                  config.environment,
                  workload,
                  ref.subject,
                  ref.epoch,
                  ref.sourceVersion,
                  ref.snapshotDigest,
                ],
              },
              Accepted
            ));
          results.push({ ...ref, outcome: admitted && admitted.accepted ? 'admitted' : 'refused' });
        }
        return results;
      });
      return jsonResponse({ results }, 200, noStore);
    } catch {
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        ...noStore,
        'Retry-After': '2',
      });
    }
  };
}
