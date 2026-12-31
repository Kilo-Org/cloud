import { z } from 'zod';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import { isKFactoryImageMediaType } from '@/lib/kfactory/documents';
import { canonicalKFactoryOrganizationId } from '@/lib/kfactory/workspace';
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
  const isImage = isKFactoryImageMediaType(mediaType);
  const contentType = isImage ? mediaType : `${mediaType}; charset=utf-8`;
  return {
    ...noStore,
    'Content-Type': contentType,
    'Content-Disposition': `${inline && isImage ? 'inline' : 'attachment'}; filename="${fileName}"`,
  };
}

async function admitDownloadRequest(request: Request) {
  const url = new URL(request.url);
  const rawOrganizationId = url.searchParams.get('organizationId');
  if (rawOrganizationId === null) return admitKFactoryApiRequest(request);
  const organizationId = canonicalKFactoryOrganizationId(rawOrganizationId);
  if (organizationId === null) return null;
  if (request.headers.get(ORGANIZATION_ID_HEADER) !== null) {
    return admitKFactoryApiRequest(request);
  }
  const headers = new Headers(request.headers);
  headers.set(ORGANIZATION_ID_HEADER, organizationId);
  return admitKFactoryApiRequest(new Request(url, { method: request.method, headers }));
}

export async function HEAD(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitDownloadRequest(request);
  if (!admission) return new Response(null, { status: 404, headers: noStore });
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
  const admission = await admitDownloadRequest(request);
  if (!admission) return new Response(null, { status: 404, headers: noStore });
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
