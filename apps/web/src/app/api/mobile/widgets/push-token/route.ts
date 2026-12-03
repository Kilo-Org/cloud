import { type NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { user_activity_tokens } from '@kilocode/db/schema';
import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { lockActivityToken } from '@/lib/activity-token-lock';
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
    const orgPredicate =
      principal.organizationId === null
        ? isNull(user_activity_tokens.organization_id)
        : eq(user_activity_tokens.organization_id, principal.organizationId);
    // The DB write cannot be cancelled once sent; never start it after a 504.
    signal.throwIfAborted();
    if (!enabled) {
      await db
        .delete(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.token, token),
            eq(user_activity_tokens.user_id, principal.userId),
            eq(user_activity_tokens.kind, 'ios_widget'),
            orgPredicate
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
              eq(user_activity_tokens.token, token),
              ne(user_activity_tokens.user_id, principal.userId),
              ne(user_activity_tokens.kind, 'ios_widget')
            )
          )
          .limit(1);
        if (foreign) throw new TRPCError({ code: 'CONFLICT' });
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
            // The installation token binds to the account that currently holds this
            // device's widget credential; reload hints carry no data. Live Activity
            // rows are never changed here.
            setWhere: eq(user_activity_tokens.kind, 'ios_widget'),
          })
          .returning({ id: user_activity_tokens.id });
        if (registered.length === 0) throw new TRPCError({ code: 'CONFLICT' });
      });
    }
    return homeWidgetJson({ success: true, scopeKey: buildOpaqueScopeKey(principal) });
  });
}
