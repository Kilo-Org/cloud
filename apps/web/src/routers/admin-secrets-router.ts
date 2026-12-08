import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_DEV_DELETE_PATH,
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
  TicketRefSchema,
  type SecretCrudPath,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import { recordAdminAction } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { superadminProcedure } from '@/lib/trpc/admin-procedures';
import { StsSecretCrudError, callStsSecretCrud } from '@/lib/admin-secrets/sts-secret-crud-client';

/**
 * `/admin/secrets` BFF (Step 14). Thin proxy: staff admission (SSO, network allowlist,
 * passkey step-up) comes from `adminProcedure`/`superadminProcedure`, every decision with
 * security weight — staff identity, super-admin approval, policy gates, Infisical writes —
 * happens in STS. Production mutations here only forward to STS's approval ledger; the one
 * value-bearing call (`executeWrite`) forwards the value in memory and never stores it.
 * Audit rows carry structured codes and ids only, never values or slot tokens.
 */

async function call(
  path: SecretCrudPath,
  body: Record<string, unknown>
): Promise<SecretCrudResult> {
  try {
    return await callStsSecretCrud(path, body);
  } catch (error) {
    if (error instanceof StsSecretCrudError) {
      const { result } = error;
      if (result.status === 'refused') {
        throw new TRPCError({ code: 'CONFLICT', message: result.reason });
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
}

const TargetInput = z.strictObject({ folder: SecretFolderSchema, key: SecretKeySchema });
const RequestIdInput = z.strictObject({ requestId: z.uuid() });

export const adminSecretsRouter = createTRPCRouter({
  prodList: adminProcedure.query(async () => {
    const result = await call(STS_SECRET_CRUD_LIST_METADATA_PATH, { environment: 'production' });
    return { secrets: result.status === 'ok' ? (result.secrets ?? []) : [] };
  }),

  validate: adminProcedure
    .input(TargetInput.extend({ operation: SecretChangeOperationSchema }))
    .query(async ({ input }) => {
      await call(STS_SECRET_CRUD_VALIDATE_CREATE_PATH, { environment: 'production', ...input });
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
      const result = await call(STS_SECRET_CRUD_SUBMIT_REQUEST_PATH, {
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

  listRequests: adminProcedure.query(async () => {
    const result = await call(STS_SECRET_CRUD_LIST_REQUESTS_PATH, {});
    return { requests: result.status === 'ok' ? (result.requests ?? []) : [] };
  }),

  approve: superadminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_change.approved'] } })
    .input(RequestIdInput)
    .mutation(async ({ input, ctx }) => {
      const result = await call(STS_SECRET_CRUD_APPROVE_PATH, input);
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
    .input(RequestIdInput)
    .mutation(async ({ input, ctx }) => {
      const result = await call(STS_SECRET_CRUD_REJECT_PATH, input);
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

  openSlot: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason:
          'opens the requester-bound blind-write slot; the write itself is audited on execute',
      },
    })
    .input(RequestIdInput)
    .mutation(async ({ input }) => {
      const result = await call(STS_SECRET_CRUD_OPEN_SLOT_PATH, input);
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
        slotToken: z.string().min(32).max(128),
        value: z
          .string()
          .min(1)
          .max(32 * 1024),
        acknowledgeDuplicateOfShared: z.boolean(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await call(STS_SECRET_CRUD_EXECUTE_WRITE_PATH, { ...input });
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
      const result = await call(STS_SECRET_CRUD_EXECUTE_DELETE_PATH, input);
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

  devList: adminProcedure.query(async () => {
    const result = await call(STS_SECRET_CRUD_DEV_LIST_PATH, { environment: 'dev' });
    return { secrets: result.status === 'ok' ? (result.secrets ?? []) : [] };
  }),

  devRead: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_reveal'] } })
    .input(TargetInput)
    .mutation(async ({ input, ctx }) => {
      const result = await call(STS_SECRET_CRUD_DEV_READ_PATH, { environment: 'dev', ...input });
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

  devWrite: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['secret_crud.dev_write'] } })
    .input(
      TargetInput.extend({
        operation: z.enum(['create', 'update']),
        value: z
          .string()
          .min(1)
          .max(32 * 1024),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await call(STS_SECRET_CRUD_DEV_WRITE_PATH, { environment: 'dev', ...input });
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
      await call(STS_SECRET_CRUD_DEV_DELETE_PATH, { environment: 'dev', ...input });
      await recordAdminAction(ctx, {
        action: 'secret_crud.dev_delete',
        target: { type: 'other', id: `${input.folder}/${input.key}` },
        message: 'Deleted a dev secret',
        metadata: { folder: input.folder, key: input.key },
      });
      return { ok: true as const };
    }),
});
