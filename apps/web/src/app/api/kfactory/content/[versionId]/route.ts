import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import { downloadKFactoryContent, hasKFactoryContentForOwner } from '@/lib/kfactory/runtime';

const VersionId = z.uuid();
const noStore = { 'Cache-Control': 'private, no-store' };
const contentHeaders = {
  ...noStore,
  'Content-Type': 'text/plain; charset=utf-8',
  'Content-Disposition': 'attachment; filename="kfactory-content.txt"',
  'X-Content-Type-Options': 'nosniff',
};

export async function HEAD(
  request: Request,
  { params }: { params: Promise<{ versionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) {
    return new Response(null, {
      status: admission.response.status,
      headers: admission.response.headers,
    });
  }

  const version = VersionId.safeParse((await params).versionId);
  if (!version.success) return new Response(null, { status: 404, headers: noStore });

  try {
    const ready = await hasKFactoryContentForOwner(admission.ownerId, version.data);
    if (!ready) return new Response(null, { status: 404, headers: noStore });
    return new Response(null, { status: 200, headers: contentHeaders });
  } catch {
    console.warn('KFactory content download unavailable');
    return new Response(null, { status: 503, headers: noStore });
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ versionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const version = VersionId.safeParse((await params).versionId);
  if (!version.success) return new Response(null, { status: 404, headers: noStore });

  try {
    const stream = await downloadKFactoryContent(admission.ownerId, version.data);
    if (!stream) return new Response(null, { status: 404, headers: noStore });
    return new Response(stream, { headers: contentHeaders });
  } catch {
    console.warn('KFactory content download unavailable');
    return new Response(null, { status: 503, headers: noStore });
  }
}
