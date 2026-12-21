import { type NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { and, eq, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { user_activity_tokens } from '@kilocode/db/schema';
import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { lockActivityToken } from '@/lib/activity-token-lock';
import { authenticateHomeWidget } from '@/lib/auth/home-widget-credential';
import { homeWidgetJson, homeWidgetRequest } from '@/lib/home-widget-http';
import { canonicalizeApnsDeviceToken } from '@/lib/apns-device-token';
import {
  canonicalizeStoredActivityTokens,
  storedActivityTokenMatches,
  widgetRetirementSession,
} from '@/lib/activity-token-store';

const bodySchema = z
  .object({
    token: z.string().regex(/^[a-fA-F0-9]{32,512}$/),
    enabled: z.boolean(),
    // The widget's per-installation operation counter. It orders a re-add after
    // a retirement; deployed legacy clients send none.
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();

type WidgetOwnershipRow = {
  grantId: string | null;
  grantRevision: number | null;
  operationSequence: number;
  retiredAt: string | null;
};

function hasNewerGrantRevision(
  grantRevision: number | null,
  rowGrantRevision: number | null
): boolean {
  if (grantRevision === null) return false;
  return rowGrantRevision === null || rowGrantRevision < grantRevision;
}

function rowAllowsClaim(
  row: WidgetOwnershipRow,
  grantId: string | null,
  grantRevision: number | null,
  sequence: number
): boolean {
  if (grantId === null) {
    return (
      row.grantId === null &&
      (row.retiredAt === null
        ? row.operationSequence <= sequence
        : row.operationSequence < sequence)
    );
  }
  if (row.grantId === null) return true;
  if (row.grantId === grantId) {
    return row.retiredAt === null
      ? row.operationSequence <= sequence
      : row.operationSequence < sequence;
  }
  return hasNewerGrantRevision(grantRevision, row.grantRevision);
}

function rowAllowsRetire(
  row: WidgetOwnershipRow,
  grantId: string | null,
  grantRevision: number | null,
  sequence: number
): boolean {
  if (grantId === null) {
    return row.grantId === null && row.operationSequence <= sequence;
  }
  if (row.grantId === grantId) return row.operationSequence <= sequence;
  if (row.grantId === null) return true;
  return hasNewerGrantRevision(grantRevision, row.grantRevision);
}

/** Bounded, widget-only registration. Account and organization come solely from the verified credential. */
export async function POST(request: NextRequest) {
  return homeWidgetRequest(async signal => {
    const principal = await authenticateHomeWidget(request.headers);
    const text = await request.text();
    if (text.length > 2048) throw new TRPCError({ code: 'BAD_REQUEST' });
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new TRPCError({ code: 'BAD_REQUEST' });
    }
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) throw new TRPCError({ code: 'BAD_REQUEST' });
    const token = canonicalizeApnsDeviceToken(parsed.data.token);
    const { enabled } = parsed.data;
    const sequence = parsed.data.sequence;
    const grantId = principal.grantId;
    // Only the legacy credential binds no grant; every UTS-authorized widget carries one.
    const legacyCredential = grantId === null;
    const grantRevision = principal.grantRevision;
    const grantExpiresAt =
      principal.grantExpiresAt === null
        ? null
        : new Date(principal.grantExpiresAt * 1000).toISOString();
    const orgPredicate =
      principal.organizationId === null
        ? isNull(user_activity_tokens.organization_id)
        : eq(user_activity_tokens.organization_id, principal.organizationId);
    // A different grant needs a strictly newer issuer revision; the same grant needs a
    // newer operation once the row was retired. A legacy credential owns only legacy rows.
    const newerGrant =
      grantRevision === null
        ? sql`false`
        : or(
            isNull(user_activity_tokens.grant_revision),
            lt(user_activity_tokens.grant_revision, grantRevision)
          );
    // The DB write cannot be cancelled once sent; never start it after a 504.
    signal.throwIfAborted();

    // A deployed legacy client sends no sequence and holds the legacy credential: keep its
    // old scoped write on legacy rows only. A UTS-authorized widget must never reach that
    // unbound write, because its registration would lose the verified grant provenance.
    if (sequence === undefined) {
      if (!legacyCredential) throw new TRPCError({ code: 'BAD_REQUEST' });
      if (!enabled) {
        await db
          .delete(user_activity_tokens)
          .where(
            and(
              storedActivityTokenMatches(token),
              eq(user_activity_tokens.user_id, principal.userId),
              eq(user_activity_tokens.kind, 'ios_widget'),
              orgPredicate,
              isNull(user_activity_tokens.grant_id)
            )
          );
      } else {
        await db.transaction(async tx => {
          await lockActivityToken(tx, token);
          // The token never splits between accounts: another account's Live Activity
          // row keeps it. Another account's widget row is reassigned on account switch.
          const [foreign] = await tx
            .select({ id: user_activity_tokens.id })
            .from(user_activity_tokens)
            .where(
              and(
                storedActivityTokenMatches(token),
                ne(user_activity_tokens.user_id, principal.userId),
                ne(user_activity_tokens.kind, 'ios_widget')
              )
            )
            .limit(1);
          if (foreign) throw new TRPCError({ code: 'CONFLICT' });
          await canonicalizeStoredActivityTokens(tx, token, {
            foldWidgetSessions: true,
            widgetRetirementUserId: principal.userId,
          });
          // The lock wait can outlast the deadline; a request that already answered
          // 504 rolls back instead of rebinding the token.
          signal.throwIfAborted();
          const registered = await tx
            .insert(user_activity_tokens)
            .values({
              token,
              user_id: principal.userId,
              organization_id: principal.organizationId,
              kind: 'ios_widget',
              platform: 'ios',
              // A WidgetKit row is never stamped with a delivery grant.
              uts_sid: null,
            })
            .onConflictDoUpdate({
              target: [user_activity_tokens.token, user_activity_tokens.session_id],
              set: {
                user_id: principal.userId,
                organization_id: principal.organizationId,
                updated_at: sql`now()`,
                superseded_at: null,
                uts_sid: null,
              },
              setWhere: and(
                eq(user_activity_tokens.kind, 'ios_widget'),
                isNull(user_activity_tokens.grant_id)
              ),
            })
            .returning({ id: user_activity_tokens.id });
          if (registered.length === 0) throw new TRPCError({ code: 'CONFLICT' });
        });
      }
      return homeWidgetJson({ success: true, scopeKey: buildOpaqueScopeKey(principal) });
    }

    if (!enabled) {
      // Retire, never delete, and write the tombstone even when no row exists: a delayed
      // registration that reaches the database first cannot leave an active row behind. A
      // strictly newer grant supersedes an older owner's row with its own provenance.
      const canRetire =
        grantId === null
          ? and(
              isNull(user_activity_tokens.grant_id),
              lte(user_activity_tokens.operation_sequence, sequence)
            )
          : or(
              isNull(user_activity_tokens.grant_id),
              and(
                eq(user_activity_tokens.grant_id, grantId),
                lte(user_activity_tokens.operation_sequence, sequence)
              ),
              and(
                isNotNull(user_activity_tokens.grant_id),
                ne(user_activity_tokens.grant_id, grantId),
                newerGrant
              )
            );
      await db.transaction(async tx => {
        await lockActivityToken(tx, token);
        // Never mutate or delete another account's Live Activity row, and never
        // plant a widget tombstone on a token another account follows a session with.
        const [foreign] = await tx
          .select({ id: user_activity_tokens.id })
          .from(user_activity_tokens)
          .where(
            and(
              storedActivityTokenMatches(token),
              ne(user_activity_tokens.user_id, principal.userId),
              ne(user_activity_tokens.kind, 'ios_widget')
            )
          )
          .limit(1);
        if (foreign) {
          signal.throwIfAborted();
          // Fold only this principal's widget spellings; the foreign row stays untouched.
          const folded = await canonicalizeStoredActivityTokens(tx, token, {
            userId: principal.userId,
            kind: 'ios_widget',
            preserveSpelling: true,
            foldWidgetSessions: true,
            widgetRetirementUserId: principal.userId,
          });
          signal.throwIfAborted();
          if (folded > 0) {
            await tx
              .update(user_activity_tokens)
              .set({
                organization_id: principal.organizationId,
                grant_id: grantId,
                grant_revision: grantRevision,
                grant_expires_at: grantExpiresAt,
                retired_at: sql`now()`,
                operation_sequence: sequence,
                uts_sid: null,
              })
              .where(
                and(
                  storedActivityTokenMatches(token),
                  eq(user_activity_tokens.user_id, principal.userId),
                  eq(user_activity_tokens.kind, 'ios_widget'),
                  canRetire
                )
              )
              .returning({ id: user_activity_tokens.id });
            return;
          }
          // No principal widget row exists yet: record this retirement sequence so a
          // delayed enable cannot take the token later. The retirement stays under the
          // principal's own session key so a later write for another account cannot replace it.
          await tx.insert(user_activity_tokens).values({
            token,
            session_id: widgetRetirementSession(principal.userId),
            user_id: principal.userId,
            organization_id: principal.organizationId,
            kind: 'ios_widget',
            platform: 'ios',
            grant_id: grantId,
            grant_revision: grantRevision,
            grant_expires_at: grantExpiresAt,
            operation_sequence: sequence,
            retired_at: sql`now()`,
            uts_sid: null,
          });
          return;
        }
        await canonicalizeStoredActivityTokens(tx, token, {
          foldWidgetSessions: true,
          widgetRetirementUserId: principal.userId,
        });
        signal.throwIfAborted();
        const scopedSession = widgetRetirementSession(principal.userId);
        const [scopedTombstone] = await tx
          .select({
            id: user_activity_tokens.id,
            grantId: user_activity_tokens.grant_id,
            grantRevision: user_activity_tokens.grant_revision,
            operationSequence: user_activity_tokens.operation_sequence,
            retiredAt: user_activity_tokens.retired_at,
          })
          .from(user_activity_tokens)
          .where(
            and(
              storedActivityTokenMatches(token),
              eq(user_activity_tokens.user_id, principal.userId),
              eq(user_activity_tokens.kind, 'ios_widget'),
              eq(user_activity_tokens.session_id, scopedSession)
            )
          )
          .limit(1);
        if (
          scopedTombstone !== undefined &&
          !rowAllowsRetire(scopedTombstone, grantId, grantRevision, sequence)
        ) {
          return;
        }
        const retired = await tx
          .insert(user_activity_tokens)
          .values({
            token,
            user_id: principal.userId,
            organization_id: principal.organizationId,
            kind: 'ios_widget',
            platform: 'ios',
            grant_id: grantId,
            grant_revision: grantRevision,
            grant_expires_at: grantExpiresAt,
            operation_sequence: sequence,
            retired_at: sql`now()`,
            uts_sid: null,
          })
          .onConflictDoUpdate({
            target: [user_activity_tokens.token, user_activity_tokens.session_id],
            set: {
              user_id: principal.userId,
              organization_id: principal.organizationId,
              grant_id: grantId,
              grant_revision: grantRevision,
              grant_expires_at: grantExpiresAt,
              retired_at: sql`now()`,
              operation_sequence: sequence,
              uts_sid: null,
            },
            setWhere: and(eq(user_activity_tokens.kind, 'ios_widget'), canRetire),
          })
          .returning({ id: user_activity_tokens.id });
        const retirement = {
          organization_id: principal.organizationId,
          grant_id: grantId,
          grant_revision: grantRevision,
          grant_expires_at: grantExpiresAt,
          retired_at: sql`now()`,
          operation_sequence: sequence,
          uts_sid: null,
        };
        if (retired.length > 0) {
          if (scopedTombstone !== undefined) {
            await tx
              .delete(user_activity_tokens)
              .where(eq(user_activity_tokens.id, scopedTombstone.id));
          }
          return;
        }
        if (scopedTombstone !== undefined) {
          await tx
            .update(user_activity_tokens)
            .set(retirement)
            .where(
              and(
                eq(user_activity_tokens.id, scopedTombstone.id),
                eq(user_activity_tokens.kind, 'ios_widget'),
                canRetire
              )
            );
          return;
        }
        const [occupied] = await tx
          .select({ userId: user_activity_tokens.user_id })
          .from(user_activity_tokens)
          .where(and(storedActivityTokenMatches(token), isNull(user_activity_tokens.session_id)))
          .limit(1);
        if (occupied === undefined || occupied.userId === principal.userId) return;
        // A session-null row held by another account could not be retired:
        // record this principal's ordering under its own session key.
        await tx.insert(user_activity_tokens).values({
          token,
          session_id: scopedSession,
          user_id: principal.userId,
          organization_id: principal.organizationId,
          kind: 'ios_widget',
          platform: 'ios',
          grant_id: grantId,
          grant_revision: grantRevision,
          grant_expires_at: grantExpiresAt,
          operation_sequence: sequence,
          retired_at: sql`now()`,
          uts_sid: null,
        });
      });
    } else {
      const canClaim =
        grantId === null
          ? and(
              isNull(user_activity_tokens.grant_id),
              or(
                and(
                  isNull(user_activity_tokens.retired_at),
                  lte(user_activity_tokens.operation_sequence, sequence)
                ),
                and(
                  isNotNull(user_activity_tokens.retired_at),
                  lt(user_activity_tokens.operation_sequence, sequence)
                )
              )
            )
          : or(
              isNull(user_activity_tokens.grant_id),
              and(
                eq(user_activity_tokens.grant_id, grantId),
                or(
                  and(
                    isNull(user_activity_tokens.retired_at),
                    lte(user_activity_tokens.operation_sequence, sequence)
                  ),
                  and(
                    isNotNull(user_activity_tokens.retired_at),
                    lt(user_activity_tokens.operation_sequence, sequence)
                  )
                )
              ),
              and(ne(user_activity_tokens.grant_id, grantId), newerGrant)
            );
      const registered = await db.transaction(async tx => {
        await lockActivityToken(tx, token);
        // The token never splits between accounts: another account's Live Activity
        // row keeps it. Another account's widget row is reassigned on account switch.
        const [foreign] = await tx
          .select({ id: user_activity_tokens.id })
          .from(user_activity_tokens)
          .where(
            and(
              storedActivityTokenMatches(token),
              ne(user_activity_tokens.user_id, principal.userId),
              ne(user_activity_tokens.kind, 'ios_widget')
            )
          )
          .limit(1);
        if (foreign) throw new TRPCError({ code: 'CONFLICT' });
        await canonicalizeStoredActivityTokens(tx, token, {
          foldWidgetSessions: true,
          widgetRetirementUserId: principal.userId,
        });
        signal.throwIfAborted();
        const [scopedTombstone] = await tx
          .select({
            id: user_activity_tokens.id,
            grantId: user_activity_tokens.grant_id,
            grantRevision: user_activity_tokens.grant_revision,
            operationSequence: user_activity_tokens.operation_sequence,
            retiredAt: user_activity_tokens.retired_at,
          })
          .from(user_activity_tokens)
          .where(
            and(
              storedActivityTokenMatches(token),
              eq(user_activity_tokens.user_id, principal.userId),
              eq(user_activity_tokens.kind, 'ios_widget'),
              eq(user_activity_tokens.session_id, widgetRetirementSession(principal.userId))
            )
          )
          .limit(1);
        if (
          scopedTombstone !== undefined &&
          !rowAllowsClaim(scopedTombstone, grantId, grantRevision, sequence)
        ) {
          throw new TRPCError({ code: 'CONFLICT' });
        }
        const claimed = await tx
          .insert(user_activity_tokens)
          .values({
            token,
            user_id: principal.userId,
            organization_id: principal.organizationId,
            kind: 'ios_widget',
            platform: 'ios',
            // A WidgetKit row is never stamped with a delivery grant.
            uts_sid: null,
            grant_id: grantId,
            grant_revision: grantRevision,
            grant_expires_at: grantExpiresAt,
            operation_sequence: sequence,
            retired_at: null,
          })
          .onConflictDoUpdate({
            target: [user_activity_tokens.token, user_activity_tokens.session_id],
            set: {
              user_id: principal.userId,
              organization_id: principal.organizationId,
              grant_id: grantId,
              grant_revision: grantRevision,
              grant_expires_at: grantExpiresAt,
              operation_sequence: sequence,
              retired_at: null,
              updated_at: sql`now()`,
              superseded_at: null,
              uts_sid: null,
            },
            // Reload hints carry no data. Live Activity rows are never changed here, and a
            // legacy write never takes over a grant-bound row.
            setWhere: and(eq(user_activity_tokens.kind, 'ios_widget'), canClaim),
          })
          .returning({ id: user_activity_tokens.id });
        if (claimed.length > 0 && scopedTombstone !== undefined) {
          await tx
            .delete(user_activity_tokens)
            .where(eq(user_activity_tokens.id, scopedTombstone.id));
        }
        if (claimed.length > 0 && grantId !== null) {
          // The installation token binds to the account that currently holds
          // this device's widget credential. Only a claimed registration
          // supersedes rows the installation bound to any other grant,
          // including a previous account's.
          await tx
            .delete(user_activity_tokens)
            .where(
              and(
                eq(user_activity_tokens.token, token),
                eq(user_activity_tokens.kind, 'ios_widget'),
                isNotNull(user_activity_tokens.grant_id),
                ne(user_activity_tokens.grant_id, grantId)
              )
            );
        }
        return claimed;
      });
      if (registered.length === 0) throw new TRPCError({ code: 'CONFLICT' });
    }
    return homeWidgetJson({ success: true, scopeKey: buildOpaqueScopeKey(principal) });
  });
}
