import { UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import type { UtsDb } from '../../db/client';
import { signInFlows } from '../../db/schema';
import { bytes, col, requireInputs } from '../identity-settlement';

const flow = signInFlows;
const emailChallengeInterval = sql`make_interval(secs => ${UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS})`;

/**
 * The single-use challenge of one native email start: an issued `sign_in` flow row of provider
 * `email` (migration `network_email_sign_in_starts` widened the provider check for exactly this
 * row). The app proves its device over the challenge, and the start consumes the row before it
 * verifies the proof, so a replayed challenge never reaches Apple, Google or Mailgun.
 */
export async function createEmailChallenge(
  tx: UtsDb,
  input: { stateHash: Uint8Array; binderHash: Uint8Array; returnTo: string }
): Promise<void> {
  requireInputs(input.stateHash, input.binderHash, input.returnTo);
  await tx.execute(sql`
    insert into ${flow} (${col(flow.stateHash)}, ${col(flow.provider)}, ${col(flow.binderHash)},
      ${col(flow.intent)}, ${col(flow.returnTo)}, ${col(flow.expiresAt)})
    values (${bytes(input.stateHash)}, 'email', ${bytes(input.binderHash)}, 'sign_in',
      ${input.returnTo}, now() + ${emailChallengeInterval})
  `);
}

/**
 * Consumes the challenge `challenge_id` names with the address's `challenge`, once. False when no
 * issued, unexpired `email` flow matches the pair: the challenge is unknown, used or expired.
 */
export async function consumeEmailChallenge(
  tx: UtsDb,
  input: { stateHash: Uint8Array; binderHash: Uint8Array }
): Promise<boolean> {
  requireInputs(input.stateHash, input.binderHash);
  const { rowCount } = await tx.execute(sql`
    update ${flow} set ${col(flow.status)} = 'consumed', ${col(flow.consumedAt)} = now()
    where ${col(flow.stateHash)} = ${bytes(input.stateHash)}
      and ${col(flow.binderHash)} = ${bytes(input.binderHash)}
      and ${col(flow.provider)} = 'email'
      and ${col(flow.intent)} = 'sign_in'
      and ${col(flow.status)} = 'issued'
      and ${col(flow.expiresAt)} > now()
  `);
  return (rowCount ?? 0) !== 0;
}
