import { z } from 'zod';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  consumeBrowserContinuation,
  readBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { authenticationResponseSchema } from '@/lib/auth/passkey-response';
import {
  createGuidedPasskeyOptions,
  PasskeyVerificationError,
  verifyPreviousGuidedPasskey,
} from '@/lib/auth/passkey';
import {
  guidedFlowIdSchema,
  guidedMigrationEnvironment,
  guidedPagePath,
  MOVE_ACCOUNT_PATH,
} from '@/lib/auth/guided-migration-config';
import { guidedPreviousProofCookie } from '@/lib/auth/guided-previous-proof';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { checkFirewallRateLimit, firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('options') }),
  z.object({
    action: z.literal('verify'),
    challengeId: z.uuid(),
    response: authenticationResponseSchema,
  }),
]);

export async function POST(request: Request) {
  const setup = guidedMigrationEnvironment() === null ? null : browserSessionSetup();
  if (!setup) return browserSessionResponse({ status: 404 });
  if (request.headers.has('authorization') || !isAppOriginSubmission(setup, request)) {
    return browserSessionResponse({ status: 403 });
  }
  const query = new URL(request.url).searchParams;
  const [flow, duplicate] = query.getAll('flow');
  const flowId = flow === undefined ? null : guidedFlowIdSchema.safeParse(flow).data;
  const body = bodySchema.safeParse(await request.json().catch(() => null)).data;
  if (!body || flowId === undefined || duplicate !== undefined)
    return browserSessionResponse({ status: 400 });
  const options = body.action === 'options';
  const rateLimit = await checkFirewallRateLimit(
    options ? 'passkey-authentication-options' : 'passkey-authentication-verify',
    {
      source: options ? 'passkey_authenticate_options' : 'passkey_authenticate_verify',
      request,
      rateLimitKey: `passkey-${options ? 'options' : 'verify'}:${callerAddressFromHeaders(request.headers)}`,
    }
  );
  const refusal = firewallRateLimitRefusal(rateLimit);
  if (refusal) return refusal;
  const secure = setup.appOrigin.startsWith('https:');
  try {
    const selected = await readBrowserAuthority(request.headers.get('cookie'), secure);
    if (selected.kind === 'unavailable') return browserSessionResponse({ status: 503 });
    if (selected.kind !== 'initial' && selected.kind !== 'current' && selected.kind !== 'ended') {
      return browserSessionResponse({ status: 409 });
    }
    const { authority } = selected;
    if (body.action === 'options') {
      const challenge = await createGuidedPasskeyOptions();
      await storeBrowserContinuation(challenge.challengeId, authority, {
        kind: 'passkey_start',
        facts: { guidedFlow: flowId },
      });
      return browserSessionResponse({ status: 200, json: challenge });
    }
    const claimed = await consumeBrowserContinuation(
      body.challengeId,
      authority,
      'passkey_start',
      null
    );
    if (
      z.object({ guidedFlow: z.uuid().nullable() }).safeParse(claimed?.facts).data?.guidedFlow !==
      flowId
    ) {
      return browserSessionResponse({ status: 409 });
    }
    const owner = await verifyPreviousGuidedPasskey(
      body.challengeId,
      body.response,
      setup.appOrigin
    );
    if (authority.user_id !== null && authority.user_id !== owner.userId) {
      return browserSessionResponse({ status: 403 });
    }
    const user = await findUserById(owner.userId);
    if (!user || isBlockedAccount(user)) return browserSessionResponse({ status: 403 });
    const cookie = await guidedPreviousProofCookie(
      authority,
      user,
      { provider: 'passkey', subject: user.id, passkeyId: owner.credentialId },
      flowId,
      secure
    );
    return browserSessionResponse({
      status: 200,
      json: { location: guidedPagePath(MOVE_ACCOUNT_PATH, flowId ?? undefined) },
      setCookies: [cookie],
    });
  } catch (error) {
    return browserSessionResponse({
      status: error instanceof PasskeyVerificationError ? 401 : 503,
    });
  }
}
