import { z } from 'zod';
import {
  CiBotAccountInputSchema,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
} from '@kilocode/uts-contracts';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { type WaitUntil, withIdentityStore } from '../db/client';

export async function handleCiBotAccount(
  request: Request,
  payerOrganizationIds: ReadonlyArray<string | undefined>,
  verify: ServiceTokenVerifier,
  ensure: ((organizationId: string) => Promise<boolean>) | null
): Promise<Response> {
  const payers = payerOrganizationIds.flatMap(payerOrganizationId => {
    const payer = CiBotAccountInputSchema.safeParse({ organizationId: payerOrganizationId });
    return payer.success ? [payer.data.organizationId] : [];
  });
  if (payers.length === 0) return jsonResponse({ error: 'not_found' }, 404);
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await verify(
    request.headers.get('Authorization'),
    UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE
  );
  if (check.status === 'unavailable') {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(check.retryAfterSeconds),
    });
  }
  if (check.status === 'missing' || check.status === 'invalid') {
    return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  if (check.status !== 'verified' || check.workload !== 'web') {
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  const input = CiBotAccountInputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
  if (!payers.includes(input.data.organizationId)) {
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  try {
    if (ensure !== null) {
      return (await ensure(input.data.organizationId))
        ? jsonResponse({ outcome: 'ensured' }, 200)
        : jsonResponse({ error: 'account_unusable' }, 409);
    }
  } catch (error) {
    console.error('UTS CI bot account provisioning failed', {
      kind: error instanceof Error ? error.name : 'unknown',
    });
  }
  return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '60' });
}

export function ensureCiBotAccount(
  connectionString: string,
  context: WaitUntil,
  organizationId: string
) {
  return withIdentityStore(connectionString, context, async store => {
    const row = await store.maybeOne(
      { text: 'SELECT uts.ensure_ci_bot_account($1) AS ensured', values: [organizationId] },
      z.object({ ensured: z.boolean() })
    );
    if (row === null) throw new Error('uts.ensure_ci_bot_account returned no row');
    return row.ensured;
  });
}
