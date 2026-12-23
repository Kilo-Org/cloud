import { createHash } from 'node:crypto';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { TRPCError } from '@trpc/server';
import { inArray } from 'drizzle-orm';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import type { BrowserSecretCrudWriteTarget } from '@kilocode/uts-contracts';
import {
  STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_DEV_DELETE_PATH,
  STS_SECRET_CRUD_DEV_EXPORT_PATH,
  STS_SECRET_CRUD_DEV_LIST_PATH,
  STS_SECRET_CRUD_DEV_READ_PATH,
  STS_SECRET_CRUD_DEV_WRITE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_LIST_METADATA_PATH,
  STS_SECRET_CRUD_LIST_REQUESTS_PATH,
  STS_SECRET_CRUD_REJECT_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
  STS_SECRET_CRUD_VALIDATE_CREATE_PATH,
  SecretCrudApprovalChallengeRequestSchema,
  SecretCrudApproveRequestSchema,
  SecretCrudDevDeleteRequestSchema,
  SecretCrudDevExportRequestSchema,
  SecretCrudDevReadRequestSchema,
  SecretCrudDevWriteRequestSchema,
  SecretCrudExecuteDeleteRequestSchema,
  SecretCrudExecuteWriteRequestSchema,
  SecretCrudListRequestsRequestSchema,
  SecretCrudSubmitRequestSchema,
  SecretCrudValidateCreateRequestSchema,
  SecretValueSchema,
  secretCrudResultHttpStatus,
  type SecretCrudPath,
} from '@kilocode/sts-contracts';
import {
  recordAdminAction,
  recordAdminActions,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import type { StaffBrowserContext, StaffCredentials } from '@/lib/admin/staff-credentials';
import {
  APPROVAL_CONFIRMATION_EXPIRED_ERROR,
  STEP_UP_REQUIRED_ERROR,
} from '@/lib/admin/admin-error-codes';
import { superadminProcedure } from '@/lib/trpc/admin-procedures';
import {
  StsConfirmationExpiredError,
  StsSecretCrudError,
  StsStaffStepUpRequiredError,
  callStsSecretCrud,
  resolveSecretCrudCredentials,
  utsConfirmUrl,
  type SecretCrudOkResult,
} from '@/lib/admin-secrets/sts-secret-crud-client';
import {
  actorsFromRows,
  collectRequestActorSubs,
  type SecretRequestActors,
} from '@/lib/admin-secrets/request-actors';
import { MAX_DEV_EXPORT_FOLDERS } from '@/lib/admin-secrets/dotenv';

/**
 * `/admin/secrets` BFF (Step 14). Thin proxy: staff admission (SSO, network allowlist,
 * passkey step-up) comes from `adminProcedure`/`superadminProcedure`, every decision with
 * security weight — staff identity, super-admin approval, policy gates, Infisical writes —
 * happens in STS. Production mutations here only forward to STS's approval ledger; the one
 * value-bearing call (`executeWrite`) forwards the value in memory and never stores it.
 * Audit rows carry structured codes and ids only, never values or slot tokens.
 */

/** Maps one STS client failure to the tRPC refusal the admin page renders. */
function toTrpcError(error: unknown): never {
  if (error instanceof StsStaffStepUpRequiredError) {
    throw new TRPCError({ code: 'FORBIDDEN', message: STEP_UP_REQUIRED_ERROR });
  }
  if (error instanceof StsConfirmationExpiredError) {
    throw new TRPCError({ code: 'CONFLICT', message: APPROVAL_CONFIRMATION_EXPIRED_ERROR });
  }
  if (error instanceof StsSecretCrudError) {
    const { result } = error;
    if (result.status === 'refused') {
      // Only approve and reject answer step_up_stale: the confirmation's passkey proof aged
      // past its window, and restarting the approval ceremony refreshes it.
      throw new TRPCError({
        code: secretCrudResultHttpStatus(result) === 403 ? 'FORBIDDEN' : 'CONFLICT',
        message:
          result.reason === 'step_up_stale' ? APPROVAL_CONFIRMATION_EXPIRED_ERROR : result.reason,
      });
    }
    if (result.status === 'identity_rejected') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'identity_rejected' });
    }
    if (result.status === 'invalid_request') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'invalid_request' });
    }
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: result.status });
  }
  throw error;
}

