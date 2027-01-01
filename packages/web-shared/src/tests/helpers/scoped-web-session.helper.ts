import { randomBytes, randomUUID } from 'node:crypto';
import type { User } from '@kilocode/db/schema';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  createFakeUts,
  generateKiloWebTestKey,
  type FakeUts,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';

let sharedUts: { uts: FakeUts; key: string } | null = null;
let originalFetch: typeof fetch | null = null;

async function ensureFakeUts(): Promise<FakeUts> {
  if (sharedUts === null) {
    const key = await generateKiloWebTestKey();
    const uts = createFakeUts(key);
    sharedUts = { uts, key: key.privateJwk };
  }
  process.env.UTS_KILO_WEB_CLIENT_KEY = sharedUts.key;
  if (originalFetch === null) {
    originalFetch = globalThis.fetch;
  }
  const activeUts = sharedUts.uts;
  const fallbackFetch = originalFetch;
  globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(activeUts.issuer)) {
      return activeUts.fetch(input, init);
    }
    return fallbackFetch(input, init);
  };
  return activeUts;
}

export async function scopedWebSessionCookie(
  user: Pick<User, 'id' | 'web_session_pepper'>,
  {
    webSessionId = randomUUID(),
    expiresAt = new Date(Date.now() + 900_000),
    method = 'google',
    ssoSourceOrganizationId,
  }: {
    webSessionId?: string;
    expiresAt?: Date;
    method?: string;
    ssoSourceOrganizationId?: string;
  } = {}
): Promise<string> {
  const uts = await ensureFakeUts();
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
  const issuedAt = Math.floor(Date.now() / 1000);
  const expSeconds = Math.floor(expiresAt.getTime() / 1000);
  const handle = randomBytes(32).toString('base64url');
  uts.sessions.set(handle, {
    session_id: webSessionId,
    subject: user.id,
    auth_time: issuedAt,
    amr: [method],
    ...(ssoSourceOrganizationId === undefined ? {} : { sso_organization: ssoSourceOrganizationId }),
    issued_at: issuedAt,
    idle_expires_at: expSeconds,
    expires_at: expSeconds,
    ended: false,
  });
  const cookies = await publishBrowserAuthority(
    authority,
    operation,
    {
      generation,
      family: 'uts',
      userId: user.id,
      credential: `${handle}.${browserSessionPepperBinding(user.web_session_pepper ?? null)}`,
      expiresAt: expiresAt.toISOString(),
    },
    secure,
    binding
  );
  if (cookies === null) throw new Error('Could not publish test browser authority');
  return cookies.map(value => value.split(';')[0]).join('; ');
}
