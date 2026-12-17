import { sql } from 'drizzle-orm';
import { UTS_AUTHORITY_SCOPE } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { orgMembershipOf, type OrgsDirectory } from '../sso-authority/ports';
import {
  BEARER_CHALLENGE,
  REFUSED_CHALLENGE,
  type ServiceTokenVerifier,
} from '../subjects/service-tokens';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';

export const UTS_BACKFILL_ORG_BOT_KEYS_PATH = '/internal/authority/backfill-org-bot-keys';

const MAX_BODY_BYTES = 4096;
const CANONICAL_SA_ID_RE = /^bot-sa-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const BackfillRequestSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('list'),
    afterOrgId: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(100).default(25),
  }),
  z.strictObject({
    mode: z.literal('bind'),
    orgId: z.string().uuid(),
    botUserId: z.string().regex(CANONICAL_SA_ID_RE),
  }),
]);

export type BackfillBotKeysStore = {
  listUnboundOrgs: (
    afterOrgId: string | null,
    limit: number
  ) => Promise<{ orgId: string; keyCount: number }[]>;
  bindOrg: (orgId: string, botUserId: string) => Promise<number>;
};

const ListRowSchema = z.object({
  org_id: z.string().uuid(),
  key_count: z.coerce.number().int().min(1),
});

const BoundKeyRowSchema = z.object({
  bot_key_id: z.string().uuid(),
  created_by: z.string().min(1).nullable(),
});

export function identityStoreBackfillBotKeys(
  connectionString: string,
  context: WaitUntil,
  environment: string,
  orgs: OrgsDirectory
): BackfillBotKeysStore {
  return {
    listUnboundOrgs: (afterOrgId, limit) =>
      withIdentityStore(connectionString, context, store =>
        store.drizzle(async db => {
          const result = await db.execute(
            sql`SELECT org_id::text AS org_id, key_count FROM uts.list_unbound_org_bot_key_orgs(${afterOrgId}::uuid, ${limit}::integer)`
          );
          return result.rows.map(row => {
            const parsed = ListRowSchema.parse(row);
            return { orgId: parsed.org_id, keyCount: parsed.key_count };
          });
        })
      ),
    bindOrg: async (orgId, botUserId) => {
      const membership = await orgMembershipOf(orgs, botUserId, orgId);
      if (membership.kind === 'unavailable') {
        throw new Error('orgs_directory_unavailable');
      }
      if (membership.kind !== 'ok') {
        throw new Error('service_account_not_in_org');
      }
      return withIdentityStore(connectionString, context, store =>
        store.transaction(async tx => {
          const result = await tx.execute(
            sql`SELECT bot_key_id::text AS bot_key_id, created_by FROM uts.bind_org_bot_keys_service_account(${orgId}::uuid, ${botUserId}::text)`
          );
          const boundKeys = result.rows.map(row => BoundKeyRowSchema.parse(row));
          for (const key of boundKeys) {
            await writeAuditEvent(tx, {
              environment,
              type: 'ai.kilo.uts.bot_key.backfilled',
              classUid: 3001,
              activityId: 3,
              outcome: 'success',
              accountId: key.created_by,
              actor: { kind: 'workload', id: 'web' },
              attributes: {
                org: orgId,
                botKeyId: key.bot_key_id,
                createdBy: key.created_by,
                botUserId,
              },
            });
          }
          return boundKeys.length;
        })
      );
    },
  };
}

export async function handleBackfillOrgBotKeys(
  request: Request,
  verify: ServiceTokenVerifier,
  store: BackfillBotKeysStore | null
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await verify(request.headers.get('authorization'), UTS_AUTHORITY_SCOPE);
  if (check.status === 'unavailable') {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '60' });
  }
  if (check.status === 'missing' || check.status === 'invalid') {
    return jsonResponse({ error: 'invalid_token' }, 401, BEARER_CHALLENGE);
  }
  if (check.status !== 'verified' || check.workload !== 'web') {
    return jsonResponse({ error: 'access_denied' }, 403, REFUSED_CHALLENGE);
  }
  const parsed = BackfillRequestSchema.safeParse(await readBoundedJson(request, MAX_BODY_BYTES));
  if (!parsed.success) {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }
  if (store === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '60' });
  }
  try {
    if (parsed.data.mode === 'list') {
      const orgs = await store.listUnboundOrgs(parsed.data.afterOrgId ?? null, parsed.data.limit);
      return jsonResponse({ orgs }, 200);
    }
    const updatedCount = await store.bindOrg(parsed.data.orgId, parsed.data.botUserId);
    return jsonResponse({ updatedCount }, 200);
  } catch (error) {
    console.error('UTS org_bot_keys backfill operation failed', {
      kind: error instanceof Error ? error.name : 'unknown',
    });
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '60' });
  }
}