async function call(
  ctx: StaffBrowserContext,
  path: SecretCrudPath,
  body: Record<string, unknown>,
  options?: {
    approval?: boolean;
    confirmationCode?: string;
    secretCrudWrite?: BrowserSecretCrudWriteTarget;
    timeoutMs?: number;
    credentials?: StaffCredentials;
  }
): Promise<SecretCrudOkResult> {
  try {
    return await callStsSecretCrud(path, body, { ...options, ctx });
  } catch (error) {
    throw toTrpcError(error);
  }
}

/** A successful STS result must carry the payload its route promises; absence is an outage. */
function required<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
  }
  return value;
}

/**
 * One approval decision = one STS-issued single-use challenge, confirmed by the operator
 * on the UTS origin with a live passkey ceremony, then this decision call carrying the
 * redeemed confirmation. STS consumes the nonce and the staff token's `jti` atomically,
 * and the token's `decision_binding` claim comes from the UTS confirmation record alone.
 */
async function approveOrReject(
  ctx: StaffBrowserContext,
  path: typeof STS_SECRET_CRUD_APPROVE_PATH | typeof STS_SECRET_CRUD_REJECT_PATH,
  input: { requestId: string; approvalNonce: string; confirmationCode: string }
): Promise<SecretCrudOkResult> {
  return call(
    ctx,
    path,
    { requestId: input.requestId, approvalNonce: input.approvalNonce },
    { approval: true, confirmationCode: input.confirmationCode }
  );
}

// Browser inputs derive from the STS contract schemas: the BFF owns `environment`,
// STS owns every other field. Value-bearing inputs add the shared nonblank refinement.
const NonBlankSecretValueSchema = SecretValueSchema.refine(v => v.trim().length > 0, {
  message: 'secret value cannot be only whitespace',
});
const TargetInput = SecretCrudDevReadRequestSchema.omit({ environment: true });
const RequestIdInput = SecretCrudExecuteDeleteRequestSchema;
const DecisionInput = SecretCrudApproveRequestSchema.extend({
  confirmationCode: z.string().min(20).max(255),
});
const DEV_EXPORT_CREDENTIAL_MARGIN_MS = 25_000;
const DEV_EXPORT_CREDENTIAL_FALLBACK_REFRESH_MS = 15_000;

