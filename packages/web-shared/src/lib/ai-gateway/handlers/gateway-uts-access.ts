import type { Verifier, VerifyContext } from '@kilocode/verify';
import {
  GATEWAY_CI_INFERENCE,
  isGatewayCiClientId,
  KILO_GATEWAY_INFERENCE_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { isBenchmarkBotGrant } from '../../user/benchmark-bot-grant';
import { z } from 'zod';

const SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
const scopeEntry = utsScopeEntry(SCOPE);
const GATEWAY_INFERENCE_ACTORS: readonly string[] = ['cloud-agent-next'];
const ciPayer = z
  .strictObject({
    organizationId: z.uuid(),
    subjects: z.partialRecord(
      z.string().refine(isGatewayCiClientId),
      z.string().min(1).max(255).regex(/^\S+$/)
    ),
  })
  .refine(({ subjects }) => {
    const ids = Object.values(subjects);
    return ids.length > 0 && new Set(ids).size === ids.length;
  });

function parseCiPayer(raw: string | undefined) {
  if (!raw) return null;
  try {
    return ciPayer.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

/** A UUID in one spelling, so the configured payer and a request header compare equal. */
function canonicalUuid(value: string): string | null {
  const parsed = z.uuid().safeParse(value);
  return parsed.success ? parsed.data.toLowerCase() : null;
}

function insufficientScope(reason: string) {
  return {
    kind: 'refused',
    status: 403,
    error: 'insufficient_scope',
    reason,
    scope: SCOPE,
  } as const;
}

export async function verifyGatewayUtsAccess(
  authorization: string,
  verifier: Verifier<false>,
  context: VerifyContext<false>,
  chat?: { payer: string | undefined; requestedOrganizationId: string | null },
  automation?: {
    requestedOrganizationId: string | null;
    attest: (subject: string, delegationId: string, workspace: string) => Promise<boolean>;
  }
) {
  const result = await verifier.verify(authorization, { issuer: 'uts', scope: SCOPE }, context);
  if (!result.ok) {
    return {
      kind: 'refused',
      status: result.status,
      error: result.error ?? 'invalid_token',
      reason: result.reason,
      scope: result.body?.scope,
      retryAfter: result.headers['retry-after'],
    } as const;
  }
  if (result.credential !== 'access_token' || result.caller.kind !== 'user') {
    return { kind: 'refused', status: 401, error: 'invalid_token', reason: 'caller_kind' } as const;
  }
  const { actor, clientId, org, subject } = result.caller;
  const { claims } = result;
  if (claims.automation_runtime === true) {
    const workspace = claims.sid === undefined ? undefined : `workspace_${claims.sid}`;
    if (
      !automation ||
      actor?.sub !== 'cloud-agent-next' ||
      actor.act !== undefined ||
      claims.req !== 'cloud-agent-next' ||
      clientId !== 'kilo-web' ||
      claims.workflow_grant !== true ||
      claims.workflow_root === undefined ||
      claims.sid === undefined ||
      workspace === undefined ||
      claims.target !== workspace ||
      claims.bot_purpose !== undefined ||
      claims.bot_provider !== undefined ||
      claims.exp - claims.iat > 300 ||
      (claims.bot_user !== undefined &&
        (claims.bot_user !== true || org === null || subject !== `bot-webhook-${org}`))
    )
      return insufficientScope('automation_grant_shape');
    const requested = automation.requestedOrganizationId;
    if (
      (requested === null ? null : canonicalUuid(requested)) !== org ||
      (requested !== null && org === null)
    ) {
      return {
        kind: 'refused',
        status: 403,
        error: 'org_mismatch',
        reason: 'automation_payer',
      } as const;
    }
    let attested: boolean;
    try {
      attested = await automation.attest(subject, claims.sid, workspace);
    } catch {
      return {
        kind: 'refused',
        status: 503,
        error: 'temporarily_unavailable',
        reason: 'automation_attestation_unavailable',
        retryAfter: '60',
      } as const;
    }
    if (!attested) {
      return {
        kind: 'refused',
        status: 401,
        error: 'invalid_token',
        reason: 'automation_attestation',
      } as const;
    }
    return { kind: 'uts', subject, ...(org === null ? {} : { boundOrganizationId: org }) } as const;
  }
  if (
    (actor !== null && !GATEWAY_INFERENCE_ACTORS.includes(actor.sub)) ||
    claims.req !== undefined ||
    'bot_user' in claims
  ) {
    if (chat && isBenchmarkBotGrant(claims)) {
      const requested = chat.requestedOrganizationId;
      if (requested !== null && canonicalUuid(requested) !== claims.org) {
        return {
          kind: 'refused',
          status: 403,
          error: 'org_mismatch',
          reason: 'benchmark_org',
        } as const;
      }
      return { kind: 'uts-benchmark', subject, organizationId: claims.org } as const;
    }
    return insufficientScope('non_user_grant');
  }
  if (actor === null && isGatewayCiClientId(clientId)) {
    const payer = parseCiPayer(chat?.payer);
    const payerOrganizationId = payer === null ? null : canonicalUuid(payer.organizationId);
    if (!chat || !payer || payerOrganizationId === null || payer.subjects[clientId] !== subject) {
      return insufficientScope('ci_not_allowed');
    }
    if (claims.sid !== undefined || claims.auth_time !== undefined || claims.amr !== undefined) {
      return insufficientScope('ci_grant_shape');
    }
    if (claims.exp - claims.iat > GATEWAY_CI_INFERENCE.lifetimeSeconds) {
      return insufficientScope('lifetime');
    }
    if (claims.exp * 1000 <= Date.now()) {
      return { kind: 'refused', status: 401, error: 'invalid_token', reason: 'expired' } as const;
    }
    const requested = chat.requestedOrganizationId;
    if (org !== null || (requested !== null && canonicalUuid(requested) !== payerOrganizationId)) {
      return { kind: 'refused', status: 403, error: 'org_mismatch', reason: 'ci_payer' } as const;
    }
    return { kind: 'uts-ci', subject, organizationId: payerOrganizationId } as const;
  }
  if (!scopeEntry || (actor === null && !scopeEntry.allowedClients.includes(clientId))) {
    return insufficientScope('client_not_allowed');
  }
  if (claims.exp - claims.iat > scopeEntry.maxLifetimeSeconds) return insufficientScope('lifetime');
  if (actor === null && org !== null) {
    return { kind: 'refused', status: 403, error: 'org_mismatch', reason: 'org_in_token' } as const;
  }
  return { kind: 'uts', subject, ...(org === null ? {} : { boundOrganizationId: org }) } as const;
}
