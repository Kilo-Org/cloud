import { deriveFactoryWorkflowGrantId } from '@kilocode/uts-contracts';
import {
  authenticatedKFactoryRequest,
  currentApprovalSso,
  currentRepository,
  kfactoryApprovalSetup,
  recoverKFactoryGrant,
  revokeKFactoryGrant,
  type KFactoryApprovalSetup,
} from '@/lib/kfactory-workflows/approval-authority';
import {
  approvalKey,
  approvalPath,
  handoffRequestSchema,
  insertApproval,
  pinApprovalRepository,
  readApproval,
  revokeApproval,
  sameBinding,
  sameRepository,
  transitionApproval,
  type Approval,
  type DispatchVerification,
} from '@/lib/kfactory-workflows/approval-state';
import { readBoundedJson, BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/uts-bff/browser-session';

type ApprovalAction = 'begin' | 'status' | 'revoke' | 'verify' | 'unknown';
type ApprovalStage =
  | 'setup'
  | 'validation'
  | 'approval_lookup'
  | 'authority_recovery'
  | 'repository_lookup'
  | 'sso_check'
  | 'sso_drift_revocation'
  | 'revoke'
  | 'transition';

type FailureContext = {
  stage: ApprovalStage;
  action: ApprovalAction;
};

function boundedErrorToken(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value)) return null;
  return value;
}

function logApprovalUnavailable(stage: ApprovalStage, action: ApprovalAction, error: unknown) {
  const errorName =
    error instanceof Error ? (boundedErrorToken(error.name) ?? 'Error') : 'UnknownError';
  const errorCode =
    error !== null && typeof error === 'object'
      ? boundedErrorToken((error as { code?: unknown }).code)
      : null;
  console.error(
    JSON.stringify({
      event: 'kfactory.workflow_approval.unavailable',
      stage,
      action,
      errorName,
      errorCode,
    })
  );
}

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function reportRevocation(status: 'revoked' | 'revoking') {
  return reply({ status }, status === 'revoked' ? 200 : 202);
}

async function approvalStatus(
  setup: KFactoryApprovalSetup,
  key: string,
  record: Approval,
  context: FailureContext
) {
  switch (record.phase) {
    case 'pending':
      return reply({ status: Date.now() < record.expiresAt ? 'pending' : 'expired' });
    case 'denied':
    case 'refused':
    case 'revoked':
      return reply({ status: record.phase });
    case 'revoking':
      context.stage = 'revoke';
      return reportRevocation(
        await revokeApproval(key, record, row => revokeKFactoryGrant(setup, row))
      );
  }

  context.stage = 'repository_lookup';
  const current = await currentRepository(record.binding, record.repository);
  if (!current || !sameRepository(record.repository, current.repository)) {
    context.stage = 'revoke';
    return reportRevocation(
      await revokeApproval(key, record, row => revokeKFactoryGrant(setup, row))
    );
  }
  context.stage = 'transition';
  const pinned =
    record.phase === 'approved'
      ? await pinApprovalRepository(key, record, current.repository)
      : record;
  context.stage = 'authority_recovery';
  const grantId = pinned ? await recoverKFactoryGrant(setup, pinned) : null;
  context.stage = 'transition';
  const recovered =
    grantId !== null && record.phase === 'issuing'
      ? await pinApprovalRepository(key, record, current.repository)
      : pinned;
  const verifiedApproval =
    recovered?.phase === 'issuing' && grantId !== null
      ? await transitionApproval(key, recovered, 'approved')
      : recovered;
  context.stage = 'approval_lookup';
  const currentApproval = await readApproval(key);
  if (!currentApproval || !sameBinding(currentApproval.binding, record.binding)) {
    return reply({ status: 'unconfirmed' });
  }
  if (currentApproval.phase === 'revoking') {
    context.stage = 'revoke';
    return reportRevocation(
      await revokeApproval(key, currentApproval, row => revokeKFactoryGrant(setup, row))
    );
  }
  if (currentApproval.phase === 'revoked') return reply({ status: 'revoked' });
  if (!pinned) return reply({ status: 'unconfirmed' });
  if (grantId === null) {
    const status =
      currentApproval.phase === 'refused'
        ? 'refused'
        : record.phase === 'approved'
          ? 'inactive'
          : Date.now() < record.expiresAt
            ? 'issuing'
            : 'unconfirmed';
    return reply({ status });
  }
  if (
    !verifiedApproval ||
    currentApproval.phase !== 'approved' ||
    currentApproval.revision !== verifiedApproval.revision ||
    currentApproval.expiresAt !== verifiedApproval.expiresAt ||
    currentApproval.idempotencyKey !== verifiedApproval.idempotencyKey
  ) {
    return reply({ status: 'unconfirmed' });
  }
  const { organizationId, factory, workflowRevision } = record.binding;
  const integrationId = current.repository.liveInventory
    ? current.repository.associationId
    : undefined;
  return reply({
    status: 'approved',
    grantId,
    organizationId,
    integrationId,
    factory,
    workflowRevision,
  });
}

async function revokeOnSsoDrift(
  setup: KFactoryApprovalSetup,
  key: string,
  record: Approval,
  context: FailureContext
) {
  context.stage = 'sso_check';
  const sso = await currentApprovalSso(record.binding.organizationId);
  if (sso?.pin === record.ssoPolicyPin) return false;
  context.stage = 'sso_drift_revocation';
  await revokeApproval(key, record, row =>
    revokeKFactoryGrant(setup, row).catch((error: unknown) => {
      logApprovalUnavailable('sso_drift_revocation', context.action, error);
      return false;
    })
  );
  return true;
}

