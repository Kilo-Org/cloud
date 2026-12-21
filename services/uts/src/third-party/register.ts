import { UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX, UTS_GRANT_TYPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { failureResponse, oauthError } from '../oauth/errors';
import { readBoundedJsonResult } from '../request-body';
import { jsonResponse } from '../responses';
import { anonymousWriteRetryAfter } from '../signin/limits';
import { requestNetwork } from '../signin/network';
import { type Window, peekWindowRetryAfter, windowRetryAfter } from '../windows';
import {
  CLIENT_METADATA_MAX_BYTES,
  CLIENT_METADATA_MIN_CACHE_SECONDS,
  type ClientMetadata,
  ClientNameSchema,
  isLoopbackThirdPartyRedirect,
} from './metadata';
import type { ThirdPartyAccess } from './store';

/**
 * POST /register (RFC 7591): loopback-only public dynamic client registration.
 *
 * Allows local OAuth/MCP clients that do not ship a hosted Client ID Metadata Document to register
 * an unverified public client bound strictly to `http:` loopback redirect URIs (`127.0.0.1`,
 * `[::1]`, or `localhost`). Non-loopback redirects (HTTPS, custom schemes, etc.) are refused with
 * `invalid_redirect_uri` so open registration cannot create remote phishing redirects.
 *
 * Registered rows live in `uts.third_party_clients` with `cache_seconds = 300`; unconsented rows
 * are pruned automatically by `maintainThirdPartyClients` once `cache_expires_at < now() - 1 day`,
 * while consented rows are retained alongside their consent audit history (matching CIMD clients).
 */

const DEFAULT_DYNAMIC_CLIENT_NAME = 'Local app';
/** Isolate-wide ceiling on dynamic registrations per minute across all source addresses. */
export const CLIENT_REGISTRATION_BUDGET = 60;
/** Tighter redirect bounds than CIMD to keep dynamically registered rows small. */
export const DCR_MAX_REDIRECT_URIS = 8;
export const DCR_MAX_REDIRECT_URI_LENGTH = 512;

const ALLOWED_DCR_GRANT_TYPES = [
  UTS_GRANT_TYPES.authorizationCode,
  UTS_GRANT_TYPES.refreshToken,
] as const;

type AllowedDcrGrantType = (typeof ALLOWED_DCR_GRANT_TYPES)[number];

export type ClientRegistrationBudget = {
  peek(now: number): number | null;
  take(now: number): number | null;
};

/** Per-isolate address-independent budget for POST /register, mirroring `clientMetadataFetchBudget`. */
export function clientRegistrationBudget(
  limit = CLIENT_REGISTRATION_BUDGET
): ClientRegistrationBudget {
  const open = new Map<string, Window>();
  return {
    peek: now => peekWindowRetryAfter(open, limit, 'dcr', now),
    take: now => windowRetryAfter(open, limit, 'dcr', now),
  };
}

const RedirectUrisSchema = z
  .array(z.string().max(DCR_MAX_REDIRECT_URI_LENGTH).refine(isLoopbackThirdPartyRedirect))
  .min(1)
  .max(DCR_MAX_REDIRECT_URIS)
  .transform(uris => [...new Set(uris)]);

const DynamicRegistrationBodySchema = z.looseObject({
  client_name: ClientNameSchema.optional(),
  token_endpoint_auth_method: z.literal('none').optional(),
  grant_types: z
    .array(z.enum(ALLOWED_DCR_GRANT_TYPES))
    .refine(types => types.includes(UTS_GRANT_TYPES.authorizationCode))
    .transform((types): AllowedDcrGrantType[] => [...new Set(types)])
    .optional(),
  response_types: z
    .array(z.literal('code'))
    .min(1)
    .transform((): ['code'] => ['code'])
    .optional(),
});

export type ClientRegistrationDeps = {
  store: ThirdPartyAccess;
  budget: ClientRegistrationBudget;
  now?: () => number;
  registerRetryAfter?: (address: string | null) => number | null;
};

type ParsedRegistration =
  | {
      ok: true;
      clientName: string;
      redirectUris: string[];
      grantTypes: AllowedDcrGrantType[];
      responseTypes: ['code'];
    }
  | { ok: false; error: 'invalid_redirect_uri' | 'invalid_client_metadata'; description: string };

const JsonObjectSchema = z.record(z.string(), z.unknown());

function parseRegistrationPayload(raw: unknown): ParsedRegistration {
  const objectResult = JsonObjectSchema.safeParse(raw);
  if (!objectResult.success) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'registration body must be a JSON object',
    };
  }
  const record = objectResult.data;
  if ('client_secret' in record || 'client_secret_expires_at' in record) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'public clients cannot supply client secrets',
    };
  }
  const redirectResult = RedirectUrisSchema.safeParse(record['redirect_uris']);
  if (!redirectResult.success) {
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      description: `redirect_uris must list 1 to ${DCR_MAX_REDIRECT_URIS} http loopback URIs (127.0.0.1, [::1], or localhost)`,
    };
  }
  const metaResult = DynamicRegistrationBodySchema.safeParse(record);
  if (!metaResult.success) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'invalid dynamic client registration metadata',
    };
  }
  const data = metaResult.data;
  return {
    ok: true,
    clientName: data.client_name ?? DEFAULT_DYNAMIC_CLIENT_NAME,
    redirectUris: redirectResult.data,
    // RFC 7591 section 2: omitted `grant_types` defaults to `["authorization_code"]`.
    grantTypes: data.grant_types ?? [UTS_GRANT_TYPES.authorizationCode],
    responseTypes: data.response_types ?? ['code'],
  };
}

