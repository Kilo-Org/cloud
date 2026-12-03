import 'server-only';
import type { z } from 'zod';
import {
  GuidedClaimAnswerSchema,
  GuidedClaimRequestSchema,
  GuidedResumePrepareAnswerSchema,
  GuidedResumePrepareRequestSchema,
  GuidedStartAnswerSchema,
  GuidedStartRequestSchema,
  UTS_ENDPOINTS,
  UTS_GUIDED_CLAIM_PATH,
  UTS_GUIDED_CLAIM_SCOPE,
  UTS_GUIDED_LAUNCH_PATH,
  UTS_GUIDED_RESUME_PREPARE_PATH,
  UTS_GUIDED_RESUME_SCOPE,
  UTS_GUIDED_START_PATH,
  UTS_GUIDED_START_SCOPE,
  type GuidedImportBinding,
  type UtsGuidedProvider,
} from '@kilocode/uts-contracts';
import type { GuidedWorkosBinding } from '@kilocode/web-shared/lib/uts-bff/guided-method-key';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { guidedMigrationEnvironment } from './guided-migration-config';

export function guidedUtsConnection() {
  const environment = guidedMigrationEnvironment();
  if (environment === null) return null;
  const issuer = UTS_ENDPOINTS[environment].issuer;
  if (environment !== 'development') {
    return {
      issuer,
      mint: (request: { audience: 'uts'; scope: string }) => stsServiceToken(environment, request),
    };
  }
  const localSts = process.env.STS_URL;
  const localUrl = localSts === undefined ? null : URL.parse(localSts);
  if (
    !localUrl ||
    localUrl.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(localUrl.hostname)
  )
    return null;
  return {
    issuer,
    mint: (request: { audience: 'uts'; scope: string }) =>
      stsServiceTokenFrom(localUrl.origin, request),
  };
}

async function send(
  path:
    | typeof UTS_GUIDED_START_PATH
    | typeof UTS_GUIDED_CLAIM_PATH
    | typeof UTS_GUIDED_RESUME_PREPARE_PATH,
  scope:
    | typeof UTS_GUIDED_START_SCOPE
    | typeof UTS_GUIDED_CLAIM_SCOPE
    | typeof UTS_GUIDED_RESUME_SCOPE,
  data: object
) {
  const connection = guidedUtsConnection();
  if (!connection) return null;
  try {
    const token = await connection.mint({ audience: 'uts', scope });
    const response = await fetch(new URL(path, connection.issuer), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    const body: unknown = await response.json();
    return { body, issuer: connection.issuer, ok: response.ok };
  } catch {
    return null;
  }
}

export async function startGuidedProvider(
  intentId: string,
  provider: UtsGuidedProvider,
  expiresAt: number,
  workos?: GuidedWorkosBinding,
  flowId?: string,
  importBinding?: GuidedImportBinding
) {
  const request = GuidedStartRequestSchema.safeParse({
    intent_id: intentId,
    provider,
    expires_at: new Date(expiresAt).toISOString(),
    ...(flowId ? { flow_id: flowId } : {}),
    ...(importBinding ? { import_binding: importBinding } : {}),
    ...(provider === 'workos' && workos
      ? {
          sso_authority: {
            app_organization_id: workos.appOrganizationId,
            workos_organization_id: workos.workosOrganizationId,
          },
        }
      : {}),
  });
  if (!request.success) return null;
  const response = await send(UTS_GUIDED_START_PATH, UTS_GUIDED_START_SCOPE, request.data);
  if (!response?.ok) return null;
  const result = GuidedStartAnswerSchema.safeParse(response.body).data;
  return result?.launch_url === new URL(UTS_GUIDED_LAUNCH_PATH, response.issuer).href &&
    (provider === 'workos') === (result.workos_connection_id !== undefined)
    ? result
    : null;
}

export async function claimGuidedProvider(intentId: string, completionToken: string) {
  const request = GuidedClaimRequestSchema.safeParse({
    intent_id: intentId,
    completion_token: completionToken,
  });
  if (!request.success) return null;
  const response = await send(UTS_GUIDED_CLAIM_PATH, UTS_GUIDED_CLAIM_SCOPE, request.data);
  return response?.ok ? (GuidedClaimAnswerSchema.safeParse(response.body).data ?? null) : null;
}

export async function prepareGuidedResume(input: z.infer<typeof GuidedResumePrepareRequestSchema>) {
  const request = GuidedResumePrepareRequestSchema.safeParse(input);
  if (!request.success) return null;
  const response = await send(
    UTS_GUIDED_RESUME_PREPARE_PATH,
    UTS_GUIDED_RESUME_SCOPE,
    request.data
  );
  return response ? (GuidedResumePrepareAnswerSchema.safeParse(response.body).data ?? null) : null;
}
