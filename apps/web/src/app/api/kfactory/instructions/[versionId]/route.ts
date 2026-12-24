import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { z } from 'zod';
import { getKFactoryBrowserAccess } from '@/lib/kfactory/browser-access';
import { downloadKFactoryInstruction } from '@/lib/kfactory/runtime';

const VersionId = z.uuid();
const noStore = { 'Cache-Control': 'private, no-store' };

export function HEAD(): Response {
  return new Response(null, { status: 405, headers: { ...noStore, Allow: 'GET, OPTIONS' } });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ versionId: string }> }
): Promise<Response> {
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    requestPathname: new URL(request.url).pathname,
    requestMethod: request.method,
  });
  if (auth.authFailedResponse) {
    auth.authFailedResponse.headers.set('Cache-Control', noStore['Cache-Control']);
    return auth.authFailedResponse;
  }

  const access = await getKFactoryBrowserAccess(auth.user.id, auth.credential);
  if (access !== 'allowed') {
    return new Response(null, { status: access === 'denied' ? 404 : 503, headers: noStore });
  }

  const version = VersionId.safeParse((await params).versionId);
  if (!version.success) return new Response(null, { status: 404, headers: noStore });

  try {
    const stream = await downloadKFactoryInstruction(auth.user.id, version.data);
    if (!stream) return new Response(null, { status: 404, headers: noStore });
    return new Response(stream, {
      headers: {
        ...noStore,
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="kfactory-instructions.txt"',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    console.warn('KFactory instruction download unavailable');
    return new Response(null, { status: 503, headers: noStore });
  }
}
