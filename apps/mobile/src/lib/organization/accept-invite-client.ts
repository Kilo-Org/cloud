import * as z from 'zod';

import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';

import { buildAuthHeaders } from '@/lib/auth/auth-header';
import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { WEB_BASE_URL } from '@/lib/config';

const ACCEPT_INVITE_PATH = '/app-shell/api/organizations/accept-invite';

const acceptedResponseSchema = z.object({
  status: z.literal('accepted'),
  organizationId: z.string().min(1),
});
const ssoRequiredResponseSchema = z.object({ status: z.literal('sso_required') });
const invalidResponseSchema = z.object({
  status: z.literal('invalid'),
  error: z.string().min(1).optional(),
});

export type AcceptInviteResult =
  | { readonly kind: 'accepted'; readonly organizationId: string }
  | { readonly kind: 'sso_required' }
  | { readonly kind: 'invalid'; readonly reason: string | null }
  | { readonly kind: 'error' };

export function parseAcceptInviteResponse(httpStatus: number, body: unknown): AcceptInviteResult {
  if (httpStatus === 200) {
    const parsed = acceptedResponseSchema.safeParse(body);
    return parsed.success
      ? { kind: 'accepted', organizationId: parsed.data.organizationId }
      : { kind: 'error' };
  }
  if (httpStatus === 403) {
    return ssoRequiredResponseSchema.safeParse(body).success
      ? { kind: 'sso_required' }
      : { kind: 'error' };
  }
  if (httpStatus === 400) {
    const parsed = invalidResponseSchema.safeParse(body);
    return {
      kind: 'invalid',
      reason: parsed.success ? (parsed.data.error ?? null) : null,
    };
  }
  return { kind: 'error' };
}

async function acceptInviteResult(response: Response): Promise<AcceptInviteResult> {
  try {
    return parseAcceptInviteResponse(response.status, await response.json());
  } catch {
    return parseAcceptInviteResponse(response.status, null);
  }
}

/**
 * Accepts an organization invitation with the mobile account's UTS bearer. The
 * request is always addressed to the app-shell route; every transport failure
 * becomes a retryable error result so the screen owns the retry surface.
 */
export async function acceptOrganizationInvite(token: string): Promise<AcceptInviteResult> {
  if (token.trim().length === 0) {
    return { kind: 'invalid', reason: null };
  }
  try {
    const accessToken = await kiloApiAccessToken(KILO_API_UTS_SCOPES.organizationsMembersWrite);
    const response = await fetch(`${WEB_BASE_URL}${ACCEPT_INVITE_PATH}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...buildAuthHeaders(accessToken),
        ...buildClientMetadataHeaders(),
      },
      body: JSON.stringify({ token }),
      credentials: 'omit',
      redirect: 'error',
    });
    return await acceptInviteResult(response);
  } catch {
    return { kind: 'error' };
  }
}