function credentialExpiresAtMs(credentials: StaffCredentials): number | null {
  let earliest = Number.POSITIVE_INFINITY;
  for (const token of [credentials.workloadToken, credentials.staffToken]) {
    try {
      const exp = decodeJwt(token).exp;
      if (typeof exp !== 'number' || !Number.isFinite(exp)) return null;
      earliest = Math.min(earliest, exp * 1000);
    } catch {
      return null;
    }
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export const adminSecretsRouter = createTRPCRouter({
  prodList: adminProcedure.query(async ({ ctx }) => {
    const result = await call(ctx, STS_SECRET_CRUD_LIST_METADATA_PATH, {
      environment: 'production',
    });
    return { secrets: required(result.secrets) };
  }),

  validate: adminProcedure
    .input(SecretCrudValidateCreateRequestSchema.omit({ environment: true }))
    .query(async ({ input, ctx }) => {
      await call(ctx, STS_SECRET_CRUD_VALIDATE_CREATE_PATH, {
        environment: 'production',
        ...input,
      });
      return { ok: true as const };
    }),

  submitRequest: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.requested'] } })
    .input(SecretCrudSubmitRequestSchema.omit({ environment: true }))
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx, STS_SECRET_CRUD_SUBMIT_REQUEST_PATH, {
        environment: 'production',
        ...input,
      });
      const request = required(result.request);
      await recordAdminAction(ctx, {
        action: 'secret_change.requested',
        target: { type: 'other', id: request.id },
        message: 'Requested a production secret change',
        metadata: {
          operation: input.operation,
          folder: input.folder,
          key: input.key,
          reasonCode: input.reasonCode,
          ticketRef: input.ticketRef,
        },
      });
      return request;
    }),

  listRequests: adminProcedure
    .input(SecretCrudListRequestsRequestSchema)
    .query(async ({ input, ctx }) => {
      // The viewer is the staff subject STS files a request under: this row's id is the UTS
      // subject (`request-actors.ts` resolves the same subs), so the page can tell the requester
      // of a request from everyone else before offering the blind-write form.
      const viewerSub = ctx.user.id;
      const result = await call(ctx, STS_SECRET_CRUD_LIST_REQUESTS_PATH, {
        ...(input.activeCursor === undefined ? {} : { activeCursor: input.activeCursor }),
      });
      const requests = required(result.requests);
      const uniqueSubs = collectRequestActorSubs(requests);
      let actors: SecretRequestActors = {};
      if (uniqueSubs.length > 0) {
        try {
          const rows = await db
            .select({
              id: kilocode_users.id,
              email: kilocode_users.google_user_email,
              name: kilocode_users.google_user_name,
            })
            .from(kilocode_users)
            .where(inArray(kilocode_users.id, uniqueSubs));
          actors = actorsFromRows(rows);
        } catch {
          console.warn(
            'admin.secrets.listRequests: actor lookup failed; falling back to raw subjects'
          );
          actors = {};
        }
      }
      return {
        requests,
        actors,
        activeHasMore: required(result.activeHasMore),
        activeCursor: required(result.activeCursor),
        viewerSub,
      };
    }),

  approvalChallenge: superadminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason: 'issues the STS approval challenge nonce; the decision itself is audited',
      },
    })
    .input(SecretCrudApprovalChallengeRequestSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx, STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH, {
        requestId: input.requestId,
        decision: input.decision,
      });
      const approvalNonce = required(result.approvalNonce);
      return {
        approvalNonce,
        confirmUrl: utsConfirmUrl({
          requestId: input.requestId,
          nonce: approvalNonce,
        }),
      };
    }),

  approve: superadminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.approved'] } })
    .input(DecisionInput)
    .mutation(async ({ input, ctx }) => {
      const result = await approveOrReject(ctx, STS_SECRET_CRUD_APPROVE_PATH, input);
      const request = required(result.request);
      await recordAdminAction(ctx, {
        action: 'secret_change.approved',
        target: { type: 'other', id: request.id },
        message: 'Approved a production secret change',
        metadata: {
          operation: request.operation,
          folder: request.folder,
          key: request.key,
          approvals: request.approvals,
          fullyApproved: result.fullyApproved ?? false,
        },
      });
      return request;
    }),

  reject: superadminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.rejected'] } })
    .input(DecisionInput)
    .mutation(async ({ input, ctx }) => {
      const result = await approveOrReject(ctx, STS_SECRET_CRUD_REJECT_PATH, input);
      const request = required(result.request);
      await recordAdminAction(ctx, {
        action: 'secret_change.rejected',
        target: { type: 'other', id: request.id },
        message: 'Rejected a production secret change',
        metadata: {
          operation: request.operation,
          folder: request.folder,
          key: request.key,
        },
      });
      return request;
    }),

  executeWrite: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.executed'] } })
    .input(SecretCrudExecuteWriteRequestSchema.extend({ value: NonBlankSecretValueSchema }))
    .mutation(async ({ input, ctx }) => {
      // Bind the minted staff token to this exact request and secret value digest in memory;
      // neither the secret value nor its digest is logged or persisted.
      const valueSha256 = createHash('sha256').update(input.value, 'utf8').digest('hex');
      // STS bounds the whole execute-write route (including settlement) inside this allowance.
      const result = await call(ctx, STS_SECRET_CRUD_EXECUTE_WRITE_PATH, input, {
        timeoutMs: 25_000,
        secretCrudWrite: {
          request_id: input.requestId,
          value_sha256: valueSha256,
        },
      });
      const request = required(result.request);
      await recordAdminAction(ctx, {
        action: 'secret_change.executed',
        target: { type: 'other', id: request.id },
        message: 'Executed a production secret blind write',
        metadata: {
          operation: request.operation,
          folder: request.folder,
          key: request.key,
          infisicalVersion: required(result.version),
          duplicateOfShared: required(result.duplicateOfShared),
        },
      });
      return request;
    }),

  executeDelete: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.executed'] } })
    .input(RequestIdInput)
    .mutation(async ({ input, ctx }) => {
      // STS bounds the whole delete (inventory read + Axiom + Infisical) well inside this.
      const result = await call(ctx, STS_SECRET_CRUD_EXECUTE_DELETE_PATH, input, {
        timeoutMs: 35_000,
      });
      const request = required(result.request);
      await recordAdminAction(ctx, {
        action: 'secret_change.executed',
        target: { type: 'other', id: request.id },
        message: 'Executed a production secret delete',
        metadata: {
          operation: 'delete',
          folder: request.folder,
          key: request.key,
        },
      });
      return request;
    }),

  devList: adminProcedure.query(async ({ ctx }) => {
    const result = await call(ctx, STS_SECRET_CRUD_DEV_LIST_PATH, {
      environment: 'dev',
    });
    return { secrets: required(result.secrets) };
  }),

  devRead: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_reveal'] } })
    .input(TargetInput)
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx, STS_SECRET_CRUD_DEV_READ_PATH, {
        environment: 'dev',
        ...input,
      });
      const value = required(result.value);
      const version = required(result.version);
      await recordAdminAction(ctx, {
        action: 'secret_crud.dev_reveal',
        target: { type: 'other', id: `${input.folder}/${input.key}` },
        message: 'Revealed a dev secret value',
        metadata: { folder: input.folder, key: input.key },
      });
      return { value, version };
    }),

  devExport: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_reveal'] } })
    .input(
      z.strictObject({
        folders: z
          .array(SecretCrudDevExportRequestSchema.shape.folder)
          .min(1)
          .max(MAX_DEV_EXPORT_FOLDERS)
          .refine(f => new Set(f).size === f.length, { message: 'folders must be unique' }),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // Reuse one credential pair across fast exports, checking actual JWT `exp` before each
      // chunk so every 20s STS call starts with at least 25s of token life remaining.
      let credentials: StaffCredentials | null = null;
      let expiresAtMs: number | null = null;
      let resolvedAt = 0;
      const results: SecretCrudOkResult[] = [];
      for (let i = 0; i < input.folders.length; i += 4) {
        const now = Date.now();
        if (
          credentials === null ||
          (expiresAtMs !== null
            ? now + DEV_EXPORT_CREDENTIAL_MARGIN_MS >= expiresAtMs
            : now - resolvedAt >= DEV_EXPORT_CREDENTIAL_FALLBACK_REFRESH_MS)
        ) {
          resolvedAt = now;
          try {
            credentials = await resolveSecretCrudCredentials(ctx);
          } catch (error) {
            throw toTrpcError(error);
          }
          expiresAtMs = credentialExpiresAtMs(credentials);
        }
        const chunkCredentials = credentials;
        const chunk = input.folders.slice(i, i + 4);
        results.push(
          ...(await Promise.all(
            chunk.map(folder =>
              call(
                ctx,
                STS_SECRET_CRUD_DEV_EXPORT_PATH,
                {
                  environment: 'dev',
                  folder,
                },
                { credentials: chunkCredentials }
              )
            )
          ))
        );
      }
      const folders = results.map((result, index) => {
        const folder = input.folders[index];
        if (folder === undefined) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
        }
        return { folder, entries: required(result.entries) };
      });
      await recordAdminActions(
        ctx,
        folders.map(({ folder, entries }) => ({
          action: 'secret_crud.dev_reveal',
          target: { type: 'other', id: folder },
          message: 'Exported dev secrets for one folder',
          metadata: { folder, count: entries.length },
        }))
      );
      return { folders };
    }),

  devWrite: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_write'] } })
    .input(
      SecretCrudDevWriteRequestSchema.omit({ environment: true }).extend({
        value: NonBlankSecretValueSchema,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx, STS_SECRET_CRUD_DEV_WRITE_PATH, {
        environment: 'dev',
        ...input,
      });
      const version = required(result.version);
      await recordAdminAction(ctx, {
        action: 'secret_crud.dev_write',
        target: { type: 'other', id: `${input.folder}/${input.key}` },
        message: 'Wrote a dev secret',
        metadata: { folder: input.folder, key: input.key, operation: input.operation },
      });
      return { version };
    }),

  devDelete: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_delete'] } })
    .input(SecretCrudDevDeleteRequestSchema.omit({ environment: true }))
    .mutation(async ({ input, ctx }) => {
      await call(ctx, STS_SECRET_CRUD_DEV_DELETE_PATH, {
        environment: 'dev',
        ...input,
      });
      await recordAdminAction(ctx, {
        action: 'secret_crud.dev_delete',
        target: { type: 'other', id: `${input.folder}/${input.key}` },
        message: 'Deleted a dev secret',
        metadata: { folder: input.folder, key: input.key },
      });
      return { ok: true as const };
    }),
});
