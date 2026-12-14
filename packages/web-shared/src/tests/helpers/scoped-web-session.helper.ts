import { randomUUID } from 'node:crypto';
import { encode } from 'next-auth/jwt';
import type { User } from '@kilocode/db/schema';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

export async function scopedWebSessionCookie(
  user: Pick<User, 'id' | 'web_session_pepper'>,
  {
    webSessionId = randomUUID(),
    expiresAt = new Date(Date.now() + 900_000),
    method = 'fake-login',
    ssoSourceOrganizationId,
  }: {
    webSessionId?: string;
    expiresAt?: Date;
    method?: string;
    ssoSourceOrganizationId?: string;
  } = {}
): Promise<string> {
  const secure = NEXTAUTH_URL.startsWith('https://') || process.env.VERCEL !== undefined;
  const binding = (await createBrowserBinding(secure)).split(';')[0];
  const selected = await readBrowserAuthority(binding, secure);
  if (selected.kind !== 'initial') throw new Error('Expected initial test browser binding');
  const { authority } = selected;
  const operation = randomUUID();
  if (
    !(await reserveBrowserAuthority(
      authority.binding_hash,
      authority.generation,
      operation,
      'issue'
    ))
  ) {
    throw new Error('Could not reserve test browser binding');
  }
  const generation = randomUUID();
  const authenticatedAt = Math.floor(Date.now() / 1000);
  const credential = await encode({
    secret: await readNextAuthSecret(),
    maxAge: Math.floor(expiresAt.getTime() / 1000) - authenticatedAt,
    token: {
      webBridgeGeneration: generation,
      webBridgePepperBinding: browserSessionPepperBinding(user.web_session_pepper ?? null),
      webSessionId,
      authenticatedAt,
      isNewUser: false,
      authProvider: method,
      ssoSourceOrganizationId,
    },
  });
  const cookies = await publishBrowserAuthority(
    authority,
    operation,
    {
      generation,
      family: 'nextauth',
      userId: user.id,
      credential,
      expiresAt: expiresAt.toISOString(),
    },
    secure,
    binding
  );
  if (cookies === null) throw new Error('Could not publish test browser authority');
  return cookies.map(value => value.split(';')[0]).join('; ');
}
