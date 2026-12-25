import { z } from 'zod';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { kiloApiAccessToken, kiloApiOrigin } from '@/lib/auth/uts-api';
import { ORGANIZATIONS_MEMBERS_WRITE_SCOPE } from '@/lib/auth/uts-config';

const ACCEPT_INVITE_PATH = '/app-shell/api/accept-invite';

type AcceptInviteInvalidReason =
  | 'not_found'
  | 'expired'
  | 'already_accepted'
  | 'different_email'
  | 'no_longer_valid'
  | 'invalid';

export type AcceptInviteOutcome =
  | {
      readonly kind: 'accepted';
      readonly organizationId: string;
      readonly organizationName: string;
    }
  | { readonly kind: 'sso-required' }
  | {
      readonly kind: 'invalid';
      readonly reason: AcceptInviteInvalidReason;
      readonly message: string;
    }
  | { readonly kind: 'error'; readonly retryable: boolean; readonly message: string };

const INVALID_REASONS: readonly AcceptInviteInvalidReason[] = [
  'not_found',
  'expired',
  'already_accepted',
  'different_email',
  'no_longer_valid',
  'invalid',
];

const acceptInviteResponseSchema = z.object({
  organizationId: z.string().optional(),
  organizationName: z.string().optional(),
  status: z.string().optional(),
  error: z.string().optional(),
  reason: z.string().optional(),
});

type AcceptInviteResponseBody = z.infer<typeof acceptInviteResponseSchema>;

function readInvalidReason(value: string | undefined): AcceptInviteInvalidReason {
  return INVALID_REASONS.find(reason => reason === value) ?? 'invalid';
}

function fallbackInvalidReason(status: number): AcceptInviteInvalidReason {
  if (status === 404) {
    return 'not_found';
  }
  if (status === 409) {
    return 'already_accepted';
  }
  if (status === 410) {
    return 'expired';
  }
  return 'invalid';
}

async function readJsonObject(response: Response): Promise<AcceptInviteResponseBody | null> {
  try {
    const value: unknown = await response.json();
    const parsed = acceptInviteResponseSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function postAcceptInvite(token: string, epoch: number): Promise<Response | null> {
  try {
    const accessToken = await kiloApiAccessToken(ORGANIZATIONS_MEMBERS_WRITE_SCOPE, epoch);
    return await fetch(`${kiloApiOrigin()}${ACCEPT_INVITE_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token }),
    });
  } catch {
    return null;
  }
}

/**
 * Accept an organization invitation through the authenticated app-shell route.
 * The UTS bearer carries only the members write scope and a live session; the
 * response is classified into the screen's explicit outcomes so callers never
 * parse server copy themselves.
 */
export async function acceptOrganizationInviteRequest(
  token: string,
  epoch = currentAuthEpoch()
): Promise<AcceptInviteOutcome> {
  const response = await postAcceptInvite(token, epoch);
  if (response === null) {
    return { kind: 'error', retryable: true, message: '' };
  }
  const body = await readJsonObject(response);
  if (response.ok) {
    const organizationId = body?.organizationId;
    const organizationName = body?.organizationName;
    if (organizationId !== undefined && organizationName !== undefined) {
      return { kind: 'accepted', organizationId, organizationName };
    }
    return { kind: 'error', retryable: false, message: '' };
  }
  if (
    response.status === 403 &&
    (body?.status === 'sso_required' || body?.error === 'sso_required')
  ) {
    return { kind: 'sso-required' };
  }
  if (
    body?.status === 'invalid' ||
    response.status === 404 ||
    response.status === 409 ||
    response.status === 410
  ) {
    return {
      kind: 'invalid',
      reason:
        body?.reason === undefined
          ? fallbackInvalidReason(response.status)
          : readInvalidReason(body.reason),
      message: body?.error ?? '',
    };
  }
  if (response.status >= 500 || response.status === 429) {
    return { kind: 'error', retryable: true, message: '' };
  }
  return { kind: 'error', retryable: false, message: '' };
}
