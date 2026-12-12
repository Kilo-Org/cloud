import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { TRPCError } from '@trpc/server';
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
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
  STS_SECRET_CRUD_OPEN_SLOT_PATH,
  STS_SECRET_CRUD_REJECT_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
  STS_SECRET_CRUD_VALIDATE_CREATE_PATH,
  SecretChangeOperationSchema,
  SecretChangeReasonCodeSchema,
  SecretFolderSchema,
  SecretKeySchema,
  SecretValueSchema,
  TicketRefSchema,
  secretCrudResultHttpStatus,
  type SecretCrudPath,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import { recordAdminAction } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { superadminProcedure } from '@/lib/trpc/admin-procedures';
import {
  StsConfirmationExpiredError,
  StsSecretCrudError,
  StsStaffStepUpRequiredError,
  callStsSecretCrud,
  utsConfirmUrl,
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
    throw new TRPCError({ code: 'FORBIDDEN', message: 'uts_step_up_required' });
  }
  if (error instanceof StsConfirmationExpiredError) {
    throw new TRPCError({ code: 'CONFLICT', message: 'approval_confirmation_expired' });
  }
  if (error instanceof StsSecretCrudError) {
    const { result } = error;
    if (result.status === 'refused') {
      // Only approve and reject answer step_up_stale: the confirmation's passkey proof aged
      // past its window, and restarting the approval ceremony refreshes it.
      throw new TRPCError({
        code: secretCrudResultHttpStatus(result) === 403 ? 'FORBIDDEN' : 'CONFLICT',
        message:
          result.reason === 'step_up_stale' ? 'approval_confirmation_expired' : result.reason,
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
  session: RequestSessionMintSession | undefined,
  path: SecretCrudPath,
  body: Record<string, unknown>,
  options?: { approval?: boolean; confirmationCode?: string; timeoutMs?: number }
): Promise<SecretCrudResult> {
  try {
    return await callStsSecretCrud(path, body, { ...options, session });
  } catch (error) {
    throw toTrpcError(error);
  }
}

/**
 * The direct blind-write claim, with the rolling-deploy arm for an STS deployed before it: that
 * STS requires `slotToken` and refuses a body without one with `invalid_request` while validating
 * the request, before it claims anything. Opening the slot it expects and retrying once therefore
 * cannot double-claim a write. A slot the current UI never opens is only this arm's own.
 */
async function executeWriteWithSlotFallback(
  session: RequestSessionMintSession | undefined,
  body: Record<string, unknown>,
  slotToken: string | undefined,
  requestId: string
): Promise<SecretCrudResult> {
  try {
    return await callStsSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        ...body,
        ...(slotToken === undefined ? {} : { slotToken }),
      },
      { session }
    );
  } catch (error) {
    if (
      slotToken !== undefined ||
      !(error instanceof StsSecretCrudError) ||
      error.result.status !== 'invalid_request'
    ) {
      throw toTrpcError(error);
    }
  }
  const opened = await call(session, STS_SECRET_CRUD_OPEN_SLOT_PATH, { requestId });
  if (opened.status !== 'ok' || opened.slotToken === undefined) {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
  }
  try {
    return await callStsSecretCrud(
      STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
      {
        ...body,
        slotToken: opened.slotToken,
      },
      { session }
    );
  } catch (error) {
    throw toTrpcError(error);
  }
}

/**
 * One approval decision = one STS-issued single-use challenge, confirmed by the operator
 * on the UTS origin with a live passkey ceremony, then this decision call carrying the
 * redeemed confirmation. STS consumes the nonce and the staff token's `jti` atomically,
 * and the token's `decision_binding` claim comes from the UTS confirmation record alone.
 */
async function approveOrReject(
  session: RequestSessionMintSession | undefined,
  path: typeof STS_SECRET_CRUD_APPROVE_PATH | typeof STS_SECRET_CRUD_REJECT_PATH,
  input: { requestId: string; approvalNonce: string; confirmationCode: string }
): Promise<SecretCrudResult> {
  return call(
    session,
    path,
    { requestId: input.requestId, approvalNonce: input.approvalNonce },
    { approval: true, confirmationCode: input.confirmationCode }
  );
}

const TargetInput = z.strictObject({ folder: SecretFolderSchema, key: SecretKeySchema });
const RequestIdInput = z.strictObject({ requestId: z.uuid() });

export const adminSecretsRouter = createTRPCRouter({
  prodList: adminProcedure.query(async ({ ctx }) => {
    const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_LIST_METADATA_PATH, {
      environment: 'production',
    });
    return { secrets: result.status === 'ok' ? (result.secrets ?? []) : [] };
  }),

  validate: adminProcedure
    .input(TargetInput.extend({ operation: SecretChangeOperationSchema }))
    .query(async ({ input, ctx }) => {
      await call(ctx.utsBrowserSession, STS_SECRET_CRUD_VALIDATE_CREATE_PATH, {
        environment: 'production',
        ...input,
      });
      return { ok: true as const };
    }),

  submitRequest: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.requested'] } })
    .input(
      TargetInput.extend({
        operation: SecretChangeOperationSchema,
        reasonCode: SecretChangeReasonCodeSchema,
        ticketRef: TicketRefSchema,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_SUBMIT_REQUEST_PATH, {
        environment: 'production',
        ...input,
      });
      if (result.status !== 'ok' || result.request === undefined) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
      }
      await recordAdminAction(ctx, {
        action: 'secret_change.requested',
        target: { type: 'other', id: result.request.id },
        message: 'Requested a production secret change',
        metadata: {
          operation: input.operation,
          folder: input.folder,
          key: input.key,
          reasonCode: input.reasonCode,
          ticketRef: input.ticketRef,
        },
      });
      return result.request;
    }),

  listRequests: adminProcedure
    .input(z.strictObject({ activeCursor: z.string().min(1).max(200).optional() }))
    .query(async ({ input, ctx }) => {
      // The viewer is the staff subject STS files a request under: this row's id is the UTS
      // subject (`request-actors.ts` resolves the same subs), so the page can tell the requester
      // of a request from everyone else before offering the blind-write form.
      const viewerSub = ctx.user.id;
      const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_LIST_REQUESTS_PATH, {
        ...input,
      });
      if (result.status !== 'ok') {
        return { requests: [], actors: {}, activeHasMore: false, activeCursor: null, viewerSub };
      }
      const requests = result.requests ?? [];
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
        activeHasMore: result.activeHasMore ?? false,
        activeCursor: result.activeCursor ?? null,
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
    .input(
      z.strictObject({
        requestId: z.uuid(),
        decision: z.enum(['approve', 'reject']),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH, {
        requestId: input.requestId,
        decision: input.decision,
      });
      if (result.status !== 'ok' || result.approvalNonce === undefined) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
      }
      return {
        approvalNonce: result.approvalNonce,
        confirmUrl: utsConfirmUrl({
          requestId: input.requestId,
          nonce: result.approvalNonce,
        }),
      };
    }),

  approve: superadminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.approved'] } })
    .input(
      z.strictObject({
        requestId: z.uuid(),
        approvalNonce: z.string().min(32).max(128),
        confirmationCode: z.string().min(20).max(255),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await approveOrReject(
        ctx.utsBrowserSession,
        STS_SECRET_CRUD_APPROVE_PATH,
        input
      );
      if (result.status !== 'ok' || result.request === undefined) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
      }
      await recordAdminAction(ctx, {
        action: 'secret_change.approved',
        target: { type: 'other', id: result.request.id },
        message: 'Approved a production secret change',
        metadata: {
          operation: result.request.operation,
          folder: result.request.folder,
          key: result.request.key,
          approvals: result.request.approvals,
          fullyApproved: result.fullyApproved ?? false,
        },
      });
      return result.request;
    }),

  reject: superadminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.rejected'] } })
    .input(
      z.strictObject({
        requestId: z.uuid(),
        approvalNonce: z.string().min(32).max(128),
        confirmationCode: z.string().min(20).max(255),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await approveOrReject(
        ctx.utsBrowserSession,
        STS_SECRET_CRUD_REJECT_PATH,
        input
      );
      if (result.status !== 'ok' || result.request === undefined) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
      }
      await recordAdminAction(ctx, {
        action: 'secret_change.rejected',
        target: { type: 'other', id: result.request.id },
        message: 'Rejected a production secret change',
        metadata: {
          operation: result.request.operation,
          folder: result.request.folder,
          key: result.request.key,
        },
      });
      return result.request;
    }),

  // Retained temporarily for browser tabs still running the two-step open-slot UI
  // during rollout; new tabs write directly via `executeWrite` without a slot.
  openSlot: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason:
          'opens the requester-bound blind-write slot; the write itself is audited on execute',
      },
    })
    .input(RequestIdInput)
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_OPEN_SLOT_PATH, input);
      if (result.status !== 'ok' || result.slotToken === undefined) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
      }
      return { slotToken: result.slotToken, request: result.request };
    }),

  executeWrite: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.executed'] } })
    .input(
      z.strictObject({
        requestId: z.uuid(),
        slotToken: z.string().min(32).max(128).optional(),
        value: SecretValueSchema.refine(v => v.trim().length > 0, {
          message: 'secret value cannot be only whitespace',
        }),
        acknowledgeDuplicateOfShared: z.boolean(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { slotToken, ...writeInput } = input;
      const result = await executeWriteWithSlotFallback(
        ctx.utsBrowserSession,
        writeInput,
        slotToken,
        input.requestId
      );
      if (result.status !== 'ok' || result.request === undefined) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
      }
      await recordAdminAction(ctx, {
        action: 'secret_change.executed',
        target: { type: 'other', id: result.request.id },
        message: 'Executed a production secret blind write',
        metadata: {
          operation: result.request.operation,
          folder: result.request.folder,
          key: result.request.key,
          infisicalVersion: result.version ?? null,
          duplicateOfShared: result.duplicateOfShared ?? null,
        },
      });
      return result.request;
    }),

  executeDelete: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.executed'] } })
    .input(RequestIdInput)
    .mutation(async ({ input, ctx }) => {
      // STS bounds the whole delete (inventory read + Axiom + Infisical) well inside this.
      const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_EXECUTE_DELETE_PATH, input, {
        timeoutMs: 35_000,
      });
      if (result.status !== 'ok' || result.request === undefined) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
      }
      await recordAdminAction(ctx, {
        action: 'secret_change.executed',
        target: { type: 'other', id: result.request.id },
        message: 'Executed a production secret delete',
        metadata: {
          operation: 'delete',
          folder: result.request.folder,
          key: result.request.key,
        },
      });
      return result.request;
    }),

  devList: adminProcedure.query(async ({ ctx }) => {
    const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_DEV_LIST_PATH, {
      environment: 'dev',
    });
    return { secrets: result.status === 'ok' ? (result.secrets ?? []) : [] };
  }),

  devRead: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_reveal'] } })
    .input(TargetInput)
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_DEV_READ_PATH, {
        environment: 'dev',
        ...input,
      });
      if (result.status !== 'ok') {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
      }
      await recordAdminAction(ctx, {
        action: 'secret_crud.dev_reveal',
        target: { type: 'other', id: `${input.folder}/${input.key}` },
        message: 'Revealed a dev secret value',
        metadata: { folder: input.folder, key: input.key },
      });
      return { value: result.value ?? '', version: result.version ?? 0 };
    }),

  devExport: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_reveal'] } })
    .input(
      z.strictObject({
        folders: z
          .array(SecretFolderSchema)
          .min(1)
          .max(MAX_DEV_EXPORT_FOLDERS)
          .refine(f => new Set(f).size === f.length, { message: 'folders must be unique' }),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const results: SecretCrudResult[] = [];
      for (let i = 0; i < input.folders.length; i += 4) {
        const chunk = input.folders.slice(i, i + 4);
        results.push(
          ...(await Promise.all(
            chunk.map(folder =>
              call(ctx.utsBrowserSession, STS_SECRET_CRUD_DEV_EXPORT_PATH, {
                environment: 'dev',
                folder,
              })
            )
          ))
        );
      }
      const folders: Array<{ folder: string; entries: Array<{ key: string; value: string }> }> = [];
      for (const [index, result] of results.entries()) {
        if (result.status !== 'ok') {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' });
        }
        folders.push({
          folder: input.folders[index] ?? '',
          entries: result.entries ?? [],
        });
      }
      for (const { folder, entries } of folders) {
        await recordAdminAction(ctx, {
          action: 'secret_crud.dev_reveal',
          target: { type: 'other', id: folder },
          message: 'Exported dev secrets for one folder',
          metadata: { folder, count: entries.length },
        });
      }
      return { folders };
    }),

  devWrite: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_write'] } })
    .input(
      TargetInput.extend({
        operation: z.enum(['create', 'update']),
        value: SecretValueSchema.refine(v => v.trim().length > 0, {
          message: 'secret value cannot be only whitespace',
        }),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await call(ctx.utsBrowserSession, STS_SECRET_CRUD_DEV_WRITE_PATH, {
        environment: 'dev',
        ...input,
      });
      await recordAdminAction(ctx, {
        action: 'secret_crud.dev_write',
        target: { type: 'other', id: `${input.folder}/${input.key}` },
        message: 'Wrote a dev secret',
        metadata: { folder: input.folder, key: input.key, operation: input.operation },
      });
      return { version: result.status === 'ok' ? (result.version ?? 0) : 0 };
    }),

  devDelete: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_delete'] } })
    .input(TargetInput)
    .mutation(async ({ input, ctx }) => {
      await call(ctx.utsBrowserSession, STS_SECRET_CRUD_DEV_DELETE_PATH, {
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
