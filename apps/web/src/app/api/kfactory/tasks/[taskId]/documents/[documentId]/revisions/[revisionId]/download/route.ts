import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  downloadKFactoryDocumentRevisionForOwner,
  getKFactoryDocumentRevisionDownloadMetadataForOwner,
} from '@/lib/kfactory/runtime';

const TaskId = z.uuid();
const DocumentId = z.uuid();
const RevisionId = z.uuid();
const noStore = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

function downloadHeaders(mediaType: string, fileName: string, inline: boolean) {
  const contentType = mediaType.startsWith('image/') ? mediaType : `${mediaType}; charset=utf-8`;
  return {
    ...noStore,
    'Content-Type': contentType,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${fileName}"`,
  };
}

export async function HEAD(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) {
    return new Response(null, {
      status: admission.response.status,
      headers: admission.response.headers,
    });
  }

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const documentId = DocumentId.safeParse(resolved.documentId);
  const revisionId = RevisionId.safeParse(resolved.revisionId);
  if (!taskId.success || !documentId.success || !revisionId.success) {
    return new Response(null, { status: 404, headers: noStore });
  }

  try {
    const metadata = await getKFactoryDocumentRevisionDownloadMetadataForOwner(
      admission.ownerId,
      taskId.data,
      documentId.data,
      revisionId.data
    );
    if (!metadata) return new Response(null, { status: 404, headers: noStore });
    return new Response(null, {
      status: 200,
      headers: downloadHeaders(
        metadata.mediaType,
        metadata.fileName,
        new URL(request.url).searchParams.get('inline') === '1'
      ),
    });
  } catch {
    console.warn('KFactory document download unavailable');
    return new Response(null, { status: 503, headers: noStore });
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const documentId = DocumentId.safeParse(resolved.documentId);
  const revisionId = RevisionId.safeParse(resolved.revisionId);
  if (!taskId.success || !documentId.success || !revisionId.success) {
    return new Response(null, { status: 404, headers: noStore });
  }

  try {
    const download = await downloadKFactoryDocumentRevisionForOwner(
      admission.ownerId,
      taskId.data,
      documentId.data,
      revisionId.data
    );
    if (!download) return new Response(null, { status: 404, headers: noStore });
    return new Response(download.stream, {
      headers: downloadHeaders(
        download.mediaType,
        download.fileName,
        new URL(request.url).searchParams.get('inline') === '1'
      ),
    });
  } catch {
    console.warn('KFactory document download unavailable');
    return new Response(null, { status: 503, headers: noStore });
  }
}
