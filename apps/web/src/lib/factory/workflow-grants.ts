import 'server-only';

import {
  FactoryWorkflowApprovalSchema as approvalSchema,
  FactoryWorkflowGrantSchema as grantSchema,
  SANDBOX_V1_SCOPES,
} from '@kilocode/uts-contracts';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/admin/admin-guard';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  readBrowserAuthorityWithUser,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { isOrganizationMember } from '@kilocode/worker-utils/account-access';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { getFactoryBrowserAccess } from './browser-access';

const selectionSchema = z.strictObject({
  organizationId: z.uuid(),
  workspaceId: z.uuid(),
  workflowId: z.uuid(),
  activationVersion: z.uuid(),
});
const stateSchema = z.strictObject({
  revision: z.string().min(1),
  approval: approvalSchema.nullable(),
  active: grantSchema.nullable(),
  pendingRevocations: z.array(grantSchema),
});
type Selection = z.infer<typeof selectionSchema>;
type Approval = z.infer<typeof approvalSchema>;
type Grant = z.infer<typeof grantSchema>;

/**
 * Authenticated controller storage, never browser input. Approval requires current workspace
 * permission and approval of this exact owner, payer, repository and immutable activation.
 * Changes must fence dispatch, retire the old grant and advance a never-reused revision.
 */
export type FactoryWorkflowController = {
  read(workflowId: string): Promise<z.infer<typeof stateSchema> | null>;
  /** CAS: fence dispatch, queue the active grant and invalidate withdrawn approval, even mid-enrollment. */
  suspend(
    workflowId: string,
    revision: string,
    withdrawVersion: string | null
  ): Promise<string | null>;
  /** CAS: recheck the entire approval and revision; only bind into an empty, fully retired slot. */
  activate(revision: string, grant: Grant): Promise<boolean>;
  /** Fence only this grant, even after a lost activation receipt. Never undo a confirmed revocation. */
  settleRevocation(grant: Grant, revoked: boolean): Promise<void>;
};

function unavailable() {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Factory authorization unavailable.',
  });
}

async function browser(ctx: TRPCContext) {
  const session = ctx.utsBrowserSession;
  const headers = ctx.headersList;
  if (
    ctx.interactiveUtsBrowser !== true ||
    ctx.credential !== 'uts_session' ||
    !ctx.webSessionId ||
    !session?.generation ||
    session.reservationLive ||
    !(session.expiresAt > Date.now() / 1000) ||
    !headers?.get('cookie') ||
    headers.has('authorization') ||
    !isAppOriginRequest(headers)
  ) {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  }

  const setup = existingBrowserSessionSetup();
  if (!setup || setup.environment !== 'development') throw unavailable();
  const current = await readBrowserAuthorityWithUser(
    headers.get('cookie'),
    setup.appOrigin.startsWith('https://')
  );
  if (current.kind === 'unavailable') throw unavailable();
  if (
    current.kind !== 'current' ||
    current.authority.family !== 'uts' ||
    current.authority.user_id !== ctx.user.id ||
    current.user?.id !== ctx.user.id ||
    isBlockedAccount(current.user) ||
    current.authority.generation !== session.generation ||
    browserReservationIsLive(current.authority)
  ) {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  }
  const credential = decodeBrowserSessionCookie(current.credential);
  if (
    !credential ||
    credential.handle !== session.handle ||
    !isBrowserSessionBindingCurrent(credential.binding, current.user.web_session_pepper)
  ) {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  }
  return { client: setup.client, handle: credential.handle, ownerId: ctx.user.id };
}

async function checkAccess(ctx: TRPCContext, organizationId: string) {
  const access = await getFactoryBrowserAccess(ctx.user.id, ctx.credential);
  if (access === 'unavailable') throw unavailable();
  if (
    access !== 'allowed' ||
    !ctx.browserSso ||
    !(await isOrganizationMember(db, organizationId, ctx.user.id))
  ) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  await assertOrganizationSso({ browserSso: ctx.browserSso }, organizationId);
}