export async function handleClientRegistration(
  request: Request,
  deps: ClientRegistrationDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const now = (deps.now ?? Date.now)();
  const budgetWait = deps.budget.peek(now);
  const retryAfter =
    budgetWait !== null
      ? budgetWait
      : (
          deps.registerRetryAfter ??
          (address => anonymousWriteRetryAfter(address, 'client_registration', now))
        )(requestNetwork(request).clientIp);
  if (retryAfter !== null) {
    return oauthError('temporarily_unavailable', 429, 'too many client registrations', {
      'Retry-After': String(retryAfter),
    });
  }
  const takenWait = deps.budget.take(now);
  if (takenWait !== null) {
    return oauthError('temporarily_unavailable', 429, 'too many client registrations', {
      'Retry-After': String(takenWait),
    });
  }
  const body = await readBoundedJsonResult(request, CLIENT_METADATA_MAX_BYTES, {
    requireJsonContentType: true,
  });
  if (body.status === 'wrong_type') {
    return oauthError('invalid_client_metadata', 400, 'Content-Type must be application/json');
  }
  if (body.status === 'too_large') {
    return oauthError('invalid_client_metadata', 400, 'registration metadata exceeds 8 KiB');
  }
  if (body.status !== 'ok') {
    return oauthError('invalid_client_metadata', 400, 'registration body must be valid JSON');
  }
  const parsed = parseRegistrationPayload(body.value);
  if (!parsed.ok) {
    return oauthError(parsed.error, 400, parsed.description);
  }

  const clientId = `${UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX}${crypto.randomUUID()}`;
  const metadata: ClientMetadata = {
    client_id: clientId,
    client_name: parsed.clientName,
    redirect_uris: parsed.redirectUris,
    grant_types: parsed.grantTypes,
    response_types: parsed.responseTypes,
    token_endpoint_auth_method: 'none',
  };
  try {
    await deps.store(store =>
      store.saveClient({
        clientId,
        metadata,
        etag: null,
        cacheSeconds: CLIENT_METADATA_MIN_CACHE_SECONDS,
        expectedFetchedAt: null,
      })
    );
  } catch (error) {
    return failureResponse(error, 'client_registration');
  }
  const issuedAt = Math.floor(now / 1000);
  return jsonResponse(
    {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: metadata.client_name,
      redirect_uris: metadata.redirect_uris,
      grant_types: metadata.grant_types,
      response_types: metadata.response_types,
      token_endpoint_auth_method: 'none',
    },
    201,
    { 'Cache-Control': 'no-store', Pragma: 'no-cache' }
  );
}
