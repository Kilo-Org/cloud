import { z } from 'zod';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import { downloadFactoryContent } from '@/lib/factory/runtime';

const VersionId = z.uuid();
const noStore = { 'Cache-Control': 'private, no-store' };

export function HEAD(): Response {
  return new Response(null, { status: 405, headers: { ...noStore, Allow: 'GET, OPTIONS' } });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ versionId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const version = VersionId.safeParse((await params).versionId);
  if (!version.success) return new Response(null, { status: 404, headers: noStore });

  try {
    const stream = await downloadFactoryContent(admission.ownerId, version.data);
    if (!stream) return new Response(null, { status: 404, headers: noStore });
    return new Response(stream, {
      headers: {
        ...noStore,
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="factory-content.txt"',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    console.warn('Factory content download unavailable');
    return new Response(null, { status: 503, headers: noStore });
  }
}
