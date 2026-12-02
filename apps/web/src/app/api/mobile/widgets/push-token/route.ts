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
    // The widget's per-installation operation counter. It orders a re-add after
    // a retirement; operations from before the feature read as 0.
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
    const { token, enabled } = parsed.data;
    const sequence = parsed.data.sequence ?? 0;
    const grantId = principal.grantId;
    const grantRevision = principal.grantRevision;
    const grantExpiresAt =
      principal.grantExpiresAt === null
        ? null
        : new Date(principal.grantExpiresAt * 1000).toISOString();
    // A request may claim or retire the installation only when it is ordered after the
    // last operation: a different grant needs a strictly newer issuer revision, and the same
    // grant needs a newer operation sequence once the row was retired. A legacy credential
    // owns only legacy rows.
    const newerGrant =
      grantRevision === null
        ? sql`false`
        : or(
            isNull(user_activity_tokens.grant_revision),
            lt(user_activity_tokens.grant_revision, grantRevision)
          );
    const sameGrantOrdered =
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
            and(
              ne(user_activity_tokens.grant_id, grantId),
              newerGrant
            )
          );
    const sameGrant =
      grantId === null
        ? isNull(user_activity_tokens.grant_id)
        : eq(user_activity_tokens.grant_id, grantId);
    // The DB write cannot be cancelled once sent; never start it after a 504.
    signal.throwIfAborted();
    if (!enabled) {
      // Retire, never delete, and write the tombstone even when no row exists: a delayed
      // registration that reaches the database first cannot leave an active row behind.
      await db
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
        })
        .onConflictDoUpdate({
          target: [user_activity_tokens.token, user_activity_tokens.session_id],
          set: { retired_at: sql`now()`, operation_sequence: sequence },
          setWhere: and(
            eq(user_activity_tokens.kind, 'ios_widget'),
            sameGrant,
            lte(user_activity_tokens.operation_sequence, sequence)
          ),
        });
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
            },
            // Reload hints carry no data. Live Activity rows are never changed here, and a
            // legacy write never takes over a grant-bound row.
            setWhere: and(eq(user_activity_tokens.kind, 'ios_widget'), sameGrantOrdered),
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
