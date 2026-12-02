import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { DelegatedExchangeInput, DelegatedExchangeResult } from '../grants/store';
import type { UtsSecrets } from '../secrets';

const CreatedSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('issued'), token_id: z.uuid() }),
  z.object({ outcome: z.enum(['invalid_scope', 'invalid_grant']), token_id: z.null() }),
]);
const RenewedSchema = z.object({
  token_id: z.uuid(),
  account_id: z.string(),
  client_id: z.string(),
  grant_id: z.uuid(),
  org_id: z.uuid().nullable(),
  lifetime_seconds: z.number().int().positive(),
});

type Delegation = { environment: UtsEnvironment; actor: string; id: string };
export type RuntimeDelegations = {
  create(
    input: DelegatedExchangeInput & { id: string; deadline: Date; pepperTag: Uint8Array }
  ): Promise<DelegatedExchangeResult>;
  renew(
    input: Delegation & { pepperTag: Uint8Array; issuedAt: Date; maxLifetimeSeconds: number }
  ): Promise<z.infer<typeof RenewedSchema> | null>;
  revoke(input: Delegation): Promise<void>;
};

export function runtimeDelegations(
  connectionString: string,
  context: WaitUntil
): RuntimeDelegations {
  return {
    async create(input) {
      const row = await withIdentityStore(connectionString, context, store =>
        store.maybeOne(
          {
            text: `SELECT * FROM uts.create_runtime_delegation(
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
            values: [
              input.environment,
              input.accountId,
              input.clientId,
              input.grantId,
              input.orgId,
              input.subjectScope,
              input.subjectIssuedAt,
              input.subjectTokenId,
              input.subjectKid,
              input.scope,
              input.actor,
              input.lifetimeSeconds,
              input.id,
              input.deadline,
              input.pepperTag,
            ],
          },
          CreatedSchema
        )
      );
      if (row === null) throw new Error('uts.create_runtime_delegation returned no row');
      return row.outcome === 'issued'
        ? { outcome: 'issued', tokenId: row.token_id }
        : { outcome: row.outcome };
    },
    renew: input =>
      withIdentityStore(connectionString, context, store =>
        store.maybeOne(
          {
            text: 'SELECT * FROM uts.renew_runtime_delegation($1, $2, $3, $4, $5, $6)',
            values: [
              input.environment,
              input.actor,
              input.id,
              input.pepperTag,
              input.issuedAt,
              input.maxLifetimeSeconds,
            ],
          },
          RenewedSchema
        )
      ),
    async revoke(input) {
      await withIdentityStore(connectionString, context, store =>
        store.maybeOne(
          {
            text: 'SELECT uts.revoke_runtime_delegation($1, $2, $3)',
            values: [input.environment, input.actor, input.id],
          },
          z.object({})
        )
      );
    },
  };
}

export async function delegationPepperTag(
  secrets: () => Promise<UtsSecrets>,
  id: string
): Promise<Uint8Array | null> {
  const bundle = await secrets();
  if (bundle.status !== 'read' || bundle.stale) return null;
  const pepper = bundle.values.UTS_RUNTIME_DELEGATION_PEPPER;
  if (pepper === undefined || pepper.length < 32) return null;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(pepper),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(id)));
}
