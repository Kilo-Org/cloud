import type { S3Client } from '@aws-sdk/client-s3';

/** Ends a captured request right after the SDK signed it, so nothing reaches the network. */
export class CapturedR2Request extends Error {
  constructor() {
    super('R2 request captured after signing');
    this.name = 'CapturedR2Request';
  }
}

/**
 * Records the access key id each request of the real `client` was signed with, then ends that
 * request with `CapturedR2Request` instead of sending it.
 */
export function captureSignedR2Requests(client: S3Client): string[] {
  const accessKeyIds: string[] = [];
  const capture = () => async (args: { request: { headers: Record<string, string> } }) => {
    const credential = /Credential=([^/]+)\//.exec(args.request.headers.authorization ?? '');
    accessKeyIds.push(credential?.[1] ?? '');
    throw new CapturedR2Request();
  };
  // The SDK's middleware types are not a dependency here; the capture reads only the signed headers.
  client.middlewareStack.addRelativeTo(capture as never, {
    relation: 'after',
    toMiddleware: 'httpSigningMiddleware',
    name: 'captureSignedR2Request',
  });
  return accessKeyIds;
}
