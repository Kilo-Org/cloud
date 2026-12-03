import 'server-only';
import { randomUUID } from 'node:crypto';
import { headers } from 'next/headers';
import { decode, encode } from 'next-auth/jwt';
import { z } from 'zod';
import type { User } from '@kilocode/db/schema';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  cookieValues,
  SessionCheckUnavailableError,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  readBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  guidedMethodKey,
  guidedWorkosBinding,
} from '@kilocode/web-shared/lib/uts-bff/guided-method-key';

const purpose = 'uts-guided-previous-method';
const lifetime = 600;
const proofSchema = z.object({
  purpose: z.literal(purpose),
  userId: z.string().min(1),
  proofId: z.uuid(),
  authenticatedAt: z.int(),
  binding: z.string(),
  generation: z.string(),
  pepper: z.string().nullable(),
  provider: z.string(),
  methodKey: z.string(),
  passkeyId: z.string().optional(),
  workos: guidedWorkosBinding.optional(),
  flow: z.uuid().nullable(),
});

function cookieName(secure: boolean) {
  return `${secure ? '__Host-' : ''}kilo-guided-previous`;
}

export async function guidedPreviousProofCookie(
  authority: BrowserAuthority,
  user: User,
  method: {
    provider: string;
    subject: string;
    workos?: z.infer<typeof guidedWorkosBinding>;
    passkeyId?: string;
  },
  flow: string | null,
  secure: boolean
) {
  const token = {
    purpose,
    userId: user.id,
    proofId: randomUUID(),
    authenticatedAt: Math.floor(Date.now() / 1000),
    binding: authority.binding_hash,
    generation: authority.generation,
    pepper: user.web_session_pepper ?? null,
    provider: method.provider,
    methodKey: guidedMethodKey(method.provider, method.subject),
    passkeyId: method.passkeyId,
    workos: method.workos,
    flow,
  } satisfies z.infer<typeof proofSchema>;
  const value = await encode({
    secret: await readNextAuthSecret(),
    token,
    maxAge: lifetime,
    salt: purpose,
  });
  return `${cookieName(secure)}=${value}; Path=/; Max-Age=${lifetime}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export async function readGuidedPreviousProof(flowId?: string) {
  const request = await headers();
  if (request.has('authorization')) return null;
  const setup = browserSessionSetup();
  if (setup === null) return null;
  const secure = setup.appOrigin.startsWith('https:');
  const cookieHeader = request.get('cookie');
  const [token, duplicate] = cookieValues(cookieHeader, cookieName(secure));
  if (token === undefined || duplicate !== undefined) return null;
  const secret = await readNextAuthSecret();
  const proof = proofSchema.safeParse(
    await decode({ secret, token, salt: purpose }).catch(() => null)
  ).data;
  if (!proof || proof.flow !== (flowId ?? null)) return null;
  const selected = await readBrowserAuthority(cookieHeader, secure);
  if (selected.kind === 'unavailable') throw new SessionCheckUnavailableError(null);
  if (
    (selected.kind !== 'initial' && selected.kind !== 'current' && selected.kind !== 'ended') ||
    selected.authority.binding_hash !== proof.binding ||
    selected.authority.generation !== proof.generation
  )
    return null;
  const user = await findUserById(proof.userId);
  if (!user || isBlockedAccount(user) || (user.web_session_pepper ?? null) !== proof.pepper)
    return null;
  return {
    auth: {
      user,
      authenticatedAt: proof.authenticatedAt,
      webSessionId: proof.proofId,
      webSessionPepper: proof.pepper,
    },
    provider: proof.provider,
    methodKey: proof.methodKey,
    passkeyId: proof.passkeyId,
    workos: proof.workos,
    authority: { binding: proof.binding, generation: proof.generation },
  };
}
