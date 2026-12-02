import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { User } from '@kilocode/db/schema';
import {
  createBrowserBinding,
  readBrowserAuthority,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { publishLegacyBrowserSignIn } from '@/lib/auth/legacy-browser-publication';

export async function scopedNextAuthSessionCookie(
  user: User,
  method = 'fake-login',
  ssoSourceOrganizationId?: string
): Promise<string> {
  const binding = (await createBrowserBinding(false)).split(';')[0];
  const selected = await readBrowserAuthority(binding, false);
  if (selected.kind !== 'initial') throw new Error('Expected initial browser authority');
  const authority = selected.authority;
  const operation = randomUUID();
  const reserved = await reserveBrowserAuthority(
    authority.binding_hash,
    authority.generation,
    operation,
    'issue'
  );
  if (!reserved) throw new Error('Could not reserve browser authority');
  const response = await publishLegacyBrowserSignIn(
    new NextRequest('http://localhost:3000/api/auth/uts/legacy-complete', {
      headers: { cookie: binding },
    }),
    authority,
    operation,
    { user, method, ssoSourceOrganizationId, isNewUser: false },
    false
  );
  if (!response.ok) throw new Error(`Could not publish scoped session: ${response.status}`);
  return response.headers
    .getSetCookie()
    .map(value => value.split(';')[0])
    .join('; ');
}
