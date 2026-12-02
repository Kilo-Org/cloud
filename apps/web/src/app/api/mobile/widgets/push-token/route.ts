import { type NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { and, eq, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { user_activity_tokens } from '@kilocode/db/schema';
import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { authenticateHomeWidget } from '@/lib/auth/home-widget-credential';
import { homeWidgetJson, homeWidgetRequest } from '@/lib/home-widget-http';

const bodySchema = z
  .object({
    token: z.string().regex(/^[a-fA-F0-9]{32,512}$/),
    enabled: z.boolean(),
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
    const { token, enabled } = parsed.data;
    const grantId = principal.grantId;
    // NumericDate seconds to the stored timestamp; the grant's `iat` is the
    // installation's ownership revision.
    const issuedAt =
      principal.grantIssuedAt === null
        ? null
        : new Date(principal.grantIssuedAt * 1000).toISOString();
    const expiresAt =
      principal.grantExpiresAt === null
        ? null
        : new Date(principal.grantExpiresAt * 1000).toISOString();
    const orgPredicate =
      principal.organizationId === null
        ? isNull(user_activity_tokens.organization_id)
        : eq(user_activity_tokens.organization_id, principal.organizationId);
    // A registration and its removal match the credential that owns the
    // installation; a legacy credential owns only rows that bind no grant.
    const grantPredicate =
      grantId === null
        ? isNull(user_activity_tokens.grant_id)
        : eq(user_activity_tokens.grant_id, grantId);
    // A request may claim or retire the installation only when its grant is not
    // older than the one that last owned it. A legacy credential has no revision
    // and may only touch legacy rows.
    const ownership =
      issuedAt === null
        ? undefined
        : or(
            isNull(user_activity_tokens.grant_issued_at),
            lte(user_activity_tokens.grant_issued_at, issuedAt)
          );
    // The DB write cannot be cancelled once sent; never start it after a 504.
    signal.throwIfAborted();
    if (!enabled) {
      // Retire, never delete: the tombstone keeps the ownership revision, so a
      // late older registration cannot recreate the binding.
      await db
        .update(user_activity_tokens)
        .set({ retired_at: sql`now()` })
        .where(
          and(
            eq(user_activity_tokens.token, token),
            eq(user_activity_tokens.user_id, principal.userId),
            eq(user_activity_tokens.kind, 'ios_widget'),
            orgPredicate,
            grantPredicate,
            ownership
          )
        );
    } else {
      const registered = await db.transaction(async tx => {
        const claimed = await tx
          .insert(user_activity_tokens)
          .values({
            token,
            user_id: principal.userId,
            organization_id: principal.organizationId,
            kind: 'ios_widget',
            platform: 'ios',
            grant_id: grantId,
            grant_issued_at: issuedAt,
            grant_expires_at: expiresAt,
            retired_at: null,
          })
          .onConflictDoUpdate({
            target: [user_activity_tokens.token, user_activity_tokens.session_id],
            set: {
              user_id: principal.userId,
              organization_id: principal.organizationId,
              grant_id: grantId,
              grant_issued_at: issuedAt,
              grant_expires_at: expiresAt,
              retired_at: null,
              updated_at: sql`now()`,
              superseded_at: null,
            },
            // Reload hints carry no data. Live Activity rows are never changed
            // here, and a legacy write never takes over a grant-bound row.
            setWhere:
              grantId === null
                ? and(
                    eq(user_activity_tokens.kind, 'ios_widget'),
                    isNull(user_activity_tokens.grant_id)
                  )
                : and(eq(user_activity_tokens.kind, 'ios_widget'), ownership),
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
