import { deriveFactoryWorkflowGrantId } from '@kilocode/uts-contracts';
import {
  authenticatedFactoryRequest,
  currentApprovalSso,
  currentRepository,
  factoryApprovalSetup,
  recoverFactoryGrant,
  revokeFactoryGrant,
  type FactoryApprovalSetup,
} from '@/lib/factory-workflows/approval-authority';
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
} from '@/lib/factory-workflows/approval-state';
import { readBoundedJson, BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/uts-bff/browser-session';

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function reportRevocation(status: 'revoked' | 'revoking') {
  return reply({ status }, status === 'revoked' ? 200 : 202);
}

async function approvalStatus(setup: FactoryApprovalSetup, key: string, record: Approval) {
  switch (record.phase) {
    case 'pending':
      return reply({ status: Date.now() < record.expiresAt ? 'pending' : 'expired' });
    case 'denied':
    case 'refused':
    case 'revoked':
      return reply({ status: record.phase });
    case 'revoking':
      return reportRevocation(
        await revokeApproval(key, record, row => revokeFactoryGrant(setup, row))
      );
  }

  const current = await currentRepository(record.binding, record.repository);
  if (!current || !sameRepository(record.repository, current.repository)) {
    return reportRevocation(
      await revokeApproval(key, record, row => revokeFactoryGrant(setup, row))
    );
  }
  const pinned =
    record.phase === 'approved'
      ? await pinApprovalRepository(key, record, current.repository)
      : record;
  const grantId = pinned ? await recoverFactoryGrant(setup, pinned) : null;
  const recovered =
    grantId !== null && record.phase === 'issuing'
      ? await pinApprovalRepository(key, record, current.repository)
      : pinned;
  const verifiedApproval =
    recovered?.phase === 'issuing' && grantId !== null
      ? await transitionApproval(key, recovered, 'approved')
      : recovered;
  const currentApproval = await readApproval(key);
  if (!currentApproval || !sameBinding(currentApproval.binding, record.binding)) {
    return reply({ status: 'unconfirmed' });
  }
  if (currentApproval.phase === 'revoking') {
    return reportRevocation(
      await revokeApproval(key, currentApproval, row => revokeFactoryGrant(setup, row))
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

async function revokeOnSsoDrift(setup: FactoryApprovalSetup, key: string, record: Approval) {
  const sso = await currentApprovalSso(record.binding.organizationId);
  if (sso?.pin === record.ssoPolicyPin) return false;
  await revokeApproval(key, record, row => revokeFactoryGrant(setup, row).catch(() => false));
  return true;
}

async function verifyDispatch(setup: FactoryApprovalSetup, request: DispatchVerification) {
  const denied = () => reply({ error: 'dispatch_denied' }, 403);
  const unavailable = () => reply({ error: 'dispatch_unavailable' }, 503);
  try {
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
      try {
        const grantId = await recoverFactoryGrant(setup, record, { requireExplicitRefusal: true });
        if (grantId === expectedGrantId) {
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
      } catch {
        authority = 'unavailable';
      }
    }

    // Status can recover a blocked approval, so check its SSO pin even when it cannot dispatch now.
    const drifted = await revokeOnSsoDrift(setup, key, record).catch((error: unknown) => {
      if (authority !== 'denied') throw error;
      return false;
    });
    if (drifted || authority === 'denied') return denied();
    if (authority === 'unavailable') return unavailable();
    const latest = await readApproval(key);
    if (latest?.phase !== 'approved' || latest.revision !== record.revision) return denied();
    return reply({ status: 'verified', ...request });
  } catch {
    return unavailable();
  }
}

export async function POST(request: Request) {
  try {
    const setup = factoryApprovalSetup();
    if (!setup || !isAppOriginRequest(setup.browser, request, new URL(request.url))) {
      return reply({ error: 'not_found' }, 404);
    }
    if (!authenticatedFactoryRequest(setup, request.headers))
      return reply({ error: 'unauthorized' }, 401);
    const body = handoffRequestSchema.safeParse(await readBoundedJson(request, 4096));
    if (!body.success) return reply({ error: 'invalid_request' }, 400);
    if (
      body.data.deployment !== setup.deployment ||
      body.data.organizationId !== setup.organizationId
    ) {
      return reply({ error: 'forbidden' }, 403);
    }
    if (body.data.action === 'verify') {
      const { action: _action, ...verification } = body.data;
      return await verifyDispatch(setup, verification);
    }
    const { action, ...binding } = body.data;

    const activation = binding.factory.activationVersion;
    const key = approvalKey(setup.browser.appOrigin, setup.deployment, activation);
    let record = await readApproval(key);
    if (record && !sameBinding(record.binding, binding))
      return reply({ error: 'binding_conflict' }, 409);
    if (action === 'revoke') {
      record ??= await insertApproval(key, binding, null);
      if (!sameBinding(record.binding, binding)) return reply({ error: 'binding_conflict' }, 409);
      return reportRevocation(
        await revokeApproval(key, record, row => revokeFactoryGrant(setup, row))
      );
    }
    if (action === 'status')
      return record ? await approvalStatus(setup, key, record) : reply({ error: 'not_found' }, 404);

    if (record && record.phase !== 'pending')
      return reply({ error: 'activation_already_used' }, 409);
    const current = await currentRepository(binding, record?.repository);
    if (!current) return reply({ error: 'not_eligible' }, 403);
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
    return reply({ error: 'approval_unavailable' }, 503);
  }
}
