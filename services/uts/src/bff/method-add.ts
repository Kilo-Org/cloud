import { KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { accounts, gatePasses } from '../db/schema';
import type { OrgAuthority } from '../sso-authority/ports';
import { writeSignInAudit } from '../signin/store-effects';
import {
  classifyBrowserSession,
  recentSignInInterval,
  webSessionStateWithAssertion,
} from './session-queries';
import type { MethodAddInput, MethodAddResult } from './store';

const OpenedPassSchema = z.object({ id: z.uuid(), expires_at: z.string() });

/**
 * Opens the Tier A `method_add` pass a `kilo-web` link start needs, for the live session the handle
 * names. `kilo-web` verified the emailed change code of this very browser session before it called
 * (`email_code`), and the session is live and current right now (`recent_sign_in` for this pass's
 * ten-minute window). One statement classifies the session and spends the assertion, matching mint's check order:
 * a held account answers retryably first, then an invalid/ended session, then an assertion replay.
 * Only Web-managed (`imported_at IS NOT NULL`) accounts are admitted here.
 */
export async function openWebMethodAdd(
  tx: UtsDb,
  input: MethodAddInput,
  sessionSso?: OrgAuthority | null
): Promise<MethodAddResult> {
  const { state, proofAccepted, connectionLive } = await webSessionStateWithAssertion(
    tx,
    input.handleHash,
    input.assertion,
    sessionSso
  );
  const admission = classifyBrowserSession(state);
  if (admission === 'held') {
    return { outcome: 'temporarily_unavailable' };
  }
  // Check session liveness before assertion replay: `webSessionStateWithAssertion` only spends
  // the client-assertion proof when the session is live and active, so checking replay first would
  // misclassify ended, revoked, or unknown handles as `assertion_replay` (`invalid_client`).
  if (admission !== 'active' || state === undefined || !connectionLive) {
    return { outcome: 'invalid_session' };
  }
  if (!proofAccepted) return { outcome: 'assertion_replay' };
  const live = state.session;
  // Only Web-managed (`imported_at IS NOT NULL`) accounts use kilo-web's emailed-code gate;
  // UTS-native accounts must pass UTS's own issuer Tier A gate (recent strongest-method sign-in).
  const [account] = await tx
    .select({ importedAt: accounts.importedAt })
    .from(accounts)
    .where(eq(accounts.id, live.accountId));
  if (account?.importedAt == null) {
    return { outcome: 'invalid_session' };
  }
  const g = gatePasses;
  const {
    rows: [row],
  } = await tx.execute(sql`
    insert into ${g} (account_id, browser_session_id, tier, action, satisfied_by, expires_at)
    values (${live.accountId}, ${live.id}, 'a', 'method_add',
      array['recent_sign_in', 'email_code']::uts.gate_check[], now() + ${recentSignInInterval})
    returning id, expires_at::text
  `);
  const pass = OpenedPassSchema.parse(row);
  // The same event the issuer's own Tier A gate writes, naming the client that vouched for the code.
  await writeSignInAudit(
    tx,
    input.environment,
    'ai.kilo.uts.gate.passed',
    3001,
    99,
    'success',
    null,
    live.accountId,
    {
      action: 'method_add',
      tier: 'a',
      gateChecks: ['recent_sign_in', 'email_code'],
      gatePassId: pass.id,
      sessionId: live.id,
      clientId: KILO_WEB_CLIENT_ID,
      provider: input.provider,
    }
  );
  return {
    outcome: 'opened',
    gatePassId: pass.id,
    sessionId: live.id,
    accountId: live.accountId,
    expiresAt: new Date(pass.expires_at),
  };
}
