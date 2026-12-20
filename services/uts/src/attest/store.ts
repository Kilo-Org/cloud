import type { UtsAttestationType, UtsEnvironment } from '@kilocode/uts-contracts';
import { z } from 'zod';
import {
  type IdentityStore,
  type IdentityStoreRun,
  type IdentityStoreSession,
  type WaitUntil,
  statementFailure,
  withIdentityStore,
} from '../db/client';
import { countEmailStartPlayDecode } from '../signin/rate-store';

import {
  advanceAppAttestKey,
  claimCodeAttestation,
  readAppAttestKey,
  registerAppAttestKey,
  reservePlayDecode,
  settleCodeAttestation,
} from './statements';

export type ClaimInput = {
  codeHash: Uint8Array;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  dpopJkt: Uint8Array;
  claimId: string;
  /** Null when the request carries no attestation (a retry of an attested exchange). */
  proof: { type: UtsAttestationType; keyId: Uint8Array | null } | null;
};

export type ClaimResult =
  | {
      outcome: 'claimed';
      /** The account of the claimed code's own row; it keys the account's Play decode budget. */
      accountId: string;
      storedKey: { publicKey: Uint8Array; signCount: number } | null;
    }
  | {
      outcome:
        | 'attested'
        | 'proof_required'
        | 'unknown_key'
        | 'busy'
        | 'refused'
        | 'reused'
        | 'invalid_grant';
    };

export type PlayClaimResult = ClaimResult | { outcome: 'budget_exhausted' };

export type SettleInput = {
  environment: UtsEnvironment;
  codeHash: Uint8Array;
  claimId: string;
  result:
    | { kind: 'attested'; publicKey: Uint8Array | null; signCount: number | null }
    | { kind: 'refused'; reason: string }
    | { kind: 'released' };
};

export type SettleOutcome = 'attested' | 'refused' | 'key_known' | 'released' | 'stale';

/** An App Attest key UTS holds: its uncompressed public key and the highest sign counter seen. */
export type AppAttestKey = { publicKey: Uint8Array; signCount: number };

export type AttestationStore = {
  claim(input: ClaimInput): Promise<ClaimResult>;
  /**
   * Claims a Play Integrity code exchange and reserves its decode budget in one transaction.
   * When the claim is not `claimed`, no decode budget is touched. When the budget is spent (or a
   * partial reservation raises SQLSTATE 22012), the transaction rolls the claim back and answers
   * `budget_exhausted`.
   */
  claimPlayDecode(input: ClaimInput, clientIp?: string | null): Promise<PlayClaimResult>;
  settle(input: SettleInput): Promise<SettleOutcome>;
  /**
   * Reserves one Play Integrity decode of a claimed code exchange against its account's, its
   * client network's, and the whole exchange's daily budgets (migration `wave2_audit_schema`).
   * The three reservations are all-or-nothing; false once any is spent. A request without a
   * connecting address counts against the shared unknown-network budget. Reservations are never
   * refunded, so a failed decode still counts. Its transaction commits before Google is asked.
   */
  reservePlayDecode(accountId: string, clientIp?: string | null): Promise<boolean>;
  /**
   * Development without attestation config only: marks the code exempt, so the exchange
   * statement's backstop lets it through. The statement refuses every other environment.
   */
  exempt(input: { environment: UtsEnvironment; codeHash: Uint8Array }): Promise<void>;
  /** The App Attest key an assertion names, or null when UTS holds none. */
  appAttestKey(keyId: Uint8Array): Promise<AppAttestKey | null>;
  /** Stores a verified App Attest key; `key_known` when UTS holds that key id already. */
  registerAppAttestKey(input: {
    keyId: Uint8Array;
    publicKey: Uint8Array;
  }): Promise<'registered' | 'key_known'>;
  /** Advances a registered key's sign counter; false when it did not increase. */
  advanceAppAttestKey(input: { keyId: Uint8Array; signCount: number }): Promise<boolean>;
  /**
   * Counts one Play Integrity decode of the unauthenticated email start against the project-wide
   * daily budget; false once the day's decodes are spent (migration
   * `email_start_play_decode_budget`).
   */
  countEmailStartPlayDecode(): Promise<boolean>;
};

/** Runs `work` with the attestation store of one identity-store connection. */
export type AttestationAccess = {
  <Result>(work: (store: AttestationStore) => Promise<Result>): Promise<Result>;
  /** Ends a request session's held connection before an external Play Integrity HTTP call. */
  release?: () => void;
};

const ExemptRowSchema = z.object({ outcome: z.literal('exempt') });

class PlayDecodeBudgetExhausted extends Error {
  constructor() {
    super('play decode budget exhausted');
  }
}

export function identityStoreAttestations(store: IdentityStore): AttestationStore {
  return {
    claim: input => store.transaction(tx => claimCodeAttestation(tx, input)),
    async claimPlayDecode(input, clientIp) {
      try {
        return await store.transaction(async tx => {
          const claim = await claimCodeAttestation(tx, input);
          if (claim.outcome !== 'claimed') return claim;
          let reserved: boolean;
          try {
            reserved = await reservePlayDecode(tx, claim.accountId, clientIp, false);
          } catch (error) {
            if (statementFailure(error)?.sqlState !== '22012') throw error;
            throw new PlayDecodeBudgetExhausted();
          }
          if (!reserved) throw new PlayDecodeBudgetExhausted();
          return claim;
        });
      } catch (error) {
        if (error instanceof PlayDecodeBudgetExhausted) return { outcome: 'budget_exhausted' };
        throw error;
      }
    },
    settle: input => store.transaction(tx => settleCodeAttestation(tx, input)),
    reservePlayDecode: (accountId, clientIp) =>
      store.drizzle(db => reservePlayDecode(db, accountId, clientIp, true)),
    appAttestKey: keyId => store.drizzle(db => readAppAttestKey(db, keyId)),
    registerAppAttestKey: input => store.drizzle(db => registerAppAttestKey(db, input)),
    advanceAppAttestKey: input => store.drizzle(db => advanceAppAttestKey(db, input)),
    countEmailStartPlayDecode: () => store.drizzle(db => countEmailStartPlayDecode(db)),

    async exempt(input) {
      const row = await store.maybeOne(
        {
          text: 'SELECT * FROM uts.exempt_code_attestation($1, $2)',
          values: [input.environment, input.codeHash],
        },
        ExemptRowSchema
      );
      if (row === null) throw new Error('uts.exempt_code_attestation returned no row');
    },
  };
}

/**
 * Each call opens one identity-store connection for its work and closes it in the background,
 * unless the request session is in a reuse scope, where sequential operations share its client.
 */
export function attestationAccess(
  connectionString: string,
  context: WaitUntil,
  session?: IdentityStoreSession
): AttestationAccess {
  const run: IdentityStoreRun =
    session === undefined
      ? work => withIdentityStore(connectionString, context, work)
      : session.access;
  const access: AttestationAccess = work => run(store => work(identityStoreAttestations(store)));
  if (session !== undefined) access.release = () => session.release();
  return access;
}
