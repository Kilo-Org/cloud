import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  PreviewSessionClaimsSchema,
  PreviewSessionIssueResultSchema,
  PreviewSessionOwnerSchema,
  PreviewParentSessionSchema,
  UTS_PREVIEW_PARENT_ISSUED_AT_HEADER,
  UTS_PREVIEW_PARENT_SID_HEADER,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_PATH,
  UTS_PREVIEW_SESSION_VERIFY_PATH,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
} from '@kilocode/uts-contracts';
import type { PreviewEntryClaims } from '../auth.js';
import type { PreviewProviderCoordinates } from '../control-plane/sandbox/preview-target.js';
import type { Env } from '../types.js';
import type { UtsSocketRecord } from '../uts-socket-revocation.js';
import { requestUtsLocalCredential } from '../uts-local-credentials.js';
import { previewTargetId, type PreviewHostMatch } from './host.js';

type Answer<T> = { status: 'ok'; value: T } | { status: 'denied' | 'unavailable' };

export async function inspectUtsPreviewEntry(
  env: Env,
  match: PreviewHostMatch,
  ticket: string,
  ctx?: SecretsExecutionContext
): Promise<Answer<PreviewEntryClaims>> {
  const targetId = previewTargetId(match);
  if (targetId === null) return { status: 'denied' };
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_PATH,
    UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    { ticket, target: { targetId, port: match.port } },
    ctx
  );
  if (result.status !== 'ok') return result;
  const owner = PreviewSessionOwnerSchema.safeParse(result.body);
  if (!owner.success) return { status: 'unavailable' };
  return {
    status: 'ok',
    value: {
      ...(match.worktreeId !== undefined
        ? { worktreeId: match.worktreeId }
        : { cloudAgentSessionId: match.cloudAgentSessionId }),
      port: match.port,
      ...owner.data,
    },
  };
}

export async function issueUtsPreviewSession(
  env: Env,
  ticket: string,
  host: string,
  claims: PreviewEntryClaims,
  coordinates: PreviewProviderCoordinates,
  ctx?: SecretsExecutionContext
) {
  const targetId = previewTargetId(claims);
  if (targetId === null) return { status: 'denied' } as const;
  const { provider, logicalSandboxId, allocationRef } = coordinates;
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_PATH,
    UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    {
      ticket,
      binding: { targetId, host, port: claims.port, provider, logicalSandboxId, allocationRef },
    },
    ctx
  );
  if (result.status === 'unavailable' && result.dispatched) return { status: 'reopen' } as const;
  if (result.status !== 'ok') return result;
  const parsed = PreviewSessionIssueResultSchema.safeParse(result.body);
  return parsed.success
    ? ({ status: 'ok', value: parsed.data } as const)
    : ({ status: 'reopen' } as const);
}

type BoundPreviewClaims = PreviewEntryClaims &
  Pick<PreviewProviderCoordinates, 'logicalSandboxId' | 'allocationRef'> & {
    provider: string;
    /** Verified credential expiry, Unix seconds. */
    expiresAt: number;
    parentSession?: UtsSocketRecord;
  };

export async function verifyUtsPreviewSession(
  env: Env,
  credential: string,
  host: string,
  match: PreviewHostMatch,
  ctx?: SecretsExecutionContext
): Promise<Answer<BoundPreviewClaims>> {
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_VERIFY_PATH,
    UTS_PREVIEW_SESSION_VERIFY_SCOPE,
    { credential, host },
    ctx
  );
  if (result.status !== 'ok') return result;
  const parsed = PreviewSessionClaimsSchema.safeParse(result.body);
  if (!parsed.success) return { status: 'unavailable' };
  const { userId, organizationId, targetId, port, provider, logicalSandboxId, allocationRef } =
    parsed.data;
  if (
    parsed.data.host !== host ||
    targetId !== previewTargetId(match) ||
    port !== match.port ||
    parsed.data.expiresAt * 1000 <= Date.now()
  ) {
    return { status: 'denied' };
  }
  const sid = result.headers?.get(UTS_PREVIEW_PARENT_SID_HEADER) ?? null;
  const issuedAt = result.headers?.get(UTS_PREVIEW_PARENT_ISSUED_AT_HEADER) ?? null;
  const parent =
    sid === null && issuedAt === null
      ? undefined
      : PreviewParentSessionSchema.safeParse({ sub: userId, sid, issuedAt: Number(issuedAt) });
  if (parent?.success === false) return { status: 'unavailable' };
  return {
    status: 'ok',
    value: {
      ...(match.worktreeId !== undefined
        ? { worktreeId: match.worktreeId }
        : { cloudAgentSessionId: match.cloudAgentSessionId }),
      userId,
      ...(organizationId === undefined ? {} : { organizationId }),
      port,
      provider,
      logicalSandboxId,
      allocationRef,
      expiresAt: parsed.data.expiresAt,
      parentSession: parent?.success ? parent.data : undefined,
    },
  };
}
