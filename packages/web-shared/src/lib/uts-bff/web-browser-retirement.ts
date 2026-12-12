import 'server-only';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { web_browser_authorities, web_browser_continuations } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { BrowserSessionSetup } from './browser-session';
import { MAX_RETIRED_HANDLES } from './browser-session-config';
import { readBrowserCohortKeyring } from './web-browser-cohort-key';

const RETIREMENT_PREFIX = 'uts-session-retirement:';
const RETIREMENT_LEASE_MS = 60_000;
const MAX_SESSION_AGE_MS = 30 * 24 * 60 * 60_000;
const MAX_PENDING_PER_RUN = 12;
const sealedSchema = z.strictObject({
  iv: z.string().length(16),
  tag: z.string().length(22),
  ciphertext: z.string().min(1).max(1024),
});
export { MAX_RETIRED_HANDLES };
const handlesSchema = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{43}$/))
  .min(1)
  .max(MAX_RETIRED_HANDLES);

export type BrowserSessionRetirement = {
  environment: BrowserSessionSetup['environment'];
  generation: string;
  sealed: z.infer<typeof sealedSchema>;
};

function receiptId(generation: string): string {
  return `${RETIREMENT_PREFIX}${generation}`;
}

function retirementKey(secret: string) {
  return createHmac('sha256', secret).update('kilo-web session retirement encryption v1').digest();
}

function authenticatedContext(environment: string, id: string) {
  return Buffer.from(`${environment}\0${id}`);
}

export async function prepareBrowserSessionRetirement(
  environment: BrowserSessionSetup['environment'],
  generation: string,
  handles: readonly string[]
): Promise<BrowserSessionRetirement> {
  const iv = randomBytes(12);
  const { active } = await readBrowserCohortKeyring();
  const cipher = createCipheriv('aes-256-gcm', retirementKey(active), iv);
  cipher.setAAD(authenticatedContext(environment, receiptId(generation)));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(handlesSchema.parse(handles)), 'utf8'),
    cipher.final(),
  ]);
  return {
    environment,
    generation,
    sealed: {
      iv: iv.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
    },
  };
}

export async function storeBrowserSessionRetirement(
  tx: DrizzleTransaction,
  retirement: BrowserSessionRetirement
): Promise<void> {
  const { environment, generation, sealed } = retirement;
  const id = receiptId(generation);
  const now = Date.now();
  const expiresAt = new Date(now + MAX_SESSION_AGE_MS).toISOString();
  // This anchor cannot be addressed by a browser cookie: its key is not a binding hash.
  await tx.insert(web_browser_authorities).values({
    binding_hash: id,
    generation,
    state: 'ended',
    expires_at: expiresAt,
    binding_expires_at: expiresAt,
  });
  await tx.insert(web_browser_continuations).values({
    proof_hash: id,
    binding_hash: id,
    generation,
    kind: 'uts_start',
    expires_at: expiresAt,
    facts: { environment, sealed, retryAt: new Date(now).toISOString() },
  });
}

const retirementFacts = z.strictObject({
  environment: z.string(),
  sealed: sealedSchema,
  retryAt: z.iso.datetime(),
});

/** The sealed handles, or null for a receipt that opens but can never be reconciled. */
function openRetirement(
  facts: z.infer<typeof retirementFacts>,
  id: string,
  keys: readonly Buffer[]
): string[] | null {
  const { environment, sealed } = facts;
  const context = authenticatedContext(environment, id);
  const iv = Buffer.from(sealed.iv, 'base64url');
  const tag = Buffer.from(sealed.tag, 'base64url');
  const ciphertext = Buffer.from(sealed.ciphertext, 'base64url');
  for (const key of keys) {
    let plain: string;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(context);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      // The other retained key may have sealed this receipt.
      continue;
    }
    // An authentic receipt whose plaintext is not JSON can never be reconciled; it is discarded
    // rather than leased again forever.
    let parsed: unknown;
    try {
      parsed = JSON.parse(plain);
    } catch {
      return null;
    }
    return handlesSchema.safeParse(parsed).data ?? null;
  }
  throw new Error('Retirement receipt could not be opened');
}

export async function reconcileBrowserSessionRetirements(
  setup: BrowserSessionSetup,
  generation?: string
): Promise<void> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const rows = await db.transaction(async tx => {
    const candidates = await tx
      .select({ id: web_browser_continuations.proof_hash, facts: web_browser_continuations.facts })
      .from(web_browser_continuations)
      .where(
        and(
          generation === undefined
            ? sql`starts_with(${web_browser_continuations.proof_hash}, ${RETIREMENT_PREFIX})`
            : eq(web_browser_continuations.proof_hash, receiptId(generation)),
          gt(web_browser_continuations.expires_at, nowIso),
          sql`${web_browser_continuations.facts}->>'environment' = ${setup.environment}`,
          sql`${web_browser_continuations.facts}->>'retryAt' <= ${nowIso}`
        )
      )
      .orderBy(sql`${web_browser_continuations.facts}->>'retryAt'`)
      .limit(generation === undefined ? MAX_PENDING_PER_RUN : 1)
      .for('update', { skipLocked: true });
    if (candidates.length > 0) {
      const retryAt = new Date(now + RETIREMENT_LEASE_MS).toISOString();
      await tx
        .update(web_browser_continuations)
        .set({
          facts: sql`jsonb_set(${web_browser_continuations.facts}, '{retryAt}', to_jsonb(${retryAt}::text))`,
        })
        .where(
          inArray(
            web_browser_continuations.proof_hash,
            candidates.map(candidate => candidate.id)
          )
        );
    }
    return candidates;
  });
  if (rows.length === 0) return;
  const { active, previous } = await readBrowserCohortKeyring();
  const keys =
    previous === undefined || previous === active
      ? [retirementKey(active)]
      : [retirementKey(active), retirementKey(previous)];
  const RETIREMENT_CONCURRENCY = 4;
  const retiredIds: string[] = [];
  for (let start = 0; start < rows.length; start += RETIREMENT_CONCURRENCY) {
    await Promise.all(
      rows.slice(start, start + RETIREMENT_CONCURRENCY).map(async ({ id, facts }) => {
        try {
          const parsed = retirementFacts.safeParse(facts);
          const handles = parsed.success ? openRetirement(parsed.data, id, keys) : null;
          // A malformed receipt can never end a session; re-leasing it would only crowd out the
          // receipts that can, every run until it expires.
          const outcomes = await Promise.all(
            (handles ?? []).map(handle => setup.client.endSession(handle))
          );
          const retired = outcomes.every(
            outcome => outcome.kind === 'ok' || outcome.kind === 'invalid_session'
          );
          if (retired) retiredIds.push(id);
        } catch {
          warnExceptInTest('Could not reconcile a replaced UTS browser session');
        }
      })
    );
  }
  if (retiredIds.length > 0) {
    try {
      await db
        .delete(web_browser_authorities)
        .where(inArray(web_browser_authorities.binding_hash, retiredIds));
    } catch {
      // Fall back to per-receipt delete isolation on a transient batch failure so surviving
      // receipts still clean up and the cron returns 204 instead of aborting the batch.
      for (const id of retiredIds) {
        try {
          await db
            .delete(web_browser_authorities)
            .where(eq(web_browser_authorities.binding_hash, id));
        } catch {
          warnExceptInTest('Could not delete a reconciled UTS browser retirement receipt');
        }
      }
    }
  }
}
