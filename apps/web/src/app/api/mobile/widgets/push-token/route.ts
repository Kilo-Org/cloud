import { type NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { and, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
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
            orgPredicate,
            grantPredicate
          )
        );
    } else {
      const registered = await db.transaction(async tx => {
        if (grantId !== null) {
          // The installation token binds to the account that currently holds
          // this device's widget credential. A grant that registers it
          // supersedes every row the installation bound to any other grant,
          // including a previous account's. Live Activity rows are untouched.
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
        return tx
          .insert(user_activity_tokens)
          .values({
            token,
            user_id: principal.userId,
            organization_id: principal.organizationId,
            kind: 'ios_widget',
            platform: 'ios',
            grant_id: grantId,
          })
          .onConflictDoUpdate({
            target: [user_activity_tokens.token, user_activity_tokens.session_id],
            set: {
              user_id: principal.userId,
              organization_id: principal.organizationId,
              grant_id: grantId,
              updated_at: sql`now()`,
              superseded_at: null,
            },
            // Reload hints carry no data. Live Activity rows are never changed here.
            setWhere: eq(user_activity_tokens.kind, 'ios_widget'),
          })
          .returning({ id: user_activity_tokens.id });
      });
      if (registered.length === 0) throw new TRPCError({ code: 'CONFLICT' });
    }
    return homeWidgetJson({ success: true, scopeKey: buildOpaqueScopeKey(principal) });
  });
}
