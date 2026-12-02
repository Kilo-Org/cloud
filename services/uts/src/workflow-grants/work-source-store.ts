import type { UtsEnvironment, WorkGrantExchangeRule } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { type FeedEntry, StatementFeedEntriesSchema } from '../revocation/entries';
import type { CreateWorkflowGrantResult, WorkflowGrantInput } from './store';

type Source = Pick<WorkGrantExchangeRule, 'source' | 'subjectAudience' | 'principal'> & {
  target: string;
};
type ExchangeInput = {
  environment: UtsEnvironment;
  grantId: string;
  actor: string;
  rule: WorkGrantExchangeRule;
  target: string;
  resolvedSubject: string | null;
};

const Created = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('created'), grant_id: z.uuid() }),
  z.object({ outcome: z.enum(['invalid_session', 'org_denied', 'assertion_replay']) }),
]);
const Exchanged = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('issued'),
    token_id: z.uuid(),
    subject_id: z.string().min(1),
    org_id: z.uuid().nullable(),
  }),
  z.object({ outcome: z.literal('resolve_principal'), org_id: z.uuid() }),
  z.object({ outcome: z.literal('invalid_grant') }),
]);
const Revoked = z.object({
  outcome: z.enum(['revoked', 'not_found']),
  feed_entries: StatementFeedEntriesSchema,
});

type WorkSourceExchange = z.infer<typeof Exchanged>;

export type WorkSources = {
  create(input: WorkflowGrantInput & Source): Promise<CreateWorkflowGrantResult>;
  exchange(input: ExchangeInput): Promise<WorkSourceExchange>;
  revoke(input: {
    environment: UtsEnvironment;
    actor: string;
    grantId: string;
    target: string;
  }): Promise<{ outcome: 'revoked' | 'not_found'; feed_entries: FeedEntry[] }>;
};

export function workSources(connectionString: string, context: WaitUntil): WorkSources {
  function one<Row extends z.ZodType>(text: string, values: readonly unknown[], row: Row) {
    return withIdentityStore(connectionString, context, async store => {
      const result = await store.maybeOne({ text, values }, row);
      if (result === null) throw new Error('work source statement returned no row');
      return result;
    });
  }
  return {
    async create(input: WorkflowGrantInput & Source) {
      const row = await one(
        'SELECT * FROM uts.create_work_source($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
        [
          input.environment,
          input.handleHash,
          input.assertion.jkt,
          input.assertion.jti,
          input.assertion.expiresAt,
          input.purpose,
          input.requestingWorkload,
          input.scopes,
          input.orgId,
          input.source,
          input.subjectAudience,
          input.target,
          input.principal,
        ],
        Created
      );
      return row.outcome === 'created'
        ? { outcome: row.outcome, grantId: row.grant_id }
        : { outcome: row.outcome };
    },
    exchange(input: ExchangeInput) {
      const { environment, grantId, actor, rule, target, resolvedSubject } = input;
      return one(
        'SELECT * FROM uts.exchange_work_source($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [
          environment,
          grantId,
          actor,
          rule.source,
          rule.subjectAudience,
          rule.purpose,
          rule.targetScope,
          target,
          rule.principal,
          resolvedSubject,
        ],
        Exchanged
      );
    },
    revoke(input: { environment: UtsEnvironment; actor: string; grantId: string; target: string }) {
      return one(
        'SELECT * FROM uts.revoke_work_source($1, $2, $3, $4)',
        [input.environment, input.actor, input.grantId, input.target],
        Revoked
      );
    },
  };
}