async function verifyDispatch(
  setup: KFactoryApprovalSetup,
  request: DispatchVerification,
  context: FailureContext
) {
  const denied = () => reply({ error: 'dispatch_denied' }, 403);
  const unavailable = () => reply({ error: 'dispatch_unavailable' }, 503);
  try {
    context.stage = 'approval_lookup';
    const key = approvalKey(
      setup.browser.appOrigin,
      setup.deployment,
      request.factory.activationVersion
    );
    const record = await readApproval(key);
    if (
      !record ||
      (record.phase !== 'approved' && record.phase !== 'issuing') ||
      !record.revision ||
      !record.ssoPolicyPin ||
      !sameBinding(record.binding, request) ||
      record.repository?.associationId !== request.integrationId
    ) {
      return denied();
    }

    context.stage = 'authority_recovery';
    const expectedGrantId = await deriveFactoryWorkflowGrantId({
      accountId: record.binding.userId,
      idempotencyKey: record.idempotencyKey,
      environment: 'development',
    });
    if (request.grantId !== expectedGrantId) return denied();

    let authority: 'denied' | 'unavailable' | 'eligible' = 'denied';
    if (record.phase === 'issuing') {
      if (Date.now() < record.expiresAt) authority = 'unavailable';
    } else if (record.repository.liveInventory) {
      context.stage = 'authority_recovery';
      try {
        const grantId = await recoverKFactoryGrant(setup, record);
        if (grantId === expectedGrantId) {
          context.stage = 'repository_lookup';
          const current = await currentRepository(record.binding, record.repository);
          if (
            current?.repository.liveInventory &&
            sameRepository(record.repository, current.repository)
          ) {
            authority = 'eligible';
          }
        } else if (grantId !== null) {
          authority = 'unavailable';
        }
      } catch (error) {
        logApprovalUnavailable(context.stage, context.action, error);
        authority = 'unavailable';
      }
    }

    // Status can recover a blocked approval, so check its SSO pin even when it cannot dispatch now.
    const drifted = await revokeOnSsoDrift(setup, key, record, context).catch((error: unknown) => {
      if (authority !== 'denied') throw error;
      logApprovalUnavailable(context.stage, context.action, error);
      return false;
    });
    if (drifted || authority === 'denied') return denied();
    if (authority === 'unavailable') return unavailable();
    context.stage = 'approval_lookup';
    const latest = await readApproval(key);
    if (latest?.phase !== 'approved' || latest.revision !== record.revision) return denied();
    return reply({ status: 'verified', ...request });
  } catch (error) {
    logApprovalUnavailable(context.stage, context.action, error);
    return unavailable();
  }
}

export async function POST(request: Request) {
  const context: FailureContext = { stage: 'setup', action: 'unknown' };
  try {
    const setup = kfactoryApprovalSetup();
    if (!setup || !isAppOriginRequest(setup.browser, request, new URL(request.url))) {
      return reply({ error: 'not_found' }, 404);
    }
    if (!authenticatedKFactoryRequest(setup, request.headers))
      return reply({ error: 'unauthorized' }, 401);
    context.stage = 'validation';
    const body = handoffRequestSchema.safeParse(await readBoundedJson(request, 4096));
    if (!body.success) return reply({ error: 'invalid_request' }, 400);
    if (
      body.data.deployment !== setup.deployment ||
      body.data.organizationId !== setup.organizationId
    ) {
      return reply({ error: 'forbidden' }, 403);
    }
    if (body.data.action === 'verify') {
      context.action = 'verify';
      const { action: _action, ...verification } = body.data;
      return await verifyDispatch(setup, verification, context);
    }
    const { action, ...binding } = body.data;
    context.action = action;

    context.stage = 'approval_lookup';
    const activation = binding.factory.activationVersion;
    const key = approvalKey(setup.browser.appOrigin, setup.deployment, activation);
    let record = await readApproval(key);
    if (record && !sameBinding(record.binding, binding))
      return reply({ error: 'binding_conflict' }, 409);
    if (action === 'revoke') {
      context.stage = 'revoke';
      record ??= await insertApproval(key, binding, null);
      if (!sameBinding(record.binding, binding)) return reply({ error: 'binding_conflict' }, 409);
      return reportRevocation(
        await revokeApproval(key, record, row => revokeKFactoryGrant(setup, row))
      );
    }
    if (action === 'status')
      return record
        ? await approvalStatus(setup, key, record, context)
        : reply({ error: 'not_found' }, 404);

    if (record && record.phase !== 'pending')
      return reply({ error: 'activation_already_used' }, 409);
    context.stage = 'repository_lookup';
    const current = await currentRepository(binding, record?.repository);
    if (!current) return reply({ error: 'not_eligible' }, 403);
    context.stage = 'transition';
    record ??= await insertApproval(key, binding, current.repository);
    if (!sameBinding(record.binding, binding)) return reply({ error: 'binding_conflict' }, 409);
    if (record.phase !== 'pending' || Date.now() >= record.expiresAt) {
      return reply({ error: 'activation_already_used' }, 409);
    }
    if (!sameRepository(record.repository, current.repository))
      return reply({ error: 'repository_changed' }, 409);
    if (!(await pinApprovalRepository(key, record, current.repository)))
      return reply({ error: 'approval_unavailable' }, 503);
    return reply({
      status: 'pending',
      approvalUrl: new URL(approvalPath(activation), setup.browser.appOrigin).href,
      expiresAt: new Date(record.expiresAt).toISOString(),
    });
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError)
      return reply({ error: 'payload_too_large' }, 413);
    logApprovalUnavailable(context.stage, context.action, error);
    return reply({ error: 'approval_unavailable' }, 503);
  }
}
