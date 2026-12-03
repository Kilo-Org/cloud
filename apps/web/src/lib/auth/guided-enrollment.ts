import 'server-only';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  AccountImportRequestSchema,
  createUtsAccountOperator,
  GuidedResumeFormSchema,
} from '@kilocode/uts-contracts';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { loadGuidedUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import {
  attachBrowserEnrollment,
  readBrowserContinuation,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { createOrUpdateUser } from '@/lib/user';
import { guidedUtsConnection, prepareGuidedResume } from './guided-migration-client';
import type { LegacyBrowserFacts } from './legacy-browser-attempt';

const enrollmentSchema = z.object({
  enrollment: z.object({
    snapshot: AccountImportRequestSchema,
    resumeToken: GuidedResumeFormSchema.shape.resume_token,
  }),
});

/** The enrollment a receipt carries, only when it names the account the receipt created. */
export function readEnrollmentState(proof: BrowserContinuation) {
  const state = enrollmentSchema.safeParse(proof.facts).data?.enrollment;
  return state?.snapshot.app_user_id === proof.user_id ? state : undefined;
}

export type GuidedEnrollmentResult =
  | {
      status: 'completed';
      userId: string;
      /** The Web app's own interrupted authorization the issuer will resume, when there is one. */
      webAuthorizationState?: string;
    }
  | { status: 'refused' | 'unavailable' };

/**
 * A new account from a verified email proof of the guided "Create an account" step. The account
 * and its enrollment (the exact UTS import snapshot and a resume token) are created in one
 * transaction and attached to the receipt, so a retry after any later failure continues with the
 * same subject and never creates a second account. The account is then imported to UTS and the
 * issuer flow is prepared to resume as that subject.
 */
export async function completeGuidedEnrollment({
  receipt,
  proof,
  facts,
  headers,
  attempt,
  flow,
}: {
  receipt: string;
  proof: BrowserContinuation;
  facts: LegacyBrowserFacts;
  headers: Headers;
  attempt: string;
  flow: string | null;
}): Promise<GuidedEnrollmentResult> {
  const connection = guidedUtsConnection();
  if (!connection) return { status: 'unavailable' };
  const account = facts.account;
  const confirmedPrimaryEmail = getDeliveredEmailAddress(account.google_user_email);
  const options = { replacements: [], confirmedPrimaryEmail };
  let state = readEnrollmentState(proof);
  if (!state) {
    if (proof.user_id !== null) return { status: 'refused' };
    let refused = false;
    try {
      const result = await createOrUpdateUser(
        account,
        undefined,
        false,
        headers,
        undefined,
        undefined,
        true,
        undefined,
        {
          attachNewAccount: async (user, tx) => {
            const review = await loadGuidedUtsAccountSnapshot(user.id, options, tx);
            if (review.outcome !== 'snapshot')
              throw new Error('New enrollment snapshot is unavailable');
            await attachBrowserEnrollment(tx, proof, user.id, {
              ...facts,
              enrollment: {
                snapshot: review.snapshot,
                resumeToken: randomBytes(32).toString('base64url'),
              },
            });
          },
        }
      );
      refused =
        !result.success && result.error !== 'SIGNUP-UNAVAILABLE' && result.error !== 'SYSTEM_ERROR';
    } catch {
      // A failure after commit must be reconciled from the receipt, not by finding a user by email.
    }
    const persisted = await readBrowserContinuation(receipt, 'legacy_sign_in');
    if (persisted) state = readEnrollmentState(persisted);
    if (!state) return { status: refused ? 'refused' : 'unavailable' };
  }
  const subject = state.snapshot.app_user_id;
  const current = await loadGuidedUtsAccountSnapshot(subject, options);
  if (current.outcome !== 'snapshot' || !isDeepStrictEqual(current.snapshot, state.snapshot)) {
    return { status: 'refused' };
  }
  // A new email account has no stronger method for an exact replay attestation, and the issuer
  // rejects that request for an email-only snapshot. The enrollment was attached to this verified
  // proof in the transaction that created the account, and the stored snapshot still matches the
  // current account above, so an existing import of this subject can only be this enrollment's.
  const imported = await createUtsAccountOperator(connection).importAccount(state.snapshot);
  if (imported.outcome === 'unavailable' || imported.outcome === 'retry_later') {
    return { status: 'unavailable' };
  }
  if (imported.outcome !== 'imported' && imported.outcome !== 'already_imported') {
    return { status: 'refused' };
  }
  if (flow === null) return { status: 'completed', userId: subject };
  const prepared = await prepareGuidedResume({
    flow_id: flow,
    intent_id: attempt,
    app_user_id: subject,
    resume_token: state.resumeToken,
    kind: 'mailbox',
  });
  if (prepared?.status === 'prepared') {
    return {
      status: 'completed',
      userId: subject,
      ...(prepared.web_authorization_state === undefined
        ? {}
        : { webAuthorizationState: prepared.web_authorization_state }),
    };
  }
  return { status: prepared?.status === 'denied' ? 'refused' : 'unavailable' };
}
