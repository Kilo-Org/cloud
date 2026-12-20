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
          await canonicalizeStoredActivityTokens(tx, token);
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
            );
          return;
        }
        await canonicalizeStoredActivityTokens(tx, token);
        signal.throwIfAborted();
        await tx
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
        await canonicalizeStoredActivityTokens(tx, token);
        signal.throwIfAborted();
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
