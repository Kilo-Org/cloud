import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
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
  const admission = await admitKFactoryApiRequest(request, { browserOnly: true });
  if (!admission.allowed) return admission.response;

  const version = VersionId.safeParse((await params).versionId);
  if (!version.success) return new Response(null, { status: 404, headers: noStore });

  try {
    const stream = await downloadKFactoryInstruction(admission.ownerId, version.data);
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