async function revoke(
  controller: FactoryWorkflowController,
  consent: Awaited<ReturnType<typeof browser>>,
  grant: Grant
) {
  // Account revocation cannot be performed by a replacement owner.
  if (grant.ownerId !== consent.ownerId) {
    throw new TRPCError({ code: 'CONFLICT', message: 'Previous owner revocation pending.' });
  }
  const result = await consent.client.revokeDevice(consent.handle, grant.grantId).catch(() => null);
  await controller.settleRevocation(grant, result?.kind === 'ok');
  if (result?.kind === 'invalid_session') throw new TRPCError({ code: 'UNAUTHORIZED' });
  if (result?.kind !== 'ok') throw unavailable();
}

export async function updateFactoryWorkflowGrant(
  ctx: TRPCContext,
  controller: FactoryWorkflowController,
  action: 'enable' | 'disable',
  input: Selection
): Promise<void> {
  const selected = selectionSchema.safeParse(input).data;
  if (!selected) throw new TRPCError({ code: 'BAD_REQUEST' });
  const consent = await browser(ctx);
  const state = stateSchema.safeParse(await controller.read(selected.workflowId));
  if (!state.success) throw new TRPCError({ code: 'FORBIDDEN' });
  const { approval, active, pendingRevocations } = state.data;
  if (
    pendingRevocations.some(grant => grant.grantId === active?.grantId) ||
    [approval, active, ...pendingRevocations].some(
      record => record && record.factory.workflowId !== selected.workflowId
    )
  ) {
    throw unavailable();
  }
  const matches = (record: Approval | null) =>
    record?.ownerId === consent.ownerId &&
    record.organizationId === selected.organizationId &&
    record.factory.workspaceId === selected.workspaceId &&
    record.factory.activationVersion === selected.activationVersion;

  if (action === 'disable') {
    // The owner can withdraw consent even after losing workspace or organization access.
    const retiring = pendingRevocations.filter(matches);
    if (matches(active) || matches(approval)) {
      const next = await controller.suspend(
        selected.workflowId,
        state.data.revision,
        matches(approval) ? selected.activationVersion : null
      );
      if (!next) throw new TRPCError({ code: 'CONFLICT' });
      if (active) retiring.push(active);
    } else if (!retiring.length) throw new TRPCError({ code: 'FORBIDDEN' });
    for (const grant of retiring) await revoke(controller, consent, grant);
    return;
  }

  if (action !== 'enable' || !approval || !matches(approval)) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  await checkAccess(ctx, approval.organizationId);
  let revision = state.data.revision;
  const alreadyActive =
    active && matches(active) && active.factory.repository === approval.factory.repository;
  if (active && !alreadyActive) {
    const reusedVersion = active.factory.activationVersion === approval.factory.activationVersion;
    const next = await controller.suspend(
      selected.workflowId,
      revision,
      reusedVersion ? selected.activationVersion : null
    );
    if (!next) throw new TRPCError({ code: 'CONFLICT' });
    revision = next;
    await revoke(controller, consent, active);
    if (reusedVersion) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Changed approvals require a new activation version.',
      });
    }
  }
  for (const grant of pendingRevocations) await revoke(controller, consent, grant);
  if (alreadyActive) return;

  const result = await consent.client.createWorkflowGrant(consent.handle, {
    purpose: 'factory-workflow',
    org: approval.organizationId,
    scopes: [SANDBOX_V1_SCOPES.use],
    factory: approval.factory,
  });
  if (result.kind === 'invalid_session') throw new TRPCError({ code: 'UNAUTHORIZED' });
  if (result.kind === 'failed' && result.httpStatus === 403) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  if (result.kind !== 'ok') throw unavailable();

  const grant = { ...approval, grantId: result.value };
  try {
    await checkAccess(ctx, approval.organizationId);
    await browser(ctx);
    if ((await controller.activate(revision, grant)) !== true) {
      throw new TRPCError({ code: 'CONFLICT' });
    }
  } catch (error) {
    await revoke(controller, consent, grant);
    throw error instanceof TRPCError ? error : unavailable();
  }
}
