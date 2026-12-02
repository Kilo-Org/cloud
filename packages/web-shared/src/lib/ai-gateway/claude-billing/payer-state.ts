import 'server-only';
import { z } from 'zod';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { KiloOrganizationIdSchema } from '@kilocode/usage-contracts';
import { db, isUSRegion } from '@kilocode/web-shared/lib/drizzle';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import {
  STS_WEB_CLAUDE_BILLING_PAYER_STATE_READ,
  webInternalSenderCredential,
} from '@kilocode/web-shared/lib/web-internal-sts';
import {
  claudeBillingEffectiveConnection,
  getGrantedClaudeBillingConnection,
  type ClaudeBillingOwner,
} from './store';
import { claudeBillingOwnerMatches } from './owner';
import { fetchClaudeWithRetry } from '@kilocode/web-shared/lib/auth/claude/http';

/**
 * The owner a pending link completes and the owner of the internal payer-state
 * wire between the gateway and the web app. The two deployments release
 * separately, so each side reads the other's previous release: an organization
 * owner arrives with fields this release no longer names, and parsing ignores
 * them.
 */
export const ClaudeBillingOwnerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('personal'), kiloUserId: z.string().min(1) }),
  z.object({ kind: z.literal('organization'), organizationId: KiloOrganizationIdSchema }),
]) satisfies z.ZodType<ClaudeBillingOwner>;

export const ClaudeBillingPayerStateSchema = z.object({
  status: z.enum(ClaudeBillingConnectionStatus),
  user_profile_id: z.string().min(1),
  connected_at: z.iso.datetime().nullable(),
  /**
   * The person a personal row belongs to, null for an organization row. The
   * cross-region read requires the requesting person for a personal owner and
   * null for an organization owner.
   */
  kilo_user_id: z.string().nullable().optional(),
  /**
   * The organization an organization row belongs to, null for a personal row.
   * The cross-region read requires the requested organization for an
   * organization owner, and null or absent for a personal owner.
   */
  organization_id: KiloOrganizationIdSchema.nullable().optional(),
  /** The person who linked it last; every release since #10300 answers with it. */
  created_by: z.string().min(1).optional(),
});
export type ClaudeBillingPayerState = z.infer<typeof ClaudeBillingPayerStateSchema>;
const responseSchema = z.object({ connection: ClaudeBillingPayerStateSchema.nullable() });

export function claudeBillingPayerState(
  row: ClaudeBillingConnectionRow | null
): ClaudeBillingPayerState | null {
  return row
    ? {
        status: row.status,
        user_profile_id: row.user_profile_id,
        connected_at: row.connected_at ? new Date(row.connected_at).toISOString() : null,
        kilo_user_id: row.kilo_user_id,
        organization_id: row.organization_id,
        created_by: row.created_by,
      }
    : null;
}

/**
 * A successful read whose reply does not satisfy the payer-state wire contract. The two
 * deployments release separately, so a reply outside the contract names a release mismatch
 * rather than a transient condition; the router refuses the request instead of offering a retry.
 */
export class ClaudeBillingPayerStateParseError extends Error {
  constructor() {
    super('Claude payer-state reply did not satisfy its contract');
    this.name = 'ClaudeBillingPayerStateParseError';
  }
}

/** The longest the payer-state read, which precedes the LLM call, waits for a cold STS mint. */
export const PAYER_STATE_TOKEN_WAIT_MS = 2_000;

export async function getAuthoritativeClaudeBillingState(
  owner: ClaudeBillingOwner
): Promise<ClaudeBillingPayerState | null> {
  // A stale absent row would switch payer after connect. Read the primary in
  // Frankfurt; SFO delegates there without holding a cross-region pool connection.
  if (!isUSRegion()) {
    const granted = await getGrantedClaudeBillingConnection(owner, db);
    return claudeBillingPayerState(granted ? claudeBillingEffectiveConnection(granted) : null);
  }
  // `WEB_INTERNAL_SENDER_AUTH`: the internal secret unless set to `sts`, then a
  // `web:claude-billing.payer-state.read` STS token. A held token is a memory read. A cold
  // instance waits for one mint, bounded so a slow STS still fails retryably, instead of refusing
  // every request that arrives before its first token.
  const credential = await webInternalSenderCredential(STS_WEB_CLAUDE_BILLING_PAYER_STATE_READ, {
    legacySecret: readInternalApiSecret,
    tokenWait: PAYER_STATE_TOKEN_WAIT_MS,
  });
  if (credential.kind === 'unavailable') {
    throw new Error(
      credential.reason === 'token_not_held' || credential.reason === 'token_unavailable'
        ? 'Claude payer-state token is unavailable; retry'
        : 'Claude payer-state authentication is not configured'
    );
  }
  const payerStateUrl = parseInternalServiceEndpoint(
    APP_URL,
    '/api/internal/claude-billing/payer-state'
  );
  if (!payerStateUrl) throw new Error('Claude payer-state endpoint is not configured');
  const response = await fetchClaudeWithRetry(
    payerStateUrl.toString(),
    async () => ({
      method: 'POST',
      headers: { 'content-type': 'application/json', [credential.header]: credential.value },
      body: JSON.stringify(owner),
      cache: 'no-store',
    }),
    status => status === 429 || status >= 500,
    AbortSignal.timeout(15_000)
  );
  if (!response.ok) throw new Error(`Claude payer-state read failed with HTTP ${response.status}`);
  const body: unknown = await response.json();
  const reply = responseSchema.safeParse(body);
  if (!reply.success) throw new ClaudeBillingPayerStateParseError();
  const { connection } = reply.data;
  if (!connection || !claudeBillingOwnerMatches(connection, owner)) return null;
  return connection;
}
